import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, relative, resolve, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import { createAssistantMessageEventStream, getCurrentTools, type AssistantMessage, type ImageContent, type Model, type TextContent } from "@earendil-works/pi-ai";
import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { Container, Markdown } from "@earendil-works/pi-tui";
import { TurnActivity, type AcpActivity } from "./activity.ts";
import { activityView } from "./activity-view.ts";
import { AntigravitySession, AWAIT_TOOL, planTools, safeDisplay, TurnError, type NestedCallRecord, type ToolPlan, type TurnMetrics, type TurnUsage } from "./delegate.ts";
import { completedDispatch, historyHandoff, pendingNotices, resumeLink } from "./resume.ts";

type ProviderChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;
const PROVIDER = "agy-acp";
const API = "antigravity-agent-session";
const TURN_TOOL = "antigravity_acp_turn";
const turnParams = Type.Object({ ticket: Type.String() });
const isAntigravity = (model?: { provider: string; id: string }) => model?.provider === PROVIDER;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const ALLOWED_CUSTOM_TRIGGERS = new Set(["async-task-settled", "async-task-recovery", "bg-process-settled", "browser-handoff", "intercom_message"]);

// Two supported hosts. The interactive lead: a top-level Pi terminal or Apex chat.
// A Pi task worker (sync `task` or async task_start): Antigravity is called as a
// subagent, owns the whole work order, and Pi only supplies tools over MCP.
const worker = process.env.PI_SUBAGENT === "1";
const leadHost = (ctx: ExtensionContext) => !worker && ctx.hasUI &&
  (ctx.mode === "tui" || (ctx.mode === "rpc" && process.env.GOOEYPI_MANAGES_ASK_USER === "1"));
const workerHost = (ctx: ExtensionContext) => worker && !!process.env.PI_SUBAGENT_AGENT && (ctx.mode === "rpc" || ctx.mode === "json");
const supportedHost = (ctx: ExtensionContext) => leadHost(ctx) || workerHost(ctx);
const inputSource = (ctx: ExtensionContext) => ctx.mode === "rpc" ? "rpc" : "interactive";

/** The worker's role brief exactly as the parent passed it, before any extension adds private context. */
function argValue(flag: string) {
  const index = process.argv.lastIndexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

interface Input {
  model: string;
  session: string;
  text: string;
  images?: ImageContent[];
  /** Set once the request has been sent to an ACP session. */
  delivered?: boolean;
}
interface Dispatch {
  ticket: string;
  prompt: Input;
  /** The request a steer interrupted, still to be reconciled with this one. */
  interrupted?: Input;
  /** The session running this dispatch, once its prompt is handed over. */
  session?: AntigravitySession;
  effort?: string;
  userRequest?: boolean;
  cancellation: AbortController;
}
/** A steer already given to the running ACP turn; Pi delivers the same message after the turn. */
interface ForwardedSteer { ticket: string; text: string; confirmed: boolean }
interface SkillRef { name: string; description: string; filePath: string }

function matchesThread(input: Pick<Input, "model" | "session">, ctx: ExtensionContext) {
  return input.model === ctx.model?.id && input.session === ctx.sessionManager.getSessionId();
}
function redirectedPrompt(previous: Input | undefined, input: Input): Input {
  if (!previous || (!previous.text && !previous.images?.length)) return input;
  return {
    ...input,
    text: `The active ACP turn was interrupted by the user. Completed edits or tool actions are not undone; check current state rather than replaying actions.\n\nInterrupted request:\n${previous.text}\n\nLatest user direction (takes precedence):\n${input.text}`,
    images: [...(previous.images ?? []), ...(input.images ?? [])],
  };
}
/** The interrupted request is already in the native conversation; only the new direction is sent. */
function continuedPrompt(input: Input): Input {
  return {
    ...input,
    text: `[The user stopped your previous turn. Completed edits or tool actions are not undone; check current state rather than replaying actions. Their latest direction follows and takes precedence.]\n\n${input.text}`,
  };
}
function steerBlocks(text: string, images?: ImageContent[]): (TextContent | ImageContent)[] {
  return [...(text ? [{ type: "text" as const, text }] : []), ...(images ?? [])];
}

function summarizeNames(names: readonly string[]) {
  const groups = new Map<string, number>();
  const singles: string[] = [];
  for (const name of names) {
    const prefix = name.match(/^(mcp__[^_]+(?:_[^_]+)*?__|computer_use_|browser_|gooeypi_session_|scheduled_task)/)?.[1];
    if (prefix) groups.set(prefix, (groups.get(prefix) ?? 0) + 1);
    else singles.push(name);
  }
  const text = [...[...groups].map(([prefix, count]) => `${prefix}* (${count})`), ...singles].join(", ");
  return text.length > 1500 ? `${text.slice(0, 1499)}…` : text;
}

function bridgeGuide(plan: ToolPlan, options: { modeId: string; skills: SkillRef[]; active: readonly string[] }) {
  const exported = new Set(plan.tools.map(tool => tool.name));
  const lines = ["## Pi bridge (Antigravity ACP)"];
  if (worker) {
    lines.push(`You are the Pi "${process.env.PI_SUBAGENT_AGENT}" worker, run as an Antigravity subagent. The user message is the parent agent's work order; your final visible reply is your report to it. The role brief above governs your scope.`);
  } else {
    lines.push("You are the lead agent of a Pi session. Pi does not send its system prompt; this Antigravity conversation is the session, and the Pi mode guidance above applies. When the user switched to you from another model, the next prompt opens with a <pi_conversation_history> block recording the turns you did not see.");
  }
  lines.push("Antigravity owns each turn. Never route model inference through Pi or bypass a denied action with another tool.");
  if (plan.tools.length) {
    lines.push("- Pi tools come from the MCP server `pi` (mcp_pi_<name>). Use your native file and search tools for workspace files and your native terminal for commands; Pi's read/write/edit/ls/find/grep/bash/powershell are not exported.");
    if (plan.viaCodemode.length) lines.push(`- Other Pi tools are reachable only from mcp_pi_codemode (\`return await tools.<name>({...})\`; \`await searchTools("query")\` finds them): ${summarizeNames(plan.viaCodemode)}.`);
    lines.push(`- A Pi tool still running after about 2.5 minutes answers with a call_id. Then call mcp_pi_${AWAIT_TOOL} with that call_id, repeating while it is still running. Never re-run the original call.`);
    if (plan.full.length) lines.push(`- Descriptions of ${plan.full.map(tool => tool.name).join(", ")} are shortened; the full text is in instructions.md in the pi MCP schema directory named in your system prompt.`);
  }
  if (!worker && exported.has("task_start")) {
    lines.push("- Pi workers: task_start returns at once. Settled workers and background processes wake you automatically with a notice turn, so you can end your turn while workers run and stay conversational — just like other Pi models. Call task_wait only when your next step genuinely depends on a result now. Prefer task_start over synchronous task/task_chain.");
  }
  if (worker) {
    const canEdit = options.active.includes("edit") || options.active.includes("write");
    const canExecute = options.active.includes("bash") || options.active.includes("powershell");
    const limits = [!canEdit && "create, edit, move or delete files", !canExecute && "run terminal commands"].filter(Boolean);
    if (limits.length) lines.push(`- This role is limited: do not ${limits.join(" or ")}. Pi cancels the work order if you do.`);
    lines.push("- Do not ask the user questions; report blockers in your final reply.");
  }
  if (exported.has("memory_write")) lines.push("- Pi continual memory: mcp_pi_memory_list / mcp_pi_memory_write hold durable facts and lessons, never tasks.");
  if (!worker && options.modeId === "work") lines.push("- Pi Work mode is active: its card above defines your role and takes precedence over default coding-assistant framing where they conflict.");
  const skills = options.skills.slice(0, 40).map(skill => `- ${skill.name}: ${skill.description.replace(/\s+/g, " ").slice(0, 160)} (${skill.filePath})`);
  if (skills.length) lines.push("", "### Pi skills", "Read a skill's file before following it.", ...skills);
  let budget = 4_000;
  const rules = plan.guidelines.map(line => line.slice(0, 400)).filter(line => (budget -= line.length) >= 0);
  if (rules.length) lines.push("", "### Pi tool rules", ...rules.map(line => `- ${line}`));
  return lines.join("\n");
}

function mcpInstructions(plan: ToolPlan) {
  const header = "Tools of the Pi session. Every call is executed by Pi under its own permission policy.";
  let budget = 24_000;
  const full = plan.full.map(tool => `## ${tool.name}\n${tool.description}`).filter(section => (budget -= section.length) >= 0);
  return full.length ? `${header}\n\nFull descriptions of tools whose MCP descriptions are shortened:\n\n${full.join("\n\n")}` : header;
}

/** Skills Antigravity does not already discover from its own skill directories. */
function piSkills(skills: readonly { name?: string; description?: string; filePath?: string; disableModelInvocation?: boolean }[] | undefined, cwd: string): SkillRef[] {
  const native = [join(cwd, ".agents", "skills"), join(homedir(), ".agents", "skills"), join(homedir(), ".gemini", "skills")].map(dir => resolve(dir));
  const inside = (file: string, dir: string) => { const path = relative(dir, resolve(file)); return !!path && !path.startsWith("..") && !isAbsolute(path); };
  return (skills ?? []).flatMap(skill => skill.name && skill.description && skill.filePath && !skill.disableModelInvocation && !native.some(dir => inside(skill.filePath!, dir))
    ? [{ name: skill.name, description: skill.description, filePath: skill.filePath }] : []);
}

export default function install(pi: ExtensionAPI) {
  let armed = false;
  let input: Pick<Input, "model" | "session"> | undefined;
  let activeDispatch: Dispatch | undefined;
  let recoveryQueueScope: Pick<Input, "model" | "session"> | undefined;
  let interrupted: Input | undefined;
  let liveWindow: { model: Model<any>; catalogWindow: number } | undefined;
  type Part = { stamp: number; text: string; images: ImageContent[]; noticeType?: string };
  let pending: (Pick<Input, "model" | "session"> & { ticket: string; parts: Part[]; answeredSteer?: { ticket: string; stamp: number }; cancelBeforeDispatch?: boolean }) | undefined;
  let dispatch: Dispatch | undefined;
  let conversation: { scope: string; config: string; session: AntigravitySession; link: ReturnType<typeof resumeLink>; lastTicket?: string; closing?: Promise<void> } | undefined;
  let completed: { ticket: string; answer: string; usage?: TurnUsage; model: string; session: string } | undefined;
  let forwardedSteers: ForwardedSteer[] = [];
  let modeId = "", modeCard = "";
  let contextSections = new Map<string, string>();
  let allowedExtensionInputs: string[] = [];
  let skills: SkillRef[] = [];

  pi.events.on("pi:antigravity:mode", (payload) => {
    const mode = payload as { mode?: unknown; instructions?: unknown } | undefined;
    modeId = typeof mode?.mode === "string" ? mode.mode : "";
    modeCard = typeof mode?.instructions === "string" ? mode.instructions : "";
  });
  pi.events.on("pi:antigravity:context", (payload) => {
    const entry = payload as { key?: unknown; text?: unknown } | undefined;
    if (typeof entry?.key !== "string" || !entry.key) return;
    const text = typeof entry.text === "string" ? entry.text.trim() : "";
    if (text) contextSections.set(entry.key, text);
    else contextSections.delete(entry.key);
  });
  pi.events.on("pi:antigravity:allow-extension-input", (payload) => {
    const item = payload as { text?: unknown } | undefined;
    if (typeof item?.text === "string" && item.text) {
      allowedExtensionInputs.push(item.text);
      if (allowedExtensionInputs.length > 8) allowedExtensionInputs.shift();
    }
  });
  async function discover(signal: AbortSignal) {
    const session = new AntigravitySession(process.cwd(), []);
    try {
      const models = await session.catalog(signal);
      const contextWindow = session.contextSize ?? 1_048_576;
      return models.map(({ value, name, reasoning, thinkingLevelMap, image }): ProviderChatModelConfig => ({
        id: value, name: `${name ?? value} (Antigravity ACP)`, reasoning, ...(reasoning ? { thinkingLevelMap } : {}), input: image ? ["text", "image"] : ["text"],
        contextWindow, maxTokens: 65_536, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }));
    } finally { await session.close(); }
  }

  async function closeConversation() {
    const current = conversation;
    if (!current) return;
    if (current.closing) return current.closing;
    const closing = current.session.close().then(() => {
      current.link?.close();
      if (conversation === current) conversation = undefined;
    });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    current.closing = Promise.race([closing, new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error("Antigravity or a Pi tool is still shutting down. No new ACP turn was started.")), 8_000);
    })]).finally(() => clearTimeout(deadline));
    return current.closing;
  }
  function clearTurn() {
    input = pending = dispatch = completed = interrupted = undefined;
    forwardedSteers = [];
    if (!armed) return;
    armed = false;
    const active = pi.getActiveTools();
    if (active.includes(TURN_TOOL)) pi.setActiveTools(active.filter((name) => name !== TURN_TOOL));
  }

  function dropForwardedSteers(ticket: string) {
    forwardedSteers = forwardedSteers.filter(steer => steer.ticket !== ticket);
  }
  /** The native session survived a stopped turn and is still this thread's open conversation. */
  function keepsConversation(current: Dispatch, intact: boolean | undefined) {
    return intact === true && !!current.session && conversation?.session === current.session && !conversation.closing && !conversation.session.isClosing;
  }

  function restoreCatalogWindow() {
    if (liveWindow) liveWindow.model.contextWindow = liveWindow.catalogWindow;
    liveWindow = undefined;
  }
  function applyLiveWindow(model: Model<any>, size: number) {
    if (!Number.isSafeInteger(size) || size <= 0) return;
    // Pi 1.7 reads this field on the active model; changing model selection would also reset thinking.
    if (liveWindow?.model !== model) {
      restoreCatalogWindow();
      liveWindow = { model, catalogWindow: model.contextWindow };
    }
    model.contextWindow = size;
  }
  function resetScopedState() {
    activeDispatch?.cancellation.abort();
    restoreCatalogWindow();
    clearTurn();
  }
  function retainedRecoveryQueue(ctx: ExtensionContext) {
    if (!recoveryQueueScope || recoveryQueueScope.session !== ctx.sessionManager.getSessionId()) return;
    if (ctx.hasPendingMessages()) return recoveryQueueScope;
    if (ctx.isIdle()) recoveryQueueScope = undefined;
  }
  function hasForeignRecoveryQueue(ctx: ExtensionContext) {
    const scope = retainedRecoveryQueue(ctx);
    return scope && (!isAntigravity(ctx.model) || !matchesThread(scope, ctx));
  }
  const recoveryQueueWarning = "Queued messages belong to the previous Antigravity model. Restore that model or clear the queue before sending.";
  pi.on("session_start", async (_event, ctx) => {
    if (recoveryQueueScope?.session !== ctx.sessionManager.getSessionId()) recoveryQueueScope = undefined;
    modeId = modeCard = "";
    contextSections = new Map();
    allowedExtensionInputs = [];
    skills = [];
    resetScopedState();
    await closeConversation();
  });
  pi.on("input", (event, ctx) => {
    if (hasForeignRecoveryQueue(ctx)) {
      ctx.ui.notify(recoveryQueueWarning, "warning");
      return { action: "handled" };
    }
    if (!ctx.model || !isAntigravity(ctx.model)) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const modelId = ctx.model.id;
    if (supportedHost(ctx) && event.source === "extension" && event.streamingBehavior !== "steer") {
      const allowedIdx = allowedExtensionInputs.indexOf(event.text);
      if (allowedIdx >= 0) {
        allowedExtensionInputs.splice(allowedIdx, 1);
        if (!event.streamingBehavior) input = { model: modelId, session: sessionId };
        return;
      }
    }
    if (!supportedHost(ctx) || event.source !== inputSource(ctx)) {
      ctx.ui.notify("Antigravity ACP runs only from a top-level Pi terminal, Apex chat, or a Pi task worker.", "warning");
      return { action: "handled" };
    }
    if (event.streamingBehavior === "followUp") return;
    if (event.streamingBehavior === "steer") {
      if (!event.text.trim() && !event.images?.length) return { action: "handled" };
      const current = activeDispatch ?? dispatch;
      const live = current && matchesThread(current.prompt, ctx) && !current.cancellation.signal.aborted ? current : undefined;
      // Pi expands slash templates after this handler; only plain text is identical to what Pi queues.
      if (live && !event.text.startsWith("/")) {
        const blocks = steerBlocks(event.text, event.images);
        if (!live.session || live.session.steer(blocks)) {
          // Until the prompt is sent, the direction also stays in the request an auth retry rebuilds.
          if (!live.prompt.delivered) {
            live.prompt.text = [live.prompt.text, event.text].filter(Boolean).join("\n\n");
            if (event.images?.length) live.prompt.images = [...(live.prompt.images ?? []), ...event.images];
          }
          forwardedSteers.push({ ticket: live.ticket, text: event.text, confirmed: false });
          ctx.ui.notify("Steering sent to Antigravity. It applies at its next step without stopping the turn.", "info");
          return; // Pi still records the message; it is not dispatched again once the turn completes.
        }
      }
      if (worker) {
        ctx.ui.notify("This Antigravity worker cannot take this steering mid-turn. Send the message with task_send mode=follow_up or after it settles.", "warning");
        return { action: "handled" };
      }
      if (live) {
        // Cancel only the transport. Pi's normal abort can clear or restore the user's queue.
        interrupted = live.interrupted ? { ...redirectedPrompt(live.interrupted, live.prompt), delivered: live.prompt.delivered } : live.prompt;
        live.cancellation.abort();
        ctx.ui.notify("Stopping the active Antigravity turn to apply your steering. Use Follow up to wait instead.", "info");
      } else if (!current && pending?.parts.length && matchesThread(pending, ctx)) {
        pending.cancelBeforeDispatch = true;
      }
      return; // Pi delivers this steer (including images and expanded templates) before follow-ups.
    }
    input = { model: modelId, session: sessionId };
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (hasForeignRecoveryQueue(ctx)) {
      ctx.abort();
      return;
    }
    const submitted = input;
    clearTurn();
    if (!ctx.model || !isAntigravity(ctx.model) || !supportedHost(ctx)) return;
    const allowedCustom = !worker && event.messageType === "custom" && ALLOWED_CUSTOM_TRIGGERS.has(event.message.customType);
    const allowedUser = event.messageType === "user" && submitted?.model === ctx.model.id && submitted.session === ctx.sessionManager.getSessionId();
    if (!allowedUser && !allowedCustom) return;
    skills = piSkills(event.systemPromptOptions?.skills, ctx.cwd);
    pending = { model: ctx.model.id, session: ctx.sessionManager.getSessionId(), parts: [], ticket: randomUUID() };
    armed = true;
    const active = pi.getActiveTools();
    if (!active.includes(TURN_TOOL)) pi.setActiveTools([...active, TURN_TOOL]);
  });
  pi.on("message_start", ({ message }) => {
    if (!pending) return;
    const isCustom = !worker && message.role === "custom" && ALLOWED_CUSTOM_TRIGGERS.has(message.customType);
    if (message.role !== "user" && !isCustom) return;
    const text = typeof message.content === "string"
      ? message.content
      : message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    if (message.role === "user") {
      const forwarded = forwardedSteers.findIndex(steer => steer.confirmed && steer.text === text);
      if (forwarded >= 0) {
        const [steer] = forwardedSteers.splice(forwarded, 1);
        // In one-at-a-time mode the first queued steer gets the native answer; Pi
        // still requests a reply for each later steer that answer already covered.
        if (!completed) pending.answeredSteer = { ticket: steer!.ticket, stamp: message.timestamp };
        return;
      }
    }
    const images = Array.isArray(message.content)
      ? message.content.filter((part): part is ImageContent => part.type === "image")
      : [];
    if (pending.parts.length && message.role === "user") pending.cancelBeforeDispatch = false;
    pending.parts.push({ stamp: message.timestamp, text, images, noticeType: isCustom ? message.customType : undefined });
  });
  // Pi gives a persisted custom notice a new timestamp, then projects it as an ordinary
  // user message. Bind its receipt to the one-shot ticket before both pieces of identity are lost.
  pi.on("message_end", ({ message }) => {
    const part = pending?.parts.at(-1);
    if (message.role !== "custom" || !pending || part?.noticeType !== message.customType || part.stamp !== message.timestamp) return;
    if (message.details != null && (typeof message.details !== "object" || Array.isArray(message.details))) return;
    return { message: { ...message, details: { ...message.details, acpDispatchTicket: pending.ticket, acpPart: pending.parts.length - 1 } } };
  });
  pi.on("context_with_system", ({ messages }, ctx) => {
    if (!pending?.parts.some(part => part.noticeType) || !isAntigravity(ctx.model) || !matchesThread(pending, ctx)) return;
    const { ticket, parts } = pending;
    // Only Pi's local dispatcher sees this marker. ACP receives the delivered input, never
    // this projection, a ticket, or either timestamp. A filtered notice leaves no marker.
    return { messages: messages.map(m => {
      if (m.role !== "custom") return m;
      const receipt = m.details as { acpDispatchTicket?: unknown; acpPart?: number } | undefined;
      const i = receipt?.acpPart;
      return receipt?.acpDispatchTicket === ticket && i !== undefined && parts[i]?.noticeType === m.customType
        ? { ...m, content: `${ticket}/${i}` } : m;
    }) };
  });
  pi.on("turn_end", (event, ctx) => {
    if (!armed || !ctx.model || !isAntigravity(ctx.model) || !supportedHost(ctx)) return;
    if (event.message.role !== "assistant" || dispatch) return;
    const stopped = event.message.stopReason === "stop";
    if (pending) {
      // Pi can deliver a steer while we emit the preceding ACP answer. Its payload is already
      // captured; queue an empty continuation so that it gets a separate ACP request.
      if (stopped && pending.parts.length) {
        pi.sendMessage({ customType: "antigravity_continue", content: [], display: false }, { deliverAs: "steer" });
      }
      return;
    }
    const transportEnded = event.message.stopReason === "toolUse" && event.toolResults.some(result => result.toolName === TURN_TOOL);
    if (!stopped && !transportEnded) return;
    // Pi prepares the loadout before delivering queued messages. The ticket carries no
    // payload until Pi emits a user message, so withdrawn messages cannot leak into it.
    pending = { model: ctx.model.id, session: ctx.sessionManager.getSessionId(), parts: [], ticket: randomUUID() };
  });
  pi.on("agent_end", clearTurn);
  pi.on("agent_settled", (_event, ctx) => {
    if (!ctx.hasPendingMessages()) recoveryQueueScope = undefined;
  });
  pi.on("model_select", async ({ model, previousModel }, ctx) => {
    if (!previousModel || !isAntigravity(previousModel)) return;
    if (liveWindow?.model !== model) restoreCatalogWindow();
    const leavingAcp = !isAntigravity(model);
    if (leavingAcp || model.id !== previousModel.id) {
      const scope = recoveryQueueScope;
      if (scope?.model === previousModel.id && scope.session === ctx.sessionManager.getSessionId()) {
        // The queue can outlive the failed dispatch. A transport-only abort would let
        // Pi drain it against the newly selected model, even during a later turn.
        if (!ctx.isIdle()) ctx.abort();
        if (retainedRecoveryQueue(ctx)) ctx.ui.notify(recoveryQueueWarning, "warning");
      }
      resetScopedState();
      if (leavingAcp) await closeConversation();
    }
  });
  // Antigravity keeps and compacts its own context; Pi's transcript is never sent to it,
  // and Pi cannot summarize through this provider.
  pi.on("session_before_compact", (event, ctx) => {
    if (!isAntigravity(ctx.model)) return;
    if (event.reason === "manual") ctx.ui.notify("Antigravity manages its own conversation context; Pi compaction is skipped for Antigravity ACP.", "info");
    return { cancel: true };
  });
  pi.on("session_before_tree", (_event, ctx) => {
    if (!retainedRecoveryQueue(ctx)) return;
    ctx.ui.notify("Send the queued messages on the original Antigravity model or clear the queue before changing branches.", "warning");
    return { cancel: true };
  });
  pi.on("session_tree", async () => {
    allowedExtensionInputs = [];
    resetScopedState();
    await closeConversation();
  });
  pi.on("session_shutdown", async () => {
    resetScopedState();
    await closeConversation();
  });

  pi.registerTool<typeof turnParams, { checkpoint: boolean; nestedCalls?: NestedCallRecord[]; acpActivity?: AcpActivity[]; acpReply?: boolean; acpMetrics?: TurnMetrics; acpResumable?: boolean }>({
    name: TURN_TOOL,
    label: "Antigravity ACP",
    description: "Internal transport for one user turn in the selected Antigravity ACP session.",
    parameters: turnParams,
    exposure: "model-only",
    defaultActive: false,
    executionMode: "sequential",
    reachesTools: () => "all",
    prepareLoadout: () => pending ? { descriptions: { [TURN_TOOL]: `Client dispatch ${pending.ticket}` } } : { hiddenDeclarations: [TURN_TOOL] },
    renderShell: "self",
    renderCall() { return new Container(); },
    renderResult(result, { isPartial, expanded }, theme, context) {
      const rows = result.details?.acpActivity ?? TurnActivity.fromReceipts(result.details?.nestedCalls);
      const text = safeDisplay(result.content.find(part => part.type === "text")?.text ?? "");
      const view = new Container();
      view.addChild(activityView(rows, isPartial ? text : "", expanded, theme));
      if (!isPartial && (context.isError || result.details?.checkpoint)) view.addChild(new Markdown(text, 0, 0, getMarkdownTheme()));
      return view;
    },
    async execute(toolCallId, { ticket }, signal, onUpdate, ctx) {
      const current = dispatch;
      const activity = new TurnActivity(ctx.cwd);
      let authRetries = 0;
      let priorAuthMs = 0;
      // acpResumable: the turn stopped early but its native conversation stayed consistent and open.
      const result = (text: string, isError = false, checkpoint = false, nestedCalls?: NestedCallRecord[], partial?: { reply: boolean }, metrics?: TurnMetrics, resumable = false) => ({
        content: [{ type: "text" as const, text }],
        details: { checkpoint, acpActivity: activity.snapshot(!partial), ...(partial?.reply ? { acpReply: true } : {}), ...(nestedCalls?.length ? { nestedCalls } : {}), ...(metrics ? { acpMetrics: authRetries ? { ...metrics, authRetries, priorAuthMs } : metrics } : {}), ...(resumable ? { acpResumable: true } : {}) },
        isError,
        terminate: true,
      });
      const model = ctx.model;
      if (!model || !isAntigravity(model) || !supportedHost(ctx) || !current || current.prompt.model !== model.id || current.prompt.session !== ctx.sessionManager.getSessionId() || ticket !== current.ticket || toolCallId !== ticket) {
        return result("ACP turn did not originate from the selected Antigravity session.", true);
      }
      dispatch = undefined;
      activeDispatch = current;
      const runSignal = signal ? AbortSignal.any([signal, current.cancellation.signal]) : current.cancellation.signal;
      const ownsTurn = () => activeDispatch === current && isAntigravity(ctx.model) && matchesThread(current.prompt, ctx);
      const checkScope = () => {
        runSignal.throwIfAborted();
        if (!ownsTurn()) throw new Error("Antigravity turn no longer belongs to the selected thread and model.");
      };
      try {
        const active = pi.getActiveTools().filter(name => name !== TURN_TOOL);
        const plan = planTools(ctx, pi.getAllTools(), active);
        const brief = worker ? [argValue("--system-prompt"), argValue("--append-system-prompt")] : [modeCard];
        const piContext = [contextSections.get("profile"), contextSections.get("memory")].filter(Boolean);
        const instructions = [...brief, ...piContext, bridgeGuide(plan, { modeId, skills, active })].filter(Boolean).join("\n\n");
        const serverInstructions = mcpInstructions(plan);
        const scope = JSON.stringify([ctx.sessionManager.getSessionId(), ctx.cwd]);
        const config = hash(JSON.stringify([instructions, plan.tools, serverInstructions]));
        const trimmedPrompt = current.prompt.text.trim().slice(0, 2_000);
        const notices = worker ? [] : pendingNotices(ctx.sessionManager.getBranch(), ticket).filter(notice => notice !== trimmedPrompt);
        const preface = notices.length
          ? `<pi_notices>\nPi notices since your last turn (collect full worker results with task_wait or task_status):\n${notices.join("\n---\n")}\n</pi_notices>\n\n`
          : "";
        const send = async () => {
          checkScope();
          let continues = true, opened = false;
          // Changes to instructions or tools reopen the linked native conversation with the new configuration.
          if (conversation?.scope !== scope || conversation.closing || conversation.session.isClosing || conversation.config !== config || !conversation.lastTicket || !completedDispatch(ctx.sessionManager, conversation.lastTicket)) {
            await closeConversation();
            checkScope();
            const link = resumeLink(ctx.sessionManager, scope);
            try { conversation = { scope, config, session: new AntigravitySession(ctx.cwd, plan.tools, instructions, link?.previous, serverInstructions, { worker, active }), link }; }
            catch (error) { link?.close(); throw error; }
            continues = !!link?.previous;
            opened = true;
          }
          // Turns another provider answered are handed over once, inside this prompt. A fresh native
          // conversation also receives the earlier Antigravity turns it lost.
          const history = worker ? undefined : historyHandoff(ctx.sessionManager.buildContextEntries(), continues);
          if (!authRetries && !worker && history) {
            ctx.ui.notify(continues ? "Sending Antigravity the turns it has not seen from the previous model." : "Starting a new Antigravity conversation with a condensed copy of this Pi branch's history.", "info");
          } else if (!authRetries && !worker && opened && !continues && ctx.sessionManager.getBranch().some(entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason !== "toolUse")) {
            ctx.ui.notify("Starting a new Antigravity conversation: no compatible native session is linked to this Pi branch. Earlier Antigravity turns are not sent.", "info");
          }
          onUpdate?.(result("Waiting for Antigravity…"));
          checkScope();
          const live = conversation;
          // A stopped request that reached a conversation still open (or resumed) is already part of it.
          const { interrupted: stopped } = current;
          const request = !stopped ? current.prompt : continues && stopped.delivered ? continuedPrompt(current.prompt) : redirectedPrompt(stopped, current.prompt);
          const text = `${history ?? ""}${preface}${request.text}`;
          const prompt: (TextContent | ImageContent)[] = [...(text ? [{ type: "text" as const, text }] : []), ...(request.images ?? [])];
          current.session = live.session;
          return live.session.prompt(model.id, current.effort, prompt, ctx, runSignal,
            (text, reply) => onUpdate?.(result(text, false, false, undefined, { reply })), id => {
              live.link?.bind(id, ticket);
              live.lastTicket = ticket;
              current.prompt.delivered = true;
            }, activity, size => {
              if (ctx.model === model && ownsTurn()) applyLiveWindow(model, size);
            });
        };
        let answer: Awaited<ReturnType<typeof send>>;
        for (;;) {
          try { answer = await send(); break; }
          catch (error) {
            if (!(error instanceof TurnError) || !error.authRetryable || !current.userRequest || !leadHost(ctx) || !ownsTurn() || runSignal.aborted) throw error;
            recoveryQueueScope = { model: current.prompt.model, session: current.prompt.session };
            try { await closeConversation(); } catch { throw error; }
            if (!ownsTurn() || runSignal.aborted) throw error;
            if (authRetries === 0) {
              onUpdate?.(result("Antigravity authentication failed before sending the request. Retrying once…"));
              try { await delay(500, undefined, { signal: runSignal }); } catch { throw error; }
            } else {
              const message = "Antigravity could not authenticate. Sign in with agy, then choose Retry to send the original request.";
              onUpdate?.(result(message));
              const choice = await ctx.ui.select(message, ["Cancel", "Retry"], { signal: runSignal });
              if (choice !== "Retry") throw error;
            }
            if (!ownsTurn() || runSignal.aborted) throw error;
            authRetries++;
            priorAuthMs += error.metrics?.elapsedMs ?? 0;
          }
        }
        const nestedCalls = (answer.calls ?? []).map(call => ({ ...call, id: `${ticket}/${call.id}` }));
        if (answer.checkpoint) {
          dropForwardedSteers(ticket);
          const kept = keepsConversation(current, answer.intact);
          if (!kept) {
            try { await closeConversation(); }
            catch (error) { return result(`${answer.text}\nACP cleanup: ${error instanceof Error ? error.message : String(error)}`, true, true, nestedCalls, undefined, answer.metrics); }
          }
          return result(answer.text, answer.isError, true, nestedCalls, undefined, answer.metrics, kept);
        }
        for (const steer of forwardedSteers) if (steer.ticket === ticket) steer.confirmed = true;
        completed = { ticket, answer: answer.text || "Antigravity completed the turn without a text response.", usage: answer.usage, model: model.id, session: current.prompt.session };
        return { ...result("Antigravity finished its turn.", false, false, nestedCalls, undefined, answer.metrics), terminate: false };
      } catch (error) {
        const failure = error instanceof TurnError ? error : undefined;
        const reason = runSignal.aborted && (failure?.authRetryable || error === runSignal.reason)
          ? "Antigravity turn was cancelled."
          : error instanceof Error ? error.message : String(error);
        const nestedCalls = failure?.calls.map(call => ({ ...call, id: `${ticket}/${call.id}` }));
        let text = failure?.partialReply ? `${failure.partialReply}\n\n[${reason}]` : reason;
        // Steers the failed turn may not have applied are dispatched again when Pi delivers them.
        dropForwardedSteers(ticket);
        const kept = keepsConversation(current, failure?.intact);
        if (!kept) {
          try { await closeConversation(); } catch (cleanup) {
            if (cleanup !== error) text += `\nACP cleanup: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`;
          }
        }
        const receipt = result(text, true, false, nestedCalls, undefined, failure?.metrics, kept);
        // Let an aborted Pi request observe cancellation before it drains follow-ups.
        const queuePinnedHere = recoveryQueueScope?.session === current.prompt.session && recoveryQueueScope.model === current.prompt.model;
        return queuePinnedHere && signal?.aborted ? { ...receipt, terminate: false } : receipt;
      } finally {
        if (activeDispatch === current) activeDispatch = undefined;
      }
    },
  });

  // Pi's picker needs a catalog entry. This local adapter only schedules one client
  // operation per user turn or worker work order. It never calls a model or forwards
  // Pi's transcript or tool loop; Antigravity runs the whole turn.
  pi.registerProvider(PROVIDER, {
    name: "Antigravity ACP",
    api: API,
    baseUrl: "acp://local",
    apiKey: "local-acp-dispatch-only",
    models: [],
    async refreshModels({ allowNetwork, signal, stored, publish }) {
      const cached = (stored?.models ?? []).filter(model => model.api === API && model.provider === PROVIDER && (model.type === "chat" || !model.type)) as ProviderChatModelConfig[];
      // Workers resolve their pinned model from the lead's catalog instead of spawning discovery.
      if (worker || !allowNetwork) return cached;
      const catalog = await discover(AbortSignal.any([AbortSignal.timeout(12_000), signal]));
      await publish({ persist: { checkedAt: Date.now(), models: catalog.map(model => ({ ...model, api: API, provider: PROVIDER, baseUrl: "acp://local" })) } });
      return catalog;
    },
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const output: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [], timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
      };
      const prompt = pending;
      const active = isAntigravity(model) && !options?.disableContinuation && !options?.signal?.aborted && !!options?.sessionId;
      const scopedPrompt = active && prompt && prompt.session === options!.sessionId && prompt.model === model.id;
      const delivered = scopedPrompt
        ? prompt.parts.filter((part, i) => context.messages.some(m => m.role === "user" && (part.noticeType
          ? Array.isArray(m.content) && m.content.length === 1 && m.content[0]?.type === "text" && m.content[0].text === `${prompt.ticket}/${i}`
          : m.timestamp === part.stamp))) : [];
      const ack = scopedPrompt && prompt.answeredSteer;
      const receipt = completed && context.messages.find(m => m.role === "toolResult" && m.toolName === TURN_TOOL && m.toolCallId === completed!.ticket);
      if (active && completed?.session === options!.sessionId && completed?.model === model.id && receipt?.role === "toolResult" && (receipt.isError || (receipt.details as { checkpoint?: boolean } | undefined)?.checkpoint)) {
        completed = undefined;
        output.stopReason = "error";
        output.errorMessage = receipt.content.filter(part => part.type === "text").map(part => part.text).join("\n") || "Pi rejected the Antigravity turn result.";
      } else if (active && completed?.session === options!.sessionId && completed?.model === model.id && receipt?.role === "toolResult") {
        const { answer: text, usage } = completed;
        completed = undefined;
        if (usage) {
          // totalTokens is what Pi's context meter reads: report Antigravity's live context size.
          output.usage = { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
            totalTokens: usage.context ?? usage.total, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
        }
        output.content.push({ type: "text", text });
      } else if (prompt && delivered.length) {
        if (getCurrentTools(context.messages)?.some(tool => tool.name === TURN_TOOL && tool.description === `Client dispatch ${prompt.ticket}`)) {
          pending = undefined;
          const ticket = prompt.ticket;
          const previous = interrupted?.session === prompt.session && interrupted.model === model.id ? interrupted : undefined;
          interrupted = undefined;
          const images = delivered.flatMap(part => part.images);
          const request: Input = { model: prompt.model, session: prompt.session, text: delivered.map(part => part.text).filter(Boolean).join("\n\n"), images: images.length ? images : undefined };
          const cancellation = new AbortController();
          if (prompt.cancelBeforeDispatch) {
            interrupted = previous ? { ...redirectedPrompt(previous, request), delivered: false } : request;
            cancellation.abort();
          }
          dispatch = { ticket, prompt: request, interrupted: previous, userRequest: delivered.some(part => !part.noticeType), effort: model.reasoning ? options?.reasoning : undefined, cancellation };
          output.content.push({ type: "toolCall", id: ticket, name: TURN_TOOL, arguments: { ticket } });
          output.stopReason = "toolUse";
        } else {
          output.errorMessage = "This Pi tool policy does not allow the Antigravity ACP turn transport.";
          output.stopReason = "error";
        }
      } else if (ack && !prompt.parts.length && context.messages.some(m => m.role === "user" && m.timestamp === ack.stamp) &&
        context.messages.some(m => m.role === "toolResult" && m.toolName === TURN_TOOL && m.toolCallId === ack.ticket && !m.isError && !(m.details as { checkpoint?: boolean } | undefined)?.checkpoint) &&
        getCurrentTools(context.messages)?.some(tool => tool.name === TURN_TOOL && tool.description === `Client dispatch ${prompt.ticket}`)) {
        prompt.answeredSteer = undefined;
        // The parent collects a worker's last nonempty reply as its report.
        if (!worker) output.content.push({ type: "text", text: "This direction was sent to Antigravity during the preceding turn." });
      } else if (options?.signal?.aborted) {
        output.stopReason = "aborted";
      } else {
        output.stopReason = "error";
        output.errorMessage = "Antigravity ACP accepts direct conversation turns and Pi worker work orders only; it is not a Pi inference backend.";
      }
      const reply = output.content[0];
      if (reply?.type === "text") {
        stream.push({ type: "start", partial: output });
        stream.push({ type: "text_start", contentIndex: 0, partial: output });
        stream.push({ type: "text_delta", contentIndex: 0, delta: reply.text, partial: output });
        stream.push({ type: "text_end", contentIndex: 0, content: reply.text, partial: output });
      }
      if (output.stopReason === "error" || output.stopReason === "aborted") stream.push({ type: "error", reason: output.stopReason, error: output });
      else stream.push({ type: "done", reason: output.stopReason === "toolUse" ? "toolUse" : "stop", message: output });
      stream.end();
      return stream;
    },
  });
}

import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, relative, resolve, isAbsolute } from "node:path";
import { Type } from "typebox";
import { createAssistantMessageEventStream, getCurrentTools, type AssistantMessage, type ImageContent, type TextContent } from "@earendil-works/pi-ai";
import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { Container, Markdown } from "@earendil-works/pi-tui";
import { TurnActivity, type AcpActivity } from "./activity.ts";
import { activityView } from "./activity-view.ts";
import { AntigravitySession, AWAIT_TOOL, planTools, safeDisplay, TurnError, type NestedCallRecord, type ToolPlan, type TurnUsage } from "./delegate.ts";
import { completedDispatch, pendingNotices, resumeLink } from "./resume.ts";

type ProviderChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;
const PROVIDER = "agy-acp";
const API = "antigravity-agent-session";
const TURN_TOOL = "antigravity_acp_turn";
const turnParams = Type.Object({ ticket: Type.String() });
const isAntigravity = (model?: { provider: string; id: string }) => model?.provider === PROVIDER;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const ALLOWED_CUSTOM_TRIGGERS = new Set(["async-task-settled", "async-task-recovery", "bg-process-settled", "browser-handoff"]);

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
}
interface SkillRef { name: string; description: string; filePath: string }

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
    lines.push("You are the lead agent of a Pi session. Pi does not send its own transcript or system prompt; this Antigravity conversation is the session, and the Pi mode guidance above applies.");
  }
  lines.push("Antigravity owns each turn. Never route model inference through Pi or bypass a denied action with another tool.");
  if (plan.tools.length) {
    lines.push("- Pi tools come from the MCP server `pi` (mcp_pi_<name>). Use your native file, search and terminal tools for workspace files; Pi's read/write/edit/ls/find/grep are not exported.");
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
  let requeueing: Input[] = [];
  let pending: (Input & { ticket: string; stamp?: number }) | undefined;
  let dispatch: { ticket: string; prompt: Input; effort?: string } | undefined;
  let conversation: { scope: string; config: string; session: AntigravitySession; link: ReturnType<typeof resumeLink>; lastTicket?: string } | undefined;
  let completed: { ticket: string; answer: string; usage?: TurnUsage; model: string; session: string } | undefined;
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
    conversation = undefined;
    try { await current?.session.close(); } finally { current?.link?.close(); }
  }
  function clearTurn() {
    input = pending = dispatch = completed = undefined;
    if (!armed) return;
    armed = false;
    const active = pi.getActiveTools();
    if (active.includes(TURN_TOOL)) pi.setActiveTools(active.filter((name) => name !== TURN_TOOL));
  }

  pi.on("session_start", async () => {
    modeId = modeCard = "";
    contextSections = new Map();
    allowedExtensionInputs = [];
    skills = [];
    requeueing = [];
    clearTurn();
    await closeConversation();
  });
  pi.on("input", (event, ctx) => {
    if (!ctx.model || !isAntigravity(ctx.model)) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const modelId = ctx.model.id;
    if (supportedHost(ctx) && event.source === "extension" && event.streamingBehavior !== "steer") {
      const index = requeueing.findIndex(item => item.session === sessionId && item.model === modelId && item.text === event.text &&
        (item.images?.length ?? 0) === (event.images?.length ?? 0) &&
        (item.images ?? []).every((image, i) => image.data === event.images?.[i]?.data && image.mimeType === event.images?.[i]?.mimeType));
      if (index >= 0) {
        requeueing.splice(index, 1);
        if (!event.streamingBehavior) input = { model: modelId, session: sessionId };
        return;
      }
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
      if (worker) {
        ctx.ui.notify("This Antigravity worker cannot take steering mid-turn. Send the message with task_send mode=follow_up or after it settles.", "warning");
        return { action: "handled" };
      }
      const content: (TextContent | ImageContent)[] = [
        ...(event.text ? [{ type: "text" as const, text: event.text }] : []),
        ...(event.images ?? []),
      ];
      ctx.ui.notify("Antigravity runs one turn at a time; queued your message to run as soon as this turn finishes.", "info");
      requeueing.push({ model: modelId, session: sessionId, text: event.text, images: event.images });
      pi.sendUserMessage(content.length ? content : event.text, { deliverAs: "followUp", expandPromptTemplates: true });
      return { action: "handled" };
    }
    input = { model: modelId, session: sessionId };
  });
  pi.on("before_agent_start", (event, ctx) => {
    const submitted = input;
    clearTurn();
    if (!ctx.model || !isAntigravity(ctx.model) || !supportedHost(ctx)) return;
    const customMsg = event.messageType === "custom" ? (event as { message?: { customType?: unknown } }).message : undefined;
    const allowedCustom = !worker && typeof customMsg?.customType === "string" && ALLOWED_CUSTOM_TRIGGERS.has(customMsg.customType);
    const allowedUser = event.messageType === "user" && submitted?.model === ctx.model.id && submitted.session === ctx.sessionManager.getSessionId();
    if (!allowedUser && !allowedCustom) return;
    skills = piSkills(event.systemPromptOptions?.skills, ctx.cwd);
    pending = { model: ctx.model.id, session: ctx.sessionManager.getSessionId(), text: "", ticket: randomUUID() };
    armed = true;
    const active = pi.getActiveTools();
    if (!active.includes(TURN_TOOL)) pi.setActiveTools([...active, TURN_TOOL]);
  });
  pi.on("message_start", ({ message }) => {
    if (!pending) return;
    const isCustom = message.role === "custom" && ALLOWED_CUSTOM_TRIGGERS.has((message as { customType?: string }).customType ?? "");
    if (message.role !== "user" && !isCustom) return;
    const text = typeof message.content === "string"
      ? message.content
      : message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    const images = Array.isArray(message.content)
      ? message.content.filter((part): part is ImageContent => part.type === "image")
      : [];
    if (pending.stamp === undefined) {
      pending.stamp = message.timestamp;
      pending.text = text;
      pending.images = images.length ? images : undefined;
    } else {
      if (text) pending.text = pending.text ? `${pending.text}\n\n${text}` : text;
      if (images.length) pending.images = [...(pending.images ?? []), ...images];
      pending.stamp = message.timestamp;
    }
  });
  pi.on("turn_end", (event, ctx) => {
    if (!armed || !ctx.model || !isAntigravity(ctx.model) || !supportedHost(ctx)) return;
    if (event.message.role !== "assistant" || pending || dispatch || completed) return;
    const stopped = event.message.stopReason === "stop";
    const transportEnded = event.message.stopReason === "toolUse" && event.toolResults.some(result => result.toolName === TURN_TOOL);
    if (!stopped && !transportEnded) return;
    // Pi prepares the loadout before delivering queued messages. The ticket carries no
    // payload until Pi emits a user message, so withdrawn messages cannot leak into it.
    pending = { model: ctx.model.id, session: ctx.sessionManager.getSessionId(), text: "", ticket: randomUUID() };
  });
  pi.on("agent_end", clearTurn);
  pi.on("model_select", async (event) => {
    if (!isAntigravity(event.model) && isAntigravity(event.previousModel)) {
      requeueing = [];
      clearTurn();
      await closeConversation();
    }
  });
  // Antigravity keeps and compacts its own context; Pi's transcript is never sent to it,
  // and Pi cannot summarize through this provider.
  pi.on("session_before_compact", (event, ctx) => {
    if (!isAntigravity(ctx.model)) return;
    if (event.reason === "manual") ctx.ui.notify("Antigravity manages its own conversation context; Pi compaction is skipped for Antigravity ACP.", "info");
    return { cancel: true };
  });
  pi.on("session_tree", async () => {
    requeueing = [];
    allowedExtensionInputs = [];
    clearTurn();
    await closeConversation();
  });
  pi.on("session_shutdown", async () => {
    input = pending = dispatch = undefined;
    requeueing = [];
    await closeConversation();
  });

  pi.registerTool<typeof turnParams, { checkpoint: boolean; nestedCalls?: NestedCallRecord[]; acpActivity?: AcpActivity[]; acpReply?: boolean }>({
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
      const result = (text: string, isError = false, checkpoint = false, nestedCalls?: NestedCallRecord[], partial?: { reply: boolean }) => ({
        content: [{ type: "text" as const, text }],
        details: { checkpoint, acpActivity: activity.snapshot(!partial), ...(partial?.reply ? { acpReply: true } : {}), ...(nestedCalls?.length ? { nestedCalls } : {}) },
        isError,
        terminate: true,
      });
      const model = ctx.model;
      if (!model || !isAntigravity(model) || !supportedHost(ctx) || !current || current.prompt.model !== model.id || current.prompt.session !== ctx.sessionManager.getSessionId() || ticket !== current.ticket || toolCallId !== ticket) {
        return result("ACP turn did not originate from the selected Antigravity session.", true);
      }
      dispatch = undefined;
      try {
        const active = pi.getActiveTools().filter(name => name !== TURN_TOOL);
        const plan = planTools(ctx, pi.getAllTools(), active);
        const brief = worker ? [argValue("--system-prompt"), argValue("--append-system-prompt")] : [modeCard];
        const piContext = [contextSections.get("profile"), contextSections.get("memory")].filter(Boolean);
        const instructions = [...brief, ...piContext, bridgeGuide(plan, { modeId, skills, active })].filter(Boolean).join("\n\n");
        const serverInstructions = mcpInstructions(plan);
        const scope = JSON.stringify([ctx.sessionManager.getSessionId(), ctx.cwd]);
        const config = hash(JSON.stringify([instructions, plan.tools, serverInstructions]));
        // Changed instructions or tools reopen the same native conversation (session/resume
        // applies the new prompt extension and MCP servers); a new Pi thread or cwd starts fresh.
        if (conversation?.scope !== scope || conversation.config !== config || !conversation.lastTicket || !completedDispatch(ctx.sessionManager, conversation.lastTicket)) {
          await closeConversation();
          signal?.throwIfAborted();
          const link = resumeLink(ctx.sessionManager, scope);
          try { conversation = { scope, config, session: new AntigravitySession(ctx.cwd, plan.tools, instructions, link?.previous, serverInstructions, { worker, active }), link }; }
          catch (error) { link?.close(); throw error; }
          if (!worker && !link?.previous && ctx.sessionManager.getBranch().some(entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason !== "toolUse")) {
            ctx.ui.notify("Starting a new Antigravity conversation: no compatible native session is linked to this Pi branch. Earlier Pi history is not sent.", "info");
          }
        }
        const trimmedPrompt = current.prompt.text.trim().slice(0, 2_000);
        const forwarded = worker ? [] : pendingNotices(ctx.sessionManager.getBranch()).filter(notice => notice !== trimmedPrompt);
        const preface = forwarded.length
          ? `<pi_notices>\nPi notices since your last turn (collect full worker results with task_wait or task_status):\n${forwarded.join("\n---\n")}\n</pi_notices>\n\n`
          : "";
        const text = `${preface}${current.prompt.text}`;
        const prompt: (TextContent | ImageContent)[] = [...(text ? [{ type: "text" as const, text }] : []), ...(current.prompt.images ?? [])];
        onUpdate?.(result("Waiting for Antigravity…"));
        const live = conversation;
        const answer = await live.session.prompt(model.id, current.effort, prompt, ctx, signal,
          (text, reply) => onUpdate?.(result(text, false, false, undefined, { reply })), id => {
            live.link?.bind(id, ticket);
            live.lastTicket = ticket;
          }, activity);
        const nestedCalls = (answer.calls ?? []).map(call => ({ ...call, id: `${ticket}/${call.id}` }));
        if (answer.checkpoint) {
          try { await closeConversation(); }
          catch (error) { return result(`${answer.text}\nACP cleanup: ${error instanceof Error ? error.message : String(error)}`, true, true, nestedCalls); }
          return result(answer.text, answer.isError, true, nestedCalls);
        }
        completed = { ticket, answer: answer.text || "Antigravity completed the turn without a text response.", usage: answer.usage, model: model.id, session: current.prompt.session };
        return { ...result("Antigravity finished its turn.", false, false, nestedCalls), terminate: false };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const nestedCalls = error instanceof TurnError ? error.calls.map(call => ({ ...call, id: `${ticket}/${call.id}` })) : undefined;
        const partial = error instanceof TurnError && error.partialReply ? `${error.partialReply}\n\n[${reason}]` : reason;
        try { await closeConversation(); } catch (cleanup) { return result(`${partial}\nACP cleanup: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`, true, false, nestedCalls); }
        return result(partial, true, false, nestedCalls);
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
        stream.push({ type: "start", partial: output });
        stream.push({ type: "text_start", contentIndex: 0, partial: output });
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: output });
      } else if (active && prompt?.stamp !== undefined && prompt.model === model.id && prompt.session === options!.sessionId && context.messages.some(m => m.role === "user" && m.timestamp === prompt.stamp)) {
        if (getCurrentTools(context.messages)?.some(tool => tool.name === TURN_TOOL && tool.description === `Client dispatch ${prompt.ticket}`)) {
          pending = undefined;
          const ticket = prompt.ticket;
          dispatch = { ticket, prompt, effort: model.reasoning ? options?.reasoning : undefined };
          output.content.push({ type: "toolCall", id: ticket, name: TURN_TOOL, arguments: { ticket } });
          output.stopReason = "toolUse";
        } else {
          output.errorMessage = "This Pi tool policy does not allow the Antigravity ACP turn transport.";
          output.stopReason = "error";
        }
      } else if (options?.signal?.aborted) {
        output.stopReason = "aborted";
      } else {
        output.stopReason = "error";
        output.errorMessage = "Antigravity ACP accepts direct conversation turns and Pi worker work orders only; it is not a Pi inference backend.";
      }
      if (output.stopReason === "error" || output.stopReason === "aborted") stream.push({ type: "error", reason: output.stopReason, error: output });
      else stream.push({ type: "done", reason: output.stopReason === "toolUse" ? "toolUse" : "stop", message: output });
      stream.end();
      return stream;
    },
  });
}

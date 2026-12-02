import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Type } from "typebox";
import { createAssistantMessageEventStream, getCurrentTools, type AssistantMessage, type ImageContent, type TextContent } from "@earendil-works/pi-ai";
import { getAgentDir, getMarkdownTheme, type ExtensionAPI, type ExtensionContext, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";
import { AntigravitySession, antigravityTools, safeDisplay } from "./delegate.ts";

type ProviderChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;
const PROVIDER = "agy-acp";
const API = "antigravity-agent-session";
const TURN_TOOL = "antigravity_acp_turn";
const turnParams = Type.Object({ ticket: Type.String() });
const isAntigravity = (model?: { provider: string; id: string }) => model?.provider === PROVIDER;

const interactiveHost = (ctx: ExtensionContext) => ctx.hasUI && process.env.PI_SUBAGENT !== "1" &&
  (ctx.mode === "tui" || (ctx.mode === "rpc" && process.env.GOOEYPI_MANAGES_ASK_USER === "1"));

interface Input {
  model: string;
  session: string;
  text: string;
  images?: ImageContent[];
}

function localYoloEnabled() {
  const dir = getAgentDir();
  if (!isAbsolute(dir)) return false;
  try { return JSON.parse(readFileSync(join(dir, "antigravity-acp.local.json"), "utf8"))?.permissionMode === "yolo"; }
  catch { return false; }
}

export default function install(pi: ExtensionAPI) {
  const yolo = localYoloEnabled();
  let armed = false;
  let input: Input | undefined;
  let pending: (Input & { ticket: string; stamp?: number }) | undefined;
  let dispatch: { ticket: string; prompt: Input; effort?: string } | undefined;
  let conversation: { key: string; session: AntigravitySession } | undefined;

  let completed: { ticket: string; answer: string; model: string; session: string } | undefined;
  let modeCard = "";
  pi.events.on("pi:antigravity:mode", (payload) => {
    const mode = payload as { instructions?: unknown } | undefined;
    modeCard = typeof mode?.instructions === "string" ? mode.instructions : "";
  });
  async function discover(signal: AbortSignal) {
    const session = new AntigravitySession(process.cwd(), []);
    try {
      return (await session.catalog(signal)).map(({ value, name, reasoning, thinkingLevelMap, image }): ProviderChatModelConfig => ({
        id: value, name: `${name ?? value} (Antigravity ACP)`, reasoning, ...(reasoning ? { thinkingLevelMap } : {}), input: image ? ["text", "image"] : ["text"],
        contextWindow: 256_000, maxTokens: 65_536, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }));
    } finally { await session.close(); }
  }

  async function closeConversation() {
    const current = conversation;
    conversation = undefined;
    await current?.session.close();
  }
  function clearTurn() {
    input = pending = dispatch = completed = undefined;
    if (!armed) return;
    armed = false;
    const active = pi.getActiveTools();
    if (active.includes(TURN_TOOL)) pi.setActiveTools(active.filter((name) => name !== TURN_TOOL));
  }

  pi.on("input", (event, ctx) => {
    if (!ctx.model || !isAntigravity(ctx.model)) return;
    input = undefined;
    if (!interactiveHost(ctx) || event.source !== (ctx.mode === "rpc" ? "rpc" : "interactive")) {
      ctx.ui.notify("Use a top-level Pi terminal or Apex chat for Antigravity ACP. Unattended clients cannot approve external agent actions.", "warning");
      return { action: "handled" };
    }
    if (event.streamingBehavior) {
      ctx.ui.notify("Wait for Antigravity to finish, or press Escape to cancel the current turn before sending another prompt.", "warning");
      return { action: "handled" };
    }
    input = { model: ctx.model.id, session: ctx.sessionManager.getSessionId(), text: event.text, images: event.images };
  });
  pi.on("before_agent_start", (event, ctx) => {
    const submitted = input;
    clearTurn();
    if (!ctx.model || !isAntigravity(ctx.model) || event.messageType !== "user" || submitted?.model !== ctx.model.id || !interactiveHost(ctx)) return;
    pending = { ...submitted, text: event.prompt, images: event.images, ticket: randomUUID() };
    armed = true;
    const active = pi.getActiveTools();
    if (!active.includes(TURN_TOOL)) pi.setActiveTools([...active, TURN_TOOL]);
  });
  pi.on("message_start", ({ message }) => {
    if (pending && pending.stamp === undefined && message.role === "user") pending.stamp = message.timestamp;
  });
  pi.on("agent_end", clearTurn);
  pi.on("model_select", async (event) => {
    if (!isAntigravity(event.model) && isAntigravity(event.previousModel)) {
      clearTurn();
      await closeConversation();
    }
  });
  pi.on("session_tree", closeConversation);
  pi.on("session_shutdown", async () => {
    input = pending = dispatch = undefined;
    await closeConversation();
  });

  pi.registerTool<typeof turnParams, { checkpoint: boolean }>({
    name: TURN_TOOL,
    label: "Antigravity ACP",
    description: "Internal transport for one user turn in the selected Antigravity ACP session.",
    parameters: turnParams,
    exposure: "model-only",
    defaultActive: false,
    executionMode: "sequential",
    reachesTools: () => "all",
    prepareLoadout: () => pending ? { descriptions: { [TURN_TOOL]: `Client dispatch ${pending.ticket}` } } : { hiddenDeclarations: [TURN_TOOL] },
    renderCall(_args, theme) { return new Text(theme.fg("toolTitle", "Antigravity ACP"), 0, 0); },
    renderResult(result) {
      const text = result.content.find(part => part.type === "text")?.text ?? "";
      return new Markdown(safeDisplay(text), 0, 0, getMarkdownTheme());
    },
    async execute(toolCallId, { ticket }, signal, onUpdate, ctx) {
      const current = dispatch;
      const result = (text: string, isError = false, checkpoint = false) => ({ content: [{ type: "text" as const, text }], details: { checkpoint }, isError, terminate: true });
      const model = ctx.model;
      if (!model || !isAntigravity(model) || !interactiveHost(ctx) || !current || current.prompt.model !== model.id || current.prompt.session !== ctx.sessionManager.getSessionId() || ticket !== current.ticket || toolCallId !== ticket) {
        return result("ACP turn did not originate from the selected Antigravity session.", true);
      }
      dispatch = undefined;
      try {
        const tools = antigravityTools(ctx);
        const instructions = [modeCard, "Use the connected Pi MCP tools for Pi operations and follow this workspace's Pi mode guidance. Antigravity owns the turn. Never route model inference through the host or bypass a denied action using another tool."].filter(Boolean).join("\n\n");
        const key = JSON.stringify([ctx.sessionManager.getSessionId(), ctx.cwd, instructions, tools]);
        if (conversation?.key !== key) {
          if (conversation) ctx.ui.notify("Pi's instructions or available tools changed. Starting a fresh Antigravity conversation without replaying chat history.", "info");
          await closeConversation();
          signal?.throwIfAborted();
          conversation = { key, session: new AntigravitySession(ctx.cwd, tools, instructions, yolo) };
        }
        const prompt: (TextContent | ImageContent)[] = [...(current.prompt.text ? [{ type: "text" as const, text: current.prompt.text }] : []), ...(current.prompt.images ?? [])];
        onUpdate?.(result("Waiting for Antigravity…"));
        const answer = await conversation.session.prompt(model.id, current.effort, prompt, ctx, signal, (text) => onUpdate?.(result(text)));
        if (answer.checkpoint) {
          await closeConversation();
          return result(answer.text, answer.isError, true);
        }
        completed = { ticket, answer: answer.text || "Antigravity completed the turn without a text response.", model: model.id, session: current.prompt.session };
        return { ...result("Antigravity finished its turn."), terminate: false };
      } catch (error) {
        const failure = await closeConversation().then(() => error, (closeError: unknown) => closeError);
        return result(failure instanceof Error ? failure.message : String(failure), true);
      }
    },
  });

  // Pi's picker needs a catalog entry. This local adapter only schedules one client
  // operation. It never calls a model or forwards Pi's transcript or tool loop.
  pi.registerProvider(PROVIDER, {
    name: "Antigravity ACP",
    api: API,
    baseUrl: "acp://local",
    apiKey: "local-acp-dispatch-only",
    models: [],
    async refreshModels({ allowNetwork, signal, stored, publish }) {
      if (process.env.PI_SUBAGENT === "1") return [];
      if (!allowNetwork) return (stored?.models ?? []).filter(model => model.api === API && model.provider === PROVIDER && (model.type === "chat" || !model.type)) as ProviderChatModelConfig[];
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
      if (active && completed?.session === options!.sessionId && completed?.model === model.id && context.messages.some(m => m.role === "toolResult" && m.toolCallId === completed!.ticket)) {
        const text = completed.answer;
        completed = undefined;
        output.content.push({ type: "text", text });
        stream.push({ type: "start", partial: output });
        stream.push({ type: "text_start", contentIndex: 0, partial: output });
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: output });
      } else if (active && prompt?.model === model.id && prompt.session === options!.sessionId && context.messages.some(m => m.role === "user" && m.timestamp === prompt.stamp)) {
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
        output.errorMessage = "Antigravity ACP accepts direct conversation turns only; it is not a Pi inference backend.";
      }
      if (output.stopReason === "error" || output.stopReason === "aborted") stream.push({ type: "error", reason: output.stopReason, error: output });
      else stream.push({ type: "done", reason: output.stopReason === "toolUse" ? "toolUse" : "stop", message: output });
      stream.end();
      return stream;
    },
  });
}

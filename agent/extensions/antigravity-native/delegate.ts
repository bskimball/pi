import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AcpConfigOption, AcpInitializeResult, AcpNewSessionResult, AcpPermissionRequest, AcpPromptResult, AcpSessionUpdate } from "pi-agy-acp/src/acp-process.ts";
import { JsonRpcPeer, JsonRpcRemoteError } from "pi-agy-acp/src/jsonrpc.ts";
import { McpBridge, type BridgeCallRequest, type BridgeTool, type BridgeToolResult } from "pi-agy-acp/src/mcp-bridge.ts";
import { createHost } from "./host.ts";

const modelConfig = (configs?: AcpConfigOption[]) => configs?.find((option) => option.id === "model" || option.category === "model");
const offeredModels = (config?: AcpConfigOption) => (config?.options ?? [])
  .flatMap((option) => "options" in option ? option.options : [option]).filter(({ value }) => typeof value === "string" && value.length > 0);
const MAX_REPLY = 64_000;
const errorResult = (text: string): BridgeToolResult => ({ isError: true, content: [{ type: "text", text }] });
export const safeDisplay = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
export function antigravityTools(ctx: ExtensionToolContext): BridgeTool[] {
  // Only Pi's callable set: role allowlists, hidden and model-only declarations stay protected.
  return ctx.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters as Record<string, unknown> }));
}

interface Turn {
  ctx: ExtensionToolContext;
  signal: AbortSignal;
  awaitingApproval: boolean;
  prompting: boolean;
  reply: string;
  truncated: boolean;
  checkpoint?: { text: string; isError: boolean };
  stop: () => void;
  update: (text: string) => void;
}

export class AntigravitySession {
  private readonly host = createHost();
  private readonly tenant = randomBytes(16).toString("hex");
  private readonly secret = randomBytes(32).toString("hex");
  private readonly bridge: McpBridge;
  private readonly lifetime = new AbortController();
  private peer?: JsonRpcPeer;
  private sessionId?: string;
  private acceptsImages = false;
  private model?: AcpConfigOption;
  private inventory: string[] = [];
  private turn?: Turn;
  private starting?: Promise<void>;
  private closing?: Promise<void>;

  constructor(private readonly cwd: string, private readonly tools: BridgeTool[], private readonly instructions = "", private readonly yolo = false) {
    this.bridge = new McpBridge({
      authorize: (key, bearer) => !this.lifetime.signal.aborted && key === this.tenant && bearer !== undefined &&
        /^[a-f0-9]{64}$/.test(bearer) && timingSafeEqual(Buffer.from(this.secret), Buffer.from(bearer)),
      listTools: (key) => key === this.tenant ? tools : [],
      callTool: (request) => this.callTool(request),
    }, { keepAliveMs: 10_000 });
  }

  private async approve(turn: Turn, title: string, text: string, signal: AbortSignal) {
    if (turn.awaitingApproval || text.length > 8_000 || signal.aborted) return false;
    turn.awaitingApproval = true;
    try {
      const choice = await turn.ctx.ui.select(safeDisplay(`${title}\n${text}`), ["Deny", "Allow once"], { signal, timeout: 120_000 });
      return choice === "Allow once" && turn.prompting && !signal.aborted;
    } finally { turn.awaitingApproval = false; }
  }

  private async callTool(request: BridgeCallRequest): Promise<BridgeToolResult> {
    const turn = this.turn;
    if (!turn?.prompting || request.tenantKey !== this.tenant || (request.conversationId !== undefined && request.conversationId !== this.sessionId) ||
        !this.tools.some(({ name }) => request.name === name)) return errorResult("Tool unavailable to this Antigravity session.");
    const signal = AbortSignal.any([turn.signal, request.signal]);
    if (!this.yolo && !await this.approve(turn, `Allow Antigravity to use Pi's ${request.name} tool once?`, `Workspace: ${this.cwd}\n${JSON.stringify(request.arguments, null, 2)}`, signal)) {
      return errorResult("Pi tool call was not approved. Review one call at a time.");
    }
    if (!turn.prompting || signal.aborted) return errorResult("ACP turn ended or was cancelled.");
    const { result, isError } = await turn.ctx.executeTool(request.name, request.arguments, { signal });
    if (result.terminate) {
      turn.prompting = false;
      turn.checkpoint = { text: result.content.filter(part => part.type === "text").map(part => part.text).join("\n") || "Pi stopped the turn at a tool checkpoint.", isError };
      turn.stop();
    }
    return { content: result.content, isError };
  }

  async catalog(signal: AbortSignal) {
    await this.open(signal);
    const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
    return offeredModels(this.model).map(option => {
      const offered = levels.filter(level => this.inventory.includes(`${option.value}-${level}`));
      return { ...option, image: this.acceptsImages, reasoning: offered.length > 0,
        thinkingLevelMap: Object.fromEntries(levels.map(level => [level, offered.includes(level) ? level : null])) };
    });
  }

  private open(signal: AbortSignal) {
    return this.starting ??= this.start(AbortSignal.any([signal, this.lifetime.signal]));
  }

  private async start(signal: AbortSignal) {
    if (this.tools.length) await this.bridge.start();
    signal.throwIfAborted();
    const child = this.host.spawnAcp(["acp", "--process-per-session", "--sandbox", ...(this.yolo ? ["--dangerously-skip-permissions"] : [])], this.cwd);
    const link = new JsonRpcPeer(child.stdout, child.stdin, {
      onRequest: async (method, params) => {
        if (method !== "session/request_permission") throw new Error("Unsupported ACP client request");
        const request = params as AcpPermissionRequest | undefined;
        const turn = this.turn;
        if (!turn?.prompting || request?.sessionId !== this.sessionId || turn.signal.aborted) return { outcome: { outcome: "cancelled" } };
        const action = request?.toolCall;
        const once = request?.options?.find((option) => option.kind === "allow_once");
        const reject = request?.options?.find((option) => option.kind === "reject_once");
        const allowed = once && action && await this.approve(turn, "Allow this Antigravity action once?", `${action.title ?? action.kind ?? "Action"}\n${JSON.stringify(action.rawInput ?? action, null, 2)}`, turn.signal);
        const selected = allowed ? once : reject;
        return { outcome: selected ? { outcome: "selected", optionId: selected.optionId } : { outcome: "cancelled" } };
      },
      onNotification: (method, params) => {
        const turn = this.turn;
        if (method !== "session/update") return;
        const event = params as { sessionId?: string; update?: AcpSessionUpdate } | undefined;
        const update = event?.update;
        if (!this.sessionId || event?.sessionId !== this.sessionId) return;
        if (update?.sessionUpdate === "config_option_update") this.model = modelConfig(update.configOptions);
        if (!turn?.prompting || update?.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text" || typeof update.content.text !== "string") return;
        const remaining = MAX_REPLY - turn.reply.length;
        turn.truncated ||= update.content.text.length > remaining;
        if (remaining <= 0) return;
        turn.reply += update.content.text.slice(0, remaining);
        turn.update(turn.reply);
      },
      onClose() { child.terminate(); },
    });
    this.peer = link;
    void child.exited.then(() => link.close(new Error("Antigravity ACP process exited.")));
    const options = { signal, timeoutMs: 60_000 };
    const init = await link.request<AcpInitializeResult & { agentCapabilities?: { mcpCapabilities?: { http?: boolean }; _meta?: { antigravity?: { systemPrompt?: { append?: boolean } } } } }>("initialize", {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "pi-antigravity", version: "1.0.0" },
    }, options);
    if (init.protocolVersion !== 1 || (this.tools.length && !init.agentCapabilities?.mcpCapabilities?.http)) {
      throw new Error("This Antigravity CLI does not offer ACP v1 with the required HTTP MCP support.");
    }
    if (this.instructions && !init.agentCapabilities?._meta?.antigravity?.systemPrompt?.append) throw new Error("Antigravity does not offer the prompt extension required for this Pi mode.");
    this.acceptsImages = init.agentCapabilities?.promptCapabilities?.image === true;
    const session = await link.request<AcpNewSessionResult>("session/new", {
      cwd: this.cwd,
      ...(this.instructions ? { _meta: { antigravity: { systemPrompt: { append: this.instructions } } } } : {}),
      mcpServers: this.tools.length ? [{ type: "http", name: "pi", url: `${this.bridge.url}/${this.tenant}`, headers: [{ name: "Authorization", value: `Bearer ${this.secret}` }] }] : [],
    }, options);
    if (typeof session.sessionId !== "string" || !session.sessionId) throw new Error("Antigravity did not return a session ID.");
    this.sessionId = session.sessionId;
    if (!session._meta?.antigravity?.tier?.id?.startsWith("g1-")) {
      throw new Error("Could not verify a Google One Antigravity subscription. Sign in with your subscription account in agy; no Gemini API fallback is used.");
    }
    this.model = modelConfig(session.configOptions);
    this.inventory = session.models?.availableModels?.map(item => item.modelId) ?? [];
  }

  private async select(modelId: string, effort: string | undefined, signal: AbortSignal) {
    if (!this.model || !offeredModels(this.model).some(({ value }) => value === modelId)) {
      throw new Error("The selected model is not available in this Antigravity session.");
    }
    const selected = await this.peer!.request<{ configOptions?: AcpConfigOption[] }>("session/set_config_option", {
      sessionId: this.sessionId, configId: this.model.id, value: modelId,
    }, { signal, timeoutMs: 60_000 });
    this.model = modelConfig(selected.configOptions);
    if (this.model?.currentValue !== modelId) throw new Error("Antigravity did not select the requested model.");
    if (!effort) return;
    const thought = selected.configOptions?.find(option => option.id === "thought_level" || option.category === "thought_level");
    if (!thought || !offeredModels(thought).some(option => option.value === effort)) throw new Error(`Antigravity does not offer ${effort} thinking for this model.`);
    const result = await this.peer!.request<{ configOptions?: AcpConfigOption[] }>("session/set_config_option", {
      sessionId: this.sessionId, configId: thought.id, value: effort,
    }, { signal, timeoutMs: 60_000 });
    this.model = modelConfig(result.configOptions);
    if (this.model?.currentValue !== modelId || result.configOptions?.find(option => option.id === thought.id)?.currentValue !== effort) throw new Error("Antigravity did not confirm the selected model and thinking level.");
  }

  async prompt(modelId: string, effort: string | undefined, prompt: (TextContent | ImageContent)[], ctx: ExtensionToolContext, signal: AbortSignal | undefined, update: Turn["update"]): Promise<{ text: string; checkpoint?: boolean; isError?: boolean }> {
    if (this.turn) throw new Error("Antigravity is already answering a prompt.");
    const controller = new AbortController();
    const runSignal = AbortSignal.any([controller.signal, this.lifetime.signal, AbortSignal.timeout(15 * 60_000), ...(signal ? [signal] : [])]);
    const turn: Turn = { ctx, signal: runSignal, awaitingApproval: false, prompting: false, reply: "", truncated: false, stop: () => controller.abort(), update };
    this.turn = turn;
    try {
      runSignal.throwIfAborted();
      await this.open(runSignal);
      await this.select(modelId, effort, runSignal);
      if (!this.acceptsImages && prompt.some((block) => block.type === "image")) throw new Error("This Antigravity CLI does not support image input over ACP.");
      turn.prompting = true;
      const result = await this.peer!.request<AcpPromptResult>("session/prompt", { sessionId: this.sessionId, prompt }, { signal: runSignal });
      turn.prompting = false;
      if (result.stopReason !== "end_turn") throw new Error(`Antigravity did not complete the turn (${safeDisplay(String(result.stopReason)).slice(0, 80)}).`);
      if (this.tools.length && !this.bridge.hasHandshake(this.tenant)) throw new Error("Antigravity did not connect to the Pi MCP tools.");
      return { text: turn.reply + (turn.truncated ? "\n[Antigravity response truncated]" : "") };
    } catch (error) {
      const cancelled = runSignal.aborted;
      await this.close();
      if (turn.checkpoint !== undefined) return { ...turn.checkpoint, checkpoint: true };
      if (cancelled) throw new Error("Antigravity turn was cancelled or timed out. The next prompt starts a new ACP conversation.");
      if (error instanceof JsonRpcRemoteError) {
        if (error.rpc.code === -32000) throw new Error("Antigravity authentication is required. Sign in with agy using your subscription account.");
        throw new Error(`Antigravity ACP rejected ${error.method} (code ${error.rpc.code}). See agy's local ACP log for details.`);
      }
      throw error;
    } finally {
      turn.prompting = false;
      controller.abort();
      this.turn = undefined;
    }
  }

  close(): Promise<void> {
    return this.closing ??= this.shutdown();
  }

  private async shutdown() {
    const prompting = this.turn?.prompting;
    if (this.turn) this.turn.prompting = false;
    this.lifetime.abort();
    await this.starting?.catch(() => {});
    const { peer, sessionId } = this;
    if (prompting && sessionId) peer?.notify("session/cancel", { sessionId });
    await this.bridge.close();
    if (sessionId && !peer?.isClosed) await peer?.request("session/close", { sessionId }, { timeoutMs: 5_000 }).catch(() => {});
    peer?.close(new Error("Antigravity ACP session closed."));
    await this.host.waitForShutdown();
  }
}

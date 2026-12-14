import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createHost } from "./host.ts";
import {
  JsonRpcPeer, JsonRpcRemoteError,
  type AcpConfigOption, type AcpInitializeResult, type AcpNewSessionResult, type AcpPermissionRequest, type AcpPromptResult, type AcpSessionUpdate, type AcpUsage,
} from "./jsonrpc.ts";
import { McpBridge, type BridgeCallRequest, type BridgeContent, type BridgeTool, type BridgeToolResult } from "./mcp-bridge.ts";
import { TurnActivity } from "./activity.ts";

const modelConfig = (configs?: AcpConfigOption[]) => configs?.find((option) => option.id === "model" || option.category === "model");
const offeredModels = (config?: AcpConfigOption) => (config?.options ?? [])
  .flatMap((option) => "options" in option ? option.options : [option]).filter(({ value }) => typeof value === "string" && value.length > 0);
const MAX_REPLY = 64_000;
const MAX_NESTED_RECORDS = 64;
const MAX_NESTED_TEXT = 4_000;
const MAX_NESTED_ARGS_BYTES = 2_048;
const MAX_NESTED_DETAILS_BYTES = 4_096;
/** agy fails an MCP call after 180s (the ACP mcpServers entry cannot raise it), so hand long calls off before that. */
export const RELAY_AFTER_MS = 150_000;
/** Abort only if Antigravity goes completely silent with no Pi tools running (matches other Pi providers' per-step timeouts). */
export const IDLE_LIMIT_MS = 15 * 60_000;
/** How long a cancelled prompt may take to answer `cancelled` before Pi stops the ACP process instead. */
export const CANCEL_GRACE_MS = 5_000;
/** agy 1.5.0+ treats a session/prompt sent during an open prompt as steering: the open prompt ends and the turn continues. */
const PROMPT_STEER_VERSION = [1, 5, 0] as const;
const atLeast = (version: unknown, min: readonly number[]) => {
  const parts = typeof version === "string" ? version.match(/^(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number) : undefined;
  if (!parts) return false;
  for (let i = 0; i < min.length; i++) if (parts[i] !== min[i]) return parts[i]! > min[i]!;
  return true;
};
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}
const errorResult = (text: string): BridgeToolResult => ({ isError: true, content: [{ type: "text", text }] });
const UNSAFE_DISPLAY = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
export const safeDisplay = (text: string) => text.replace(UNSAFE_DISPLAY, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

// ---------------------------------------------------------------------------
// Tool plan: which Pi tools Antigravity sees, and in what shape.
//
// agy declares MCP tools natively ("eager") smallest-first until an aggregate
// budget (~55 KB of schema JSON, measured with agy 1.5.22) is spent; the rest
// become lazy (name only; schema read from disk; invoked via call_mcp_tool).
// Per-tool `eager` and `timeoutSeconds` are ignored on ACP-provided servers, so
// the core Pi tools must be small and the exported set must stay under budget.
// ---------------------------------------------------------------------------

/** Pi tools whose job agy's native file, search, and terminal tools already do. */
const NATIVE_DUPLICATES = new Set(["read", "write", "edit", "ls", "find", "grep", "bash", "powershell"]);
/** Pi plumbing that has no meaning inside an Antigravity turn. */
const NEVER_EXPORT = new Set(["antigravity_acp_turn", "tool_search"]);
export const AWAIT_TOOL = "pi_await_result";
const MAX_TOOL_BYTES = 900;
const EAGER_BUDGET_BYTES = 40_000;
const PRIORITY = /^(task|todo_|memory_|desktop_ui_|codemode$|ask_user$|shipping$|worktree$)/;

export interface ToolMeta { name: string; exposure?: string; promptGuidelines?: readonly string[] }
export interface ToolPlan {
  /** Compact MCP descriptors exported to Antigravity. */
  tools: BridgeTool[];
  /** Full descriptions of tools that had to be compacted. */
  full: { name: string; description: string }[];
  /** Callable Pi tools not exported directly; reachable through codemode. */
  viaCodemode: string[];
  /** promptGuidelines of the exported tools. */
  guidelines: string[];
}

const schemaBytes = (tool: BridgeTool) => Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema }), "utf8");

function shorten(text: string, max: number) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const sentences = clean.match(/[^.!?]+[.!?]+(\s|$)/g) ?? [];
  let out = "";
  for (const sentence of sentences) {
    if ((out + sentence).trim().length > max) break;
    out += sentence;
  }
  return out.trim() || `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function compactSchema(node: unknown, maxDescription: number): unknown {
  if (Array.isArray(node)) return node.map(item => compactSchema(item, maxDescription));
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "description" && typeof value === "string") {
      if (maxDescription > 0) out[key] = shorten(value, maxDescription);
    } else if (key !== "examples" && key !== "$schema" && key !== "$id") {
      out[key] = compactSchema(value, maxDescription);
    }
  }
  return out;
}

/** Shrink one descriptor under the eager size target, preserving names, types, required, and enums. */
export function compactTool(tool: BridgeTool, limit = MAX_TOOL_BYTES): BridgeTool {
  if (schemaBytes(tool) <= limit) return tool;
  let last = tool;
  for (const [description, parameter] of [[400, 120], [280, 80], [200, 40], [160, 0], [100, 0]] as const) {
    last = { name: tool.name, description: shorten(tool.description, description), inputSchema: compactSchema(tool.inputSchema, parameter) as Record<string, unknown> };
    if (schemaBytes(last) <= limit) return last;
  }
  return last;
}

const AWAIT: BridgeTool = {
  name: AWAIT_TOOL,
  description: "Keep waiting (up to 2.5 min) for a Pi tool call that answered with a still-running call_id. Returns its result, or another still-running notice.",
  inputSchema: { type: "object", properties: { call_id: { type: "string" } }, required: ["call_id"] },
};

export function planTools(ctx: ExtensionToolContext, meta: readonly ToolMeta[], active: readonly string[]): ToolPlan {
  const info = new Map(meta.map(item => [item.name, item]));
  const activeNames = new Set(active);
  // Only Pi's callable set: role allowlists, hidden and model-only declarations stay protected.
  const callable = ctx.tools.filter(tool => !NEVER_EXPORT.has(tool.name) && !NATIVE_DUPLICATES.has(tool.name) && tool.name !== AWAIT_TOOL);
  const direct = callable.filter(tool => activeNames.has(tool.name) && (info.get(tool.name)?.exposure ?? "direct") === "direct");
  const hasCodemode = direct.some(tool => tool.name === "codemode");
  const compacted = direct.map(tool => {
    const raw: BridgeTool = { name: tool.name, description: tool.description, inputSchema: tool.parameters as Record<string, unknown> };
    const small = compactTool(raw);
    return { raw, small, bytes: schemaBytes(small), changed: small !== raw };
  });
  // Without codemode a dropped tool is unreachable, so shorten it further instead.
  let total = compacted.reduce((sum, item) => sum + item.bytes, schemaBytes(AWAIT));
  const dropped = new Set<string>();
  if (total > EAGER_BUDGET_BYTES) {
    for (const item of compacted.filter(item => !PRIORITY.test(item.raw.name)).sort((a, b) => b.bytes - a.bytes)) {
      if (total <= EAGER_BUDGET_BYTES) break;
      if (hasCodemode) {
        dropped.add(item.raw.name);
        total -= item.bytes;
      } else {
        const small = { ...item.small, description: shorten(item.small.description, 120), inputSchema: compactSchema(item.small.inputSchema, 0) as Record<string, unknown> };
        const bytes = schemaBytes(small);
        if (bytes >= item.bytes) continue;
        total -= item.bytes - bytes;
        Object.assign(item, { small, bytes, changed: true });
      }
    }
  }
  const kept = compacted.filter(item => !dropped.has(item.raw.name));
  const exported = new Set(kept.map(item => item.raw.name));
  const guidelines = [...new Set(kept.flatMap(item => (info.get(item.raw.name)?.promptGuidelines ?? []).map(line => line.trim()).filter(Boolean)))];
  const tools = kept.map(({ small }) => small.name === "todo_write"
    ? { ...small, _meta: { ...small._meta, "antigravity/alwaysLoad": true } }
    : small);
  return {
    tools: tools.length ? [...tools, AWAIT] : [],
    full: kept.filter(item => item.changed).map(item => ({ name: item.raw.name, description: item.raw.description })),
    viaCodemode: hasCodemode ? callable.filter(tool => !exported.has(tool.name)).map(tool => tool.name) : [],
    guidelines,
  };
}

function bridgeContent(content: readonly unknown[]): BridgeContent[] {
  return content.flatMap((part): BridgeContent[] => {
    const item = part as { type?: string; text?: string; data?: string; mimeType?: string };
    if (item.type === "text" && typeof item.text === "string") return [{ type: "text", text: item.text }];
    if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") return [{ type: "image", data: item.data, mimeType: item.mimeType }];
    return [];
  });
}

function boundText(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, Math.max(1, limit - 1))}…`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function compactWorkerMeta(value: unknown): Record<string, unknown> | undefined {
  const worker = asRecord(value);
  if (!worker) return undefined;
  const { id, instanceId, lifecycle, generation, sessionFile, model, thinking, killReason, waiting_ui_requests } = worker;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(instanceId !== undefined ? { instanceId } : {}),
    ...(lifecycle !== undefined ? { lifecycle } : {}),
    ...(generation !== undefined ? { generation } : {}),
    ...(sessionFile !== undefined ? { sessionFile } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(killReason !== undefined ? { killReason } : {}),
    ...(Array.isArray(waiting_ui_requests) ? { waiting_ui_requests: waiting_ui_requests.slice(0, 1) } : {}),
  };
}

export function compactNestedArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  try {
    const serialized = JSON.stringify(args);
    if (Buffer.byteLength(serialized, "utf8") <= MAX_NESTED_ARGS_BYTES) return JSON.parse(serialized) as Record<string, unknown>;
    if ((name === "task" || name.startsWith("task_")) && typeof args.prompt === "string") {
      const trimmed = { ...args, prompt: boundText(args.prompt, 1_024) };
      const trimmedJson = JSON.stringify(trimmed);
      if (Buffer.byteLength(trimmedJson, "utf8") <= MAX_NESTED_ARGS_BYTES) return JSON.parse(trimmedJson) as Record<string, unknown>;
    }
    let low = 1, high = MAX_NESTED_ARGS_BYTES;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const size = Buffer.byteLength(JSON.stringify({ summary: boundText(serialized, mid) }), "utf8");
      if (size <= MAX_NESTED_ARGS_BYTES) low = mid;
      else high = mid - 1;
    }
    return { summary: boundText(serialized, low) };
  } catch {
    return {};
  }
}

export function compactNestedDetails(name: string, details: unknown): Record<string, unknown> | undefined {
  const record = asRecord(details);
  if (!record) return undefined;
  try {
    const withinLimit = (candidate: Record<string, unknown>) => {
      const json = JSON.stringify(candidate);
      return Buffer.byteLength(json, "utf8") <= MAX_NESTED_DETAILS_BYTES ? JSON.parse(json) as Record<string, unknown> : undefined;
    };
    const full = withinLimit(record);
    if (full) return full;
    if (name !== "task" && !name.startsWith("task_")) return undefined;

    const worker = compactWorkerMeta(record.worker);
    if (worker) return withinLimit({ worker });
    const list = asRecord(record.list);
    if (name === "task_list" && list && Array.isArray(list.workers)) {
      const workers: Record<string, unknown>[] = [];
      const candidate = { list: { includeSettled: list.includeSettled, total: list.total, workers } };
      let result = withinLimit(candidate);
      if (!result) return undefined;
      for (const value of list.workers) {
        const item = compactWorkerMeta(value);
        if (!item) continue;
        workers.push(item);
        const next = withinLimit(candidate);
        if (!next) break;
        result = next;
      }
      return result;
    }
    const { agent, model, thinking, status, id, generation } = record;
    const minimal = { agent, model, thinking, status, id, generation };
    return Object.values(minimal).some(value => value !== undefined) ? withinLimit(minimal) : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------

export interface NestedCallRecord {
  id: string;
  name: string;
  args: Record<string, unknown>;
  text: string;
  details?: Record<string, unknown>;
  isError: boolean;
  durationMs: number;
}

interface Turn {
  ctx: ExtensionToolContext;
  signal: AbortSignal;
  awaitingApproval: boolean;
  prompting: boolean;
  /** The session/prompt that currently carries the turn; a steer replaces it. */
  request?: Promise<AcpPromptResult>;
  /** Steering accepted before the first session/prompt was sent; it joins that prompt. */
  early: (TextContent | ImageContent)[];
  steers: number;
  reply: string;
  truncated: boolean;
  thinking?: boolean;
  activity: TurnActivity;
  contextUsed?: number;
  metrics: TurnMetrics;
  promptStartedAt?: number;
  onContextWindow?: (size: number) => void;
  checkpoint?: { text: string; isError: boolean };
  violation?: string;
  timedOut?: boolean;
  activePiCalls: number;
  piToolMs: number;
  calls: NestedCallRecord[];
  callSeq: number;
  touch: () => void;
  stop: () => void;
  update: (text: string, isReply: boolean) => void;
}

export interface TurnMetrics {
  elapsedMs: number;
  openMs: number;
  selectMs?: number;
  promptMs?: number;
  firstAgentChunkMs?: number;
  nativeCalls: number;
  piCalls: number;
  piToolMs: number;
  usageUpdates: number;
  contextStart?: number;
  contextEnd?: number;
  contextWindow?: number;
  authRetries?: number;
  priorAuthMs?: number;
  steers?: number;
}

export class TurnError extends Error {
  readonly calls: NestedCallRecord[];
  readonly partialReply: string;
  readonly cancelled: boolean;
  readonly authRetryable: boolean;
  /** The ACP process and native conversation survived the failure and can take the next prompt. */
  readonly intact: boolean;
  readonly metrics?: TurnMetrics;
  constructor(message: string, options: { calls: NestedCallRecord[]; partialReply: string; cancelled: boolean; authRetryable?: boolean; intact?: boolean; metrics?: TurnMetrics }) {
    super(message);
    this.name = "TurnError";
    this.calls = options.calls;
    this.partialReply = options.partialReply;
    this.cancelled = options.cancelled;
    this.authRetryable = options.authRetryable === true;
    this.intact = options.intact === true;
    this.metrics = options.metrics;
  }
}

interface Relay { name: string; done: Promise<BridgeToolResult>; settled?: BridgeToolResult }

export interface TurnUsage { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; context?: number; contextSize?: number }
export interface TurnAnswer { text: string; usage?: TurnUsage; checkpoint?: boolean; isError?: boolean; intact?: boolean; calls?: NestedCallRecord[]; metrics?: TurnMetrics }
/** A Pi worker's role, as granted by its Pi tool allowlist. */
export interface WorkerRole { worker: boolean; active: readonly string[] }

const EDIT_KINDS = new Set(["edit", "delete", "move"]);
/** The Antigravity action kind a Pi role does not permit, if any. */
export function deniedKind(role: WorkerRole | undefined, kind: unknown): string | undefined {
  if (!role?.worker || typeof kind !== "string") return undefined;
  const canEdit = role.active.includes("edit") || role.active.includes("write");
  const canExecute = role.active.includes("bash") || role.active.includes("powershell");
  if (EDIT_KINDS.has(kind) && !canEdit) return "file changes";
  if (kind === "execute" && !canExecute) return "terminal commands";
  return undefined;
}

const allowedTiers = () => (process.env.PI_AGY_ALLOWED_TIER_PREFIXES ?? "g1-").split(",").map(prefix => prefix.trim()).filter(Boolean);

function within<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const done = (value: T | undefined) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); resolve(value); };
    const onAbort = () => done(undefined);
    const timer = setTimeout(() => done(undefined), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(done, () => done(undefined));
  });
}

export class AntigravitySession {
  private readonly host = createHost();
  private readonly tenant = randomBytes(16).toString("hex");
  private readonly secret = randomBytes(32).toString("hex");
  private readonly bridge: McpBridge;
  private readonly lifetime = new AbortController();
  private readonly toolNames: Set<string>;
  private readonly relays = new Map<string, Relay>();
  private readonly inFlightPiCalls = new Set<Promise<BridgeToolResult>>();
  private relaySeq = 0;
  private peer?: JsonRpcPeer;
  private sessionId?: string;
  private acceptsImages = false;
  private promptSteer = false;
  private model?: AcpConfigOption;
  private inventory: string[] = [];
  private turn?: Turn;
  private starting?: Promise<void>;
  private closing?: Promise<void>;
  contextSize?: number;
  private lastContextUsed?: number;
  private readonly cwd: string;
  private readonly tools: BridgeTool[];
  private readonly instructions: string;
  private readonly resumeId?: string;
  private readonly role?: WorkerRole;

  get isClosing() { return this.closing !== undefined; }

  constructor(
    cwd: string,
    tools: BridgeTool[],
    instructions = "",
    resumeId?: string,
    mcpInstructions?: string,
    role?: WorkerRole,
  ) {
    this.cwd = cwd;
    this.tools = tools;
    this.instructions = instructions;
    this.resumeId = resumeId;
    this.role = role;
    this.toolNames = new Set(tools.map(tool => tool.name));
    this.bridge = new McpBridge({
      authorize: (key, bearer) => !this.lifetime.signal.aborted && key === this.tenant && bearer !== undefined &&
        /^[a-f0-9]{64}$/.test(bearer) && timingSafeEqual(Buffer.from(this.secret), Buffer.from(bearer)),
      listTools: (key) => key === this.tenant ? tools : [],
      callTool: (request) => this.callTool(request),
      instructions: mcpInstructions,
    }, { keepAliveMs: 10_000 });
  }

  private async approve(turn: Turn, title: string, text: string, signal: AbortSignal, kind?: string) {
    // A headless worker has nobody to ask: allow only what its Pi role permits.
    if (this.role?.worker) return turn.prompting && !signal.aborted && !deniedKind(this.role, kind);
    if (turn.awaitingApproval || text.length > 8_000 || signal.aborted) return false;
    turn.awaitingApproval = true;
    try {
      const choice = await turn.ctx.ui.select(safeDisplay(`${title}\n${text}`), ["Deny", "Allow once"], { signal, timeout: 120_000 });
      return choice === "Allow once" && turn.prompting && !signal.aborted;
    } finally { turn.awaitingApproval = false; }
  }

  private show(turn: Turn) {
    if (turn.prompting && !turn.signal.aborted) turn.update(turn.reply || (turn.thinking ? "Thinking…" : ""), !!turn.reply);
  }

  private async execute(turn: Turn, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<BridgeToolResult> {
    const seq = ++turn.callSeq;
    const startedAt = performance.now();
    turn.thinking = false;
    turn.activePiCalls++;
    turn.touch();
    turn.activity.pi(seq, name, args, "running");
    this.show(turn);
    let outcome: Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;
    try {
      outcome = await turn.ctx.executeTool(name, args, { signal });
    } catch (error) {
      turn.activity.pi(seq, name, args, signal.aborted ? "interrupted" : "failed", undefined, error instanceof Error ? error.message : String(error));
      this.show(turn);
      throw error;
    } finally {
      turn.piToolMs += performance.now() - startedAt;
      turn.activePiCalls = Math.max(0, turn.activePiCalls - 1);
      turn.touch();
    }
    const { result, isError } = outcome;
    const content = bridgeContent(result.content);
    const errorText = isError ? content.find(part => part.type === "text")?.text : undefined;
    turn.activity.pi(seq, name, args, signal.aborted ? "interrupted" : isError ? "failed" : "completed", undefined, errorText);
    this.show(turn);
    if (turn.calls.length < MAX_NESTED_RECORDS) {
      const text = content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
      const details = compactNestedDetails(name, (result as { details?: unknown }).details);
      turn.calls.push({
        id: String(seq),
        name,
        args: compactNestedArgs(name, args),
        text: boundText(text, MAX_NESTED_TEXT),
        ...(details ? { details } : {}),
        isError,
        durationMs: Math.round(performance.now() - startedAt),
      });
    }
    if (result.terminate) {
      turn.prompting = false;
      turn.checkpoint = { text: result.content.filter(part => part.type === "text").map(part => part.text).join("\n") || "Pi stopped the turn at a tool checkpoint.", isError };
      turn.stop();
    }
    return { content, isError };
  }

  private relayNotice(id: string, name: string): BridgeToolResult {
    return { content: [{ type: "text", text: `Pi is still running ${name} (call_id ${id}). Call mcp_pi_${AWAIT_TOOL} with {"call_id":"${id}"} to keep waiting. Do not call ${name} again for this work.` }] };
  }

  private async awaitRelay(id: string, signal: AbortSignal): Promise<BridgeToolResult> {
    const relay = this.relays.get(id);
    if (!relay) return errorResult(`Unknown or already collected call_id ${JSON.stringify(id)}.`);
    const result = relay.settled ?? await within(relay.done, RELAY_AFTER_MS, signal);
    if (!result) return this.relayNotice(id, relay.name);
    this.relays.delete(id);
    return result;
  }

  private async callTool(request: BridgeCallRequest): Promise<BridgeToolResult> {
    const turn = this.turn;
    if (!turn?.prompting || request.tenantKey !== this.tenant || (request.conversationId !== undefined && request.conversationId !== this.sessionId) ||
        !this.toolNames.has(request.name)) return errorResult("Tool unavailable to this Antigravity session.");
    const callSignal = AbortSignal.any([turn.signal, request.signal]);
    if (callSignal.aborted) return errorResult("ACP turn ended or was cancelled.");
    if (request.name === AWAIT_TOOL) return this.awaitRelay(String(request.arguments.call_id ?? ""), callSignal);
    // Until a call is handed off, cancelling the MCP request cancels the Pi tool.
    // After hand-off only the end of the Antigravity turn does.
    const cancel = new AbortController();
    const onCancel = () => cancel.abort();
    request.signal.addEventListener("abort", onCancel, { once: true });
    const done = this.execute(turn, request.name, request.arguments, AbortSignal.any([turn.signal, cancel.signal]))
      .catch((error: unknown) => errorResult(error instanceof Error ? error.message : String(error)));
    this.inFlightPiCalls.add(done);
    void done.then(() => this.inFlightPiCalls.delete(done));
    const result = await within(done, RELAY_AFTER_MS, callSignal);
    if (result) { request.signal.removeEventListener("abort", onCancel); return result; }
    if (callSignal.aborted) { cancel.abort(); return errorResult("ACP turn ended or the tool call was cancelled."); }
    request.signal.removeEventListener("abort", onCancel);
    const id = `pi-${++this.relaySeq}`;
    const relay: Relay = { name: request.name, done };
    void done.then(value => { relay.settled = value; });
    this.relays.set(id, relay);
    return this.relayNotice(id, request.name);
  }

  async catalog(signal: AbortSignal) {
    await this.open(signal, "catalog");
    const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
    return offeredModels(this.model).map(option => {
      const offered = levels.filter(level => this.inventory.includes(`${option.value}-${level}`));
      return { ...option, image: this.acceptsImages, reasoning: offered.length > 0,
        thinkingLevelMap: Object.fromEntries(levels.map(level => [level, offered.includes(level) ? level : null])) };
    });
  }

  private open(signal: AbortSignal, purpose: "catalog" | "chat") {
    return this.starting ??= this.start(AbortSignal.any([signal, this.lifetime.signal]), purpose);
  }

  private onUpdate(update: AcpSessionUpdate) {
    if (update.sessionUpdate === "config_option_update") this.model = modelConfig(update.configOptions);
    const turn = this.turn;
    if (update.sessionUpdate === "usage_update") {
      if (typeof update.size === "number" && Number.isSafeInteger(update.size) && update.size > 0) {
        this.contextSize = update.size;
        if (turn?.prompting) turn.onContextWindow?.(update.size);
      }
      if (typeof update.used === "number" && Number.isSafeInteger(update.used) && update.used >= 0) {
        this.lastContextUsed = update.used;
        if (turn?.prompting) {
          turn.metrics.contextStart ??= turn.contextUsed;
          turn.contextUsed = update.used;
        }
      }
    }
    if (!turn?.prompting) return;
    turn.touch();
    if (turn.promptStartedAt !== undefined && (update.sessionUpdate === "agent_thought_chunk" || update.sessionUpdate === "agent_message_chunk")) {
      turn.metrics.firstAgentChunkMs ??= Math.round(performance.now() - turn.promptStartedAt);
    }
    switch (update.sessionUpdate) {
      case "usage_update":
        turn.metrics.usageUpdates++;
        return;
      case "agent_thought_chunk":
        if (!turn.thinking) { turn.thinking = true; this.show(turn); }
        return;
      case "tool_call":
      case "tool_call_update": {
        const denied = update.status !== "failed" ? deniedKind(this.role, update.kind) : undefined;
        if (denied && !turn.violation) {
          // agy 1.5.x ignores per-session tool filters, so a role limit is enforced by ending the work order.
          turn.violation = `Antigravity started ${denied} (${safeDisplay(String(update.title ?? update.kind)).slice(0, 120)}), which this Pi worker role does not allow. Pi cancelled the work order.`;
          turn.prompting = false;
          turn.stop();
          return;
        }
        turn.thinking = false;
        turn.activity.native(update, this.toolNames);
        this.show(turn);
        return;
      }
      case "agent_message_chunk": {
        if (update.content?.type !== "text" || typeof update.content.text !== "string") return;
        const remaining = MAX_REPLY - turn.reply.length;
        turn.truncated ||= update.content.text.length > remaining;
        if (remaining <= 0) return;
        turn.reply += update.content.text.slice(0, remaining);
        turn.thinking = false;
        this.show(turn);
      }
    }
  }

  private async start(signal: AbortSignal, purpose: "catalog" | "chat") {
    if (this.tools.length) await this.bridge.start();
    signal.throwIfAborted();
    const child = this.host.spawnAcp(["acp", "--process-per-session", "--sandbox", ...(purpose === "chat" ? ["--dangerously-skip-permissions"] : [])], this.cwd);
    const link = new JsonRpcPeer(child.stdout, child.stdin, {
      onRequest: async (method, params) => {
        if (method !== "session/request_permission") throw new Error("Unsupported ACP client request");
        const request = params as AcpPermissionRequest | undefined;
        const turn = this.turn;
        if (!turn?.prompting || request?.sessionId !== this.sessionId || turn.signal.aborted) return { outcome: { outcome: "cancelled" } };
        const action = request?.toolCall;
        const once = request?.options?.find((option) => option.kind === "allow_once");
        const reject = request?.options?.find((option) => option.kind === "reject_once");
        const allowed = once && action && await this.approve(turn, "Allow this Antigravity action once?", `${action.title ?? action.kind ?? "Action"}\n${JSON.stringify(action.rawInput ?? action, null, 2)}`, turn.signal, action.kind);
        const selected = allowed ? once : reject;
        return { outcome: selected ? { outcome: "selected", optionId: selected.optionId } : { outcome: "cancelled" } };
      },
      onNotification: (method, params) => {
        if (method !== "session/update") return;
        const event = params as { sessionId?: string; update?: AcpSessionUpdate } | undefined;
        if (!this.sessionId || event?.sessionId !== this.sessionId || !event.update) return;
        this.onUpdate(event.update);
      },
      onClose() { child.terminate(); },
    });
    this.peer = link;
    void child.exited.then(() => link.close(new Error("Antigravity ACP process exited.")));
    const options = { signal, timeoutMs: 60_000 };
    const init = await link.request<AcpInitializeResult>("initialize", {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "pi-antigravity", version: "1.0.0" },
    }, options);
    if (init.protocolVersion !== 1 || (this.tools.length && !init.agentCapabilities?.mcpCapabilities?.http)) {
      throw new Error("This Antigravity CLI does not offer ACP v1 with the required HTTP MCP support.");
    }
    if (this.instructions && !init.agentCapabilities?._meta?.antigravity?.systemPrompt?.append) throw new Error("Antigravity does not offer the prompt extension required for this Pi mode.");
    this.acceptsImages = init.agentCapabilities?.promptCapabilities?.image === true;
    this.promptSteer = atLeast(init.agentInfo?.version, PROMPT_STEER_VERSION);
    if (this.resumeId && !init.agentCapabilities?.sessionCapabilities?.resume) throw new Error("This Antigravity CLI cannot resume the saved conversation. Start a new Pi thread to start fresh.");
    const session = await link.request<AcpNewSessionResult>(this.resumeId ? "session/resume" : "session/new", {
      cwd: this.cwd,
      ...(this.resumeId ? { sessionId: this.resumeId } : {}),
      ...(this.instructions ? { _meta: { antigravity: { systemPrompt: { append: this.instructions } } } } : {}),
      mcpServers: this.tools.length ? [{ type: "http", name: "pi", url: `${this.bridge.url}/${this.tenant}`, headers: [{ name: "Authorization", value: `Bearer ${this.secret}` }] }] : [],
    }, options);
    const id = session.sessionId ?? this.resumeId;
    if (typeof id !== "string" || !id || (this.resumeId && id !== this.resumeId)) throw new Error("Antigravity did not confirm the expected session.");
    this.sessionId = id;
    const tier = session._meta?.antigravity?.tier;
    if (!tier?.id || !allowedTiers().some(prefix => tier.id!.startsWith(prefix))) {
      const seen = tier?.id ? ` (agy reported ${safeDisplay(tier.name ?? tier.id).slice(0, 80)})` : "";
      throw new Error(`Could not verify an Antigravity subscription tier${seen}. Sign in to agy with your subscription account; no Gemini API fallback is used. For a different subscription tier family, set PI_AGY_ALLOWED_TIER_PREFIXES.`);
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

  private usage(raw: AcpUsage | undefined, turn: Turn): TurnUsage | undefined {
    if (!raw && turn.contextUsed === undefined) return undefined;
    const n = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
    // agy's outputTokens already include thoughtTokens (totalTokens = input + output).
    const input = n(raw?.inputTokens), output = n(raw?.outputTokens), cacheRead = n(raw?.cachedReadTokens), cacheWrite = n(raw?.cachedWriteTokens);
    return { input, output, cacheRead, cacheWrite, total: n(raw?.totalTokens) || input + output + cacheRead + cacheWrite, context: turn.contextUsed, contextSize: this.contextSize };
  }

  private sendPrompt(prompt: (TextContent | ImageContent)[]) {
    const request = this.peer!.request<AcpPromptResult>("session/prompt", { sessionId: this.sessionId, prompt });
    void request.catch(() => {}); // A superseded or cancelled prompt may settle after nobody awaits it.
    return request;
  }

  /**
   * Add user direction to the running turn without ending it. Before the first session/prompt
   * the direction joins that prompt. Afterwards agy 1.5+ takes a second session/prompt as
   * steering: it ends the open prompt and applies the direction at its next step, keeping the
   * conversation, running tools and subagents. Returns false when the turn cannot take it.
   */
  steer(blocks: (TextContent | ImageContent)[]): boolean {
    const turn = this.turn;
    if (!turn || !blocks.length || turn.signal.aborted || this.closing) return false;
    if (!turn.request) {
      turn.early.push(...blocks);
      return true;
    }
    if (!turn.prompting || !this.promptSteer || !this.sessionId || !this.peer || this.peer.isClosed) return false;
    if (!this.acceptsImages && blocks.some(block => block.type === "image")) return false;
    turn.request = this.sendPrompt(blocks);
    turn.steers++;
    turn.touch();
    return true;
  }

  async prompt(modelId: string, effort: string | undefined, prompt: (TextContent | ImageContent)[], ctx: ExtensionToolContext, signal: AbortSignal | undefined, update: Turn["update"], bind: (sessionId: string) => void, activity = new TurnActivity(this.cwd), onContextWindow?: (size: number) => void): Promise<TurnAnswer> {
    if (this.turn) throw new Error("Antigravity is already answering a prompt.");
    const startedAt = performance.now();
    const metrics: TurnMetrics = { elapsedMs: 0, openMs: 0, nativeCalls: 0, piCalls: 0, piToolMs: 0, usageUpdates: 0 };
    const controller = new AbortController();
    const runSignal = AbortSignal.any([controller.signal, this.lifetime.signal, ...(signal ? [signal] : [])]);
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let stoppedEarly = false;
    const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; } };
    const turn: Turn = {
      ctx, signal: runSignal, awaitingApproval: false, prompting: false, reply: "", truncated: false, activity, metrics, onContextWindow,
      early: [], steers: 0, activePiCalls: 0, piToolMs: 0, calls: [], callSeq: 0,
      touch: () => {
        clearIdle();
        if (!turn.prompting || turn.activePiCalls > 0 || runSignal.aborted) return;
        idleTimer = setTimeout(() => { turn.timedOut = true; controller.abort(); }, IDLE_LIMIT_MS);
        idleTimer.unref();
      },
      stop: () => controller.abort(), update,
    };
    this.turn = turn;
    try {
      runSignal.throwIfAborted();
      try { await this.open(runSignal, "chat"); }
      finally { metrics.openMs = Math.round(performance.now() - startedAt); }
      const selectingAt = performance.now();
      try { await this.select(modelId, effort, runSignal); }
      finally { metrics.selectMs = Math.round(performance.now() - selectingAt); }
      const initial = [...prompt, ...turn.early];
      if (!this.acceptsImages && initial.some((block) => block.type === "image")) throw new Error("This Antigravity CLI does not support image input over ACP.");
      runSignal.throwIfAborted();
      bind(this.sessionId!);
      if (this.lastContextUsed !== undefined) metrics.contextStart = this.lastContextUsed;
      turn.prompting = true;
      turn.touch();
      turn.promptStartedAt = performance.now();
      turn.request = this.sendPrompt(initial);
      let result!: AcpPromptResult;
      // A steer ends the open prompt (end_turn) and the turn continues under the newer one.
      for (;;) {
        const request: Promise<AcpPromptResult> = turn.request!;
        try { result = await abortable(request, runSignal); }
        catch (error) {
          if (turn.request !== request && !runSignal.aborted) continue;
          throw error;
        }
        if (turn.request === request) break;
      }
      metrics.promptMs = Math.round(performance.now() - turn.promptStartedAt);
      turn.prompting = false;
      clearIdle();
      if (result.stopReason !== "end_turn") {
        stoppedEarly = true; // The native turn ended on its own terms; the conversation is still usable.
        throw new Error(`Antigravity did not complete the turn (${safeDisplay(String(result.stopReason)).slice(0, 80)}).`);
      }
      if (this.tools.length && !this.bridge.hasHandshake(this.tenant)) throw new Error("Antigravity did not connect to the Pi MCP tools.");
      const pending = [...this.relays.entries()].filter(([, relay]) => !relay.settled).map(([id, relay]) => `${relay.name} (${id})`);
      const note = pending.length ? `\n\n[Pi cancelled unfinished tool calls when the turn ended: ${pending.join(", ")}]` : "";
      return { text: turn.reply + (turn.truncated ? "\n[Antigravity response truncated]" : "") + note, usage: this.usage(result.usage, turn), calls: turn.calls, metrics };
    } catch (error) {
      clearIdle();
      turn.prompting = false;
      const cancelled = runSignal.aborted;
      let intact = stoppedEarly;
      // Cancel the native turn but keep its conversation: agy answers the open prompt with
      // `cancelled` and the session takes the next prompt. Stop the process only if it does not.
      if (cancelled && turn.request && !turn.violation && !turn.timedOut && this.sessionId && this.peer && !this.peer.isClosed && !this.closing) {
        this.peer.notify("session/cancel", { sessionId: this.sessionId });
        const settled = await within(turn.request, CANCEL_GRACE_MS);
        intact = settled?.stopReason === "cancelled" || settled?.stopReason === "end_turn";
      }
      controller.abort();
      if (this.inFlightPiCalls.size > 0) await within(Promise.allSettled(this.inFlightPiCalls), 500);
      // A Pi tool that ignores abort may still be mutating state; never hand that session on.
      if (this.inFlightPiCalls.size > 0 || this.closing) intact = false;
      if (!intact) void this.close().catch(() => {});
      const wrap = (message: string, wasCancelled = false, authRetryable = false) => new TurnError(message, { calls: turn.calls, partialReply: turn.reply, cancelled: wasCancelled, authRetryable, intact, metrics });
      if (turn.violation) throw wrap(turn.violation);
      if (turn.checkpoint !== undefined) return { ...turn.checkpoint, checkpoint: true, intact, calls: turn.calls, metrics };
      if (turn.timedOut) throw wrap("Antigravity turn timed out after inactivity.", true);
      if (cancelled) throw wrap("Antigravity turn was cancelled.", true);
      if (error instanceof JsonRpcRemoteError) {
        if (error.rpc.code === -32000) throw wrap("Antigravity authentication is required. Sign in with agy using your subscription account.", false, turn.promptStartedAt === undefined);
        if (error.method === "session/resume") throw wrap(`Antigravity could not reopen this conversation (code ${error.rpc.code}). Retry, or start a new Pi thread for a fresh conversation.`);
        throw wrap(`Antigravity ACP rejected ${error.method} (code ${error.rpc.code}). See agy's local ACP log for details.`);
      }
      throw error instanceof Error ? wrap(error.message) : wrap(String(error));
    } finally {
      clearIdle();
      turn.prompting = false;
      controller.abort(); // Ends every Pi tool call still running for this turn, including handed-off ones.
      if (this.inFlightPiCalls.size > 0) {
        await within(Promise.allSettled(this.inFlightPiCalls), 500);
        if (this.inFlightPiCalls.size > 0) void this.close().catch(() => {});
      }
      const endedAt = performance.now();
      metrics.elapsedMs = Math.round(endedAt - startedAt);
      if (turn.promptStartedAt !== undefined) metrics.promptMs ??= Math.round(endedAt - turn.promptStartedAt);
      metrics.nativeCalls = activity.nativeCalls;
      metrics.piCalls = turn.callSeq;
      metrics.piToolMs = Math.round(turn.piToolMs);
      if (turn.steers) metrics.steers = turn.steers;
      if (turn.contextUsed !== undefined) metrics.contextEnd = turn.contextUsed;
      if (this.contextSize !== undefined) metrics.contextWindow = this.contextSize;
      this.relays.clear();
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
    // On Windows taskkill /T needs the live front process. Do not let session/close
    // race it by starting a competing teardown of the same worker.
    if (process.platform === "win32") peer?.close(new Error("Stopping Antigravity ACP process tree."));
    if (prompting && sessionId && !peer?.isClosed) peer?.notify("session/cancel", { sessionId });
    await this.bridge.close();
    if (sessionId && !peer?.isClosed) await peer?.request("session/close", { sessionId }, { timeoutMs: 5_000 }).catch(() => {});
    peer?.close(new Error("Antigravity ACP session closed."));
    await this.host.waitForShutdown();
    // A disconnected MCP waiter does not prove a Pi tool stopped mutating state.
    await Promise.allSettled(this.inFlightPiCalls);
  }
}

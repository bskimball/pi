import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AcpSessionUpdate } from "./jsonrpc.ts";

export interface AcpActivity {
  id: string;
  source: "native" | "pi";
  name: string;
  title: string;
  status: "running" | "completed" | "failed" | "interrupted";
  error?: string;
  startedAt?: number;
  endedAt?: number;
}

const LIMIT = 64;
const INLINE_INPUT_LIMIT = 512;
const inline = (value: unknown) => typeof value === "string" ? value.slice(0, INLINE_INPUT_LIMIT)
  .replace(/[\x00-\x1f\x7f-\x9f\p{Bidi_Control}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200) : "";

export function inlineError(value: unknown): string {
  if (typeof value !== "string") return "";
  return inline(stripVTControlCharacters(value.slice(0, INLINE_INPUT_LIMIT)))
    .slice(0, 140).replace(/[\ud800-\udbff]$/, "").trimEnd();
}

function nativeError(output: unknown): string {
  if (Array.isArray(output)) {
    for (const block of output) {
      if (block?.type !== "text") continue;
      const error = inlineError(block.text);
      if (error) return error;
    }
    return "";
  }
  if (output && typeof output === "object") {
    const { error, message } = output as Record<string, unknown>;
    return inlineError(error) || inlineError(message);
  }
  return inlineError(output);
}

function formatPath(raw: string, cwd?: string): string {
  const cleaned = inline(raw).replace(/^\/([A-Za-z]:\/)/, "$1");
  if (!cleaned) return "";
  if (cwd && isAbsolute(cleaned)) {
    const rel = relative(resolve(cwd), resolve(cleaned));
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.replace(/\\/g, "/");
  }
  const home = homedir().replace(/\\/g, "/");
  const normalized = cleaned.replace(/\\/g, "/");
  if (home && normalized.toLowerCase().startsWith(`${home.toLowerCase()}/`)) return `~${normalized.slice(home.length)}`;
  return normalized;
}

function summarizeTodos(todos: unknown): string {
  if (!Array.isArray(todos) || todos.length === 0) return "";
  const active = todos.find((item): item is { status?: unknown; content?: unknown } =>
    !!item && typeof item === "object" && (item as { status?: unknown }).status === "in_progress");
  const label = active ? inline(active.content).slice(0, 80) : "";
  return label ? `${todos.length} todos · ${label}` : `${todos.length} todos`;
}

/** Display-only, per prompt. Never sends calls to Pi or results to agy. */
export class TurnActivity {
  private readonly rows = new Map<string, AcpActivity>();
  private readonly nativeIds = new Set<string>();
  private nativeSeq = 0;
  private readonly cwd?: string;

  constructor(cwd?: string) { this.cwd = cwd; }

  get nativeCalls() { return this.nativeIds.size; }

  static fromReceipts(calls: readonly {
    name: string;
    args: Record<string, unknown>;
    isError: boolean;
    durationMs?: number;
    error?: string;
    text?: string;
  }[] = []) {
    const history = new TurnActivity();
    for (const [index, call] of calls.slice(-LIMIT).entries()) {
      history.pi(index + 1, call.name, call.args, call.isError ? "failed" : "completed", call.durationMs, call.error || (call.isError ? call.text : undefined));
    }
    return history.snapshot();
  }

  private put(key: string, row: AcpActivity) {
    if (!this.rows.has(key) && this.rows.size >= LIMIT) {
      const oldestFinished = [...this.rows].find(([, item]) => item.status !== "running");
      if (!oldestFinished) return;
      this.rows.delete(oldestFinished[0]);
    }
    this.rows.set(key, row);
  }

  native(update: AcpSessionUpdate, tools: ReadonlySet<string>) {
    const id = update.toolCallId;
    if (typeof id !== "string" || !id || id.length > 512) return;
    const key = `native:${id}`;
    const old = this.rows.get(key);
    const rawTitle = inline(update.title);
    // agy also reports the outer MCP invocation. The real Pi execution has its own row.
    const bridged = /^(?:Run\s+)?mcp_pi_(\S+)$/i.exec(rawTitle)?.[1];
    if (bridged && tools.has(bridged)) return;
    if (update.sessionUpdate === "tool_call") this.nativeIds.add(id);
    if (!old && !rawTitle && update.sessionUpdate === "tool_call_update") return;
    const name = inline(update.kind) || old?.name || "tool";
    const raw = update.rawInput as Record<string, unknown> | undefined;
    const command = name === "execute" && inline(raw?.CommandLine);
    const title = rawTitle.startsWith("File ") ? formatPath(rawTitle.slice(5), this.cwd) : rawTitle;
    const status: AcpActivity["status"] = update.status === "failed" ? "failed" : update.status === "completed" ? "completed" : old?.status ?? "running";
    const error = status === "failed" ? nativeError(update.rawOutput) || old?.error : undefined;
    const now = Date.now();
    this.put(key, {
      id: old?.id ?? `native-${++this.nativeSeq}`, source: "native", name,
      title: command || title || old?.title || name,
      status,
      ...(error ? { error } : {}),
      startedAt: old?.startedAt ?? now,
      ...(status !== "running" ? { endedAt: old?.endedAt ?? now } : {}),
    });
  }

  pi(seq: number, name: string, args: Record<string, unknown>, status: AcpActivity["status"], durationMs?: number, error?: string) {
    const id = `pi-${seq}`;
    const old = this.rows.get(id);
    const todoSummary = name === "todo_write" ? summarizeTodos(args.todos) : "";
    const rawTarget = [args.command, args.path, args.query, args.pattern, args.title, args.agent, args.id].find(value => typeof value === "string");
    const target = todoSummary || (typeof args.path === "string" && rawTarget === args.path ? formatPath(args.path, this.cwd) : inline(rawTarget));
    const now = Date.now();
    const startedAt = old?.startedAt ?? (durationMs !== undefined ? Math.max(0, now - durationMs) : now);
    const snippet = status === "failed" ? inlineError(error) : "";
    this.put(id, {
      id, source: "pi", name: inline(name), title: target || inline(name), status,
      ...(snippet ? { error: snippet } : {}),
      startedAt,
      ...(status !== "running" ? { endedAt: old?.endedAt ?? now } : {}),
    });
  }

  snapshot(final = false): AcpActivity[] {
    const now = Date.now();
    return [...this.rows.values()].map(row => final && row.status === "running" ? { ...row, status: "interrupted", endedAt: row.endedAt ?? now } : row);
  }
}

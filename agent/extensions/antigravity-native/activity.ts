import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import type { AcpSessionUpdate } from "./jsonrpc.ts";

export interface AcpActivity {
  id: string;
  source: "native" | "pi";
  name: string;
  title: string;
  status: "running" | "completed" | "failed" | "interrupted";
  startedAt?: number;
  endedAt?: number;
}

const LIMIT = 64;
const inline = (value: unknown) => typeof value === "string" ? value.slice(0, 512)
  .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) : "";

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

  constructor(private readonly cwd?: string) {}

  get nativeCalls() { return this.nativeIds.size; }

  static fromReceipts(calls: readonly { name: string; args: Record<string, unknown>; isError: boolean; durationMs?: number }[] = []) {
    const history = new TurnActivity();
    for (const [index, call] of calls.slice(-LIMIT).entries()) {
      history.pi(index + 1, call.name, call.args, call.isError ? "failed" : "completed", call.durationMs);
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
    const now = Date.now();
    this.put(key, {
      id: old?.id ?? `native-${++this.nativeSeq}`, source: "native", name,
      title: command || title || old?.title || name,
      status,
      startedAt: old?.startedAt ?? now,
      ...(status !== "running" ? { endedAt: old?.endedAt ?? now } : {}),
    });
  }

  pi(seq: number, name: string, args: Record<string, unknown>, status: AcpActivity["status"], durationMs?: number) {
    const id = `pi-${seq}`;
    const old = this.rows.get(id);
    const todoSummary = name === "todo_write" ? summarizeTodos(args.todos) : "";
    const rawTarget = [args.command, args.path, args.query, args.pattern, args.title, args.agent, args.id].find(value => typeof value === "string");
    const target = todoSummary || (typeof args.path === "string" && rawTarget === args.path ? formatPath(args.path, this.cwd) : inline(rawTarget));
    const now = Date.now();
    const startedAt = old?.startedAt ?? (durationMs !== undefined ? Math.max(0, now - durationMs) : now);
    this.put(id, {
      id, source: "pi", name: inline(name), title: target || inline(name), status,
      startedAt,
      ...(status !== "running" ? { endedAt: old?.endedAt ?? now } : {}),
    });
  }

  snapshot(final = false): AcpActivity[] {
    const now = Date.now();
    return [...this.rows.values()].map(row => final && row.status === "running" ? { ...row, status: "interrupted", endedAt: row.endedAt ?? now } : row);
  }
}

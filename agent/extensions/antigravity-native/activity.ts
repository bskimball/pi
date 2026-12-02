import type { AcpSessionUpdate } from "./jsonrpc.ts";

export interface AcpActivity {
  id: string;
  source: "native" | "pi";
  name: string;
  title: string;
  status: "running" | "completed" | "failed" | "interrupted";
}

const LIMIT = 64;
const inline = (value: unknown) => typeof value === "string" ? value.slice(0, 512)
  .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) : "";

/** Display-only, per prompt. Never sends calls to Pi or results to agy. */
export class TurnActivity {
  private readonly rows = new Map<string, AcpActivity>();
  private nativeSeq = 0;

  static fromReceipts(calls: readonly { name: string; args: Record<string, unknown>; isError: boolean }[] = []) {
    const history = new TurnActivity();
    for (const [index, call] of calls.slice(-LIMIT).entries()) history.pi(index + 1, call.name, call.args, call.isError ? "failed" : "completed");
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
    const title = inline(update.title);
    // agy also reports the outer MCP invocation. The real Pi execution has its own row.
    const bridged = /^(?:Run\s+)?mcp_pi_(\S+)$/i.exec(title)?.[1];
    if (bridged && tools.has(bridged)) return;
    if (!old && !title && update.sessionUpdate === "tool_call_update") return;
    const name = inline(update.kind) || old?.name || "tool";
    const raw = update.rawInput as Record<string, unknown> | undefined;
    const command = name === "execute" && inline(raw?.CommandLine);
    this.put(key, {
      id: old?.id ?? `native-${++this.nativeSeq}`, source: "native", name,
      title: command || title || old?.title || name,
      status: update.status === "failed" ? "failed" : update.status === "completed" ? "completed" : old?.status ?? "running",
    });
  }

  pi(seq: number, name: string, args: Record<string, unknown>, status: AcpActivity["status"]) {
    const id = `pi-${seq}`;
    const target = [args.command, args.path, args.query, args.pattern, args.title, args.agent, args.id].find(value => typeof value === "string");
    this.put(id, { id, source: "pi", name: inline(name), title: inline(target) || inline(name), status });
  }

  snapshot(final = false): AcpActivity[] {
    return [...this.rows.values()].map(row => final && row.status === "running" ? { ...row, status: "interrupted" } : row);
  }
}

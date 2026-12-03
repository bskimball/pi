// Newline-delimited JSON-RPC 2.0 peer for ACP v1 over stdio, plus the ACP wire types
// this client uses. Adapted from pi-agy-acp 0.2.3 (MIT, Copyright (c) 2026 lili-luo,
// Copyright (c) 2026 fdkevin0), which derives from lili-luo/dsh-plugin-bundle.
import type { Readable, Writable } from "node:stream";

export interface AcpConfigOptionValue { value: string; name?: string; description?: string }
export interface AcpConfigOptionGroup { group: string; name?: string; options: AcpConfigOptionValue[] }
export interface AcpConfigOption { id: string; name?: string; category?: string; type?: string; currentValue?: string; options?: (AcpConfigOptionValue | AcpConfigOptionGroup)[] }
export interface AcpUsage { inputTokens?: number; outputTokens?: number; cachedReadTokens?: number; cachedWriteTokens?: number; thoughtTokens?: number; totalTokens?: number }
export interface AcpSessionUpdate {
  sessionUpdate: string;
  content?: { type: string; text?: string };
  toolCallId?: string;
  title?: string;
  status?: string;
  kind?: string;
  configOptions?: AcpConfigOption[];
  used?: number;
  size?: number;
  [key: string]: unknown;
}
export interface AcpInitializeResult {
  protocolVersion?: number;
  agentInfo?: { name?: string; version?: string };
  agentCapabilities?: {
    promptCapabilities?: { image?: boolean };
    sessionCapabilities?: { resume?: object };
    mcpCapabilities?: { http?: boolean };
    _meta?: { antigravity?: { systemPrompt?: { append?: boolean } } };
  };
}
export interface AcpPermissionRequest {
  sessionId: string;
  toolCall?: { title?: string; kind?: string; rawInput?: unknown };
  options?: { optionId: string; name?: string; kind: string }[];
}
export interface AcpNewSessionResult {
  sessionId?: string;
  configOptions?: AcpConfigOption[];
  models?: { availableModels?: { modelId: string; name?: string }[]; currentModelId?: string };
  _meta?: { antigravity?: { tier?: { id?: string; name?: string } } };
}
export interface AcpPromptResult { stopReason: string; usage?: AcpUsage }

export interface JsonRpcErrorObject { code: number; message: string; data?: unknown }

export class JsonRpcRemoteError extends Error {
  readonly method: string;
  readonly rpc: JsonRpcErrorObject;
  constructor(method: string, rpc: JsonRpcErrorObject) {
    super(`${method}: ${rpc.message}`);
    this.name = "JsonRpcRemoteError";
    this.method = method;
    this.rpc = rpc;
  }
}

export class JsonRpcClosedError extends Error {
  constructor(message: string) { super(message); this.name = "JsonRpcClosedError"; }
}

export interface JsonRpcHandlers {
  onRequest(method: string, params: unknown): Promise<unknown> | unknown;
  onNotification(method: string, params: unknown): void;
  onClose?(error: Error): void;
}

interface Pending { method: string; resolve(value: unknown): void; reject(error: Error): void }

const MAX_LINE_CHARS = 16 * 1024 * 1024;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export class JsonRpcPeer {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = "";
  private closed: Error | undefined;
  private readonly output: Writable;
  private readonly handlers: JsonRpcHandlers;

  constructor(input: Readable, output: Writable, handlers: JsonRpcHandlers) {
    this.output = output;
    this.handlers = handlers;
    input.setEncoding("utf8");
    input.on("data", (chunk: string) => this.onData(chunk));
    input.on("end", () => this.close(new JsonRpcClosedError("ACP stream ended")));
    input.on("error", (error: Error) => this.close(error));
    output.on("error", (error: Error) => this.close(error));
  }

  get isClosed() { return this.closed !== undefined; }

  request<T = unknown>(method: string, params: unknown, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    if (this.closed) return Promise.reject(new JsonRpcClosedError(`${method}: transport closed (${this.closed.message})`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => { if (timer) clearTimeout(timer); options.signal?.removeEventListener("abort", onAbort); };
      const onAbort = () => {
        this.pending.delete(id);
        cleanup();
        reject(options.signal?.reason instanceof Error ? options.signal.reason : new Error(`${method}: aborted`));
      };
      this.pending.set(id, { method, resolve: (value) => { cleanup(); resolve(value as T); }, reject: (error) => { cleanup(); reject(error); } });
      if (options.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => { this.pending.delete(id); cleanup(); reject(new Error(`${method}: no response within ${options.timeoutMs}ms`)); }, options.timeoutMs);
      }
      if (options.signal?.aborted) { onAbort(); return; }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown) {
    if (!this.closed) this.write({ jsonrpc: "2.0", method, params });
  }

  close(error: Error) {
    if (this.closed) return;
    this.closed = error;
    this.buffer = "";
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(new JsonRpcClosedError(`${pending.method}: ${error.message}`));
    }
    this.handlers.onClose?.(error);
  }

  private write(message: unknown) {
    try { this.output.write(`${JSON.stringify(message)}\n`); }
    catch (error) { this.close(error instanceof Error ? error : new Error(String(error))); }
  }

  private onData(chunk: string) {
    if (this.closed) return;
    this.buffer += chunk;
    let start = 0;
    for (let newline = this.buffer.indexOf("\n"); newline >= 0; newline = this.buffer.indexOf("\n", start)) {
      if (newline - start > MAX_LINE_CHARS) { this.close(new JsonRpcClosedError("ACP frame exceeded 16 MiB limit")); return; }
      const line = this.buffer.slice(start, newline).trim();
      start = newline + 1;
      if (line) this.onLine(line);
      if (this.closed) return;
    }
    this.buffer = this.buffer.slice(start);
    if (this.buffer.length > MAX_LINE_CHARS) this.close(new JsonRpcClosedError("ACP frame exceeded 16 MiB limit"));
  }

  private onLine(line: string) {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) return;
      message = parsed;
    } catch { return; } // A malformed frame is dropped; the link stays usable.
    const method = typeof message.method === "string" ? message.method : undefined;
    const id = message.id;
    if (method === undefined) {
      if (typeof id !== "number") return;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (message.error === undefined) { pending.resolve(message.result); return; }
      const rpc = isRecord(message.error) ? message.error : {};
      pending.reject(new JsonRpcRemoteError(pending.method, {
        code: typeof rpc.code === "number" ? rpc.code : -32603,
        message: typeof rpc.message === "string" ? rpc.message : "unknown error",
        ...(rpc.data === undefined ? {} : { data: rpc.data }),
      }));
      return;
    }
    if (id === undefined || id === null) {
      try { this.handlers.onNotification(method, message.params); } catch { /* Observer errors must not break the link. */ }
      return;
    }
    void Promise.resolve()
      .then(() => this.handlers.onRequest(method, message.params))
      .then(
        (result) => this.write({ jsonrpc: "2.0", id, result: result ?? null }),
        (error: unknown) => this.write({ jsonrpc: "2.0", id, error: error instanceof JsonRpcRemoteError ? error.rpc : { code: -32603, message: error instanceof Error ? error.message : String(error) } }),
      );
  }
}

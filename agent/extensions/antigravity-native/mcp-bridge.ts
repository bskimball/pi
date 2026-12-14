// Loopback Streamable HTTP MCP server exposing the selected Pi tools to the official
// Antigravity agent. Calls answer over SSE so headers leave immediately, with keepalive
// comments and MCP progress notifications while Pi runs the tool.
// Adapted from pi-agy-acp 0.2.3 (MIT, Copyright (c) 2026 lili-luo, Copyright (c) 2026 fdkevin0).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface BridgeTool { name: string; description: string; inputSchema: Record<string, unknown>; _meta?: Record<string, unknown> }
export type BridgeContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export interface BridgeToolResult { content: BridgeContent[]; isError?: boolean }
export interface BridgeCallRequest {
  tenantKey: string;
  /** ACP session id the agent reported in `_meta`, when present. */
  conversationId: string | undefined;
  name: string;
  arguments: Record<string, unknown>;
  /** Aborts when the agent disconnects or cancels the call. */
  signal: AbortSignal;
}
export interface BridgeRouter {
  authorize(tenantKey: string, bearerToken: string | undefined): boolean;
  listTools(tenantKey: string): BridgeTool[];
  callTool(request: BridgeCallRequest): Promise<BridgeToolResult>;
  /** Server instructions returned from MCP initialize (agy writes them to instructions.md). */
  instructions?: string;
}

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MCP_PROTOCOL_VERSION = "2025-06-18";
const CONVERSATION_META_KEY = "antigravity.google/conversation_id";
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
interface RpcRequest { id: string | number; method: string; params?: unknown }

class HttpError extends Error {
  readonly status: number;
  constructor(status: number) { super(`HTTP ${status}`); this.status = status; }
}

export class McpBridge {
  private server: Server | undefined;
  private port = 0;
  private readonly open = new Set<ServerResponse>();
  private readonly handshakes = new Set<string>();
  private readonly router: BridgeRouter;
  private readonly keepAliveMs: number;

  constructor(router: BridgeRouter, options: { keepAliveMs: number }) {
    this.router = router;
    this.keepAliveMs = options.keepAliveMs;
  }

  get url() { return `http://127.0.0.1:${this.port}/mcp`; }

  async start() {
    if (this.server) return;
    const server = createServer({ headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 1_000 }, (req, res) => {
      req.on("error", () => res.destroy());
      res.on("error", () => res.destroy());
      void this.handle(req, res).catch((error: unknown) => {
        if (res.headersSent || res.destroyed) { res.destroy(); return; }
        res.writeHead(error instanceof HttpError ? error.status : 500, { connection: "close" });
        res.end(() => res.destroy());
      });
    });
    server.on("error", () => {});
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
  }

  async close() {
    const server = this.server;
    this.server = undefined;
    for (const res of this.open) res.destroy();
    this.open.clear();
    this.handshakes.clear();
    if (server) await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  }

  /** Whether the agent completed the authorized MCP initialize handshake for this tenant. */
  hasHandshake(tenantKey: string) { return this.handshakes.has(tenantKey); }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    let url: URL;
    try { url = new URL(req.url ?? "/", "http://127.0.0.1"); } catch { throw new HttpError(400); }
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments[0] !== "mcp" || segments.length !== 2) { res.writeHead(segments[0] === "mcp" ? 401 : 404).end(); return; }
    const tenantKey = segments[1]!;
    const authorization = req.headers.authorization;
    if (!this.router.authorize(tenantKey, authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined)) { res.writeHead(401).end(); return; }
    if (req.method === "DELETE") { res.writeHead(200).end(); return; }
    if (req.method !== "POST") { res.writeHead(405, { allow: "POST, DELETE" }).end(); return; }
    let body: unknown;
    try { body = JSON.parse(await readBody(req)); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      writeJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const requests = (Array.isArray(body) ? body : [body]).filter((m): m is RpcRequest =>
      isRecord(m) && typeof m.method === "string" && m.id !== undefined && m.id !== null);
    if (!requests.length) { res.writeHead(202).end(); return; }
    if (requests.length === 1 && requests[0]!.method === "tools/call") { await this.handleCall(res, requests[0]!, tenantKey); return; }
    const replies = requests.map((r) => this.answer(r, tenantKey));
    writeJson(res, 200, Array.isArray(body) ? replies : replies[0]);
  }

  private answer(request: RpcRequest, tenantKey: string): unknown {
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: request.id, result });
    switch (request.method) {
      case "initialize": {
        const params = isRecord(request.params) ? request.params : {};
        this.handshakes.add(tenantKey);
        return reply({
          protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "pi", version: "1.0.0" },
          instructions: this.router.instructions ?? "Tools of the Pi session. Every call is executed by the harness under its own permission policy.",
        });
      }
      case "ping": return reply({});
      case "tools/list": return reply({ tools: this.router.listTools(tenantKey) });
      case "resources/list": return reply({ resources: [] });
      case "resources/templates/list": return reply({ resourceTemplates: [] });
      case "prompts/list": return reply({ prompts: [] });
      case "tools/call": return { jsonrpc: "2.0", id: request.id, error: { code: -32600, message: "tools/call must be sent alone" } };
      default: return { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `Method not found: ${request.method}` } };
    }
  }

  private async handleCall(res: ServerResponse, request: RpcRequest, tenantKey: string) {
    const params = isRecord(request.params) ? request.params : {};
    const meta = isRecord(params._meta) ? params._meta : {};
    const name = typeof params.name === "string" ? params.name : "";
    const progressToken = meta.progressToken;
    if (res.destroyed || res.closed) return;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive" });
    res.flushHeaders();
    this.open.add(res);
    const controller = new AbortController();
    let settled = false;
    let ticks = 0;
    const keepAlive = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(": keepalive\n\n");
        if (typeof progressToken === "string" || typeof progressToken === "number") {
          writeEvent(res, { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: ++ticks, message: "Pi is running the tool" } });
        }
      } catch { clearInterval(keepAlive); }
    }, this.keepAliveMs);
    keepAlive.unref();
    const onClose = () => {
      this.open.delete(res);
      clearInterval(keepAlive);
      if (!settled) controller.abort(new Error("MCP client closed the tool call"));
    };
    res.on("close", onClose);
    let result: BridgeToolResult;
    try {
      result = await this.router.callTool({
        tenantKey, name, signal: controller.signal,
        conversationId: typeof meta[CONVERSATION_META_KEY] === "string" ? meta[CONVERSATION_META_KEY] as string : undefined,
        arguments: isRecord(params.arguments) ? params.arguments : {},
      });
    } catch (error) {
      result = { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
    } finally {
      settled = true;
      clearInterval(keepAlive);
    }
    if (!res.writableEnded && !res.destroyed) {
      writeEvent(res, { jsonrpc: "2.0", id: request.id, result });
      res.end();
    }
    this.open.delete(res);
    res.off("close", onClose);
  }
}

async function readBody(req: IncomingMessage) {
  if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) throw new HttpError(413);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += (chunk as Buffer).length;
    if (bytes > MAX_BODY_BYTES) throw new HttpError(413);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeJson(res: ServerResponse, status: number, value: unknown) {
  const body = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function writeEvent(res: ServerResponse, value: unknown) {
  res.write(`event: message\ndata: ${JSON.stringify(value)}\n\n`);
}

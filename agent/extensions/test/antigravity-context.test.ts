import assert from "node:assert/strict";
import { test } from "node:test";
import { rmSync, mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DefaultResourceLoader, initTheme, SessionManager, SettingsManager, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { completedDispatch, pendingNotices, resumeLink } from "../antigravity-native/resume.ts";
import { AntigravitySession, compactTool, deniedKind, planTools } from "../antigravity-native/delegate.ts";

const exposure = (name: string, value: string) => ({ name, exposure: value });
const fakeTool = (name: string, description = `${name} tool.`, parameters: Record<string, unknown> = { type: "object", properties: {} }) =>
  ({ name, label: name, description, parameters, execute: async () => ({ content: [] }) });
const toolCtx = (tools: ReturnType<typeof fakeTool>[]) => ({ tools } as unknown as ExtensionToolContext);

test("compactTool keeps the schema contract while fitting agy's eager size", () => {
  const long = "Start a specialist in an isolated session. " + "Detailed routing guidance sentence. ".repeat(60);
  const raw = { name: "task_start", description: long, inputSchema: {
    type: "object", required: ["agent", "prompt"],
    properties: {
      agent: { type: "string", description: "Agent to run. " + "One of many specialists. ".repeat(20) },
      context: { type: "string", enum: ["fresh", "fork"], description: "Context mode. ".repeat(30) },
      prompt: { type: "string", description: "Complete work order. ".repeat(30) },
    },
  } };
  const small = compactTool(raw);
  const bytes = Buffer.byteLength(JSON.stringify({ name: small.name, description: small.description, parameters: small.inputSchema }));
  assert.ok(bytes <= 900, `compacted to ${bytes} bytes`);
  assert.match(small.description, /^Start a specialist in an isolated session\./);
  const schema = small.inputSchema as { required: string[]; properties: Record<string, { type: string; enum?: string[] }> };
  assert.deepEqual(schema.required, ["agent", "prompt"]);
  assert.deepEqual(Object.keys(schema.properties), ["agent", "context", "prompt"]);
  assert.deepEqual(schema.properties.context!.enum, ["fresh", "fork"]);
  const tiny = { name: "todo_read", description: "Read todos.", inputSchema: { type: "object", properties: {} } };
  assert.equal(compactTool(tiny), tiny, "small tools pass through unchanged");
});

test("planTools exports the active Pi tool policy without agy-native duplicates and keeps the rest reachable", () => {
  const big = (name: string) => fakeTool(name, `${name}. ` + "Long guidance. ".repeat(200), { type: "object", properties: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`p${i}`, { type: "string", description: "x".repeat(200) }])) });
  const fillers = Array.from({ length: 120 }, (_, i) => big(`filler_${i}`));
  const tools = [fakeTool("read"), fakeTool("edit"), fakeTool("bash"), fakeTool("tool_search"), fakeTool("antigravity_acp_turn"),
    big("task_start"), fakeTool("task_wait"), fakeTool("codemode"), fakeTool("memory_write"), fakeTool("computer_use_click"), fakeTool("inactive_direct"), ...fillers];
  const meta = [
    ...tools.map(tool => exposure(tool.name, "direct")),
    exposure("computer_use_click", "deferred"),
    { name: "memory_write", exposure: "direct", promptGuidelines: ["Store durable facts only."] },
  ];
  const active = tools.map(tool => tool.name).filter(name => name !== "inactive_direct");
  const plan = planTools(toolCtx(tools), meta, active);
  const names = plan.tools.map(tool => tool.name);
  for (const hidden of ["read", "edit", "tool_search", "antigravity_acp_turn", "computer_use_click", "inactive_direct"]) assert.ok(!names.includes(hidden), hidden);
  for (const kept of ["bash", "task_start", "task_wait", "codemode", "memory_write", "pi_await_result"]) assert.ok(names.includes(kept), kept);
  const total = plan.tools.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema })), 0);
  assert.ok(total <= 40_000, `exported schemas stay within the eager budget (${total} bytes)`);
  assert.ok(plan.tools.every(tool => Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema })) <= 900));
  assert.ok(plan.viaCodemode.includes("computer_use_click"), "deferred tools stay reachable through codemode");
  assert.ok(plan.viaCodemode.some(name => name.startsWith("filler_")), "budget overflow falls back to codemode");
  assert.ok(!plan.viaCodemode.includes("read"), "agy-native duplicates are not advertised");
  assert.deepEqual(plan.guidelines, ["Store durable facts only."]);
  assert.ok(plan.full.some(tool => tool.name === "task_start" && tool.description.includes("Long guidance")));

  const withoutCodemode = planTools(toolCtx(tools), meta, active.filter(name => name !== "codemode"));
  assert.deepEqual(withoutCodemode.viaCodemode, []);
  assert.ok(fillers.every(tool => withoutCodemode.tools.some(item => item.name === tool.name)), "without codemode no callable tool is dropped");
  assert.deepEqual(planTools(toolCtx([]), [], []).tools, [], "no tools means no MCP server");
});

test("worker notices reach the next Antigravity turn once, and survive a failed turn", () => {
  const manager = SessionManager.inMemory();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const answer = (provider: string) => manager.appendMessage({ role: "assistant", provider, model: "m", api: "a", content: [{ type: "text", text: "done" }], usage, stopReason: "stop", timestamp: Date.now() });
  const turn = (isError = false) => manager.appendMessage({ role: "toolResult", toolCallId: "t", toolName: "antigravity_acp_turn", content: [], isError, timestamp: Date.now() });
  const notice = (text: string, type = "async-task-settled") => manager.appendCustomMessageEntry(type, text, true);
  notice("before the previous model answered");
  answer("openai");
  notice("task_1 settled");
  notice("unrelated", "fusion-sidekick-session");
  assert.deepEqual(pendingNotices(manager.getBranch()), ["task_1 settled"], "first ACP turn starts after the previous model's answer");
  turn(true);
  assert.deepEqual(pendingNotices(manager.getBranch()), ["task_1 settled"], "a failed turn does not consume notices");
  turn();
  answer("agy-acp");
  assert.deepEqual(pendingNotices(manager.getBranch()), [], "a completed turn consumed them");
  notice("task_2 needs supervision", "async-task-recovery");
  assert.deepEqual(pendingNotices(manager.getBranch()), ["task_2 needs supervision"]);
});

test("worker role limits map onto Antigravity action kinds", () => {
  const readOnly = { worker: true, active: ["read", "ffgrep", "codemode"] };
  assert.equal(deniedKind(readOnly, "edit"), "file changes");
  assert.equal(deniedKind(readOnly, "delete"), "file changes");
  assert.equal(deniedKind(readOnly, "execute"), "terminal commands");
  assert.equal(deniedKind(readOnly, "read"), undefined);
  assert.equal(deniedKind({ worker: true, active: ["read", "bash"] }, "execute"), undefined);
  assert.equal(deniedKind({ worker: true, active: ["edit"] }, "move"), undefined);
  assert.equal(deniedKind({ worker: false, active: [] }, "edit"), undefined, "the lead follows its own Pi mode policy");
  assert.equal(deniedKind(undefined, "edit"), undefined);
});

test("a worker turn is cancelled the moment Antigravity starts an action its role forbids", async () => {
  for (const [active, kind, cancelled] of [[["read"], "edit", true], [["read"], "read", false], [["read", "edit"], "edit", false], [["read"], "execute", true]] as const) {
    const session = new AntigravitySession(process.cwd(), [], "", undefined, undefined, { worker: true, active }) as unknown as {
      turn: Record<string, unknown>; onUpdate(update: Record<string, unknown>): void; close(): Promise<void>;
    };
    let stopped = false;
    session.turn = { prompting: true, reply: "", truncated: false, stop: () => { stopped = true; }, update: () => {} };
    session.onUpdate({ sessionUpdate: "tool_call", kind, title: "File guard.txt", status: "in_progress" });
    assert.equal(stopped, cancelled, `${kind} with ${active.join(",")}`);
    assert.equal(typeof session.turn.violation === "string", cancelled);
    if (cancelled) assert.match(String(session.turn.violation), /does not allow/);
    session.turn = undefined as never;
    await session.close();
  }
});

test("native resume links follow the last completed dispatch, not other scopes, abandoned branches or checkpoints", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-agy-resume-"));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  try {
    const manager = SessionManager.create(root, join(root, "sessions"));
    assert.equal(resumeLink(SessionManager.inMemory(), "scope"), undefined);
    const start = manager.appendMessage({ role: "user", timestamp: Date.now(), content: "first turn" });
    const reopen = (scope: string) => {
      const link = resumeLink(SessionManager.open(manager.getSessionFile()!), scope)!;
      try { return link.previous; } finally { link.close(); }
    };
    const bind = (ticket: string) => {
      const link = resumeLink(manager, "scope")!;
      try {
        assert.throws(() => resumeLink(manager, "scope"), /already open/);
        link.bind("native-session", ticket);
      } finally { link.close(); }
    };
    const complete = (ticket: string, checkpoint = false, isError = false) => manager.appendMessage({ role: "toolResult", timestamp: Date.now(), toolCallId: ticket, toolName: "antigravity_acp_turn", content: [], isError, details: { checkpoint } });
    bind("a");
    assert.equal(reopen("scope"), undefined);
    complete("a");
    assert.equal(reopen("scope"), "native-session");
    assert.equal(reopen("changed scope"), undefined);
    manager.branch(start);
    manager.appendMessage({ role: "user", timestamp: Date.now(), content: "alternate branch" });
    assert.equal(reopen("scope"), undefined);
    bind("b"); complete("b", true);
    assert.equal(reopen("scope"), undefined);
    bind("c"); complete("c", false, true);
    assert.equal(completedDispatch(manager, "c"), false);
    assert.equal(reopen("scope"), undefined);
  } finally {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = original;
    rmSync(root, { recursive: true, force: true });
  }
});

test("ACP turn transport is not a general delegation tool and cannot run with a fabricated ticket", async () => {
  const original = process.env.PI_SUBAGENT;
  delete process.env.PI_SUBAGENT; // Loading the extension is offline even for the interactive lead.
  try {
    const loader = new DefaultResourceLoader({
      cwd: process.cwd(), agentDir: resolve("agent"), settingsManager: SettingsManager.inMemory(),
      noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
      additionalExtensionPaths: [resolve("agent/extensions/antigravity-native/index.ts")],
    });
    await loader.reload();
    const loaded = loader.getExtensions();
    assert.deepEqual(loaded.errors, []);
    const extension = loaded.extensions.find(item => item.resolvedPath.endsWith(join("antigravity-native", "index.ts")));
    assert.deepEqual([...extension!.tools.keys()], ["antigravity_acp_turn"]);
    const tool = extension!.tools.get("antigravity_acp_turn")!.definition;
    assert.equal(tool.exposure, "model-only");
    assert.equal(tool.defaultActive, false);
    initTheme("dark", false);
    const renderer = tool.renderResult!;
    for (const [text, checkpoint, isError] of [["Model selection refused", false, true], ["Worker checkpoint reached", true, false]] as const) {
      const row = renderer({ content: [{ type: "text", text }], details: { checkpoint } }, { expanded: false, isPartial: false }, {} as never, { isError } as never);
      assert.ok(row.render(120).join(" ").includes(text));
    }
    for (const provider of ["openai", "agy-acp"]) {
      const ctx = { mode: "tui", hasUI: true, model: { provider, id: "gemini-4-carbon" } } as ExtensionToolContext;
      const result = await tool.execute("invented", { ticket: "invented" }, undefined, undefined, ctx);
      assert.equal(result.isError, true);
      assert.equal(result.terminate, true);
    }
  } finally {
    if (original === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = original;
  }
});

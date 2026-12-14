import assert from "node:assert/strict";
import { test } from "node:test";
import { rmSync, mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { ImageContent, Model } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { completedDispatch, historyHandoff, pendingNotices, resumeLink } from "../antigravity-native/resume.ts";
import { AntigravitySession, compactNestedArgs, compactNestedDetails, compactTool, deniedKind, planTools, TurnError } from "../antigravity-native/delegate.ts";
import installAntigravity from "../antigravity-native/index.ts";
import { TurnActivity } from "../antigravity-native/activity.ts";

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
  const tools = [fakeTool("read"), fakeTool("edit"), fakeTool("bash"), fakeTool("powershell"), fakeTool("tool_search"), fakeTool("antigravity_acp_turn"),
    big("task_start"), fakeTool("task_wait"), fakeTool("codemode"), fakeTool("memory_write"), big("desktop_ui_set"), fakeTool("computer_use_click"), fakeTool("inactive_direct"), ...fillers];
  const meta = [
    ...tools.map(tool => exposure(tool.name, "direct")),
    exposure("computer_use_click", "deferred"),
    { name: "memory_write", exposure: "direct", promptGuidelines: ["Store durable facts only."] },
  ];
  const active = tools.map(tool => tool.name).filter(name => name !== "inactive_direct");
  const plan = planTools(toolCtx(tools), meta, active);
  const names = plan.tools.map(tool => tool.name);
  for (const hidden of ["read", "edit", "bash", "powershell", "tool_search", "antigravity_acp_turn", "computer_use_click", "inactive_direct"]) assert.ok(!names.includes(hidden), hidden);
  for (const kept of ["task_start", "task_wait", "codemode", "memory_write", "desktop_ui_set", "pi_await_result"]) assert.ok(names.includes(kept), kept);
  const total = plan.tools.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema })), 0);
  assert.ok(total <= 40_000, `exported schemas stay within the eager budget (${total} bytes)`);
  assert.ok(plan.tools.every(tool => Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema })) <= 900));
  assert.ok(plan.viaCodemode.includes("computer_use_click"), "deferred tools stay reachable through codemode");
  assert.ok(plan.viaCodemode.some(name => name.startsWith("filler_")), "budget overflow falls back to codemode");
  for (const duplicate of ["read", "bash", "powershell"]) assert.ok(!plan.viaCodemode.includes(duplicate), `${duplicate} is not advertised via codemode`);
  assert.deepEqual(plan.guidelines, ["Store durable facts only."]);
  assert.ok(plan.full.some(tool => tool.name === "task_start" && tool.description.includes("Long guidance")));

  const withoutCodemode = planTools(toolCtx(tools), meta, active.filter(name => name !== "codemode"));
  assert.deepEqual(withoutCodemode.viaCodemode, []);
  assert.ok(fillers.every(tool => withoutCodemode.tools.some(item => item.name === tool.name)), "without codemode no callable tool is dropped");
  assert.deepEqual(planTools(toolCtx([]), [], []).tools, [], "no tools means no MCP server");
});

test("planTools compacts largest non-priority schemas to meet the budget without codemode", () => {
  const parameters = { type: "object", required: ["mode"], properties: { mode: { type: "string", enum: ["on", "off"], description: "Choose a mode. ".repeat(18) } } };
  const description = "Change a setting. ".repeat(12);
  const priority = fakeTool("desktop_ui_set", description.repeat(2), parameters);
  const largest = fakeTool("largest", description.repeat(2), parameters);
  const tools = [priority, ...Array.from({ length: 75 }, (_, i) => fakeTool(`setting_${i}`, description, parameters)), largest];
  const names = tools.map(tool => tool.name);
  const bytes = (tool: { name: string; description: string }, parameters: Record<string, unknown>) =>
    Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, parameters }));
  const originalSizes = tools.map(tool => bytes(tool, tool.parameters));
  assert.ok(originalSizes.every(size => size <= 900), "fixtures fit the first-pass per-tool limit");
  assert.ok(originalSizes.reduce((sum, size) => sum + size, 0) > 40_000, "fixtures exceed the aggregate limit");

  const plan = planTools(toolCtx(tools), [], names);
  assert.deepEqual(plan.tools.map(tool => tool.name), [...names, "pi_await_result"], "all tools are exported in order");
  assert.deepEqual(plan.viaCodemode, []);
  const total = plan.tools.reduce((sum, tool) => sum + bytes(tool, tool.inputSchema), 0);
  assert.ok(total <= 40_000, `exported schemas stay within the eager budget (${total} bytes)`);
  const exportedPriority = plan.tools.find(tool => tool.name === priority.name)!;
  assert.equal(exportedPriority.description, priority.description);
  assert.deepEqual(exportedPriority.inputSchema, parameters);
  const exportedLargest = plan.tools.find(tool => tool.name === largest.name)!;
  assert.ok(exportedLargest.description.length <= 120, "the largest non-priority tool is compacted first");
  assert.deepEqual(exportedLargest.inputSchema, { type: "object", required: ["mode"], properties: { mode: { type: "string", enum: ["on", "off"] } } });
  const changed = tools.filter((tool, i) => bytes(plan.tools[i]!, plan.tools[i]!.inputSchema) < bytes(tool, tool.parameters));
  assert.ok(changed.length > 0 && changed.length < tools.length - 1, "compaction stops once the budget is met");
  assert.deepEqual(plan.full, changed.map(({ name, description }) => ({ name, description })), "second-pass tools retain their full descriptions");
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

test("turns Antigravity has not seen are handed over once when switching from another provider", () => {
  const manager = SessionManager.inMemory();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const user = (text: string) => manager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
  const answer = (provider: string, text: string) => manager.appendMessage({ role: "assistant", provider, model: "gpt", api: "a", content: [{ type: "text", text }], usage, stopReason: "stop", timestamp: Date.now() });
  const dispatch = () => {
    manager.appendMessage({ role: "assistant", provider: "agy-acp", model: "m", api: "a", content: [{ type: "toolCall", id: "t", name: "antigravity_acp_turn", arguments: { ticket: "t" } }], usage, stopReason: "toolUse", timestamp: Date.now() });
  };
  user("what is in config.ts?");
  manager.appendMessage({ role: "assistant", provider: "openai", model: "gpt", api: "a", content: [{ type: "toolCall", id: "r", name: "read", arguments: { path: "config.ts" } }], usage, stopReason: "toolUse", timestamp: Date.now() });
  manager.appendMessage({ role: "toolResult", toolCallId: "r", toolName: "read", content: [{ type: "text", text: "export const port = 8080;" }], isError: false, timestamp: Date.now() });
  answer("openai", "It sets port 8080.");
  user("now change it to 9090");
  dispatch();
  const fresh = historyHandoff(manager.buildContextEntries(), false)!;
  assert.match(fresh, /User: what is in config\.ts\?/);
  assert.match(fresh, /→ read\(\{"path":"config\.ts"\}\)/);
  assert.match(fresh, /← read: export const port = 8080;/);
  assert.match(fresh, /Assistant \(openai\/gpt\):\nIt sets port 8080\./);
  assert.doesNotMatch(fresh, /9090|antigravity_acp_turn/, "the request being dispatched and the transport are not history");
  assert.equal(historyHandoff(manager.buildContextEntries(), true), fresh, "with no completed ACP turn, a resumed conversation gets the same handoff");

  manager.appendMessage({ role: "toolResult", toolCallId: "t", toolName: "antigravity_acp_turn", content: [], isError: false, timestamp: Date.now() });
  answer("agy-acp", "Changed to 9090.");
  user("thanks");
  dispatch();
  assert.equal(historyHandoff(manager.buildContextEntries(), true), undefined, "ordinary native turns carry no handoff");
  assert.match(historyHandoff(manager.buildContextEntries(), false)!, /Changed to 9090\./, "a lost native conversation is handed over in full");

  manager.appendMessage({ role: "toolResult", toolCallId: "t", toolName: "antigravity_acp_turn", content: [], isError: false, timestamp: Date.now() });
  answer("agy-acp", "You're welcome.");
  user("switching to openai: add tests");
  answer("openai", "Added config.test.ts.");
  user("back on agy: run them");
  dispatch();
  const resumed = historyHandoff(manager.buildContextEntries(), true)!;
  assert.match(resumed, /switching to openai: add tests[\s\S]*Added config\.test\.ts\./);
  assert.doesNotMatch(resumed, /You're welcome|port 8080|run them/, "only turns after the last native answer are sent");
  assert.match(historyHandoff(manager.buildContextEntries(), true, 40)!, /\[Older history omitted\][\s\S]*Added config\.test\.ts/, "the budget keeps the newest turns");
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
    session.turn = { prompting: true, reply: "", truncated: false, activity: new TurnActivity(), signal: new AbortController().signal, activePiCalls: 0, touch: () => {}, stop: () => { stopped = true; }, update: () => {} };
    session.onUpdate({ sessionUpdate: "tool_call", kind, title: "File guard.txt", status: "in_progress" });
    assert.equal(stopped, cancelled, `${kind} with ${active.join(",")}`);
    assert.equal(typeof session.turn.violation === "string", cancelled);
    if (cancelled) assert.match(String(session.turn.violation), /does not allow/);
    session.turn = undefined as never;
    await session.close();
  }
});

test("ACP activity keeps concurrent actions distinct without exposing file output, thoughts or duplicate MCP calls", () => {
  const activity = new TurnActivity();
  const tools = new Set(["bash"]);
  const native = (toolCallId: string, title: string | undefined, status: string) => activity.native({
    sessionUpdate: title ? "tool_call" : "tool_call_update", toolCallId, title, status, kind: "read",
    rawOutput: { content: "PRIVATE_FILE_CONTENT" },
  }, tools);
  native("a", "File alpha.ts", "in_progress");
  native("b", "File beta.ts", "in_progress");
  const pending = activity.snapshot();
  native("a", undefined, "completed");
  native("b", undefined, "failed");
  native("c", "Run mcp_pi_bash", "in_progress");
  activity.pi(1, "bash", { command: "pwd" }, "running");
  native("c", undefined, "completed");
  assert.deepEqual(activity.snapshot(true).map(({ title, status }) => [title, status]), [
    ["alpha.ts", "completed"], ["beta.ts", "failed"], ["pwd", "interrupted"],
  ]);
  assert.equal(pending[0]?.status, "running", "earlier snapshots remain valid for live rendering");
  assert.equal(activity.snapshot()[2]?.status, "running");
  assert.doesNotMatch(JSON.stringify(activity.snapshot()), /PRIVATE_FILE_CONTENT/);
  activity.pi(1, "bash", { command: "pwd" }, "completed");
  activity.pi(2, "todo_write", { todos: [{ content: "Fix timeout", status: "in_progress" }, { content: "Run tests", status: "pending" }] }, "completed");
  assert.equal(activity.snapshot().at(-1)?.title, "2 todos · Fix timeout");
  const cwdActivity = new TurnActivity(process.cwd());
  cwdActivity.native({ sessionUpdate: "tool_call", toolCallId: "rel", title: `File /${resolve("agent/SYSTEM.md").replace(/\\/g, "/")}`, status: "completed", kind: "read" }, tools);
  assert.equal(cwdActivity.snapshot()[0]?.title, "agent/SYSTEM.md");
  for (let i = 0; i < 100; i++) native(String(i), `File ${i}`, "completed");
  assert.equal(activity.snapshot().length, 64);
  assert.equal(activity.nativeCalls, 102, "full counter excludes the duplicate MCP projection");
  assert.equal(activity.snapshot().at(-1)?.title, "99");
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
    assert.deepEqual(tool.renderCall!({ ticket: "dispatch-only" }, {} as never, {} as never).render(100), []);
    const renderer = tool.renderResult!;
    const paint = { fg: (_color: string, text: string) => text } as never;
    const ledger = new TurnActivity();
    ledger.pi(1, "bash", { command: "pwd" }, "running");
    const render = (isPartial: boolean) => renderer({ content: [{ type: "text", text: isPartial ? "Live reply" : "Antigravity finished its turn." }], details: { acpActivity: ledger.snapshot(), checkpoint: false } }, { expanded: false, isPartial }, paint, { isError: false } as never).render(70).join("\n");
    assert.match(render(true), /bash\s+pwd\s+\d+ms\n\n\s+│ Live reply/);
    ledger.pi(1, "bash", { command: "pwd" }, "completed");
    assert.match(render(false), /bash\s+pwd\s+\d+ms/);
    assert.doesNotMatch(render(false), /ticket|finished its turn|Live reply/);
    const originalChrome = process.env.PI_UI_CHROME;
    const originalSkin = process.env.PI_UI_SKIN;
    try {
      process.env.PI_UI_CHROME = "1";
      process.env.PI_UI_SKIN = "hal";
      const tokens = { fg: (key: string, value: string) => `[${key}:${value}]` } as never;
      const view = renderer({ content: [], details: { acpActivity: ledger.snapshot() } }, { expanded: false, isPartial: false }, tokens, { isError: false } as never);
      assert.match(view.render(100)[0]!, /^\[success:■\] \[toolTitle:bash\] \[muted:pwd\]\s+\[dim:\s*\d+ms\]$/);
      process.env.PI_UI_CHROME = "0";
      assert.match(view.render(100)[0]!, /^- bash\s+pwd\s+done$/);
    } finally {
      if (originalChrome === undefined) delete process.env.PI_UI_CHROME; else process.env.PI_UI_CHROME = originalChrome;
      if (originalSkin === undefined) delete process.env.PI_UI_SKIN; else process.env.PI_UI_SKIN = originalSkin;
    }
    const legacy = renderer({ content: [], details: { nestedCalls: [{ name: "bash", args: { command: "pwd" }, isError: false }] } },
      { expanded: false, isPartial: false }, paint, { isError: false } as never);
    assert.match(legacy.render(70).join(" "), /bash\s+pwd\s+\d+ms/);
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

test("mid-turn follow-ups use Pi's delivered payload after a checkpoint and after a normal reply", async (t) => {
  const originalSubagent = process.env.PI_SUBAGENT;
  const originalApex = process.env.GOOEYPI_MANAGES_ASK_USER;
  delete process.env.PI_SUBAGENT;
  process.env.GOOEYPI_MANAGES_ASK_USER = "1";
  try {
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    let activeTools = ["bash"];
    let registeredTool: any;
    let registeredProvider: any;
    let nativeTurns = 0;
    const native = t.mock.method(AntigravitySession.prototype, "prompt", async (..._args: Parameters<AntigravitySession["prompt"]>) =>
      ++nativeTurns === 1 ? { text: "Paused", checkpoint: true } : { text: "Done" });

    const api = {
      events: { on() {} },
      on(name: string, fn: (...args: any[]) => any) {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      registerTool(def: any) { registeredTool = def; },
      registerProvider(_name: string, cfg: any) { registeredProvider = cfg; },
      getActiveTools: () => [...activeTools],
      setActiveTools: (names: string[]) => { activeTools = [...names]; },
      getAllTools: () => [],
      registerCommand() {},
    } as any;

    const ctx = {
      mode: "rpc",
      hasUI: true,
      cwd: process.cwd(),
      model: { provider: "agy-acp", id: "gemini-4-neon", api: "antigravity-agent-session", reasoning: true },
      tools: [],
      sessionManager: { getSessionId: () => "sess-1", getSessionFile: () => undefined, getBranch: () => [], buildContextEntries: () => [] },
      ui: { notify() {} },
    } as any;

    installAntigravity(api);
    const emit = (name: string, event: any) => {
      let result: any;
      for (const fn of handlers.get(name) ?? []) result = fn(event, ctx);
      return result;
    };

    // Unrelated extension input is still blocked.
    assert.deepEqual(emit("input", { text: "jev advisory", source: "extension" }), { action: "handled" });

    // Start turn 1 via RPC.
    assert.equal(emit("input", { text: "first prompt", source: "rpc" }), undefined);
    emit("before_agent_start", { messageType: "user", prompt: "first prompt", systemPromptOptions: {} });
    emit("message_start", { message: { role: "user", content: [{ type: "text", text: "first prompt" }], timestamp: 100 } });
    const firstLoadout = registeredTool.prepareLoadout();
    const firstDesc = firstLoadout.descriptions.antigravity_acp_turn as string;
    assert.match(firstDesc, /^Client dispatch /);

    // Pi may clear an earlier queued message before delivering a replacement.
    const withdrawnImage = { type: "image", data: "d2l0aGRyYXdu", mimeType: "image/png" };
    assert.equal(emit("input", { text: "withdrawn", images: [withdrawnImage], source: "rpc", streamingBehavior: "followUp" }), undefined);
    assert.equal(emit("input", { text: "replacement", source: "rpc", streamingBehavior: "followUp" }), undefined);
    const stream1 = registeredProvider.streamSimple(ctx.model, {
      messages: [
        { role: "system", content: "", toolsAdded: [{ name: "antigravity_acp_turn", description: firstDesc, parameters: { type: "object" } }] },
        { role: "user", content: [{ type: "text", text: "first prompt" }], timestamp: 100 },
      ],
    }, { sessionId: "sess-1" });
    const msg1 = await stream1.result();
    assert.equal(msg1.stopReason, "toolUse");
    const ticket1 = msg1.content[0].id as string;

    const firstResult = await registeredTool.execute(ticket1, { ticket: ticket1 }, undefined, undefined, ctx);
    assert.equal(firstResult.details.checkpoint, true);
    assert.equal(firstResult.terminate, true);
    emit("turn_end", { message: msg1, toolResults: [{ ...firstResult, role: "toolResult", toolName: "antigravity_acp_turn", toolCallId: ticket1 }] });
    const secondLoadout = registeredTool.prepareLoadout();
    assert.equal(secondLoadout.hiddenDeclarations, undefined);
    const secondDesc = secondLoadout.descriptions.antigravity_acp_turn as string;
    assert.match(secondDesc, /^Client dispatch /);
    assert.notEqual(secondDesc, firstDesc);

    emit("message_start", { message: { role: "user", content: [{ type: "text", text: "replacement" }], timestamp: 200 } });
    const stream2 = registeredProvider.streamSimple(ctx.model, {
      messages: [
        { role: "system", content: "", toolsAdded: [{ name: "antigravity_acp_turn", description: secondDesc, parameters: { type: "object" } }] },
        { role: "user", content: [{ type: "text", text: "replacement" }], timestamp: 200 },
      ],
    }, { sessionId: "sess-1" });
    const msg2 = await stream2.result();
    assert.equal(msg2.stopReason, "toolUse");
    const ticket2 = msg2.content[0].id as string;

    assert.equal(emit("input", { text: "normal follow-up", source: "rpc", streamingBehavior: "followUp" }), undefined);

    const secondResult = await registeredTool.execute(ticket2, { ticket: ticket2 }, undefined, undefined, ctx);
    assert.deepEqual(native.mock.calls[1]!.arguments[2], [{ type: "text", text: "replacement" }]);
    assert.equal(secondResult.terminate, false);
    const receipt = { ...secondResult, role: "toolResult", toolName: "antigravity_acp_turn", toolCallId: ticket2 };
    emit("turn_end", { message: msg2, toolResults: [receipt] });
    const thirdDesc = registeredTool.prepareLoadout().descriptions.antigravity_acp_turn as string;
    assert.notEqual(thirdDesc, secondDesc);
    const reply = await registeredProvider.streamSimple(ctx.model, { messages: [receipt] }, { sessionId: "sess-1" }).result();
    assert.equal(reply.stopReason, "stop");
    emit("turn_end", { message: reply, toolResults: [] });
    assert.equal(registeredTool.prepareLoadout().descriptions.antigravity_acp_turn, thirdDesc);
    const system = { role: "system", content: "", toolsAdded: [{ name: "antigravity_acp_turn", description: thirdDesc, parameters: { type: "object" } }] };
    const stale = await registeredProvider.streamSimple(ctx.model, { messages: [system] }, { sessionId: "sess-1" }).result();
    assert.equal(stale.stopReason, "error", "A prepared ticket cannot dispatch without a delivered user message");
    const user = { role: "user", content: [{ type: "text", text: "normal follow-up" }], timestamp: 300 };
    emit("message_start", { message: user });
    const third = await registeredProvider.streamSimple(ctx.model, { messages: [system, user] }, { sessionId: "sess-1" }).result();
    assert.equal(third.stopReason, "toolUse");
    const ticket3 = third.content[0].id as string;
    await registeredTool.execute(ticket3, { ticket: ticket3 }, undefined, undefined, ctx);
    assert.deepEqual(native.mock.calls[2]!.arguments[2], [{ type: "text", text: "normal follow-up" }]);
    await emit("session_shutdown", {});
  } finally {
    if (originalSubagent === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = originalSubagent;
    if (originalApex === undefined) delete process.env.GOOEYPI_MANAGES_ASK_USER; else process.env.GOOEYPI_MANAGES_ASK_USER = originalApex;
  }
});

test("Pi retries only pre-dispatch ACP auth failures, with Retry/Cancel, without changing thinking or clearing queues", { timeout: 15_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-agy-rpc-"));
  const originalApex = process.env.GOOEYPI_MANAGES_ASK_USER;
  process.env.GOOEYPI_MANAGES_ASK_USER = "1";
  const settingsManager = SettingsManager.inMemory();
  settingsManager.setImageAutoResize(false);
  const model: Model<"antigravity-agent-session"> = {
    id: "gemini-4-neon", name: "Gemini", api: "antigravity-agent-session", provider: "agy-acp", baseUrl: "acp://local",
    input: ["text", "image"], reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const image: ImageContent = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/6XcAAAAASUVORK5CYII=" };
  let onSuccessfulDispatch: (() => Promise<void>) | undefined;
  const loader = new DefaultResourceLoader({
    cwd: root, agentDir: root, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    extensionFactories: [installAntigravity, pi => {
      pi.on("tool_execution_end", async event => {
        if (event.toolName === "antigravity_acp_turn" && !event.isError) await onSuccessfulDispatch?.();
      });
    }],
  });
  const signal = () => {
    let done!: () => void;
    const promise = new Promise<void>(resolve => { done = resolve; });
    return { promise, resolve: done };
  };
  const dialogOpened = signal();
  const chooseRetry = signal();
  const steerAtDialog = signal();
  const lateRetry = signal();
  const switchAtDialog = signal();
  const replyAfterSwitch = signal();
  const newTurnWithRetainedQueue = signal();
  const retryStarted = signal();
  const cleanupStarted = signal();
  const finishCleanup = signal();
  const redirected = signal();
  let abortObserved = false;
  let calls = 0;
  let dialogs = 0;
  const usage = { input: 300, output: 40, cacheRead: 0, cacheWrite: 0, total: 340, context: 423_230, contextSize: 512_000 };
  const metrics = { elapsedMs: 35, openMs: 3, promptMs: 28, firstAgentChunkMs: 11, nativeCalls: 81, piCalls: 75, piToolMs: 2, usageUpdates: 4, contextEnd: 423_230, contextWindow: 512_000 };
  const native = t.mock.method(AntigravitySession.prototype, "prompt", async (...args: Parameters<AntigravitySession["prompt"]>) => {
    calls++;
    if ([1, 2, 8, 10, 11, 12, 13, 14, 16, 17, 19].includes(calls)) {
      throw new TurnError("Antigravity authentication is required.", { calls: [], partialReply: "", cancelled: false, authRetryable: calls !== 10, metrics });
    }
    if (calls === 20) {
      newTurnWithRetainedQueue.resolve();
      await new Promise<void>(resolve => args[4]!.addEventListener("abort", () => resolve(), { once: true }));
      throw new TurnError("Antigravity turn was cancelled.", { calls: [], partialReply: "", cancelled: true, metrics });
    }
    if (calls === 3) {
      retryStarted.resolve();
      await new Promise<void>(resolve => args[4]!.addEventListener("abort", () => { abortObserved = true; resolve(); }, { once: true }));
      throw new TurnError("Antigravity turn was cancelled.", { calls: [], partialReply: "Partial work", cancelled: true, metrics });
    }
    args[8]?.(512_000);
    redirected.resolve();
    return { text: "Redirect delivered.", usage, metrics };
  });
  const close = AntigravitySession.prototype.close;
  t.mock.method(AntigravitySession.prototype, "close", async function (this: AntigravitySession) {
    if (calls === 3) {
      cleanupStarted.resolve();
      await finishCleanup.promise;
    }
    return close.call(this);
  });
  try {
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({ modelsPath: null, authPath: join(root, "auth.json"), refreshOnCreate: false });
    const { session } = await createAgentSession({ cwd: root, agentDir: root, settingsManager, modelRuntime, model, thinkingLevel: "high", sessionManager: SessionManager.inMemory(root), resourceLoader: loader, noTools: "builtin" });
    try {
      const notices: string[] = [];
      let preserveQueueOnAbort = false;
      const uiContext = {
        notify: (msg: string) => notices.push(msg),
        select: async (title: string, options: string[], opts: { signal: AbortSignal }) => {
          assert.match(title, /Sign in with agy/);
          assert.deepEqual(options, ["Cancel", "Retry"]);
          assert.equal(opts.signal.aborted, false);
          if (++dialogs === 2) return "Cancel";
          if (dialogs === 3) {
            steerAtDialog.resolve();
            await lateRetry.promise;
            assert.ok(opts.signal.aborted, "steering cancels the pending Retry action");
          } else if (dialogs === 4) {
            switchAtDialog.resolve();
            await replyAfterSwitch.promise;
            assert.ok(opts.signal.aborted, "switching models cancels the pending Retry action");
          } else {
            dialogOpened.resolve();
            await chooseRetry.promise;
          }
          return "Retry";
        },
      };
      await session.bindExtensions({ mode: "tui", abortHandler: () => {
        if (!preserveQueueOnAbort) session.clearQueue();
        void session.abort();
      }, uiContext: uiContext as never, onError: error => notices.push(error.error) });
      const run = session.prompt("Original bug report", { images: [image] });
      await Promise.race([dialogOpened.promise, run.then(() => assert.fail(`Expected a Retry action after two auth failures: ${notices.join("; ")}`))]);
      assert.equal(calls, 2, "after one automatic retry, wait for the user");
      assert.notEqual(native.mock.calls[0]!.this, native.mock.calls[1]!.this, "automatic retry starts a fresh ACP transport");
      assert.deepEqual(native.mock.calls[1]!.arguments[2], [{ type: "text", text: "Original bug report" }, image], "automatic retry preserves text and images");
      assert.deepEqual(native.mock.calls[1]!.arguments[2], native.mock.calls[0]!.arguments[2]);
      chooseRetry.resolve();
      await retryStarted.promise;
      assert.deepEqual(native.mock.calls[2]!.arguments[2], native.mock.calls[0]!.arguments[2], "Retry action preserves the same request");
      assert.deepEqual(session.state.messages.filter(m => m.role === "user").map(m => m.content), [native.mock.calls[0]!.arguments[2]], "retries stay inside the turn, not the transcript");
      assert.equal(await session.followUp("Then summarize", [image]), "queued");
      assert.equal(abortObserved, false, "a normal follow-up does not interrupt the retry");
      assert.equal(await session.steer("Use a machinist now"), "queued");
      await cleanupStarted.promise;
      assert.equal(abortObserved, true);
      assert.equal(calls, 3, "redirect waits for cancellation cleanup, not for the original answer");
      finishCleanup.resolve();
      await redirected.promise;
      await run;
      assert.equal(calls, 5);
      assert.deepEqual(native.mock.calls[4]!.arguments[2], [{ type: "text", text: "Then summarize" }, ...native.mock.calls[0]!.arguments[2].slice(1)]);
      assert.match((native.mock.calls[3]!.arguments[2][0] as { text: string }).text, /Interrupted request:\nOriginal bug report[\s\S]+Latest user direction \(takes precedence\):\nUse a machinist now/);
      assert.deepEqual(native.mock.calls[3]!.arguments[2].slice(1), native.mock.calls[1]!.arguments[2].slice(1));
      assert.equal(native.mock.calls[3]!.arguments[1], "high");
      assert.equal(session.thinkingLevel, "high");
      assert.deepEqual(session.getContextUsage(), { tokens: 423_230, contextWindow: 512_000, percent: 423_230 / 512_000 * 100 });
      const finalReceipt = session.sessionManager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "toolResult").at(-1);
      assert.ok(finalReceipt?.type === "message" && finalReceipt.message.role === "toolResult");
      assert.deepEqual((finalReceipt.message.details as { acpMetrics?: unknown })?.acpMetrics, metrics);
      assert.ok(notices.some(n => n.includes("Stopping the active Antigravity turn")));
      onSuccessfulDispatch = async () => {
        onSuccessfulDispatch = undefined;
        assert.equal(await session.steer("Direction after ACP has answered"), "queued");
      };
      await session.prompt("Complete this normally");
      assert.equal(calls, 7, "Pi must dispatch a steer delivered during the preceding answer");
      assert.deepEqual(native.mock.calls[6]!.arguments[2], [{ type: "text", text: "Direction after ACP has answered" }]);
      await session.prompt("Recover automatically");
      assert.equal(calls, 9);
      assert.equal(dialogs, 1, "successful automatic retry does not open a dialog");
      const automaticReceipt = session.sessionManager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "toolResult").at(-1);
      assert.ok(automaticReceipt?.type === "message" && automaticReceipt.message.role === "toolResult");
      assert.deepEqual((automaticReceipt.message.details as { acpMetrics?: unknown })?.acpMetrics, { ...metrics, authRetries: 1, priorAuthMs: metrics.elapsedMs });
      await session.prompt("Auth error after dispatch");
      assert.equal(calls, 10, "a dispatched request is never replayed");
      assert.equal(dialogs, 1);
      await session.prompt("Dismiss auth retry");
      assert.equal(calls, 12, "Cancel stops recovery after the automatic retry");
      assert.equal(dialogs, 2);
      const waitingForSignIn = session.prompt("Steer instead of retrying");
      await Promise.race([steerAtDialog.promise, waitingForSignIn.then(() => assert.fail("Expected a Retry action before steering"))]);
      assert.equal(await session.steer("Do this instead"), "queued");
      lateRetry.resolve();
      await waitingForSignIn;
      assert.equal(calls, 15, "a late Retry response cannot replay the cancelled turn");
      assert.match((native.mock.calls[14]!.arguments[2][0] as { text: string }).text, /Latest user direction \(takes precedence\):\nDo this instead$/);
      // Managed RPC can leave aborted messages in the queue. Keep those messages but do not send them to B.
      preserveQueueOnAbort = true;
      const earlierLeaf = session.sessionManager.getLeafId()!;
      const switching = session.prompt("Switch models during recovery");
      await Promise.race([switchAtDialog.promise, switching.then(() => assert.fail("Expected a Retry action before switching models"))]);
      assert.equal(await session.followUp("Queue belongs to A", [image]), "queued");
      await session.setModel({ ...model, id: "model-b", contextWindow: 1_048_576 });
      replyAfterSwitch.resolve();
      await switching;
      assert.equal(calls, 17, "neither retry nor queued work may cross to B");
      assert.deepEqual(session.getFollowUpMessages(), ["Queue belongs to A"]);
      await session.prompt("Try B with A's queue still present");
      assert.equal(calls, 17);
      assert.ok(notices.some(n => n.includes("Queued messages belong to the previous Antigravity model")));
      await session.setModel(model);
      const recoveryLeaf = session.sessionManager.getLeafId();
      assert.equal((await session.navigateTree(earlierLeaf)).cancelled, true, "restoring A must not let its queued work cross branches");
      assert.equal(session.sessionManager.getLeafId(), recoveryLeaf);
      assert.deepEqual(session.getFollowUpMessages(), ["Queue belongs to A"]);
      session.clearQueue();
      assert.equal((await session.navigateTree(earlierLeaf)).cancelled, false, "the retained queue was the only navigation blocker");
      await session.setModel({ ...model, id: "model-b", contextWindow: 1_048_576 });
      await session.prompt("New request for B");
      assert.equal(calls, 18);
      assert.equal(native.mock.calls[17]!.arguments[0], "model-b");
      assert.deepEqual(native.mock.calls[17]!.arguments[2], [{ type: "text", text: "New request for B" }]);
      const backoff = signal();
      const unsubscribe = session.subscribe(event => {
        if (event.type === "tool_execution_update" && event.toolName === "antigravity_acp_turn"
          && event.partialResult.content.some((part: { type: string; text?: string }) => part.type === "text" && part.text?.includes("Retrying once"))) backoff.resolve();
      });
      try {
        const stopping = session.prompt("Stop during backoff");
        await Promise.race([backoff.promise, stopping.then(() => assert.fail("Expected an automatic retry backoff"))]);
        assert.equal(await session.followUp("Retain after stop", [image]), "queued");
        await session.abort();
        await stopping;
        assert.equal(calls, 19, "Stop must cancel the automatic retry during backoff");
        assert.equal(dialogs, 4);
        assert.deepEqual(session.getFollowUpMessages(), ["Retain after stop"]);
        assert.equal((await session.navigateTree(earlierLeaf)).cancelled, true, "Stop on the same model also protects the retained queue");
        const resuming = session.prompt("Continue on the original model");
        await Promise.race([newTurnWithRetainedQueue.promise, resuming.then(() => assert.fail("Expected a new request on the original model"))]);
        await session.setModel(model);
        await resuming;
        assert.equal(calls, 20, "the queue is still pinned even when the current request did not fail auth");
        assert.deepEqual(session.getFollowUpMessages(), ["Retain after stop"]);
        session.clearQueue();
      } finally {
        unsubscribe();
      }
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      assert.equal(session.getContextUsage()?.contextWindow, 1_048_576, "the live window is scoped to the open session");
    } finally {
      chooseRetry.resolve();
      lateRetry.resolve();
      replyAfterSwitch.resolve();
      finishCleanup.resolve();
      await session.abort();
      session.dispose();
    }
  } finally {
    if (originalApex === undefined) delete process.env.GOOEYPI_MANAGES_ASK_USER; else process.env.GOOEYPI_MANAGES_ASK_USER = originalApex;
    rmSync(root, { recursive: true, force: true });
  }
});

test("nested Pi tool calls preserve bounded args and compact task worker details", () => {
  const longPrompt = "Inspect every module. ".repeat(150);
  const args = compactNestedArgs("task_start", { agent: "oracle", model: "openai/gpt-6.2-astra", thinking: "xhigh", prompt: longPrompt });
  assert.equal(args.agent, "oracle");
  assert.equal(args.model, "openai/gpt-6.2-astra");
  assert.ok(typeof args.prompt === "string" && args.prompt.length <= 1_024);

  const bigDetails = {
    worker: {
      id: "task_2",
      instanceId: "inst-1",
      lifecycle: "settled",
      generation: 1,
      sessionFile: "C:/tmp/worker.jsonl",
      model: "openai/gpt-6.2-astra",
      thinking: "xhigh",
      hugeBlob: "x".repeat(6_000),
    },
  };
  const compact = compactNestedDetails("task_start", bigDetails);
  assert.deepEqual(compact, {
    worker: {
      id: "task_2",
      instanceId: "inst-1",
      lifecycle: "settled",
      generation: 1,
      sessionFile: "C:/tmp/worker.jsonl",
      model: "openai/gpt-6.2-astra",
      thinking: "xhigh",
    },
  });
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
  const summary = compactNestedArgs("bash", { command: '"\\界'.repeat(2_500) });
  assert.ok(typeof summary.summary === "string" && bytes(summary) <= 2_048);
  const workers = Array.from({ length: 100 }, (_, i) => ({ ...bigDetails.worker, id: `task_${i}`, killReason: "界".repeat(40) }));
  const listDetails = compactNestedDetails("task_list", { list: { total: workers.length, workers } });
  assert.ok(listDetails && bytes(listDetails) <= 4_096);
  const list = listDetails.list as { total: number; workers: Array<{ id: string }> };
  assert.equal(list.total, workers.length);
  assert.equal(list.workers[0]?.id, "task_0");
  assert.ok(list.workers.length < list.total);
  assert.equal(compactNestedDetails("task_wait", { worker: { id: "x".repeat(5_000) } }), undefined);
});

test("settled workers, bg processes, /browser, /deploy, and TurnError partial replies work on agy-acp", async (t) => {
  const originalSubagent = process.env.PI_SUBAGENT;
  const originalApex = process.env.GOOEYPI_MANAGES_ASK_USER;
  delete process.env.PI_SUBAGENT;
  process.env.GOOEYPI_MANAGES_ASK_USER = "1";
  try {
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const eventHandlers = new Map<string, Array<(...args: any[]) => any>>();
    let activeTools = ["bash"];
    let registeredTool: any;
    let registeredProvider: any;
    let callNum = 0;
    t.mock.method(AntigravitySession.prototype, "prompt", async () => {
      if (++callNum === 1) return { text: "Handled wakeup" };
      throw new TurnError("Antigravity turn was cancelled.", {
        calls: [{ id: "1", name: "task_wait", args: { id: "task_7" }, text: "ok", isError: false, durationMs: 500 }],
        partialReply: "Partial progress before cancel",
        cancelled: true,
      });
    });
    const api = {
      events: {
        on(name: string, fn: (...args: any[]) => any) {
          const list = eventHandlers.get(name) ?? [];
          list.push(fn);
          eventHandlers.set(name, list);
        },
        emit(name: string, payload: unknown) {
          for (const fn of eventHandlers.get(name) ?? []) fn(payload);
        },
      },
      on(name: string, fn: (...args: any[]) => any) {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      registerTool(def: any) { registeredTool = def; },
      registerProvider(_name: string, cfg: any) { registeredProvider = cfg; },
      getActiveTools: () => [...activeTools],
      setActiveTools: (names: string[]) => { activeTools = [...names]; },
      getAllTools: () => [],
      registerCommand() {},
      sendUserMessage() {},
    } as any;
    const ctx = {
      mode: "rpc", hasUI: true, cwd: process.cwd(),
      model: { provider: "agy-acp", id: "gemini-4-neon", api: "antigravity-agent-session", reasoning: true },
      tools: [],
      sessionManager: { getSessionId: () => "sess-wake", getSessionFile: () => undefined, getBranch: () => [], buildContextEntries: () => [] },
      ui: { notify() {} },
    } as any;
    installAntigravity(api);
    const emit = (name: string, event: any) => {
      let result: any;
      for (const fn of handlers.get(name) ?? []) result = fn(event, ctx);
      return result;
    };

    // Allowed custom trigger (async-task-settled) arms and runs a turn.
    const settledMsg = { role: "custom", customType: "async-task-settled", content: "task_1 settled", timestamp: 500 };
    emit("before_agent_start", { messageType: "custom", message: settledMsg, systemPromptOptions: {} });
    emit("message_start", { message: settledMsg });
    const desc1 = registeredTool.prepareLoadout().descriptions.antigravity_acp_turn as string;
    const loadout = { role: "system", content: "", toolsAdded: [{ name: "antigravity_acp_turn", description: desc1, parameters: { type: "object" } }] };
    const receipt = emit("message_end", { message: settledMsg }).message;
    const [notice] = emit("context_with_system", { messages: [{ ...receipt, timestamp: 520 }] }).messages;
    const projected = { role: "user", content: [{ type: "text", text: notice.content }], timestamp: 520 };
    const stale = await registeredProvider.streamSimple(ctx.model, {
      messages: [{ ...projected, content: [{ type: "text", text: "task_1 settled" }] }, { role: "assistant", content: [] }, loadout],
    }, { sessionId: "sess-wake" }).result();
    assert.equal(stale.stopReason, "error", "a matching notice from a previous turn cannot satisfy the current ticket");
    const msg1 = await registeredProvider.streamSimple(ctx.model, {
      messages: [loadout, projected],
    }, { sessionId: "sess-wake" }).result();
    assert.equal(msg1.stopReason, "toolUse");
    const res1 = await registeredTool.execute(msg1.content[0].id, { ticket: msg1.content[0].id }, undefined, undefined, ctx);
    assert.equal(res1.isError, false);

    // /deploy extension handoff passes input guard when allow-listed, and TurnError preserves partialReply + nestedCalls.
    api.events.emit("pi:antigravity:allow-extension-input", { text: "Deploy prompt" });
    assert.equal(emit("input", { text: "Deploy prompt", source: "extension" }), undefined);
    emit("before_agent_start", { messageType: "user", prompt: "Deploy prompt", systemPromptOptions: {} });
    emit("message_start", { message: { role: "user", content: [{ type: "text", text: "Deploy prompt" }], timestamp: 600 } });
    const desc2 = registeredTool.prepareLoadout().descriptions.antigravity_acp_turn as string;
    const msg2 = await registeredProvider.streamSimple(ctx.model, {
      messages: [
        { role: "system", content: "", toolsAdded: [{ name: "antigravity_acp_turn", description: desc2, parameters: { type: "object" } }] },
        { role: "user", content: [{ type: "text", text: "Deploy prompt" }], timestamp: 600 },
      ],
    }, { sessionId: "sess-wake" }).result();
    const res2 = await registeredTool.execute(msg2.content[0].id, { ticket: msg2.content[0].id }, undefined, undefined, ctx);
    assert.equal(res2.isError, true);
    assert.match(res2.content[0].text, /Partial progress before cancel/);
    assert.match(res2.content[0].text, /Antigravity turn was cancelled/);
    assert.equal(res2.details.nestedCalls?.length, 1);
    assert.equal(res2.details.nestedCalls?.[0]?.name, "task_wait");
    await emit("session_shutdown", {});
  } finally {
    if (originalSubagent === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = originalSubagent;
    if (originalApex === undefined) delete process.env.GOOEYPI_MANAGES_ASK_USER; else process.env.GOOEYPI_MANAGES_ASK_USER = originalApex;
  }
});

/** Mimics agy 1.5.23 as observed live: a second session/prompt ends the open one with end_turn and carries the turn; session/cancel answers `cancelled`. */
class FakeAgy {
  readonly prompts: { params: { prompt: unknown[] }; settle(result: unknown): void; fail(error: Error): void; open: boolean }[] = [];
  readonly notes: string[] = [];
  isClosed = false;
  closeOnCancel = false;
  private live() { return this.prompts.filter(prompt => prompt.open).at(-1); }
  request(method: string, params: any) {
    if (method === "session/set_config_option") return Promise.resolve({ configOptions: [{ id: "model", currentValue: params.value, options: [{ value: "m1" }] }] });
    if (method === "session/close") return Promise.resolve({});
    if (method !== "session/prompt") return Promise.reject(new Error(`unexpected ${method}`));
    this.live()?.settle({ stopReason: "end_turn" });
    return new Promise((resolve, reject) => {
      const entry = { params, open: true,
        settle: (result: unknown) => { entry.open = false; resolve(result); },
        fail: (error: Error) => { entry.open = false; reject(error); } };
      this.prompts.push(entry);
    });
  }
  notify(method: string) {
    this.notes.push(method);
    if (method !== "session/cancel") return;
    if (this.closeOnCancel) this.close(new Error("ACP process exited."));
    else this.live()?.settle({ stopReason: "cancelled" });
  }
  close(error: Error) {
    this.isClosed = true;
    for (const prompt of this.prompts) if (prompt.open) prompt.fail(error);
  }
}

function fakeSession(agy: FakeAgy, promptSteer = true) {
  const session = new AntigravitySession(process.cwd(), []);
  Object.assign(session, { peer: agy, sessionId: "native-1", starting: Promise.resolve(), model: { id: "model", options: [{ value: "m1" }] }, promptSteer, acceptsImages: true });
  return session;
}
const chunk = (session: AntigravitySession, text: string) =>
  (session as unknown as { onUpdate(update: Record<string, unknown>): void }).onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const until = async (ready: () => boolean) => { while (!ready()) await new Promise(resolve => setImmediate(resolve)); };

test("ACP steering joins the running native turn instead of ending it", async () => {
  const agy = new FakeAgy();
  const session = fakeSession(agy);
  const bound: string[] = [];
  const answer = session.prompt("m1", undefined, [{ type: "text", text: "List birds" }], {} as never, undefined, () => {}, id => bound.push(id));
  assert.equal(session.steer([{ type: "text", text: "Only seabirds" }]), true, "direction given before the prompt is sent joins it");
  await until(() => agy.prompts.length === 1);
  assert.deepEqual(agy.prompts[0]!.params.prompt, [{ type: "text", text: "List birds" }, { type: "text", text: "Only seabirds" }]);
  chunk(session, "1. Gannet\n");
  assert.equal(session.steer([{ type: "text", text: "Now three fish" }]), true);
  assert.equal(agy.prompts[0]!.open, false, "agy ends the open prompt when steered");
  assert.equal(agy.prompts.length, 2);
  chunk(session, "Salmon, Tuna, Cod");
  agy.prompts[1]!.settle({ stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 30, thoughtTokens: 20, totalTokens: 130 } });
  const result = await answer;
  assert.equal(result.text, "1. Gannet\nSalmon, Tuna, Cod");
  assert.equal(result.metrics?.steers, 1);
  assert.equal(result.usage?.output, 30, "agy's outputTokens already include thoughts");
  assert.deepEqual(agy.notes, [], "steering never cancels");
  assert.deepEqual(bound, ["native-1"]);
  assert.equal(session.isClosing, false);
  assert.equal(session.steer([{ type: "text", text: "late" }]), false, "a settled turn takes no steering");

  const older = fakeSession(new FakeAgy(), false);
  const olderAgy = (older as unknown as { peer: FakeAgy }).peer;
  const pendingOlder = older.prompt("m1", undefined, [{ type: "text", text: "Go" }], {} as never, undefined, () => {}, () => {});
  await until(() => olderAgy.prompts.length === 1);
  assert.equal(older.steer([{ type: "text", text: "Redirect" }]), false, "agy before 1.5 only queues a second prompt, so Pi interrupts instead");
  olderAgy.prompts[0]!.settle({ stopReason: "end_turn" });
  await pendingOlder;
  await Promise.all([session.close(), older.close()]);
});

test("stopping an ACP turn cancels it natively and keeps the conversation open", async () => {
  const agy = new FakeAgy();
  const session = fakeSession(agy);
  const stop = new AbortController();
  const stopped = session.prompt("m1", undefined, [{ type: "text", text: "Long task" }], {} as never, stop.signal, () => {}, () => {});
  await until(() => agy.prompts.length === 1);
  chunk(session, "Partial");
  stop.abort();
  await assert.rejects(stopped, (error: unknown) => error instanceof TurnError && error.cancelled && error.intact && error.partialReply === "Partial");
  assert.deepEqual(agy.notes, ["session/cancel"]);
  assert.equal(session.isClosing, false, "the ACP process and session stay up");
  const next = session.prompt("m1", undefined, [{ type: "text", text: "Continue" }], {} as never, undefined, () => {}, () => {});
  await until(() => agy.prompts.length === 2);
  agy.prompts[1]!.settle({ stopReason: "end_turn" });
  await next;

  const dying = new FakeAgy();
  dying.closeOnCancel = true;
  const lost = fakeSession(dying);
  const stopLost = new AbortController();
  const failing = lost.prompt("m1", undefined, [{ type: "text", text: "Long task" }], {} as never, stopLost.signal, () => {}, () => {});
  await until(() => dying.prompts.length === 1);
  stopLost.abort();
  await assert.rejects(failing, (error: unknown) => error instanceof TurnError && !error.intact);
  assert.equal(lost.isClosing, true, "without a clean `cancelled` answer Pi stops the ACP process");
  await Promise.all([session.close(), lost.close()]);
});

for (const worker of [false, true]) test(worker ? "late steers preserve the ACP worker's final report" : "Pi delivers steers, redirects and settled notices to the native conversation", { timeout: 15_000 }, async (t) => {
  let install = installAntigravity;
  if (worker) {
    const { PI_SUBAGENT, PI_SUBAGENT_AGENT } = process.env;
    t.after(() => {
      if (PI_SUBAGENT === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = PI_SUBAGENT;
      if (PI_SUBAGENT_AGENT === undefined) delete process.env.PI_SUBAGENT_AGENT; else process.env.PI_SUBAGENT_AGENT = PI_SUBAGENT_AGENT;
    });
    process.env.PI_SUBAGENT = "1";
    process.env.PI_SUBAGENT_AGENT = "scout";
    install = (await import(new URL("../antigravity-native/index.ts?worker", import.meta.url).href)).default;
  }
  const source = worker ? "rpc" : "interactive";
  const root = mkdtempSync(join(tmpdir(), "pi-agy-steer-"));
  const settingsManager = SettingsManager.inMemory();
  settingsManager.setSteeringMode("one-at-a-time");
  const model: Model<"antigravity-agent-session"> = {
    id: "gemini-4-neon", name: "Gemini", api: "antigravity-agent-session", provider: "agy-acp", baseUrl: "acp://local",
    input: ["text", "image"], reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const loader = new DefaultResourceLoader({
    cwd: root, agentDir: root, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    extensionFactories: [install, pi => { pi.on("context", event => {
      if (filterNotices) return { messages: event.messages.filter(m => m.role !== "custom" || m.customType !== "async-task-settled") };
    }); }],
  });
  let filterNotices = false;
  const gate = () => { let open!: () => void; const promise = new Promise<void>(resolve => { open = resolve; }); return { promise, open }; };
  const firstStarted = gate(), steerArrived = gate(), secondStarted = gate(), lateSteer = gate();
  const busy = gate(), finish = gate();
  let steerAccepts = true;
  const sessions: unknown[] = [];
  const steered: unknown[] = [];
  t.mock.method(AntigravitySession.prototype, "steer", (blocks: unknown) => {
    if (!steerAccepts) return false;
    steered.push(blocks);
    if (steered.length === 2) steerArrived.open();
    if (steered.length === 3) lateSteer.open();
    return true;
  });
  const native = t.mock.method(AntigravitySession.prototype, "prompt", async function (this: AntigravitySession, ...args: Parameters<AntigravitySession["prompt"]>) {
    sessions.push(this);
    args[6]("native-1");
    if (sessions.length === 1) {
      firstStarted.open();
      await steerArrived.promise;
      return { text: "Did A with both directions." };
    }
    if (sessions.length === 2) {
      secondStarted.open();
      await new Promise(resolve => args[4]!.addEventListener("abort", resolve, { once: true }));
      throw new TurnError("Antigravity turn was cancelled.", { calls: [], partialReply: "", cancelled: true, intact: true });
    }
    if (sessions.length === 4) {
      await lateSteer.promise;
      throw new TurnError("Antigravity ACP process exited.", { calls: [], partialReply: "", cancelled: false });
    }
    if (sessions.length === 8) { busy.open(); await finish.promise; }
    return { text: sessions.length === 3 ? "Doing D." : "Doing F." };
  });
  try {
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({ modelsPath: null, authPath: join(root, "auth.json"), refreshOnCreate: false });
    const { session } = await createAgentSession({ cwd: root, agentDir: root, settingsManager, modelRuntime, model, thinkingLevel: "high", sessionManager: SessionManager.inMemory(root), resourceLoader: loader, noTools: "builtin" });
    try {
      const notices: string[] = [];
      await session.bindExtensions({ mode: worker ? "rpc" : "tui", abortHandler: () => { session.clearQueue(); void session.abort(); }, uiContext: { notify: (msg: string) => notices.push(msg) } as never, onError: error => notices.push(error.error) });
      const userTexts = () => session.state.messages.filter(m => m.role === "user").map(m => (m.content as { type: string; text?: string }[]).map(part => part.text).join(""));
      const lastReply = () => { const last = session.state.messages.at(-1); return last?.role === "assistant" ? last.content.map(part => part.type === "text" ? part.text : "").join("") : undefined; };

      const first = session.prompt("Do A", { source });
      await firstStarted.promise;
      assert.equal(await session.steer("Also B", undefined, { source }), "queued");
      assert.equal(await session.steer("Show previews", undefined, { source }), "queued");
      await first;
      const acknowledgement = session.state.messages.at(-1);
      assert.ok(acknowledgement?.role === "assistant" && acknowledgement.stopReason === "stop", "Pi must finish the late steer normally");
      assert.equal(lastReply(), worker ? "" : "This direction was sent to Antigravity during the preceding turn.");
      assert.equal(acknowledgement.usage.totalTokens, 0, "a local receipt must not report another native inference");
      assert.equal(native.mock.callCount(), 1, "the running ACP turn answers the steer; Pi does not dispatch it again");
      assert.deepEqual(steered, [[{ type: "text", text: "Also B" }], [{ type: "text", text: "Show previews" }]]);
      assert.deepEqual(userTexts(), ["Do A", "Also B", "Show previews"], "both steers stay in the Pi transcript");
      assert.equal(session.state.messages.filter(m => m.role === "assistant" && m.content.some(p => p.type === "text" && p.text === "Did A with both directions.")).length, 1);
      assert.ok(notices.some(n => n.includes("Steering sent to Antigravity")));
      if (worker) {
        const visible = session.state.messages.flatMap(m => m.role === "assistant" ? m.content.flatMap(p => p.type === "text" && p.text ? [p.text] : []) : []);
        assert.equal(visible.at(-1), "Did A with both directions.", "the parent's last nonempty text is the native report");
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        return;
      }

      // A turn that cannot take steering is stopped natively; its conversation takes the redirect.
      steerAccepts = false;
      const second = session.prompt("Do C");
      await secondStarted.promise;
      assert.equal(await session.steer("Do D instead"), "queued");
      await second;
      assert.equal(native.mock.callCount(), 3);
      assert.equal(sessions[2], sessions[1], "the stopped native conversation is reused");
      assert.equal(sessions[1], sessions[0]);
      const redirect = (native.mock.calls[2]!.arguments[2][0] as { text: string }).text;
      assert.match(redirect, /^\[The user stopped your previous turn\.[^\]]*\]\n\nDo D instead$/, "the conversation already holds the stopped request");
      const stoppedReceipt = session.state.messages.find(m => m.role === "toolResult" && m.isError);
      assert.ok(stoppedReceipt?.role === "toolResult");
      assert.equal((stoppedReceipt.details as { acpResumable?: boolean } | undefined)?.acpResumable, true);
      assert.equal(lastReply(), "Doing D.");

      // A steer the failed turn may not have applied is dispatched on its own when Pi delivers it.
      steerAccepts = true;
      const fourth = session.prompt("Do E");
      await until(() => sessions.length === 4);
      assert.equal(await session.steer("Also F"), "queued");
      await fourth;
      assert.equal(native.mock.callCount(), 5);
      assert.deepEqual(native.mock.calls[4]!.arguments[2], [{ type: "text", text: "Also F" }]);
      assert.notEqual(sessions[4], sessions[3], "a failed turn's conversation is not reused");
      assert.equal(lastReply(), "Doing F.");

      // Timestamps and dispatch tickets must not enter the native prompt or reopen the session.
      const content = "Sample completion";
      for (const [i, customType] of ["async-task-settled", "bg-process-settled"].entries()) {
        await session.sendCustomMessage({ customType, content, display: true, details: {} }, { triggerTurn: true });
        assert.equal(native.mock.callCount(), 6 + i, `${customType} must wake the idle lead exactly once`);
        assert.deepEqual(native.mock.calls.at(-1)!.arguments[2], [{ type: "text", text: content }]);
        assert.equal(sessions.at(-1), sessions[4], "wake the existing native conversation");
        assert.equal(lastReply(), "Doing F.");
      }
      await session.sendCustomMessage({ customType: "unrelated-notice", content, display: true, details: {} }, { triggerTurn: true });
      assert.equal(native.mock.callCount(), 7, "the notice type, not the text, authorizes the wake");

      const running = session.prompt("Continue the task");
      await busy.promise;
      await session.sendCustomMessage({ customType: "async-task-recovery", content: "Worker needs attention", display: true, details: {} }, { triggerTurn: true, deliverAs: "steer" });
      finish.open();
      await running;
      assert.equal(native.mock.callCount(), 9, "a queued recovery survives delivery of the preceding ACP answer");
      assert.deepEqual(native.mock.calls.at(-1)!.arguments[2], [{ type: "text", text: "Worker needs attention" }]);

      filterNotices = true;
      await session.sendCustomMessage({ customType: "async-task-settled", content: "Filtered notice", display: true, details: {} }, { deliverAs: "nextTurn" });
      await session.sendCustomMessage({ customType: "browser-handoff", content: "Use the shared tab", display: true, details: {} }, { triggerTurn: true });
      assert.equal(native.mock.callCount(), 10, "the visible notice still runs when another in its batch is filtered");
      assert.deepEqual(native.mock.calls.at(-1)!.arguments[2], [{ type: "text", text: "Use the shared tab" }]);
      await session.sendCustomMessage({ customType: "unrelated-notice", content, display: true, details: {} }, { deliverAs: "nextTurn" });
      await session.sendCustomMessage({ customType: "async-task-settled", content, display: true, details: {} }, { triggerTurn: true });
      assert.equal(native.mock.callCount(), 10, "a same-body unrelated notice cannot replace a filtered authorized notice");
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      await session.abort();
      session.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { rmSync, mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DefaultResourceLoader, initTheme, SessionManager, SettingsManager, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { completedDispatch, pendingNotices, resumeLink } from "../antigravity-native/resume.ts";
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
    const sentUserMessages: Array<{ content: unknown; options: unknown }> = [];
    const notices: string[] = [];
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
      sendUserMessage(content: unknown, options: unknown) {
        sentUserMessages.push({ content, options });
        const text = typeof content === "string"
          ? content
          : (content as Array<{ type: string; text?: string }>).filter(p => p.type === "text").map(p => p.text ?? "").join("\n");
        for (const fn of handlers.get("input") ?? []) {
          fn({ text, source: "extension", streamingBehavior: "followUp" }, ctx);
        }
      },
    } as any;

    const ctx = {
      mode: "rpc",
      hasUI: true,
      cwd: process.cwd(),
      model: { provider: "agy-acp", id: "gemini-4-neon", api: "antigravity-agent-session", reasoning: true },
      tools: [],
      sessionManager: { getSessionId: () => "sess-1", getSessionFile: () => undefined, getBranch: () => [] },
      ui: { notify: (msg: string) => notices.push(msg) },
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

    assert.deepEqual(emit("input", { text: "steered follow-up", source: "rpc", streamingBehavior: "steer" }), { action: "handled" });
    assert.equal(sentUserMessages.length, 1);
    assert.deepEqual(sentUserMessages[0]!.options, { deliverAs: "followUp", expandPromptTemplates: true });
    assert.ok(notices.some(n => n.includes("queued your message")));

    const secondResult = await registeredTool.execute(ticket2, { ticket: ticket2 }, undefined, undefined, ctx);
    assert.deepEqual(native.mock.calls[1]!.arguments[2], [{ type: "text", text: "replacement" }]);
    assert.equal(secondResult.terminate, false);
    const receipt = { ...secondResult, role: "toolResult", toolName: "antigravity_acp_turn", toolCallId: ticket2 };
    emit("turn_end", { message: msg2, toolResults: [receipt] });
    assert.deepEqual(registeredTool.prepareLoadout().hiddenDeclarations, ["antigravity_acp_turn"]);
    const reply = await registeredProvider.streamSimple(ctx.model, { messages: [receipt] }, { sessionId: "sess-1" }).result();
    assert.equal(reply.stopReason, "stop");
    emit("turn_end", { message: reply, toolResults: [] });
    const thirdDesc = registeredTool.prepareLoadout().descriptions.antigravity_acp_turn as string;
    assert.notEqual(thirdDesc, secondDesc);
    const system = { role: "system", content: "", toolsAdded: [{ name: "antigravity_acp_turn", description: thirdDesc, parameters: { type: "object" } }] };
    const stale = await registeredProvider.streamSimple(ctx.model, { messages: [system] }, { sessionId: "sess-1" }).result();
    assert.equal(stale.stopReason, "error", "A prepared ticket cannot dispatch without a delivered user message");
    const user = { role: "user", content: [{ type: "text", text: "steered follow-up" }], timestamp: 300 };
    emit("message_start", { message: user });
    const third = await registeredProvider.streamSimple(ctx.model, { messages: [system, user] }, { sessionId: "sess-1" }).result();
    assert.equal(third.stopReason, "toolUse");
    const ticket3 = third.content[0].id as string;
    await registeredTool.execute(ticket3, { ticket: ticket3 }, undefined, undefined, ctx);
    assert.deepEqual(native.mock.calls[2]!.arguments[2], [{ type: "text", text: "steered follow-up" }]);
    await emit("session_shutdown", {});
  } finally {
    if (originalSubagent === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = originalSubagent;
    if (originalApex === undefined) delete process.env.GOOEYPI_MANAGES_ASK_USER; else process.env.GOOEYPI_MANAGES_ASK_USER = originalApex;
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
      sendUserMessage() {},
    } as any;
    const ctx = {
      mode: "rpc", hasUI: true, cwd: process.cwd(),
      model: { provider: "agy-acp", id: "gemini-4-neon", api: "antigravity-agent-session", reasoning: true },
      tools: [],
      sessionManager: { getSessionId: () => "sess-wake", getSessionFile: () => undefined, getBranch: () => [] },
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
    const msg1 = await registeredProvider.streamSimple(ctx.model, {
      messages: [
        { role: "system", content: "", toolsAdded: [{ name: "antigravity_acp_turn", description: desc1, parameters: { type: "object" } }] },
        { role: "user", content: [{ type: "text", text: "task_1 settled" }], timestamp: 500 },
      ],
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

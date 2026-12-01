import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, rmSync, mkdtempSync, mkdirSync, utimesSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { DefaultResourceLoader, initTheme, SettingsManager, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { ReplayCheckpoints, pruneStaleCheckpoints } from "../antigravity-native/context.ts";
import type { GenerateOptions, RequestMessage } from "../antigravity-native/node_modules/pi-agy-acp/src/protocol.ts";

const user = (id: string, text: string): RequestMessage => ({ id, role: "user", content: [{ type: "text", text }] });
function directory(request: GenerateOptions): string {
  const file = JSON.parse(request.system!.match(/Recovery checkpoint: ("[^\n]+?")\./)![1]);
  const dir = dirname(file);
  assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + "/") || resolve(dir).startsWith(resolve(tmpdir()) + "\\"));
  assert.ok(dir.includes("pi-agy-checkpoint-"));
  return dir;
}

test("checkpoints preserve system instructions and updates without changing their message order", () => {
  const checkpoints = new ReplayCheckpoints();
  const messages: RequestMessage[] = [
    { role: "system", content: [{ type: "text", text: "ROLE_AND_PROFILE" }] },
    user("task", "WORK_ORDER"),
    { role: "system", content: [{ type: "text", text: "UPDATED_MODE" }] },
  ];
  const request = checkpoints.prepare({ model: "test", messages, system: "PAYLOAD_SYSTEM" });
  try {
    assert.equal(request.messages, messages);
    assert.match(request.system!, /PAYLOAD_SYSTEM/);
    assert.match(readFileSync(join(directory(request), "history.json"), "utf8"), /UPDATED_MODE/);
  } finally { rmSync(directory(request), { recursive: true, force: true }); }
});

test("checkpoint stays stable across tool continuations and preserves images without private reasoning", () => {
  const checkpoints = new ReplayCheckpoints();
  const initial: GenerateOptions = { model: "test", sessionId: "lead", system: "MODE", messages: [user("u1", "Do not edit production")] };
  const first = checkpoints.prepare(initial);
  const dir = directory(first);
  const pixels = Buffer.from("offline image bytes");
  try {
    const next = checkpoints.prepare({ ...initial, messages: [...initial.messages,
      { id: "a1", role: "assistant", source: { kind: "model", provider: "test" }, content: [
        { type: "reasoning", text: "PRIVATE_REASONING" },
        { type: "tool-call", id: "call", name: "read", arguments: "{}" },
      ] },
      { id: "t1", role: "tool", toolCallId: "call", content: [{ type: "text", text: "DECISIVE_EVIDENCE" }, { type: "image", data: pixels.toString("base64"), mimeType: "image/png" }] },
    ] });
    assert.equal(next.system, first.system);
    const history = readFileSync(join(dir, "history.json"), "utf8");
    assert.match(history, /DECISIVE_EVIDENCE/);
    assert.doesNotMatch(history, /PRIVATE_REASONING/);
    const image = JSON.parse(history)[2].content[1];
    assert.equal(image.type, "image-file");
    assert.equal(dirname(image.path), dir);
    assert.deepEqual(readFileSync(image.path), pixels);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("compaction retains original task, explicit handoff and pre-reset evidence; worker forks pin the new work order", () => {
  const checkpoints = new ReplayCheckpoints(true);
  const initial: GenerateOptions = { model: "test", sessionId: "worker", system: "WORKER", messages: [user("parent", "Unrelated parent task"), user("unit", "Owned path src/a.ts")] };
  const first = checkpoints.prepare(initial);
  const dir = directory(first);
  try {
    assert.match(first.system!, /Owned path src\/a.ts/);
    assert.doesNotMatch(first.system!, /Unrelated parent task/);
    checkpoints.prepare({ ...initial, messages: [...initial.messages, {
      id: "a1", role: "assistant", source: { kind: "model", provider: "test" },
      content: [{ type: "text", text: '```handoff\n{"findings":"Do not retry migration"}\n```' }],
    }] });
    checkpoints.reset();
    const compacted = checkpoints.prepare({ ...initial, messages: [user("summary", "Compaction summary: validation pending")] });
    assert.equal(compacted.system, first.system);
    assert.match(readFileSync(join(dir, "history-1.json"), "utf8"), /Do not retry migration/);
    const checkpoint = readFileSync(join(dir, "checkpoint.md"), "utf8");
    assert.match(checkpoint, /Do not retry migration/);
    assert.match(checkpoint, /validation pending/);
    assert.equal(readFileSync(join(dir, "task.txt"), "utf8"), "Owned path src/a.ts");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pinned ACP replay remains bounded while large omitted results are fully recoverable by line", async () => {
  const bundleDir = mkdtempSync(join(tmpdir(), "pi-agy-replay-test-"));
  const checkpoints = new ReplayCheckpoints();
  const evidence = "x".repeat(180_000) + "DECISIVE_TAIL";
  const request = checkpoints.prepare({ model: "test", sessionId: "large", system: "MODE", messages: [
    user("original", "MUST_PRESERVE_CONSTRAINT"),
    { id: "large-result", role: "tool", toolCallId: "call", content: [{ type: "text", text: evidence }] },
    user("next", "Continue validation"),
  ] });
  const dir = directory(request);
  try {
    const outfile = join(bundleDir, "history.mjs");
    await build({ entryPoints: ["agent/extensions/antigravity-native/node_modules/pi-agy-acp/src/history.ts"], outfile, bundle: true, platform: "node", format: "esm" });
    const { replayPrompt } = await import(pathToFileURL(outfile).href);
    const replay = JSON.stringify(replayPrompt(request.messages.slice(0, -1), request.messages.slice(-1)));
    assert.match(replay, /omitted|truncated/);
    assert.doesNotMatch(replay, /MUST_PRESERVE_CONSTRAINT/);
    assert.match(request.system!, /MUST_PRESERVE_CONSTRAINT/);
    const history = readFileSync(join(dir, "history.json"), "utf8");
    assert.equal(JSON.parse(history)[1].content[0].text.chunks.join(""), evidence);
    assert.ok(history.split("\n").every(line => Buffer.byteLength(line) < 16_000));
    assert.match(history, /DECISIVE_TAIL/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bundleDir, { recursive: true, force: true });
  }
});

test("sessions are isolated and branch switches do not reuse an abandoned handoff", () => {
  const checkpoints = new ReplayCheckpoints();
  const first = checkpoints.prepare({ model: "test", sessionId: "first", messages: [user("one", "FIRST_TASK"), {
    id: "answer", role: "assistant", source: { kind: "model", provider: "test" },
    content: [{ type: "text", text: '```handoff\n{"findings":"ABANDONED_DECISION"}\n```' }],
  }] });
  const second = checkpoints.prepare({ model: "test", sessionId: "second", messages: [user("two", "SECOND_TASK")] });
  const firstDir = directory(first), secondDir = directory(second);
  try {
    assert.notEqual(firstDir, secondDir);
    assert.doesNotMatch(second.system!, /FIRST_TASK/);
    assert.doesNotMatch(readFileSync(join(secondDir, "checkpoint.md"), "utf8"), /ABANDONED_DECISION/);
    checkpoints.reset(false);
    checkpoints.prepare({ model: "test", sessionId: "first", messages: [user("one", "FIRST_TASK"), user("branch", "Different approach")] });
    assert.doesNotMatch(readFileSync(join(firstDir, "checkpoint.md"), "utf8"), /ABANDONED_DECISION/);
  } finally {
    rmSync(firstDir, { recursive: true, force: true });
    rmSync(secondDir, { recursive: true, force: true });
  }
});

test("anonymous short helper requests skip checkpoint creation and system injection", () => {
  const checkpoints = new ReplayCheckpoints();
  const request: GenerateOptions = {
    model: "test",
    system: "SUMMARIZER",
    messages: [{ role: "system", content: [{ type: "text", text: "SYS" }] }, user("u1", "Summarize")],
  };
  const prepared = checkpoints.prepare(request);
  assert.equal(prepared, request);
  assert.equal(prepared.system, "SUMMARIZER");
});

test("lead checkpoint digest captures recent dialogue without reasoning and instructs relay retrieval", () => {
  const checkpoints = new ReplayCheckpoints();
  const request = checkpoints.prepare({
    model: "test",
    sessionId: "lead-digest",
    messages: [
      user("u1", "Start live SSH test"),
      {
        id: "a1", role: "assistant", source: { kind: "model", provider: "test" },
        content: [{ type: "reasoning", text: "HIDDEN_THOUGHT" }, { type: "text", text: "Connected and verified auth handshake." }],
      },
      user("u2", "Now test saved password"),
    ],
  });
  const dir = directory(request);
  try {
    assert.match(request.system!, /mcp_pi_pi_await_result/);
    const checkpoint = readFileSync(join(dir, "checkpoint.md"), "utf8");
    assert.match(checkpoint, /Recent conversation digest/);
    assert.match(checkpoint, /Connected and verified auth handshake\./);
    assert.doesNotMatch(checkpoint, /HIDDEN_THOUGHT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneStaleCheckpoints removes only expired checkpoint directories", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-agy-prune-test-"));
  const stale = join(root, "pi-agy-checkpoint-stale");
  const fresh = join(root, "pi-agy-checkpoint-fresh");
  const unrelated = join(root, "other-dir");
  try {
    mkdirSync(stale);
    mkdirSync(fresh);
    mkdirSync(unrelated);
    const now = Date.now();
    const oldTime = new Date(now - 48 * 60 * 60 * 1000);
    utimesSync(stale, oldTime, oldTime);
    utimesSync(unrelated, oldTime, oldTime);
    const removed = pruneStaleCheckpoints(root, 24 * 60 * 60 * 1000, now);
    assert.equal(removed, 1);
    assert.equal(existsSync(stale), false);
    assert.equal(existsSync(fresh), true);
    assert.equal(existsSync(unrelated), true);
  } finally {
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

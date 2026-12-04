import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import idleWatcher, { isVerificationCommand } from "../idle-watcher.ts";

type ToolResult = { toolName: string; input: Record<string, unknown>; isError: boolean };
type Handler = (event?: ToolResult) => void;
type Command = (args: string, ctx: { hasUI: boolean; ui: { notify: (text: string) => void } }) => Promise<void>;

function setup(t: TestContext) {
  const mode = process.env.PI_BEHAVIOR_MODE;
  delete process.env.PI_BEHAVIOR_MODE;
  t.after(() => {
    if (mode === undefined) delete process.env.PI_BEHAVIOR_MODE;
    else process.env.PI_BEHAVIOR_MODE = mode;
  });

  const handlers = new Map<string, Handler>();
  const notifications: string[] = [];
  const sent: Parameters<ExtensionAPI["sendMessage"]>[] = [];
  let command: Command | undefined;

  idleWatcher({
    on: (name: string, handler: Handler) => { handlers.set(name, handler); },
    registerCommand: (name: string, spec: { handler: Command }) => {
      assert.equal(name, "watch");
      command = spec.handler;
    },
    sendMessage: (...args: Parameters<ExtensionAPI["sendMessage"]>) => { sent.push(args); },
  } as unknown as ExtensionAPI);

  function result(toolName: string, input: Record<string, unknown>, isError = false) {
    handlers.get("tool_result")!({ toolName, input, isError });
  }

  return {
    sent,
    command: async (args = "") => {
      await command!(args, { hasUI: false, ui: { notify: (text) => { notifications.push(text); } } });
      return notifications.at(-1) ?? "";
    },
    result,
    edit: (path: string, isError = false) => result("edit", { path }, isError),
    verify: (commandText = "npm test", isError = false) => result("bash", { command: commandText }, isError),
    start: () => handlers.get("agent_start")!(),
    end: () => handlers.get("agent_end")!(),
    settled: () => handlers.get("agent_settled")!(),
    sessionStart: () => handlers.get("session_start")!(),
  };
}

test("recognizes verification runners without mistaking masked or unrelated results for verification", () => {
  for (const command of [
    "npm test", "npm run test", "npm run typecheck", "npm run lint", "npm run build", "pnpm test", "pytest -q",
    "vitest run", "jest", "tsc --noEmit", "oxlint", "eslint src", "cargo test", "cargo check", "go test ./...",
    "node --test", "node --experimental-transform-types --test test.ts", "make test", "dotnet test",
  ]) assert.equal(isVerificationCommand(command), true, command);
  for (const command of [
    "echo npm test", "npm run test:special", "node --test-reporter spec", "cargo build", "npm test || true",
    "npm run lint | tee log", "npm test\necho ok",
  ]) assert.equal(isVerificationCommand(command), false, command);
});

test("is off by default; on, off, status and a custom policy work in a headless context", async (t) => {
  const h = setup(t);
  h.edit("ignored.ts");
  h.end();
  assert.equal(h.sent.length, 0);
  assert.match(await h.command(), /\/watch off; policy: none; wakeups: 0\/2/);
  assert.match(await h.command("on"), /\/watch on; policy: objective gaps/);
  h.edit("src/part.ts");
  h.verify("npm run lint", true);
  assert.match(await h.command("Confirm the focused suite"), /policy: Confirm the focused suite/);
  assert.match(await h.command("status"), /Edited files \(1\): src\/part\.ts; last verification: failed \(npm run lint\)/);
  h.end();
  assert.equal(h.sent.length, 1);
  assert.match(String(h.sent[0][0].content), /Policy: Confirm the focused suite/);
  assert.match(await h.command("off"), /\/watch off; policy: none; wakeups: 0\/2\nEdited files \(0\): none; last verification: none/);
  h.end();
  assert.equal(h.sent.length, 1);
});

test("a verified edit or an unsuccessful edit stays silent", async (t) => {
  const h = setup(t);
  await h.command("on");
  h.edit("src/file.ts");
  h.result("powershell", { command: "npm run typecheck" });
  h.edit("src/failed.ts", true);
  h.end();
  assert.deepEqual(h.sent, []);
  assert.match(await h.command("status"), /Edited files \(1\): src\/file\.ts; last verification: passed \(npm run typecheck\)/);
});

test("nudges only exact files edited after successful verification", async (t) => {
  const h = setup(t);
  await h.command("Please verify once more");
  h.edit("verified.ts");
  h.edit("edited-twice.ts");
  h.verify();
  h.edit("edited-twice.ts");
  h.result("write", { file_path: "src/file with spaces.ts" });
  h.end();
  assert.deepEqual(h.sent, [[{
    customType: "idle-watcher-nudge",
    content: "[watch] Verification gap:\nUnverified edits: edited-twice.ts, src/file with spaces.ts\nPolicy: Please verify once more",
    display: true,
    details: {
      unverifiedEdits: ["edited-twice.ts", "src/file with spaces.ts"], failedVerify: false,
      lastVerifyCommand: "npm test", wakeupsUsed: 1, maxWakeups: 2, policy: "Please verify once more",
    },
  }, { triggerTurn: true }]]);
});

test("nudges on edits with no verification, keeping status and nudge output bounded", async (t) => {
  const h = setup(t);
  await h.command("on");
  for (let i = 0; i < 65; i++) h.edit(`src/file-${i}.ts`);
  assert.match(await h.command("status"), /Recent tool results: 60; latest: edit \(ok\) src\/file-64\.ts/);
  h.end();
  assert.equal(h.sent.length, 1);
  const message = h.sent[0][0];
  assert.match(String(message.content), /src\/file-9\.ts \(\+55 more\)/);
  assert.doesNotMatch(String(message.content), /file-10\.ts/);
  assert.equal((message.details as { unverifiedEdits: string[] }).unverifiedEdits.length, 65);
});

test("nudges on failed verification alone and stops after corrective verification passes", async (t) => {
  const h = setup(t);
  await h.command("on");
  h.verify("npm run lint", true);
  h.end();
  assert.equal(h.sent.length, 1);
  assert.match(String(h.sent[0][0].content), /Failed verification: npm run lint/);
  assert.deepEqual(h.sent[0][0].details, {
    unverifiedEdits: [], failedVerify: true, lastVerifyCommand: "npm run lint", wakeupsUsed: 1, maxWakeups: 2, policy: "",
  });
  h.start(); // Pi 1.7 emits another agent_start for a queued agent_end message.
  h.verify("npm run lint");
  h.end();
  assert.equal(h.sent.length, 1);
});

test("two wakeups span continuation loops; a new request resets the trail and retains policy", async (t) => {
  const h = setup(t);
  await h.command("Verify the touched files");
  h.start();
  h.edit("previous.ts");
  h.end();
  h.start();
  h.end();
  h.start();
  h.end();
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.sent.map(([message]) => (message.details as { wakeupsUsed: number }).wakeupsUsed), [1, 2]);
  h.settled();
  h.start();
  h.end();
  assert.equal(h.sent.length, 2);
  assert.match(await h.command(), /policy: Verify the touched files; wakeups: 0\/2\nEdited files \(0\): none; last verification: none/);
  h.edit("next.ts");
  h.end();
  assert.equal(h.sent.length, 3);
  assert.match(String(h.sent[2][0].content), /Unverified edits: next\.ts/);
});

test("Pi mode suppresses wakeups; session start returns to off with no retained evidence", async (t) => {
  const h = setup(t);
  await h.command("Custom policy");
  h.edit("src/file.ts");
  process.env.PI_BEHAVIOR_MODE = "pi";
  h.end();
  assert.deepEqual(h.sent, []);
  h.sessionStart();
  delete process.env.PI_BEHAVIOR_MODE;
  h.edit("other.ts");
  h.end();
  assert.deepEqual(h.sent, []);
  assert.match(await h.command(), /\/watch off; policy: none; wakeups: 0\/2\nEdited files \(0\): none; last verification: none/);
});

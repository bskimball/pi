import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it, mock } from "node:test";
import bgProcess from "../bg-process.ts";
import {
  formatWakeupPreview,
  resolveWakeup,
  wakeupDelay,
  WakeupScheduler,
  type WakeupHost,
  type WakeupJob,
  type WakeupNotice,
} from "../bg-process/internal/wakeup-schedule.ts";

interface FakeTimer { fn: () => void; ms: number; cleared: boolean }

function fakeTimers() {
  const timers: FakeTimer[] = [];
  return {
    timers,
    pending: () => timers.filter((timer) => !timer.cleared),
    setTimer: (fn: () => void, ms: number) => {
      const timer: FakeTimer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer: ReturnType<typeof setTimeout>) => {
      (timer as unknown as FakeTimer).cleared = true;
    },
    /** Fire the single pending timer and mark it consumed. */
    fire() {
      const live = timers.filter((timer) => !timer.cleared);
      assert.equal(live.length, 1, "exactly one pending timer per job");
      live[0].cleared = true;
      live[0].fn();
    },
  };
}

function harness(overrides: Partial<WakeupHost> = {}) {
  const clock = fakeTimers();
  const sent: WakeupNotice[] = [];
  const job: WakeupJob = {
    id: "bg_1",
    title: "npm test",
    status: "running",
    startedAt: 0,
    stdout: { text: "", bytes: 0 },
    stderr: { text: "", bytes: 0 },
  };
  const flags = { busy: false, shuttingDown: false, now: 0 };
  const scheduler = new WakeupScheduler({
    getJob: (id) => (id === job.id ? job : undefined),
    isBusy: () => flags.busy,
    isShuttingDown: () => flags.shuttingDown,
    send: (notice) => sent.push(notice),
    formatAge: (ms) => `${Math.floor(ms / 1000)}s`,
    hint: "Use bg_status for bounded logs.",
    now: () => flags.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...overrides,
  });
  return { clock, sent, job, flags, scheduler };
}

describe("bg-process wakeup schedule", () => {
  it("progresses geometrically and caps at 300s", () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map((step) => wakeupDelay(step)), [
      15_000, 30_000, 60_000, 120_000, 300_000, 300_000, 300_000,
    ]);
    const { clock, scheduler, job } = harness();
    scheduler.arm(job);
    for (let i = 0; i < 6; i++) clock.fire();
    assert.deepEqual(clock.timers.map((timer) => timer.ms), [
      15_000, 30_000, 60_000, 120_000, 300_000, 300_000, 300_000,
    ]);
  });

  it("defaults on for non-persistent jobs, off for persistent, explicit wins", () => {
    assert.equal(resolveWakeup(undefined, false), true);
    assert.equal(resolveWakeup(undefined, true), false);
    assert.equal(resolveWakeup(false, false), false);
    assert.equal(resolveWakeup(true, true), true);
  });

  it("sends bounded progress with byte deltas when idle", () => {
    const { clock, scheduler, job, sent, flags } = harness();
    scheduler.arm(job);
    flags.now = 15_000;
    clock.fire();
    assert.equal(sent.length, 1);
    assert.match(sent[0].content, /bg_1 still running after 15s: npm test/);
    assert.match(sent[0].content, /\(no new output\)/);
    assert.match(sent[0].content, /bg_kill id="bg_1"/);
    assert.deepEqual(sent[0].details.job, {
      id: "bg_1", title: "npm test", status: "running", elapsedMs: 15_000,
      stdoutDeltaBytes: 0, stderrDeltaBytes: 0, wakeupStep: 1,
    });

    job.stdout = { text: "pass 1\npass 2\n", bytes: 14 };
    job.stderr = { text: "warn\n", bytes: 5 };
    clock.fire();
    assert.equal(sent.length, 2);
    assert.match(sent[1].content, /stdout \+14 bytes, stderr \+5 bytes/);
    assert.match(sent[1].content, /pass 2\nstderr\| warn/);
    assert.equal(sent[1].details.job.wakeupStep, 2);
  });

  it("skips sends while the agent is busy and carries deltas forward", () => {
    const { clock, scheduler, job, sent, flags } = harness();
    scheduler.arm(job);
    flags.busy = true;
    job.stdout = { text: "a\n", bytes: 2 };
    clock.fire();
    job.stdout = { text: "a\nb\n", bytes: 4 };
    clock.fire();
    assert.equal(sent.length, 0, "no stale heartbeats queued while busy");
    assert.equal(clock.pending().length, 1, "still rescheduled while busy");
    flags.busy = false;
    clock.fire();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].details.job.stdoutDeltaBytes, 4);
    assert.equal(sent[0].details.job.wakeupStep, 3);
  });

  it("stops on settle, clear, clearAll, and shutdown without leaking timers", () => {
    const settled = harness();
    settled.scheduler.arm(settled.job);
    settled.job.status = "completed";
    settled.clock.fire();
    assert.equal(settled.sent.length, 0);
    assert.equal(settled.clock.pending().length, 0);
    assert.equal(settled.scheduler.size, 0);

    const killed = harness();
    killed.scheduler.arm(killed.job);
    killed.scheduler.clear("bg_1");
    assert.equal(killed.clock.pending().length, 0);
    assert.equal(killed.scheduler.state("bg_1"), undefined);

    const all = harness();
    all.scheduler.arm(all.job);
    all.scheduler.arm({ ...all.job, id: "bg_2" });
    assert.equal(all.clock.pending().length, 2);
    all.scheduler.clearAll();
    assert.equal(all.clock.pending().length, 0);

    const shutdown = harness();
    shutdown.scheduler.arm(shutdown.job);
    shutdown.flags.shuttingDown = true;
    shutdown.clock.fire();
    assert.equal(shutdown.sent.length, 0);
    assert.equal(shutdown.clock.pending().length, 0);
  });

  it("re-arming a job replaces its timer and swallows send errors", () => {
    const { clock, scheduler, job } = harness({ send: () => { throw new Error("boom"); } });
    scheduler.arm(job);
    scheduler.arm(job);
    assert.equal(clock.pending().length, 1);
    assert.doesNotThrow(() => clock.fire());
    assert.equal(clock.pending().length, 1);
  });

  it("bounds the tail preview to 8 lines and 800 chars", () => {
    const many = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
    const byLines = formatWakeupPreview({ stdout: many });
    assert.equal(byLines.truncated, true);
    assert.deepEqual(byLines.text.split("\n"), Array.from({ length: 8 }, (_, i) => `line ${42 + i}`));

    const wide = formatWakeupPreview({ stdout: "x".repeat(5_000), stderr: "y".repeat(5_000) });
    assert.equal(wide.truncated, true);
    assert.ok(wide.text.length <= 800);
    assert.ok(wide.text.endsWith("y"));

    const styled = formatWakeupPreview({ stdout: "\u001b[32mok\u001b[0m\r\n\u0007done\n" });
    assert.deepEqual(styled, { text: "ok\ndone", truncated: false });
    assert.deepEqual(formatWakeupPreview({}), { text: "", truncated: false });
  });

  it("suppresses consecutive silent wakeups after the cap and resumes when new output arrives", () => {
    const { clock, scheduler, job, sent } = harness();
    scheduler.arm(job);
    clock.fire(); // silent #1 -> sent
    clock.fire(); // silent #2 -> sent
    clock.fire(); // silent #3 -> suppressed
    clock.fire(); // silent #4 -> suppressed
    assert.equal(sent.length, 2);
    assert.equal(clock.pending().length, 1, "timer remains armed for future output");

    job.stdout = { text: "ready on :4321\n", bytes: 15 };
    clock.fire(); // new output -> sent and resets silent counter
    assert.equal(sent.length, 3);
    assert.equal(sent[2].details.job.stdoutDeltaBytes, 15);

    clock.fire(); // silent #1 after output -> sent
    clock.fire(); // silent #2 after output -> sent
    clock.fire(); // silent #3 after output -> suppressed
    assert.equal(sent.length, 5);
  });
});

describe("bg-process extension wakeups", () => {
  function loadExtension() {
    const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const messages: Array<{ message: { customType: string; details: unknown }; options: unknown }> = [];
    const pi = {
      registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => tools.set(tool.name, tool),
      on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler),
      sendMessage: (message: { customType: string; details: unknown }, options: unknown) => messages.push({ message, options }),
    };
    bgProcess(pi as never);
    const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => `wakeup-test-${randomUUID()}` } };
    const start = (params: Record<string, unknown>) => tools.get("bg_start")!.execute("call", params, undefined, undefined, ctx);
    return { handlers, messages, start };
  }

  const longCommand = `"${process.execPath}" -e "setTimeout(() => {}, 60000)"`;

  it("arms a wakeup for a default job, honors wakeup=false, and clears on shutdown", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const { handlers, messages, start } = loadExtension();
    try {
      await start({ command: longCommand, title: "default" });
      await start({ command: longCommand, title: "quiet", wakeup: false });
      mock.timers.tick(15_000);
      const wakeups = messages.filter(({ message }) => message.customType === "bg-process-wakeup");
      assert.equal(wakeups.length, 1);
      assert.equal((wakeups[0].message.details as { job: { title: string } }).job.title, "default");
      assert.deepEqual(wakeups[0].options, { triggerTurn: true });

      handlers.get("agent_start")!();
      mock.timers.tick(30_000);
      assert.equal(messages.filter(({ message }) => message.customType === "bg-process-wakeup").length, 1, "busy skip");
    } finally {
      handlers.get("session_shutdown")!();
      mock.timers.tick(600_000);
      mock.timers.reset();
    }
    assert.equal(messages.filter(({ message }) => message.customType === "bg-process-wakeup").length, 1, "no wakeups after shutdown");
  });
});

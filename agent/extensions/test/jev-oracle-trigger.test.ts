import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readWaitResult } from "../jev/internal/lifecycle.ts";
import {
  OracleTriggerDeduper,
  shouldSkipOracleTrigger,
  type OracleTriggerFinding,
} from "../jev/internal/oracle-trigger.ts";

describe("jev oracle-trigger gating and deduplication", () => {
  const finding: OracleTriggerFinding = {
    id: "touches_security_boundary",
    label: "touches a security boundary",
    probability: 0.95,
  };

  it("skips oracle and read-only specialists, keeps implementation workers", () => {
    for (const agent of ["oracle", "Oracle", "scout", "inspector", "librarian", "scribe", "researcher"]) {
      assert.equal(shouldSkipOracleTrigger(agent), true, `expected skip for ${agent}`);
    }
    for (const agent of ["machinist", "artisan", "stevedore", "sidekick", undefined]) {
      assert.equal(shouldSkipOracleTrigger(agent), false, `expected keep for ${String(agent)}`);
    }
  });

  it("deduplicates by worker/generation and enforces cooldown across workers", () => {
    const deduper = new OracleTriggerDeduper(60_000);
    assert.equal(deduper.filter([finding], { workerId: "task_1", generation: 1, now: 1_000 }).length, 1);
    // Same worker/generation suppressed even after cooldown.
    assert.equal(deduper.filter([finding], { workerId: "task_1", generation: 1, now: 120_000 }).length, 0);
    // Different worker within cooldown suppressed.
    assert.equal(deduper.filter([finding], { workerId: "task_2", generation: 1, now: 30_000 }).length, 0);
    // Different worker after cooldown allowed.
    assert.equal(deduper.filter([finding], { workerId: "task_2", generation: 1, now: 70_000 }).length, 1);
  });

  it("arms cooldown when oracle settles and resets on clear", () => {
    const deduper = new OracleTriggerDeduper(60_000);
    deduper.noteOracleSettled(10_000);
    assert.equal(deduper.filter([finding], { workerId: "task_3", generation: 1, now: 20_000 }).length, 0);
    deduper.clear();
    assert.equal(deduper.filter([finding], { workerId: "task_3", generation: 1, now: 20_000 }).length, 1);
  });

  it("readWaitResult extracts normalized worker agent", () => {
    const audit = readWaitResult(
      "task_wait",
      [{ type: "text", text: "ok\n--- result ---\n" + "x".repeat(250) }],
      { worker: { id: "task_3", agent: "Oracle", generation: 1, mission: "Review auth" } },
    );
    assert.ok(audit);
    assert.equal(audit.agent, "oracle");
  });
});

// Pure task_wait oracle-trigger helpers. No Pi imports, I/O, or network.

import type { JevAnswer, JevQuestion } from "./client.ts";

export interface OracleTriggerFinding {
  id: string;
  label: string;
  probability: number;
}

export const MAX_ORACLE_ADVISORY_CHARS = 200;
export const ORACLE_TRIGGER_COOLDOWN_MS = 5 * 60_000;

const ORACLE_TRIGGER_SKIP_AGENTS = new Set([
  "oracle",
  "scout",
  "inspector",
  "librarian",
  "scribe",
  "researcher",
]);

/** Skip Oracle review triggers on Oracle itself and read-only research/inspection workers. */
export function shouldSkipOracleTrigger(agent: string | undefined): boolean {
  if (!agent) return false;
  return ORACLE_TRIGGER_SKIP_AGENTS.has(agent.trim().toLowerCase());
}

/** Per-session deduplication and cooldown for Oracle review advisories. */
export class OracleTriggerDeduper {
  private readonly seenKeys = new Set<string>();
  private readonly lastEmittedAt = new Map<string, number>();
  private readonly cooldownMs: number;

  constructor(cooldownMs = ORACLE_TRIGGER_COOLDOWN_MS) {
    this.cooldownMs = cooldownMs;
  }

  noteOracleSettled(now = Date.now()): void {
    for (const id of Object.keys(ORACLE_TRIGGER_QUESTIONS)) {
      this.lastEmittedAt.set(id, now);
    }
  }

  filter(
    findings: OracleTriggerFinding[],
    context: { workerId: string; generation?: number; now?: number },
  ): OracleTriggerFinding[] {
    const now = context.now ?? Date.now();
    const kept: OracleTriggerFinding[] = [];
    for (const finding of findings) {
      const key = `${context.workerId}\0${context.generation ?? ""}\0${finding.id}`;
      if (this.seenKeys.has(key)) continue;
      const last = this.lastEmittedAt.get(finding.id);
      if (last !== undefined && now - last < this.cooldownMs) continue;
      this.seenKeys.add(key);
      this.lastEmittedAt.set(finding.id, now);
      kept.push(finding);
    }
    return kept;
  }

  clear(): void {
    this.seenKeys.clear();
    this.lastEmittedAt.clear();
  }
}

export const ORACLE_TRIGGER_QUESTIONS: Record<string, {
  label: string;
  instructions: string;
  criteria?: { true?: string; false?: string };
}> = {
  touches_security_boundary: {
    label: "touches a security boundary",
    instructions:
      "The settled worker report describes work that touches authentication, secrets, identity, authorization, or a destructive confirmation boundary.",
    criteria: {
      true: "Security, secrets, identity, or a confirmation boundary is involved.",
      false: "No security boundary is involved.",
    },
  },
};

export function buildOracleTriggerQuestions(): Record<string, JevQuestion> {
  const questions: Record<string, JevQuestion> = Object.create(null);
  for (const [id, definition] of Object.entries(ORACLE_TRIGGER_QUESTIONS)) {
    questions[id] = {
      type: "noul",
      instructions: definition.instructions,
      ...(definition.criteria ? { criteria: definition.criteria } : {}),
    };
  }
  return questions;
}

export function collectOracleTriggerFindings(
  answers: Record<string, JevAnswer | undefined>,
  threshold: number,
): OracleTriggerFinding[] {
  const findings: OracleTriggerFinding[] = [];
  for (const [id, definition] of Object.entries(ORACLE_TRIGGER_QUESTIONS)) {
    const answer = answers[id];
    if (!answer || answer.type !== "noul") continue;
    if (answer.noul >= threshold) findings.push({ id, label: definition.label, probability: answer.noul });
  }
  return findings;
}

export function formatOracleTriggerAdvisory(findings: OracleTriggerFinding[]): string | null {
  if (findings.length === 0) return null;
  const parts = findings.map((finding) => `${finding.label} (p=${finding.probability.toFixed(2)})`);
  const line = `Jev review hint: ${parts.join("; ")}. Advisory only.`;
  return line.length > MAX_ORACLE_ADVISORY_CHARS
    ? `${line.slice(0, MAX_ORACLE_ADVISORY_CHARS - 1)}…`
    : line;
}

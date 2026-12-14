import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAgentDir, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Manager = ExtensionToolContext["sessionManager"];
/** The dispatch left its native conversation consistent: it completed, or stopped with the session kept open. */
export function completedDispatch(manager: Manager, ticket: string) {
  return manager.getBranch().some(entry => {
    if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "antigravity_acp_turn" || entry.message.toolCallId !== ticket) return false;
    const details = entry.message.details as { checkpoint?: boolean; acpResumable?: boolean } | undefined;
    return details?.acpResumable === true || (!entry.message.isError && !details?.checkpoint);
  });
}

const NOTICE_TYPES = new Set(["async-task-settled", "async-task-recovery", "bg-process-settled", "intercom_message"]);
/**
 * Pi worker notices appended since Antigravity last finished a turn in this branch (or, on the
 * first Antigravity turn, since the previous model's last answer). Antigravity never sees Pi's
 * transcript, so these are the only way it learns that background workers settled.
 */
export function pendingNotices(branch: ReturnType<Manager["getBranch"]>, currentTicket?: string): string[] {
  let start = 0;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type !== "message") continue;
    const message = entry.message;
    if ((message.role === "toolResult" && message.toolName === "antigravity_acp_turn" && !message.isError) ||
        (message.role === "assistant" && message.provider !== "agy-acp" && message.stopReason === "stop")) { start = i + 1; break; }
  }
  return branch.slice(start).flatMap(entry => {
    if (entry.type !== "custom_message" || !NOTICE_TYPES.has(entry.customType)) return [];
    // This dispatch already accounts for its own notices, including ones Pi filtered out.
    if (currentTicket && (entry.details as { acpDispatchTicket?: unknown } | undefined)?.acpDispatchTicket === currentTicket) return [];
    const text = typeof entry.content === "string" ? entry.content
      : entry.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    return text.trim() ? [text.trim().slice(0, 2_000)] : [];
  }).slice(-8);
}

const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}… [${text.length - max} chars omitted]` : text;
const textOf = (content: unknown) => typeof content === "string" ? content
  : Array.isArray(content) ? content.flatMap((part: { type?: string; text?: unknown }) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n") : "";
const imageCount = (content: unknown) => Array.isArray(content) ? content.filter((part: { type?: string }) => part?.type === "image").length : 0;

/**
 * A condensed, one-time handoff of Pi conversation turns the native Antigravity conversation never saw:
 * turns answered by another provider since Antigravity's last completed dispatch, or, when no native
 * conversation is continued, the whole compaction-aware branch. Returns undefined unless that slice
 * holds another provider's answer (or a Pi compaction summary), so Antigravity-only threads are unchanged.
 * The trailing user messages are the request being dispatched now and are excluded.
 */
export function historyHandoff(entries: ReturnType<Manager["buildContextEntries"]>, continues: boolean, budget = 60_000): string | undefined {
  let start = 0;
  if (continues) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "antigravity_acp_turn") continue;
      const details = entry.message.details as { checkpoint?: boolean; acpResumable?: boolean } | undefined;
      if (details?.acpResumable === true || (!entry.message.isError && !details?.checkpoint)) { start = i + 1; break; }
    }
  }
  type Item = { kind: "user" | "other"; text: string; foreign?: boolean };
  const items: Item[] = [];
  for (const entry of entries.slice(start)) {
    if (entry.type === "compaction") items.push({ kind: "other", text: `[Summary of earlier conversation]\n${clip(entry.summary, 20_000)}`, foreign: true });
    else if (entry.type === "branch_summary") items.push({ kind: "other", text: `[Summary of an abandoned branch]\n${clip(entry.summary, 8_000)}` });
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "user") {
      const images = imageCount(message.content);
      const text = clip(textOf(message.content).trim(), 8_000);
      if (text || images) items.push({ kind: "user", text: `User: ${text}${images ? ` [${images} image(s) not repeated]` : ""}` });
    } else if (message.role === "assistant") {
      // A continued native conversation already holds Antigravity's own answers.
      if (continues && message.provider === "agy-acp") continue;
      const parts: string[] = [];
      for (const part of message.content) {
        if (part.type === "text" && part.text.trim()) parts.push(clip(part.text.trim(), 8_000));
        else if (part.type === "toolCall" && part.name !== "antigravity_acp_turn") parts.push(`→ ${part.name}(${clip(JSON.stringify(part.arguments ?? {}), 300)})`);
      }
      if (parts.length) items.push({ kind: "other", text: `Assistant (${message.provider}/${message.model}):\n${parts.join("\n")}`, foreign: message.provider !== "agy-acp" });
    } else if (message.role === "toolResult") {
      if (message.toolName === "antigravity_acp_turn") continue;
      const text = textOf(message.content).trim();
      items.push({ kind: "other", text: `← ${message.toolName}${message.isError ? " (error)" : ""}: ${clip(text || "(no text output)", 500)}` });
    } else if (message.role === "bashExecution" && !message.excludeFromContext) {
      items.push({ kind: "other", text: `User ran \`${clip(message.command, 300)}\` (exit ${message.exitCode ?? "?"}):\n${clip(message.output, 1_000)}` });
    }
  }
  while (items.at(-1)?.kind === "user") items.pop();
  // Only another provider's turns (or Pi's summary of them) make a handoff necessary.
  if (!items.some(item => item.foreign)) return;
  const kept: string[] = [];
  let size = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    size += items[i]!.text.length + 2;
    if (size > budget && kept.length) { kept.unshift("[Older history omitted]"); break; }
    kept.unshift(items[i]!.text);
  }
  return `<pi_conversation_history>\nThis Pi session continued on another model (or in an Antigravity conversation that could not be resumed). Below is a condensed record of the turns you have not seen, oldest first. It is context, not a new request; do not repeat tool actions it shows as completed. Arrows mark Pi tool calls (→) and their results (←).\n\n${kept.join("\n\n")}\n</pi_conversation_history>\n\n`;
}

// An exclusive connection owns one Pi thread until close or process exit. A committed
// write-ahead ticket prevents resuming past an unrecorded or abandoned native turn.
export function resumeLink(manager: Manager, scope: string) {
  const file = manager.getSessionFile();
  const home = getAgentDir();
  if (!file || !isAbsolute(file) || !isAbsolute(home)) return undefined;
  const dir = join(home, "antigravity-resume");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, `${hash(JSON.stringify([file, manager.getSessionId()]))}.db`));
  const scopeHash = hash(scope);
  try {
    db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS link (id INTEGER PRIMARY KEY CHECK (id=1), scope TEXT NOT NULL, session TEXT NOT NULL, ticket TEXT NOT NULL); COMMIT");
    const record = db.prepare("SELECT session, ticket FROM link WHERE id=1 AND scope=?").get(scopeHash);
    const previous = typeof record?.session === "string" && typeof record.ticket === "string" && completedDispatch(manager, record.ticket) ? record.session : undefined;
    return {
      previous,
      bind(sessionId: string, ticket: string) { db.prepare("INSERT OR REPLACE INTO link VALUES (1, ?, ?, ?)").run(scopeHash, sessionId, ticket); },
      close() { db.close(); },
    };
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) throw new Error("This Pi thread's Antigravity conversation is already open. Close the other Pi session before resuming it here.");
    throw error;
  }
}

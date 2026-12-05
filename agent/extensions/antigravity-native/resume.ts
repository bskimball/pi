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

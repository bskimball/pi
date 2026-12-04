// Opt-in follow-up turns for verification gaps observed in tool results.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_WAKEUPS = 2;
const MAX_FEED = 60;
const MAX_FILES_SHOWN = 10;
const VERIFICATION = /^(?:npm\s+(?:test|run\s+(?:test|typecheck|lint|build))|pnpm\s+test|pytest|vitest|jest|tsc|oxlint|eslint|cargo\s+(?:test|check)|go\s+test|node\s+(?:--experimental-transform-types\s+)?--test|make\s+test|dotnet\s+test)(?=\s|$)/i;

export function isVerificationCommand(command: string): boolean {
  // A compound command's exit status can describe another command instead.
  const trimmed = command.trim();
  return !/[|<>;&\r\n`]|\$\(/.test(trimmed) && VERIFICATION.test(trimmed);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").replace(/\p{Cc}/gu, "").trim();
}

function compact(text: string): string {
  const line = oneLine(text);
  return line.length > 240 ? `${line.slice(0, 239)}…` : line;
}

function createTrail() {
  return {
    seq: 0,
    edited: new Map<string, number>(),
    lastVerifySeq: 0,
    lastVerifyPassed: false,
    lastVerifyCommand: "",
    wakeupsUsed: 0,
    feed: [] as string[],
  };
}

function describeFiles(files: string[]): string {
  const listed = files.slice(0, MAX_FILES_SHOWN).map((file) =>
    file.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`),
  );
  const extra = files.length - listed.length;
  return `${listed.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`;
}

export default function (pi: ExtensionAPI): void {
  let enabled = false;
  let policy = "";
  let trail = createTrail();
  let continuing = false;

  function disable() {
    enabled = false;
    policy = "";
    trail = createTrail();
    continuing = false;
  }

  pi.registerCommand("watch", {
    description: "Watch for verification gaps (/watch [on|off|status|policy])",
    handler: async (args, ctx) => {
      const note = args.trim();
      const action = note.toLowerCase();
      if (action === "off") {
        disable();
      } else if (action && action !== "status") {
        enabled = true;
        policy = action === "on" ? "" : note;
      }

      const files = [...trail.edited.keys()];
      const verification = trail.lastVerifySeq === 0
        ? "none"
        : `${trail.lastVerifyPassed ? "passed" : "failed"} (${trail.lastVerifyCommand})`;
      const latest = trail.feed.at(-1);
      // Pi's UI context also exposes a no-op notify in headless sessions.
      ctx.ui.notify([
        `/watch ${enabled ? "on" : "off"}; policy: ${compact(policy) || (enabled ? "objective gaps" : "none")}; wakeups: ${trail.wakeupsUsed}/${MAX_WAKEUPS}`,
        `Edited files (${files.length}): ${describeFiles(files) || "none"}; last verification: ${verification}`,
        ...(latest ? [`Recent tool results: ${trail.feed.length}; latest: ${latest}`] : []),
      ].join("\n"), "info");
    },
  });

  pi.on("session_start", disable);
  pi.on("agent_start", () => {
    // On Pi, a message queued at agent_end starts another agent loop before
    // agent_settled, not another request. Keep the evidence and budget then.
    if (!continuing) trail = createTrail();
  });
  pi.on("agent_settled", () => { continuing = false; });

  pi.on("tool_result", (event) => {
    if (!enabled) return;
    const seq = ++trail.seq;
    let summary = "";
    if (event.toolName === "edit" || event.toolName === "write") {
      // Custom integrations may use file_path instead of Pi's built-in path.
      const input: Record<string, unknown> = event.input;
      const file = typeof input.path === "string" && input.path ? input.path : input.file_path;
      if (typeof file === "string" && file) {
        if (!event.isError) trail.edited.set(file, seq);
        summary = file;
      }
    } else if (event.toolName === "bash" || event.toolName === "powershell") {
      const command = event.input.command;
      if (typeof command === "string" && isVerificationCommand(command)) {
        summary = compact(command);
        trail.lastVerifySeq = seq;
        trail.lastVerifyPassed = !event.isError;
        trail.lastVerifyCommand = summary;
      }
    }

    trail.feed.push(compact(`${event.toolName} (${event.isError ? "error" : "ok"}) ${summary}`));
    if (trail.feed.length > MAX_FEED) trail.feed.shift();
  });

  pi.on("agent_end", () => {
    if (!enabled || process.env.PI_BEHAVIOR_MODE === "pi" || trail.wakeupsUsed >= MAX_WAKEUPS) return;

    const unverifiedEdits = [...trail.edited]
      .filter(([, lastEditedSeq]) => lastEditedSeq > trail.lastVerifySeq)
      .map(([file]) => file);
    const failedVerify = trail.lastVerifySeq > 0 && !trail.lastVerifyPassed;
    if (!unverifiedEdits.length && !failedVerify) return;

    const lines = ["[watch] Verification gap:"];
    if (unverifiedEdits.length) lines.push(`Unverified edits: ${describeFiles(unverifiedEdits)}`);
    if (failedVerify) lines.push(`Failed verification: ${trail.lastVerifyCommand}`);
    if (policy) lines.push(`Policy: ${compact(policy)}`);
    continuing = true;
    trail.wakeupsUsed += 1;
    try {
      pi.sendMessage({
        customType: "idle-watcher-nudge",
        content: lines.join("\n"),
        display: true,
        details: {
          unverifiedEdits,
          failedVerify,
          lastVerifyCommand: trail.lastVerifyCommand,
          wakeupsUsed: trail.wakeupsUsed,
          maxWakeups: MAX_WAKEUPS,
          policy,
        },
      }, { triggerTurn: true });
    } catch {
      continuing = false;
      trail.wakeupsUsed -= 1;
    }
  });
}

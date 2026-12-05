// Geometric progress wakeups for long-running background jobs.
//
// One rescheduled, unref'd timer per job (never an interval). Each tick sends a
// compact, bounded progress notice to an idle agent; ticks while the agent is
// busy are skipped (not queued), so byte deltas accumulate to the next notice.

/** Wakeup delays in ms; after the last step the final delay repeats. */
export const WAKEUP_SCHEDULE_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000, 300_000];
export const WAKEUP_PREVIEW_LINES = 8;
export const WAKEUP_PREVIEW_CHARS = 800;
/** Max consecutive silent wakeups before suppressing until new output arrives. */
export const DEFAULT_MAX_SILENT_WAKEUPS = 2;

/** Delay before the wakeup at `step` (0-based), capped at the final schedule entry. */
export function wakeupDelay(step: number, schedule: readonly number[] = WAKEUP_SCHEDULE_MS): number {
  const index = Math.min(Math.max(0, Math.floor(step) || 0), schedule.length - 1);
  return schedule[index];
}

/** Wakeups default on for session jobs and off for persistent dev servers. */
export function resolveWakeup(wakeup: boolean | undefined, persistent: boolean): boolean {
  return typeof wakeup === "boolean" ? wakeup : !persistent;
}

function cleanPreviewText(text: string): string {
  return text
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

/**
 * Bounded tail preview of recent output. Streams with new output contribute
 * their tails (stderr labelled); the combined result keeps only the last
 * `maxLines` lines and `maxChars` characters.
 */
export function formatWakeupPreview(
  parts: { stdout?: string; stderr?: string },
  maxLines = WAKEUP_PREVIEW_LINES,
  maxChars = WAKEUP_PREVIEW_CHARS,
): { text: string; truncated: boolean } {
  const lines: string[] = [];
  let truncated = false;
  const take = (raw: string | undefined, prefix: string) => {
    if (!raw) return;
    let text = raw;
    // Never clean more than a bounded window of a large buffer.
    const window = maxChars * 4;
    if (text.length > window) {
      text = text.slice(-window);
      truncated = true;
    }
    const rows = cleanPreviewText(text).split("\n").map((line) => line.trimEnd());
    while (rows.length && !rows.at(-1)) rows.pop();
    while (rows.length && !rows[0]) rows.shift();
    if (rows.length > maxLines) {
      rows.splice(0, rows.length - maxLines);
      truncated = true;
    }
    for (const row of rows) lines.push(prefix + row);
  };
  take(parts.stdout, "");
  take(parts.stderr, "stderr| ");
  if (lines.length > maxLines) {
    lines.splice(0, lines.length - maxLines);
    truncated = true;
  }
  let text = lines.join("\n");
  if (text.length > maxChars) {
    text = `...${text.slice(-(Math.max(0, maxChars - 3)))}`;
    truncated = true;
  }
  return { text, truncated };
}

export interface WakeupStream {
  text: string;
  bytes: number;
}

export interface WakeupJob {
  id: string;
  title: string;
  status: string;
  startedAt: number;
  stdout: WakeupStream;
  stderr: WakeupStream;
}

export interface WakeupState {
  wakeupEnabled: boolean;
  wakeupStep: number;
  wakeupTimer?: ReturnType<typeof setTimeout>;
  lastWakeupStdoutBytes: number;
  lastWakeupStderrBytes: number;
  consecutiveSilentWakeups: number;
}

export interface WakeupNotice {
  content: string;
  details: {
    job: {
      id: string;
      title: string;
      status: string;
      elapsedMs: number;
      stdoutDeltaBytes: number;
      stderrDeltaBytes: number;
      wakeupStep: number;
    };
  };
}

export interface WakeupHost {
  getJob(id: string): WakeupJob | undefined;
  isBusy(): boolean;
  isShuttingDown(): boolean;
  send(notice: WakeupNotice): void;
  formatAge(ms: number): string;
  hint: string;
  schedule?: readonly number[];
  maxSilentWakeups?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

/** Bytes appended since the last report; a reset counter reports its new total. */
function byteDelta(current: number, last: number): number {
  return current >= last ? current - last : Math.max(0, current);
}

export function formatWakeupMessage(
  job: WakeupJob,
  elapsedMs: number,
  stdoutDelta: number,
  stderrDelta: number,
  host: Pick<WakeupHost, "formatAge" | "hint">,
): string {
  const title = job.title.length > 80 ? `${job.title.slice(0, 77)}...` : job.title;
  const lines = [`Background job ${job.id} still running after ${host.formatAge(elapsedMs)}: ${title}`];
  if (!stdoutDelta && !stderrDelta) {
    lines.push("(no new output)");
  } else {
    lines.push(`new output: stdout +${stdoutDelta} bytes, stderr +${stderrDelta} bytes`);
    const preview = formatWakeupPreview({
      stdout: stdoutDelta ? job.stdout.text : undefined,
      stderr: stderrDelta ? job.stderr.text : undefined,
    });
    if (preview.text) {
      lines.push(`--- recent output${preview.truncated ? " (tail)" : ""} ---`, preview.text);
    }
  }
  lines.push(`${host.hint} Stop it with bg_kill id="${job.id}".`);
  return lines.join("\n");
}

/** Per-job wakeup timers driven by the geometric schedule. */
export class WakeupScheduler {
  private readonly states = new Map<string, WakeupState>();
  private readonly host: WakeupHost;

  constructor(host: WakeupHost) {
    this.host = host;
  }

  state(id: string): WakeupState | undefined {
    return this.states.get(id);
  }

  get size(): number {
    return this.states.size;
  }

  /** Start wakeups for a running job; byte baselines begin at the current totals. */
  arm(job: WakeupJob): void {
    this.clear(job.id);
    const state: WakeupState = {
      wakeupEnabled: true,
      wakeupStep: 0,
      lastWakeupStdoutBytes: job.stdout.bytes,
      lastWakeupStderrBytes: job.stderr.bytes,
      consecutiveSilentWakeups: 0,
    };
    this.states.set(job.id, state);
    this.schedule(job.id, state);
  }

  clear(id: string): void {
    const state = this.states.get(id);
    if (!state) return;
    if (state.wakeupTimer) (this.host.clearTimer ?? clearTimeout)(state.wakeupTimer);
    state.wakeupTimer = undefined;
    state.wakeupEnabled = false;
    this.states.delete(id);
  }

  clearAll(): void {
    // Deleting the current Map entry during iteration is safe.
    for (const id of this.states.keys()) this.clear(id);
  }

  private schedule(id: string, state: WakeupState): void {
    const delay = wakeupDelay(state.wakeupStep, this.host.schedule);
    const timer = this.host.setTimer
      ? this.host.setTimer(() => this.fire(id), delay)
      : setTimeout(() => this.fire(id), delay);
    (timer as { unref?: () => void }).unref?.();
    state.wakeupTimer = timer;
  }

  private fire(id: string): void {
    const state = this.states.get(id);
    if (!state || !state.wakeupEnabled) return;
    state.wakeupTimer = undefined;
    let job: WakeupJob | undefined;
    try {
      job = this.host.isShuttingDown() ? undefined : this.host.getJob(id);
    } catch {
      job = undefined;
    }
    if (!job || job.status !== "running") {
      this.clear(id);
      return;
    }
    state.wakeupStep += 1;
    this.schedule(id, state);
    // Never queue stale heartbeats behind active work; deltas carry forward.
    if (this.host.isBusy()) return;

    const stdoutDelta = byteDelta(job.stdout.bytes, state.lastWakeupStdoutBytes);
    const stderrDelta = byteDelta(job.stderr.bytes, state.lastWakeupStderrBytes);
    state.lastWakeupStdoutBytes = job.stdout.bytes;
    state.lastWakeupStderrBytes = job.stderr.bytes;
    const silent = stdoutDelta === 0 && stderrDelta === 0;
    if (silent) {
      state.consecutiveSilentWakeups += 1;
      const limit = this.host.maxSilentWakeups ?? DEFAULT_MAX_SILENT_WAKEUPS;
      if (state.consecutiveSilentWakeups > limit) return;
    } else {
      state.consecutiveSilentWakeups = 0;
    }
    const elapsedMs = Math.max(0, (this.host.now ?? Date.now)() - job.startedAt);
    try {
      this.host.send({
        content: formatWakeupMessage(job, elapsedMs, stdoutDelta, stderrDelta, this.host),
        details: {
          job: {
            id: job.id,
            title: job.title,
            status: job.status,
            elapsedMs,
            stdoutDeltaBytes: stdoutDelta,
            stderrDeltaBytes: stderrDelta,
            wakeupStep: state.wakeupStep,
          },
        },
      });
    } catch {
      // Wakeups must never throw into the timer callback.
    }
  }
}

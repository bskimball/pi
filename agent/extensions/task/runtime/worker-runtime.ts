// worker-runtime: async RPC worker control plane.
//
// Owns registry/capacity, bounded errors, activity closure, subscriber
// invalidation, timers, idle phase policy, generation settlement, RPC event
// transitions, cooperative abort, escalation, and process-tree force kill.
// async-task.ts supplies model/circuit and Pi-notification policy through hooks
// and owns the task_* tool adapters.

import { advanceWorkerLifecycle, initialWorkerLifecycle, type WorkerLifecycleSnapshot, type WorkerLifecycleEvent } from "./worker-lifecycle.ts";
import { ActivityLedger, type ActivityStatus } from "./activity-ledger.ts";
import { JobRegistry } from "./job-registry.ts";
import { killProcessTree } from "./process-tree-kill.ts";
import { formatDeliveredResult } from "./report-delivery.ts";

export const DEFAULT_MAX_LIVE_WORKERS = 5;
export const TASK_CONCURRENCY_ENV = "PI_TASK_MAX_WORKERS";
export const MAX_CONFIGURED_WORKERS = 8;

export function configuredWorkerLimit(
  raw = process.env[TASK_CONCURRENCY_ENV],
): number {
  if (!raw?.trim()) return DEFAULT_MAX_LIVE_WORKERS;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= MAX_CONFIGURED_WORKERS
    ? value
    : DEFAULT_MAX_LIVE_WORKERS;
}

export const MAX_LIVE_WORKERS = configuredWorkerLimit();
export const MAX_SETTLED_META = 24;
export const MODEL_IDLE_MS = 300_000;
export const TOOL_IDLE_MS = 900_000;
export const RETRY_COMPACT_BUDGET_MS = 600_000;
/** Stored assistant/result preview. Full child output lives in the worker session file. */
export const LATEST_RESULT_CHARS = 12_000;

function storeLatestText(text: string): string {
  return formatDeliveredResult(text).text;
}

function appendLatestText(current: string, next: string): string {
  if (!next) return current;
  if (next.length >= LATEST_RESULT_CHARS) {
    return next.slice(next.length - LATEST_RESULT_CHARS);
  }
  if (current.length + next.length <= LATEST_RESULT_CHARS) return current + next;
  return current.slice(current.length - (LATEST_RESULT_CHARS - next.length)) + next;
}

function extractTextDelta(event: Record<string, unknown>): string {
  const update = event.assistantMessageEvent;
  if (!update || typeof update !== "object") return "";
  const delta = (update as { type?: string; delta?: unknown }).delta;
  if ((update as { type?: string }).type !== "text_delta" || typeof delta !== "string") {
    return "";
  }
  return delta.length > LATEST_RESULT_CHARS
    ? delta.slice(delta.length - LATEST_RESULT_CHARS)
    : delta;
}

export type { WorkerLifecycle } from "./worker-lifecycle.ts";
import type { WorkerLifecycle } from "./worker-lifecycle.ts";

export type WorkerPhase = "model" | "tool" | "retry" | "compacting" | "none";

export interface WorkerActivityState {
  runningById: ReadonlyMap<string, unknown>;
  runningAnonymous: readonly unknown[];
}

export interface WorkerStateView {
  lifecycle: WorkerLifecycle;
  phase: WorkerPhase;
  waitingUi: readonly unknown[];
}

export interface CapWorker {
  countsTowardCap: boolean;
  closed: boolean;
}

export interface RuntimeClient {
  pid?: number;
  isClosed: boolean;
  request(
    command: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<{ success: boolean }>;
  closeStdin(): void;
}

export interface RuntimeWorker extends CapWorker {
  lifecycle: WorkerLifecycle;
  phase: WorkerPhase;
  pendingUi?: Map<string, RuntimePendingUiRequest>;
  updatedAt: number;
  /** Monotonic renderer invalidation token; advances with each published state. */
  renderVersion: number;
  lastEventAt?: number;
  idleTimer?: NodeJS.Timeout;
  hardTimer?: NodeJS.Timeout;
  /** Per-generation budget; unset for persistent Fusion workers. */
  hardTimeoutMs?: number;
  abortTimer?: NodeJS.Timeout;
  /**
   * Persistent workers (Fusion sidekick) track phase but never arm an idle
   * kill timer. Defaults to normal bounded-idle behavior when unset.
   */
  disableIdleTimeout?: boolean;
  fallbackEpoch: number;
  fallbackInProgress: boolean;
  fallbackAwaitingAgentStart: boolean;
  killReason?: string;
  pid?: number;
  client?: RuntimeClient;
  ledger: ActivityLedger;
  errors: string[];
  subscribers?: Set<() => void>;
  pinnedInvalidate?: () => void;
}

export interface RuntimePendingUiRequest {
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  receivedAt: number;
  expectsReply: boolean;
}

export interface RuntimeEventWorker extends RuntimeWorker {
  generation: number;
  generationStartedAt: number;
  generationSettledAt?: number;
  turns: number;
  maxTurns: number;
  pendingSteer: number;
  pendingFollowUp: number;
  pendingUi: Map<string, RuntimePendingUiRequest>;
  latestAssistantText: string;
  latestResult: string;
  latestContextTokens?: number;
  modelError?: string;
  lastFailedTool?: { tool: string; summary: string };
  recoveryConcern?: string;
  recoveryNotified?: boolean;
  modelAttemptUsedTools: boolean;
  circuitFailureAttempt?: number;
  exitCode: number | null;
}

export type RuntimeFallbackResult = "retried" | "exhausted" | "cancelled";

export interface WorkerRuntimeEventHooks<TWorker extends RuntimeEventWorker> {
  normalizeToolName(name: unknown): string;
  summarizeToolArgs(args: unknown): string;
  extractAssistantText(message: object): string;
  onCompletedAssistantText?(worker: TWorker, text: string): void;
  shouldRetryFallback(worker: TWorker): boolean;
  retryFallback(worker: TWorker): Promise<RuntimeFallbackResult>;
  onSuccessfulSettlement?(worker: TWorker): void;
  onFailedSettlement?(worker: TWorker): void;
  beforeSettlementNotify?(worker: TWorker): void;
  afterSettlementNotify?(worker: TWorker): void;
  onRecoveryConcern?(worker: TWorker): void;
  /** Fresh context size from an assistant message that still has tool calls to run. */
  onMidTurnContext?(worker: TWorker): void;
}

export interface SettleGenerationOptions {
  error?: string;
  killReason?: string;
}

export interface WorkerRuntimeOptions {
  maxErrors?: number;
  maxSettled?: number;
  normalizeError?: (message: string) => string;
  abortGraceMs?: number;
}

export interface ModelFallbackState {
  hasNextAttempt: boolean;
  fallbackInProgress: boolean;
  killReason?: string;
  resultText?: string;
  modelError?: string;
  activitiesStarted: number;
}

const MODEL_FALLBACK_ERROR_PATTERN =
  /\b(?:auth[_ -]?unavailable|no auth available|no api key(?: found)?|unauthori[sz]ed|forbidden|authentication(?: failed| unavailable)?|invalid api key|model (?:not found|unavailable|is not available|[`"'][^`"'\r\n]+[`"'] does not exist)|provider (?:unavailable|returned (?:an )?error)|overloaded|rate.?limit(?:ed)?|too many requests|service.?unavailable|server.?error|internal.?error|(?:http\s*)?(?:429|500|502|503|504|524))\b/i;

/** True only for terminal provider/model failures where another configured
 * model can reasonably succeed. Tool, implementation, context, and control
 * failures must remain attached to the attempted model and never be replayed.
 */
export function isModelFallbackError(message: string | undefined): boolean {
  return !!message?.trim() && MODEL_FALLBACK_ERROR_PATTERN.test(message);
}

/**
 * Retry only clean model/provider failures. Once a worker has produced visible
 * output or started a tool, replaying its prompt could duplicate real work.
 */
export function shouldRetryModelFallback(state: ModelFallbackState): boolean {
  return (
    state.hasNextAttempt &&
    !state.fallbackInProgress &&
    !state.killReason &&
    !state.resultText?.trim() &&
    isModelFallbackError(state.modelError) &&
    state.activitiesStarted === 0
  );
}

export function splitQualifiedModel(
  model: string | undefined,
): { provider: string; modelId: string } | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return undefined;
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

export function isLiveLifecycle(lifecycle: WorkerLifecycle): boolean {
  return (
    lifecycle === "starting" ||
    lifecycle === "running" ||
    lifecycle === "retrying" ||
    lifecycle === "compacting" ||
    lifecycle === "aborting"
  );
}

export function hasActiveTools(worker: WorkerActivityState): boolean {
  return worker.runningById.size > 0 || worker.runningAnonymous.length > 0;
}

export function workerStateLabel(view: WorkerStateView): string {
  if (isLiveLifecycle(view.lifecycle) && view.lifecycle !== "aborting" && view.waitingUi.length) return "waiting for reply";
  if (view.lifecycle === "running") {
    if (view.phase === "tool") return "tool";
    if (view.phase === "model") return "thinking";
  }
  return view.lifecycle;
}

export function countLiveWorkers(workers: Iterable<CapWorker>): number {
  let count = 0;
  for (const worker of workers) {
    if (worker.countsTowardCap && !worker.closed) count++;
  }
  return count;
}

export function canStartWorker(workers: Iterable<CapWorker>): boolean {
  return countLiveWorkers(workers) < MAX_LIVE_WORKERS;
}

function isTerminalLifecycle(lifecycle: WorkerLifecycle): boolean {
  return lifecycle === "settled" || lifecycle === "failed" || lifecycle === "closed";
}

export class WorkerRuntime<TWorker extends RuntimeWorker> {
  readonly workers = new JobRegistry<TWorker>();
  private readonly lifecycleSnapshots = new WeakMap<TWorker, WorkerLifecycleSnapshot>();

  transitionLifecycle(worker: TWorker, type: WorkerLifecycleEvent["type"]): boolean {
    const previous = this.lifecycleSnapshots.get(worker) ?? initialWorkerLifecycle(
      worker.lifecycle, worker.closed ? "closed" : worker.countsTowardCap ? "alive" : "exited",
    );
    const accepted = previous.can({ type });
    if (!accepted) return false;
    const next = advanceWorkerLifecycle(previous, { type });
    this.lifecycleSnapshots.set(worker, next);
    worker.lifecycle = next.value as WorkerLifecycle;
    worker.closed = next.context.process === "closed";
    worker.countsTowardCap = next.context.process === "alive";
    if (isTerminalLifecycle(worker.lifecycle)) {
      worker.pendingUi?.clear();
      worker.phase = "none";
    }
    return accepted;
  }
  private readonly maxErrors: number;
  private readonly maxSettled: number;
  private readonly normalizeError: (message: string) => string;
  private readonly abortGraceMs: number;

  constructor(options: WorkerRuntimeOptions = {}) {
    this.maxErrors = Math.max(1, options.maxErrors ?? 12);
    this.maxSettled = Math.max(0, options.maxSettled ?? MAX_SETTLED_META);
    this.normalizeError = options.normalizeError ?? ((message) => message);
    this.abortGraceMs = Math.max(1, options.abortGraceMs ?? 5_000);
  }

  liveCount(): number {
    return countLiveWorkers(this.workers.values());
  }

  canStart(): boolean {
    return canStartWorker(this.workers.values());
  }

  pruneSettled(): void {
    this.workers.pruneSettled(
      (worker) => isTerminalLifecycle(worker.lifecycle) && !worker.countsTowardCap,
      this.maxSettled,
    );
  }

  notify(worker: TWorker): void {
    worker.renderVersion += 1;
    try {
      worker.pinnedInvalidate?.();
    } catch {
      // Presentation invalidation must never break worker control.
    }
    for (const subscriber of worker.subscribers ?? []) {
      try {
        subscriber();
      } catch {
        // Subscriber errors are isolated from lifecycle state.
      }
    }
  }

  touch(worker: TWorker): void {
    worker.updatedAt = Date.now();
    worker.lastEventAt = worker.updatedAt;
  }

  pushError(worker: TWorker, message: string): void {
    worker.errors.push(this.normalizeError(message));
    if (worker.errors.length > this.maxErrors) {
      worker.errors.splice(0, worker.errors.length - this.maxErrors);
    }
  }

  closeActivities(
    worker: TWorker,
    status: ActivityStatus = "completed",
  ): void {
    worker.ledger.closeAll(status);
  }

  clearIdle(worker: TWorker): void {
    if (!worker.idleTimer) return;
    clearTimeout(worker.idleTimer);
    worker.idleTimer = undefined;
  }

  clearHard(worker: TWorker): void {
    if (!worker.hardTimer) return;
    clearTimeout(worker.hardTimer);
    worker.hardTimer = undefined;
  }

  clearAbort(worker: TWorker): void {
    if (!worker.abortTimer) return;
    clearTimeout(worker.abortTimer);
    worker.abortTimer = undefined;
  }

  clearTimers(worker: TWorker): void {
    this.clearIdle(worker);
    this.clearHard(worker);
    this.clearAbort(worker);
  }

  armHard(worker: TWorker, timeoutMs: number): void {
    this.clearHard(worker);
    worker.hardTimer = setTimeout(() => {
      this.forceKill(worker, `exceeded ${timeoutMs / 1000}s time limit`);
    }, timeoutMs);
    worker.hardTimer.unref?.();
  }

  forceKill(worker: TWorker, reason: string): void {
    if (worker.closed) return;
    worker.fallbackEpoch += 1;
    worker.fallbackInProgress = false;
    worker.fallbackAwaitingAgentStart = false;
    worker.killReason = worker.killReason ?? reason;
    const pid = worker.pid ?? worker.client?.pid;
    if (pid != null) killProcessTree(pid);
    try {
      worker.client?.closeStdin();
    } catch {
      // Ignore close races after process termination.
    }
    this.notify(worker);
  }

  armIdle(worker: TWorker): void {
    this.clearIdle(worker);
    if (
      worker.closed ||
      isTerminalLifecycle(worker.lifecycle) ||
      worker.lifecycle === "starting"
    ) {
      worker.phase = "none";
      return;
    }
    if (worker.disableIdleTimeout) {
      // Persistent workers track phase for status without ever arming an
      // idle kill timer. Every entry point (startGeneration, handleEvent,
      // steering) funnels through here, so the exemption cannot be bypassed.
      if (worker.lifecycle === "retrying") worker.phase = "retry";
      else if (worker.lifecycle === "compacting") worker.phase = "compacting";
      else if (worker.lifecycle === "aborting") worker.phase = "none";
      else worker.phase = worker.ledger.hasActiveTools() ? "tool" : "model";
      return;
    }
    if (worker.lifecycle === "retrying" || worker.lifecycle === "compacting") {
      worker.phase = worker.lifecycle === "retrying" ? "retry" : "compacting";
      worker.idleTimer = setTimeout(() => {
        this.forceKill(
          worker,
          `retry/compacting budget exceeded (${RETRY_COMPACT_BUDGET_MS / 1000}s)`,
        );
      }, RETRY_COMPACT_BUDGET_MS);
      worker.idleTimer.unref?.();
      return;
    }
    if (worker.lifecycle === "aborting") {
      worker.phase = "none";
      return;
    }
    const toolPhase = worker.ledger.hasActiveTools();
    worker.phase = toolPhase ? "tool" : "model";
    const budgetMs = toolPhase ? TOOL_IDLE_MS : MODEL_IDLE_MS;
    // Streaming deltas skip armIdle to stay cheap but still touch lastEventAt,
    // so the budget measures silence rather than total turn length.
    const fire = () => {
      const quietMs = Date.now() - (worker.lastEventAt ?? 0);
      if (quietMs < budgetMs) {
        worker.idleTimer = setTimeout(fire, budgetMs - quietMs);
        worker.idleTimer.unref?.();
        return;
      }
      this.forceKill(
        worker,
        `idle for ${budgetMs / 1000}s${toolPhase ? " during tool execution" : ""}`,
      );
    };
    worker.idleTimer = setTimeout(fire, budgetMs);
    worker.idleTimer.unref?.();
  }

  settleGeneration<TEventWorker extends TWorker & RuntimeEventWorker>(
    worker: TEventWorker,
    lifecycle: "settled" | "failed",
    options: SettleGenerationOptions = {},
    hooks?: WorkerRuntimeEventHooks<TEventWorker>,
  ): boolean {
    if (worker.closed || isTerminalLifecycle(worker.lifecycle)) return false;
    if (!this.transitionLifecycle(worker, lifecycle === "settled" ? "SETTLE" : "FAIL")) return false;
    worker.fallbackEpoch += 1;
    worker.fallbackInProgress = false;
    worker.fallbackAwaitingAgentStart = false;
    this.clearIdle(worker);
    this.clearHard(worker);
    this.clearAbort(worker);
    this.closeActivities(
      worker,
      lifecycle === "failed" || options.killReason ? "error" : "completed",
    );
    worker.generationSettledAt = Date.now();
    worker.phase = "none";
    worker.pendingSteer = 0;
    worker.pendingFollowUp = 0;
    worker.pendingUi.clear();
    if (options.error) this.pushError(worker, options.error);
    if (options.killReason) worker.killReason = options.killReason;
    if (!worker.latestResult && worker.latestAssistantText) {
      worker.latestResult = worker.latestAssistantText;
    }
    worker.lastFailedTool = undefined;
    worker.recoveryConcern = undefined;
    if (lifecycle === "settled" && !worker.killReason) {
      hooks?.onSuccessfulSettlement?.(worker);
    } else if (lifecycle === "failed") {
      hooks?.onFailedSettlement?.(worker);
    }
    worker.updatedAt = Date.now();
    hooks?.beforeSettlementNotify?.(worker);
    this.notify(worker);
    hooks?.afterSettlementNotify?.(worker);
    return true;
  }

  handleExit<TEventWorker extends TWorker & RuntimeEventWorker>(
    worker: TEventWorker,
    exitCode: number | null,
    error: string,
    hooks?: WorkerRuntimeEventHooks<TEventWorker>,
  ): void {
    worker.exitCode = exitCode;
    worker.pid = undefined;
    this.clearTimers(worker);
    worker.fallbackEpoch += 1;
    worker.fallbackInProgress = false;
    worker.fallbackAwaitingAgentStart = false;
    // Publish process ownership atomically with settlement. Subscribers must
    // never observe a failed worker that still appears to hold capacity or a
    // live client after the process has already exited.
    this.transitionLifecycle(worker, "RELEASE");
    worker.client = undefined;
    if (worker.closed) {
      this.pruneSettled();
      return;
    }
    if (!isTerminalLifecycle(worker.lifecycle)) {
      this.settleGeneration(
        worker,
        "failed",
        { error: worker.killReason ?? error, killReason: worker.killReason },
        hooks,
      );
    } else {
      this.notify(worker);
    }
    this.transitionLifecycle(worker, "EXIT");
    this.pruneSettled();
  }

  startGeneration<TEventWorker extends TWorker & RuntimeEventWorker>(
    worker: TEventWorker,
  ): void {
    if (worker.closed || !this.transitionLifecycle(worker, "START")) return;
    worker.generation += 1;
    worker.generationStartedAt = Date.now();
    worker.generationSettledAt = undefined;
    worker.turns = 0;
    worker.pendingSteer = 0;
    worker.pendingFollowUp = 0;
    worker.pendingUi.clear();
    worker.latestAssistantText = "";
    worker.latestResult = "";
    worker.modelError = undefined;
    // Historical diagnostics remain in the child session; live results are generation-local.
    worker.errors.length = 0;
    worker.lastFailedTool = undefined;
    worker.recoveryConcern = undefined;
    worker.recoveryNotified = false;
    worker.circuitFailureAttempt = undefined;
    worker.modelAttemptUsedTools = false;
    worker.fallbackInProgress = false;
    worker.fallbackAwaitingAgentStart = false;
    worker.fallbackEpoch += 1;
    worker.killReason = undefined;
    worker.exitCode = null;
    this.touch(worker);
    if (worker.hardTimeoutMs != null) this.armHard(worker, worker.hardTimeoutMs);
    this.armIdle(worker);
  }

  handleEvent<TEventWorker extends TWorker & RuntimeEventWorker>(
    worker: TEventWorker,
    event: Record<string, unknown>,
    hooks: WorkerRuntimeEventHooks<TEventWorker>,
  ): void {
    if (worker.closed) return;
    const type = String(event.type ?? "");
    if (isTerminalLifecycle(worker.lifecycle) && type !== "agent_start") return;
    this.touch(worker);

    switch (type) {
      case "agent_start": {
        if (worker.fallbackAwaitingAgentStart) {
          worker.fallbackAwaitingAgentStart = false;
        }
        if (worker.lifecycle === "settled" || worker.lifecycle === "failed") {
          // A queued follow-up from either terminal state starts a full new
          // generation just like an explicit prompt. Do not leak prior
          // result/error/tool/UI state across it.
          this.startGeneration(worker);
        } else {
          this.transitionLifecycle(worker, "AGENT_START");
          this.armIdle(worker);
        }
        break;
      }
      case "agent_end": {
        this.armIdle(worker);
        break;
      }
      case "agent_settled": {
        if (worker.lifecycle === "aborting") {
          this.settleGeneration(
            worker,
            "settled",
            { killReason: worker.killReason ?? "aborted" },
            hooks,
          );
          return;
        } else if (
          worker.fallbackInProgress ||
          worker.fallbackAwaitingAgentStart
        ) {
          break;
        } else if (worker.lifecycle !== "failed") {
          if (hooks.shouldRetryFallback(worker)) {
            const generation = worker.generation;
            void hooks.retryFallback(worker).then((result) => {
              if (
                result === "exhausted" &&
                worker.generation === generation &&
                !isTerminalLifecycle(worker.lifecycle)
              ) {
                this.settleGeneration(
                  worker,
                  "failed",
                  {
                    error:
                      worker.modelError ?? "configured model fallbacks exhausted",
                  },
                  hooks,
                );
              }
            });
            return;
          } else if (
            worker.modelError &&
            !worker.killReason
          ) {
            this.settleGeneration(
              worker,
              "failed",
              { error: worker.modelError },
              hooks,
            );
            return;
          } else {
            this.settleGeneration(worker, "settled", {}, hooks);
            return;
          }
        }
        break;
      }
      case "turn_start": {
        worker.turns += 1;
        if (worker.turns > worker.maxTurns) {
          this.clearIdle(worker);
          this.forceKill(worker, `exceeded ${worker.maxTurns} turns`);
          return;
        }
        this.armIdle(worker);
        break;
      }
      case "tool_execution_start": {
        if (event.toolName !== "antigravity_acp_turn") {
          worker.modelAttemptUsedTools = true;
        }
        const callId =
          event.toolCallId == null ? undefined : String(event.toolCallId);
        worker.ledger.start(
          hooks.normalizeToolName(event.toolName),
          hooks.summarizeToolArgs(event.args),
          callId,
        );
        if (worker.lifecycle === "running") this.armIdle(worker);
        break;
      }
      case "tool_execution_end": {
        const callId =
          event.toolCallId == null ? undefined : String(event.toolCallId);
        const activity = worker.ledger.end(callId, Boolean(event.isError));
        if (event.toolName === "antigravity_acp_turn") {
          const result = event.result as
            | {
                content?: Array<{ type?: string; text?: string }>;
                details?: {
                  acpActivity?: unknown[];
                  nestedCalls?: unknown[];
                  acpReply?: boolean;
                };
              }
            | undefined;
          const details = result?.details;
          const didWork =
            !event.isError ||
            Boolean(details?.acpReply) ||
            (Array.isArray(details?.acpActivity) && details.acpActivity.length > 0) ||
            (Array.isArray(details?.nestedCalls) && details.nestedCalls.length > 0);
          if (didWork) {
            worker.modelAttemptUsedTools = true;
          }
          if (event.isError) {
            const text = Array.isArray(result?.content)
              ? result.content
                  .filter((part) => part?.type === "text" && typeof part.text === "string")
                  .map((part) => part.text!.trim())
                  .filter(Boolean)
                  .join("\n")
              : "";
            const error = text || "Antigravity ACP turn failed";
            worker.modelError = error;
            this.pushError(worker, error);
          }
        }
        if (activity) {
          const previous = worker.lastFailedTool;
          if (event.isError) {
            worker.lastFailedTool = { tool: activity.tool, summary: activity.summary };
            if (previous?.tool === activity.tool && previous.summary === activity.summary && !worker.recoveryConcern) {
              worker.recoveryConcern = `Consecutive failed ${activity.tool} calls with the same argument summary: ${activity.summary}. Inspect the actual calls and results before deciding whether progress has stalled.`;
              hooks.onRecoveryConcern?.(worker);
            }
          } else {
            worker.lastFailedTool = undefined;
          }
        }
        if (worker.lifecycle === "running") this.armIdle(worker);
        break;
      }
      case "message_update": {
        const delta = extractTextDelta(event);
        if (delta) {
          worker.latestAssistantText = appendLatestText(
            worker.latestAssistantText,
            delta,
          );
          worker.latestResult = worker.latestAssistantText;
        }
        break;
      }
      case "message_end": {
        const message = event.message;
        if (message && typeof message === "object") {
          const assistant = message as {
            role?: string;
            provider?: string;
            api?: string;
            stopReason?: string;
            errorMessage?: string;
            usage?: { input?: number; cacheRead?: number; cacheWrite?: number };
          };
          if (assistant.role === "assistant") {
            const usage = assistant.usage;
            const isMuse = assistant.provider === "muse-code" || assistant.api === "muse-code-cli";
            if (isMuse) {
              hooks.onMidTurnContext?.(worker);
            } else if (usage && [usage.input, usage.cacheRead, usage.cacheWrite].every(
              (value) => typeof value === "number" && Number.isFinite(value),
            )) {
              worker.latestContextTokens = usage.input! + usage.cacheRead! + usage.cacheWrite!;
              if (assistant.stopReason === "toolUse") hooks.onMidTurnContext?.(worker);
            }
            const text = hooks.extractAssistantText(message);
            if (text) {
              hooks.onCompletedAssistantText?.(worker, text);
              worker.latestAssistantText = storeLatestText(text);
              worker.latestResult = worker.latestAssistantText;
            }
            if (assistant.stopReason === "error" || assistant.errorMessage) {
              const error = String(
                assistant.errorMessage ?? "provider/model error",
              );
              worker.modelError = error;
              this.pushError(worker, error);
            } else if (assistant.stopReason !== "aborted") {
              worker.modelError = undefined;
            }
          }
        }
        if (isLiveLifecycle(worker.lifecycle)) this.armIdle(worker);
        break;
      }
      case "auto_retry_start": {
        this.transitionLifecycle(worker, "RETRY");
        this.armIdle(worker);
        break;
      }
      case "auto_retry_end": {
        if (event.success === false) {
          this.pushError(worker, String(event.finalError ?? "auto-retry failed"));
        }
        this.transitionLifecycle(worker, "RETRY_END");
        this.armIdle(worker);
        break;
      }
      case "compaction_start": {
        this.transitionLifecycle(worker, "COMPACT");
        this.armIdle(worker);
        break;
      }
      case "compaction_end": {
        if (event.aborted) {
          this.pushError(worker, "compaction aborted");
        } else if (event.errorMessage) {
          this.pushError(worker, String(event.errorMessage));
        }
        this.transitionLifecycle(worker, "COMPACT_END");
        this.armIdle(worker);
        break;
      }
      case "queue_update": {
        worker.pendingSteer = Array.isArray(event.steering)
          ? event.steering.length
          : 0;
        worker.pendingFollowUp = Array.isArray(event.followUp)
          ? event.followUp.length
          : 0;
        break;
      }
      case "extension_error": {
        this.pushError(worker, `extension_error: ${String(event.error ?? "")}`);
        break;
      }
      case "extension_ui_request": {
        const id = typeof event.id === "string" ? event.id : undefined;
        const method = String(event.method ?? "");
        if (!id || !method) break;
        const expectsReply = new Set(["select", "confirm", "input", "editor"]).has(
          method,
        );
        if (expectsReply) {
          worker.pendingUi.set(id, {
            id,
            method,
            title: typeof event.title === "string" ? event.title : undefined,
            message:
              typeof event.message === "string" ? event.message : undefined,
            options: Array.isArray(event.options)
              ? event.options.map(String)
              : undefined,
            receivedAt: Date.now(),
            expectsReply,
          });
        }
        break;
      }
      default: {
        if (
          isLiveLifecycle(worker.lifecycle) &&
          worker.lifecycle === "running" &&
          type !== "message_update" &&
          type !== "tool_execution_update" &&
          type !== "bash_execution_update"
        ) {
          this.armIdle(worker);
        }
        break;
      }
    }
    // Streaming deltas do not change pinned-card or task_wait status text.
    // Pushing every token/output chunk through onUpdate rebuilds the parent
    // tool-result surface and can native-abort Windows ConPTY / V8.
    const isStreamingDelta =
      type === "message_update" ||
      type === "tool_execution_update" ||
      type === "bash_execution_update";
    if (!isStreamingDelta) {
      this.notify(worker);
    }
  }

  async abort(worker: TWorker): Promise<{ cooperative: boolean; settled: boolean }> {
    worker.fallbackEpoch += 1;
    worker.fallbackInProgress = false;
    worker.fallbackAwaitingAgentStart = false;
    if (isTerminalLifecycle(worker.lifecycle) || worker.closed) return { cooperative: false, settled: true };
    this.transitionLifecycle(worker, "ABORT");
    worker.killReason = worker.killReason ?? "abort requested";
    this.clearIdle(worker);
    this.notify(worker);

    let cooperative = false;
    if (worker.client && !worker.client.isClosed) {
      try {
        cooperative = (await worker.client.request({ type: "abort" }, 5_000)).success;
      } catch {
        cooperative = false;
      }
    }
    const limit = Date.now() + this.abortGraceMs;
    while (Date.now() < limit && !isTerminalLifecycle(worker.lifecycle)) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const settled = isTerminalLifecycle(worker.lifecycle);
    this.notify(worker);
    return { cooperative, settled };
  }

  async abortAndEscalate(worker: TWorker): Promise<{
    cooperative: boolean;
    settled: boolean;
    escalated: boolean;
    exited: boolean;
  }> {
    const cooperativeResult = await this.abort(worker);
    if (cooperativeResult.settled) {
      return {
        ...cooperativeResult,
        escalated: false,
        exited: worker.client?.isClosed ?? false,
      };
    }
    this.forceKill(worker, "abort force-kill after grace period");
    const deadline = Date.now() + this.abortGraceMs;
    while (
      Date.now() < deadline &&
      worker.countsTowardCap &&
      !worker.client?.isClosed
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const exited = !worker.countsTowardCap || worker.client?.isClosed === true;
    this.notify(worker);
    return {
      cooperative: cooperativeResult.cooperative,
      settled: isTerminalLifecycle(worker.lifecycle),
      escalated: true,
      exited,
    };
  }
}

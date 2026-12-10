// async-task: session-backed bidirectional RPC sub-agents.
//
// Tools: task_start, task_rebind, task_status, task_list, task_send, task_wait,
//        task_abort, task_close, task_reply, task_chain.
// Additive to the existing synchronous `task` tool in amp-task.ts.
// Plain bounded tool results only — no custom TUI renderers or render timers.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HANDOFF_INSTRUCTION } from "./runtime/report-delivery.ts";
import { installPassiveNotes, writePassiveNote } from "./runtime/passive-notes.ts";
import { childToolArgs } from "./runtime/child-process.ts";
import { Type } from "typebox";
import {
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import {
  agentParamDescription,
  apexAgentList,
  piAgentParamDescription,
  composeSpecialistSharedPrompts,
  discoverAgents,
  isApexRosterAgent,
  isFusionOnlyAgent,
  isWorkCrewAgent,
  modelAttempts,
  modelInHydraScope,
  orchestrateAgentList,
  orchestrateAgentParamDescription,
  parseThinkingOverride,
  validateThinkingForAttempts,
  resolveModelOverride,
  taskAllowsFallback,
  resolveAgentThinking,
  resolveSubagentModelsAndThinking,
  workerModelChain,
  THINKING_OVERRIDE_DESCRIPTION,
  scopeAttemptChain,
  hydraScopeProviders,
  stderrDiagnostic,
  workCrewList,
  WORK_CREW_AGENTS,
  type AgentDef,
} from "./runtime/agent-discovery.ts";
import {
  argsSummary,
  missionFromPrompt,
} from "./presentation/task-view.ts";
import {
  installTaskRenderSafety,
  paintTaskPinnedSurface,
} from "./presentation/render-safety.ts";
import { writeLastPhase } from "./runtime/last-phase.ts";
import { RpcClient } from "./runtime/rpc-client.ts";
import {
  createWorkerIdentity,
  findWorkerByHandle,
  findWorkerByInstance,
} from "./runtime/worker-identity.ts";
import {
  classifyWorkerSidecar,
  deleteWorkerSidecar,
  isPidAlive,
  listWorkerSidecars,
  rebindFusion,
  writeWorkerSidecar,
  type WorkerSidecar,
} from "./runtime/worker-sidecar.ts";
import {
  killProcessTree,
  killProcessTreeSync,
} from "./runtime/process-tree-kill.ts";
import {
  ActivityLedger,
  type Activity,
} from "./runtime/activity-ledger.ts";
import {
  taskPresentationEnabled,
  withTaskPresentation,
} from "./presentation/presentation.ts";
import {
  textResult,
  resolveCwd,
  validateCwd,
} from "./runtime/tool-result.ts";
import {
  boundExpandedCardText,
  boundText,
  capRenderedCardLines,
  cleanOneLine,
  extractAssistantText,
  formatAge,
  renderedCardCharCount,
} from "./runtime/text-bounds.ts";
import {
  boundControlMessage,
  fleetSnapshotKey,
  installFleetControl,
  installTaskExtensionRunner,
  isAgentWorkspaceOpen,
  publishFleetSnapshot,
  removeFleetControl,
  removeTaskExtensionRunner,
  type FleetControl,
  type FleetControlResult,
  type FleetSnapshotItem,
  type TaskExtensionOutcome,
  type TaskExtensionRunHandle,
  type TaskExtensionRunner,
  type TaskExtensionSpawnRequest,
  type TaskExtensionWorkerSnapshot,
} from "./runtime/fleet-bus.ts";
import { safeTruncateToWidth } from "./presentation/safe-text-layout.ts";
import {
  TREE,
  WidthText,
  fitLine,
  formatDuration,
  textContent,
  type ToolRenderContext,
} from "./presentation/ui-common.ts";
import {
  MAX_LIVE_WORKERS,
  MAX_SETTLED_META,
  isLiveLifecycle,
  shouldRetryModelFallback,
  splitQualifiedModel,
  workerStateLabel,
  WorkerRuntime,
  type RuntimeEventWorker,
  type RuntimeFallbackResult,
  type RuntimePendingUiRequest,
  type WorkerLifecycle,
  type WorkerPhase,
  type WorkerRuntimeEventHooks,
} from "./runtime/worker-runtime.ts";
import {
  getSharedModelCircuitBreaker,
  isQualifyingCircuitFailure,
} from "./runtime/model-circuit-breaker.ts";
import {
  contextCheckpointNote,
  shouldCheckpointTimedOutWait,
} from "./runtime/task-compaction-policy.ts";
import {
  activityRows,
  boundedRailTextLines,
  buildTreeLines,
  type TreeRow,
} from "./presentation/tree-view.ts";
import {
  detailRow,
  emptyStateLines,
  finiteNumber,
  lifecycleKind,
  metaText,
  noteRow,
  previewLines,
  receiptHeader,
  safeLine,
  spanText,
  statusLabel,
  tailLines,
  type StatusKind,
} from "./presentation/status-view.ts";
import { noticeComponent, type NoticeRow } from "./presentation/notice-view.ts";
import {
  evaluateRewait,
  formatRewaitRejected,
  resolveWaitTimeoutSec,
  waitForSnapshot,
  type WaitOutcome,
  type DispatchWaitOutcome,
} from "./runtime/wait-policy.ts";
import {
  DISPATCH_ENTRY_TYPE,
  DISPATCH_USAGE,
  formatDispatchAck,
  formatDispatchPrompt,
  formatDispatchWaitYield,
  nextDispatchId,
} from "./runtime/dispatch-steer.ts";
import {
  WAIT_DEFAULT_TIMEOUT_SEC,
  SETTLED_RESULT_CHARS,
  formatCompactWorkerStatus,
  formatDeliveredResult,
  deadWorkerConnectionMessage,
  formatWaitHeartbeat,
  type WorkerStatusSnapshot,
} from "./runtime/worker-status.ts";
import {
  evaluateSettledReport,
  parseReportSchema,
  reportInstruction,
  reportStatusLine,
  type ReportStatus,
} from "./runtime/report-schema.ts";
import { assembleChainDigest, substitutePrev } from "./runtime/chain-prev.ts";
import {
  FusionLifecycle,
  fusionIdentityFromState,
  fusionIdentityReceipt,
  fusionModelId,
  fusionContextGuardReceipt,
  fusionContextGuardSteer,
  fusionContextOverLimit,
  isMuseWorker,
  refreshMuseContextTokens,
  sidekickOverride,
  type FusionConfigureEvent,
  type FusionObservedIdentity,
} from "./runtime/fusion-lifecycle.ts";

// ---------------------------------------------------------------- constants


const MAX_ACTIVITIES = 40;
const MAX_ERRORS = 12;
const STATUS_TEXT_CAP = 4_000;
const STATUS_LINE_CAP = 40;
const DEFAULT_TIMEOUT_SEC = 1800;
const DEFAULT_MAX_TURNS = 30;

const ABORT_GRACE_MS = 5_000;
const PROMPT_ACCEPT_TIMEOUT_MS = 60_000;

/** Lead inline implementation edits per user turn that trigger one orchestrate dispatch nudge. */
export const ORCHESTRATE_INLINE_NUDGE_EVERY = 2;
/** Lead discovery tool calls per user turn that trigger one orchestrate dispatch nudge. */
export const ORCHESTRATE_DISCOVERY_NUDGE_EVERY = 6;

type OrchestrateCategory = "implementation" | "live-page" | "gates" | "discovery";
const ORCHESTRATE_THRESHOLDS: Record<OrchestrateCategory, number> = {
  implementation: ORCHESTRATE_INLINE_NUDGE_EVERY,
  "live-page": 1,
  gates: 2,
  discovery: ORCHESTRATE_DISCOVERY_NUDGE_EVERY,
};

function orchestrateCategory(tool: string, input: unknown): OrchestrateCategory | undefined {
  if (tool === "edit" || tool === "write") return "implementation";
  if (tool === "browser_attach") return "live-page";
  if (new Set(["read", "ffgrep", "fffind", "grep", "find", "ls", "lsp"]).has(tool)) return "discovery";
  if (tool !== "bash" && tool !== "powershell") return undefined;
  const command = (input as { command?: unknown } | undefined)?.command;
  if (typeof command !== "string") return undefined;
  if (tool === "bash" && /(?:^|;|&&|\|\||\|)\s*(?:[A-Za-z_]\w*=\S+\s+)*(?:npx\s+)?agent-browser(?=\s|$|[;&|])/.test(command)) return "live-page";
  if (/\b(?:cat\s*>>?\s*[^\s;&|]+|tee\s+(?!-)[^\s;&|]+|sed\s+-i\b|Set-Content\b|Out-File\b|Add-Content\b)/i.test(command)
    || /(?<![\d>&])>(?![&>])\s*(?!\/dev\/null\b)[\w./~$-]+/.test(command)) return "implementation";
  if (/\b(?:npm\s+(?:run\s+(?:lint|typecheck|test|build|check)\b|test\b)|(?:pnpm|yarn|bun)\s+(?:run\s+)?(?:lint|typecheck|test|build|check)\b|vp\s+(?:check|test|build|lint)\b|tsc\b|oxlint\b|eslint\b|vitest\b|jest\b|node\s+(?:--experimental-transform-types\s+)?--test\b)/i.test(command)) return "gates";
  if (tool === "bash" && /^\s*(?:cat\s+[^>]|sed\s+-n\b|head\b|tail\b|grep\b|rg\b|ls\b|find\b|git\s+(?:log|show|diff)\b)/.test(command)) return "discovery";
  return undefined;
}

function orchestrateInlineNudge(category: OrchestrateCategory, count: number): string {
  const dispatch: Record<OrchestrateCategory, string> = {
    implementation: "task_send the rest to the live writer, or task_start one machinist (artisan if the slice is visual) when none is live. Same files stay with that writer",
    "live-page": "one inspector owns this surface: task_send the check if one is live, otherwise task_start one inspector",
    gates: "one stevedore after writers settle: task_send that pass if one is live, otherwise task_start one. Do not open another for the same tree",
    discovery: "task_send a gap to the scout that already returned, or task_start one scout with a slice-pack brief when none has",
  };
  return `[orchestrate] ${count} inline ${category} calls this turn; ${dispatch[category]}.`;
}

/** Follow-up commands carried by every settlement notice, model-side and UI. */
const SETTLED_HINT =
  "Use task_wait for the report and its full-file link if oversized; task_send for follow-up; task_close to reap.";
/** Result preview budget in the settlement notice payload. */
const NOTICE_RESULT_CAP = 400;

/** Tools that must never be available inside a child worker. */
const EXCLUDED_CHILD_TOOLS = [
  "task",
  "task_start",
  "task_rebind",
  "task_status",
  "task_list",
  "task_send",
  "task_wait",
  "task_abort",
  "task_close",
  "task_reply",
  "task_chain",
  "subagent",
  "wait_for_subagents",
  "wait",
].join(",");

export type { WorkerLifecycle } from "./runtime/worker-runtime.ts";

/**
 * Lifecycle matrix for task_send modes, shared by the tool and the fleet
 * control channel. Steer rides the next model-call boundary (live workers
 * only); follow_up queues for the next generation (any worker with a live
 * connection); prompt starts a new generation (settled/failed only).
 * Pure so tests can pin the matrix without spawning a worker.
 */
export function sendModeAllowed(
  lifecycle: WorkerLifecycle,
  mode: "steer" | "follow_up" | "prompt",
): boolean {
  if (mode === "steer") return isLiveLifecycle(lifecycle);
  if (mode === "prompt") return lifecycle === "settled" || lifecycle === "failed";
  return true;
}
type IdlePhase = WorkerPhase;

interface PendingUiRequest extends RuntimePendingUiRequest {
  /** Fire-and-forget methods never expect a reply. */
  expectsReply: boolean;
}

interface GenerationSnapshot {
  generation: number;
  startedAt: number;
  settledAt?: number;
  turns: number;
  resultText: string;
  errorText?: string;
  exitCode: number | null;
  killReason?: string;
}

interface WorkerView {
  /** Absent only on historical receipts written before durable identities. */
  instanceId?: string;
  id: string;
  agent: string;
  mission: string;
  sessionFile?: string;
  model?: string;
  thinking?: string;
  lifecycle: WorkerLifecycle;
  phase: IdlePhase;
  generation: number;
  turns: number;
  maxTurns: number;
  createdAt: number;
  lastEventAt?: number;
  pendingSteer: number;
  pendingFollowUp: number;
  activities: Activity[];
  waitingUi: PendingUiRequest[];
  latestText: string;
  killReason?: string;
  countsTowardCap: boolean;
  reportStatus?: ReportStatus;
  cleanupComplete?: boolean;
  cleanupWorkers?: number;
  cleanupMaxWorkers?: number;
}

interface AsyncRenderState {
  hasResult?: boolean;
  startedAt?: number;
}

interface Worker extends RuntimeEventWorker {
  instanceId: string;
  id: string;
  agent: string;
  mission: string;
  cwd: string;
  model?: string;
  thinking?: string;
  initialPrompt: string;
  allowFallback?: boolean;
  modelAttempts: Array<string | undefined>;
  modelAttemptIndex: number;
  /** Spawned from an explicit user model override: exempt from Hydra scope enforcement. */
  explicitModel?: boolean;
  /** Attempt index whose qualifying failure was already persisted. */
  circuitFailureAttempt?: number;
  fallbackReplaySafe: boolean;
  createdAt: number;
  timeoutMs: number;
  client?: RpcClient;
  sessionDir: string;
  sessionId?: string;
  sessionFile?: string;
  notifiedGeneration: number;
  waiters: Array<{
    generation: number;
    resolve: (snapshot: GenerationSnapshot) => void;
    timer?: NodeJS.Timeout;
  }>;
  /** True once a task_start result surface became this worker's canonical card. */
  hasPinnedSurface?: boolean;
  /** Lifecycle frozen for the canonical work card while process cleanup runs. */
  pinnedLifecycle?: WorkerLifecycle;
  cleanupComplete?: boolean;
  cleanupWorkers?: number;
  cleanupMaxWorkers?: number;
  pendingUi: Map<string, PendingUiRequest>;
  lastPersistedSidecar?: { lifecycle: WorkerLifecycle; generation: number; pid?: number };
  reportSchema?: string;
  parsedReport: Record<string, unknown> | null;
  reportStatus: ReportStatus;
  reportError?: string;
  lastWaitTimeoutAt?: number;
  lastWaitTimeoutSec?: number;
  lastWaitGeneration?: number;
  /** Generation whose settled result task_wait already returned; multi-id waits skip it. */
  waitDeliveredGeneration?: number;
  /** Generation in which the sidekick context guard already steered. */
  contextGuardGeneration?: number;
  /** Last steer/follow_up for this generation; queued until the child queue drains. */
  directive?: { queued: boolean; text: string };
  /** Fusion's sole persistent counterpart; never participates in fallback. */
  fusion?: boolean;
  /** On-demand sidekick model/thinking; excluded from reuse, resume, and /mode configure. */
  pinnedModel?: boolean;
  fusionParentSessionId?: string;
  /** Prompts in the current Fusion chain (initial assignment + corrections). Owned by fusion-lifecycle. */
  fusionChainPrompts?: number;
  /** Suppress `[async-task-settled]` auto-turn notifications for extension-owned workers. */
  suppressSettledNotice?: boolean;
}

// ---------------------------------------------------------------- helpers

function rpcSessionRoot(): string {
  // Isolated under the gitignored Pi runtime sessions tree.
  return path.join(os.homedir(), ".pi", "agent", "sessions", "rpc-workers");
}

function ensureSessionDir(instanceId: string): string {
  const dir = path.join(rpcSessionRoot(), instanceId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}


/**
 * Turn counter for worker surfaces. Fusion workers run uncapped
 * (Number.MAX_SAFE_INTEGER), so a raw `turns/maxTurns` ratio would leak
 * the sentinel into the transcript; render those as `N turns`.
 */
function turnCountText(turns: number, maxTurns: number): string {
  return maxTurns > 0 && maxTurns <= 100_000 ? `${turns}/${maxTurns} turns` : `${turns} turns`;
}

function renderWorkerCard(
  view: WorkerView,
  theme: any,
  expanded: boolean,
  waiting = false,
): Component {
  return new WidthText((width) => {
    const now = Date.now();
    const state = workerStateLabel(view);
    const stateColor =
      view.lifecycle === "failed" || view.lifecycle === "closed"
        ? "error"
        : view.lifecycle === "settled"
          ? "success"
          : view.waitingUi.length || view.lifecycle === "retrying"
            ? "warning"
            : "accent";
const meta = [
      view.model,
      view.thinking && `think:${view.thinking}`,
      `gen:${view.generation}`,
      turnCountText(view.turns, view.maxTurns),
    ]
      .filter(Boolean)
      .join(" · ");
    const left = `${theme.fg(stateColor, TREE.statusActive)} ${theme.fg("dim", view.id)} ${theme.fg("accent", view.agent)}${meta ? ` ${theme.fg("dim", `(${meta})`)}` : ""}  ${theme.fg("text", view.mission)}`;
    const elapsed = formatDuration(now - view.createdAt);
    const lines = [
      fitLine(
        left,
        `${theme.fg(stateColor, state)} ${theme.fg("dim", elapsed)}`,
        width,
      ),
    ];

    // Children are accumulated first so exactly one actual final child can own
    // TREE.last; every earlier child keeps TREE.branch.
    const rows: TreeRow[] = [];

    rows.push(
      ...activityRows(theme, width, view.activities, {
        expanded,
        collapsedLimit: 4,
        expandedLimit: 16,
        now,
      }),
    );

    if (view.waitingUi.length) {
      const request = view.waitingUi[0];
      rows.push({
        line: (rail) =>
          safeTruncateToWidth(
            `${theme.fg("dim", rail)} ${theme.fg("warning", "?")} ${theme.fg("text", cleanOneLine(request.title || request.message || request.method, 160))} ${theme.fg("dim", `[${request.id}]`)}`,
            width,
          ),
      });
    }
    if (view.pendingSteer || view.pendingFollowUp) {
      rows.push({
        line: (rail) =>
          safeTruncateToWidth(
            `${theme.fg("dim", rail)}${TREE.hang}${theme.fg("muted", `queued: ${view.pendingSteer} steer · ${view.pendingFollowUp} follow-up`)}`,
            width,
          ),
      });
    }

    // The latest-text preview hangs off the child above it rather than
    // becoming its own branch, so it can never own the terminal edge.
    let headerPreview: string[] | undefined;
    if (expanded && view.latestText) {
      const preview = boundExpandedCardText(view.latestText, {
        maxChars: 2_400,
        maxLines: 8,
        keep: "tail",
      }).text.split(/\r?\n/);
      if (rows.length) rows[rows.length - 1].continuation = preview;
      else headerPreview = preview;
    }

    if (view.killReason) {
      rows.push({
        line: (rail) =>
          safeTruncateToWidth(
            `${theme.fg("dim", rail)} ${theme.fg("error", "×")} ${theme.fg("error", cleanOneLine(view.killReason, 180))}`,
            width,
          ),
      });
    } else if (waiting && !["settled", "failed", "closed"].includes(view.lifecycle)) {
      rows.push({
        line: (rail) =>
          safeTruncateToWidth(
            `${theme.fg("dim", rail)}${TREE.hang}${theme.fg("muted", "Esc stops waiting; worker continues · task_abort stops it")}`,
            width,
          ),
      });
    } else if (view.cleanupComplete) {
      rows.push({
        line: (rail) =>
          fitLine(
            `${theme.fg("dim", rail)} ${theme.fg("success", "✓")} ${theme.fg("success", "task complete")}`,
            theme.fg(
              "dim",
              `slot released · ${view.cleanupWorkers ?? 0}/${view.cleanupMaxWorkers ?? MAX_LIVE_WORKERS} workers`,
            ),
            width,
          ),
      });
    }
    if (view.reportStatus && view.reportStatus !== "none-requested") {
      rows.push({
        line: (rail) =>
          safeTruncateToWidth(
            `${theme.fg("dim", rail)}${TREE.hang}${theme.fg("muted", reportStatusLine(view.reportStatus!, null))}`,
            width,
          ),
      });
    }

    const assembled = buildTreeLines(
      theme,
      width,
      lines[0],
      rows,
      boundedRailTextLines(theme, width, headerPreview ?? []),
    );
    return expanded ? capRenderedCardLines(assembled) : assembled;
  }, "[async worker display unavailable]");
}

function noteExpandedCardRender(kind: string, lines: readonly string[]): void {
  writeLastPhase(
    `task-card:expand kind=${kind} chars=${renderedCardCharCount(lines)}`,
  );
}

function viewFromDetails(details: unknown): WorkerView | undefined {
  if (!details || typeof details !== "object") return undefined;
  const candidate = (details as { worker?: unknown }).worker ?? details;
  if (!candidate || typeof candidate !== "object") return undefined;
  const view = candidate as WorkerView;
  return typeof view.id === "string" && typeof view.agent === "string"
    ? view
    : undefined;
}

/* ----------------------------------------------------------------
 * Control receipts (task_status / task_list / task_send / task_abort /
 * task_reply). These are deliberately compact: the worker's own story is told
 * by the pinned task_start card, so a control call only reports what it did.
 * Everything is built from structured `details`, never from the human text.
 * ---------------------------------------------------------------- */

function detailRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

interface ControlReceipt {
  id?: string;
  /** Operation/mode being performed: `steer`, `confirm`, `3 live`… */
  operation?: string;
  meta?: string;
  kind: StatusKind;
  /** Outcome word for the right rail (defaults to the kind's label). */
  label?: string;
  /** One short bounded message. */
  message?: string;
  /** Extra dim rows; bounded and only widened when expanded. */
  notes?: readonly string[];
  duration?: string;
}

function controlLines(
  theme: any,
  width: number,
  tool: string,
  receipt: ControlReceipt,
  expanded: boolean,
): string[] {
  const header = receiptHeader(theme, width, {
    tool,
    id: receipt.id,
    subject: receipt.operation,
    meta: receipt.meta,
    kind: receipt.kind,
    label: receipt.label,
    duration: receipt.duration,
    rootGlyph: TREE.receipt,
  });
  const rows: TreeRow[] = [];
  if (receipt.message) {
    rows.push(
      noteRow(
        theme,
        width,
        receipt.message,
        receipt.kind === "failed" ? "error" : "muted",
      ),
    );
  }
  for (const note of (receipt.notes ?? []).slice(0, expanded ? 6 : 2)) {
    rows.push(noteRow(theme, width, note));
  }
  return rows.length ? buildTreeLines(theme, width, header, rows) : [header];
}

/** Compact receipt for a result that carries no usable structured details. */
function controlFallbackLines(
  theme: any,
  width: number,
  tool: string,
  text: unknown,
  isError: boolean,
): string[] {
  const header = receiptHeader(theme, width, {
    tool,
    kind: isError ? "failed" : "unknown",
    rootGlyph: TREE.receipt,
  });
  const lines = tailLines(text, 3, 300);
  if (!lines.length) return [header];
  return [
    header,
    ...previewLines(theme, width, lines, isError ? "error" : "toolOutput"),
  ];
}

/** One-line call row shown while a control tool is in flight. */
function controlCallLine(
  theme: any,
  width: number,
  tool: string,
  args: unknown,
  started: boolean,
): string {
  const raw = detailRecord(args);
  const id = safeLine(raw?.id, 40);
  const operation = safeLine(raw?.mode ?? raw?.request_id, 60);
  return receiptHeader(theme, width, {
    tool,
    id: id || undefined,
    subject: operation || undefined,
    kind: started ? "running" : "queued",
    label: started ? "working" : "queued",
    rootGlyph: TREE.receipt,
  });
}

/**
 * Shared call/result wiring for the control tools: the call row is blanked as
 * soon as a result exists, and every builder runs inside WidthText so a throw
 * degrades to one bounded fallback line.
 */
function controlRenderers(
  tool: string,
  build: (
    result: any,
    theme: any,
    width: number,
    expanded: boolean,
  ) => string[],
) {
  return withTaskPresentation({
    renderShell: "self" as const,
    renderCall(
      args: any,
      theme: any,
      context: ToolRenderContext<AsyncRenderState, any>,
    ): Component {
      if (context.expanded) {
        noteExpandedCardRender(`${tool}-call`, []);
      }
      return new WidthText(
        (width) =>
          context.state.hasResult
            ? []
            : [controlCallLine(theme, width, tool, args, context.executionStarted)],
        `[${tool} call unavailable]`,
      );
    },
    renderResult(
      result: any,
      options: { expanded: boolean; isPartial: boolean },
      theme: any,
      context: ToolRenderContext<AsyncRenderState, any>,
    ): Component {
      context.state.hasResult = true;
      return new WidthText((width) => {
        const expandedNow = context.expanded || options.expanded;
        const lines = build(result, theme, width, expandedNow);
        const out = expandedNow ? capRenderedCardLines(lines) : lines;
        if (expandedNow) noteExpandedCardRender(tool, out);
        return out;
      }, `[${tool} result unavailable]`);
    },
  });
}

/** Map a control outcome word onto the shared status vocabulary. */
function outcomeKind(outcome: string): StatusKind {
  switch (outcome) {
    case "accepted":
    case "delivered":
    case "cancelled":
    case "settled":
      return "succeeded";
    case "queued":
      return "waiting";
    case "rejected":
    case "failed":
    case "escalated":
    case "unconfirmed":
      return "failed";
    case "noop":
      return "unknown";
    default:
      return "unknown";
  }
}

function renderLaunchReceipt(view: WorkerView, theme: any): Component {
  return new WidthText((width) => {
    const state =
      view.lifecycle === "failed" || view.lifecycle === "closed"
        ? theme.fg("error", view.lifecycle)
        : theme.fg("success", view.id === "starting" ? "starting" : "started");
    const left = `${theme.fg("success", TREE.statusActive)} ${theme.fg("dim", "async")} ${theme.fg("accent", view.agent)} ${theme.fg("text", view.id)}  ${theme.fg("text", view.mission)}`;
    const hint =
      view.id === "starting"
        ? state
        : `${state} ${theme.fg("dim", `· task_wait ${view.id} for live progress`)}`;
    return [fitLine(left, hint, width)];
  }, "[async worker launch unavailable]");
}

// ---------------------------------------------------------------- extension

export default function (pi: ExtensionAPI) {
  installPassiveNotes(pi);
  // Trial runner only. Unset in normal use so specialist tools stay registered.
  if (process.env.PI_TRIAL_DISABLE_DELEGATION === "1") return;
  if (taskPresentationEnabled()) installTaskRenderSafety();
  const agents = discoverAgents();
  const apexAgents = new Map([...agents].filter(([name]) => isApexRosterAgent(name)));
  const apexAgentCatalog = apexAgentList(agents);
  const orchestrateAgentCatalog = orchestrateAgentList(agents);
  const sidekickDef = agents.get("sidekick");
  const utopiaAgentCatalog = sidekickDef
    ? `${apexAgentCatalog}\n- sidekick: ${sidekickDef.description}`
    : apexAgentCatalog;
  const taskStartFullDescription = `Start a specialist in an isolated session for broad investigation, separable implementation, or independent review. Multi-file, long-running, or frontend work may remain inline in regular mode. Returns task_N immediately and runs in the background. Stay responsive to the user: continue useful lead work or reply while workers run. Worker completion automatically wakes an idle lead; retrieve the report with task_wait then. Wait immediately only when the next action requires the result. Do not poll or invent work to fill the wait.

Available agents:
${apexAgentCatalog}

At most ${MAX_LIVE_WORKERS} live workers; each holds a slot until task_close.`;
  const taskStartUtopiaDescription = `Start a warm reusable sidekick or an isolated specialist in the background. Utopia is inline-first for bounded coherent edits, while multi-file recon, iterative edit/test/lint/build loops, mechanical sweeps, and desktop automation go to \`sidekick\` (\`task_start\`, agent \`sidekick\`). Start disjoint units together in one message for parallel workers. An idle sidekick is reused with its cached context up to ~100k tokens: pass \`reuse: "task_N"\` to continue a specific idle sidekick, omit it to continue the earliest idle one, or pass \`context: "fresh"\` to start clean without parking idle sidekicks (keep idle sidekicks warm until finished; close one-shot specialists when accepted). Use \`task_send\` prompt for at most one corrective pass per unit. Stay conversational while workers run: completion wakes an idle lead; retrieve reports with \`task_wait\`, and wait immediately only when the next action requires the result.

Available agents:
${utopiaAgentCatalog}

At most ${MAX_LIVE_WORKERS} live workers; each holds a slot until task_close.`;
  const taskStartOrchestrateDescription = taskStartFullDescription
    .replace(
      "Multi-file, long-running, or frontend work may remain inline in regular mode.",
      "In this mode substantial implementation slices go to specialists; all visual and UI implementation goes to artisan, not machinist.",
    )
    .replace(apexAgentCatalog, orchestrateAgentCatalog);
  const taskStartPersistentDescription = `Default route for execution in Fusion: use it for iterative edit/run/inspect loops, test/build/gate runs, dev-server and browser/CUA verification, broad scans, and mechanical changes instead of spending lead turns on them. Each call starts a clean sidekick unit with one cohesive outcome, exact owned paths, and one direct acceptance check. Start every disjoint unit of a wave in one message; each busy sidekick leaves the next unit to a parallel worker. An idle sidekick is reused with its cached context: pass reuse: "task_N" to continue a specific one, or omit it to continue the earliest idle one. Pass context: "fresh" when the unit needs no prior findings: it starts on a clean sidekick and leaves idle ones warm (one is parked only when the worker cap is reached). Idle sidekicks over 100k context tokens also start fresh, and a running unit that passes 100k is asked to settle with a handoff. Collect a wave with one task_wait over ids. Use task_start for every new outcome or path set. Use task_send prompt only for one corrective pass against the unchanged contract; the runtime blocks a second correction. One-shot librarian/stevedore/oracle/picasso work goes via the synchronous task tool only when the user names that specialist. When the user asks for a sub-agent on demand, including a named model or thinking level, call task_start with agent "sidekick" and pass that model/thinking: it starts a clean sidekick on that identity for this unit only, leaving the configured pair and warm sidekicks unchanged.

Available agent:
- sidekick: ${sidekickDef?.description ?? "Persistent Fusion execution partner."}`;
  const taskStartWorkDescription = `Start a Work crew specialist in the background: strategist for business/productivity planning, researcher for external research, author for all email drafting and substantive email rewriting, or clerk for broad recon and repetitive reversible work. Work stays inline-first. Email reading, factual extraction, and summarization remain inline unless another trigger fires. Returns task_N immediately. Keep responding to the user while it runs; completion wakes an idle lead. Retrieve results with task_wait and close accepted one-shot workers.

Available agents:
${workCrewList(agents)}

At most ${MAX_LIVE_WORKERS} live workers; each holds a slot until task_close.`;
  const taskStartWorkAgentDescription = `Agent to run. One of: ${WORK_CREW_AGENTS.join(", ")}. Always route email drafting and substantive email rewriting to author; keep email reading, factual extraction, and summarization inline unless another trigger fires. Route other human-readable or kindly worded prose to author when separate context pays, business/productivity planning to strategist, external research to researcher, and broad recon or monotonous reversible execution to clerk.`;
  const taskStartPiDescription = `Start an asynchronous specialist only when the user names that specialist or asks you to delegate. Do not auto-route from this description. Returns a worker id (task_N) immediately; use task_wait, task_send, and task_close to manage the worker.

Available agents:
${apexAgentCatalog}

At most ${MAX_LIVE_WORKERS} live workers; each holds a slot until task_close.`;
  const persistentSidekickMode = (): "fusion" | undefined => behaviorMode === "fusion" ? behaviorMode : undefined;
  const allowsPersistentSidekick = (): boolean => behaviorMode === "fusion" || behaviorMode === "utopia";
  const taskStartDescription = (mode = persistentSidekickMode()) => {
    if (mode && sidekickDef) return taskStartPersistentDescription;
    if (behaviorMode === "work") return taskStartWorkDescription;
    if (behaviorMode === "utopia") return taskStartUtopiaDescription;
    return behaviorMode === "pi" ? taskStartPiDescription : behaviorMode === "apex-orchestrate" ? taskStartOrchestrateDescription : taskStartFullDescription;
  };
  const taskStartAgentDescription = (mode = persistentSidekickMode()) => {
    if (mode && sidekickDef) {
      return `Agent to run. One of: sidekick. Each task_start is a clean unit; idle context is reused, and disjoint units run on parallel sidekicks. A per-call model or thinking starts an on-demand sidekick on that identity.`;
    }
    if (behaviorMode === "work") return taskStartWorkAgentDescription;
    if (behaviorMode === "utopia" && sidekickDef) {
      return `${agentParamDescription(apexAgents)} Also available: sidekick (warm reusable execution partner up to ~100k tokens; start disjoint units together for parallel sidekicks).`;
    }
    return behaviorMode === "pi" ? piAgentParamDescription(apexAgents) : behaviorMode === "apex-orchestrate" ? orchestrateAgentParamDescription(apexAgents) : agentParamDescription(apexAgents);
  };
  const applyTaskStartAdvertisement = (mode = persistentSidekickMode()) => {
    taskStartToolDef.description = taskStartDescription(mode);
    const properties = (taskStartToolDef.parameters as unknown as { properties: Record<string, unknown> }).properties;
    taskStartToolDef.parameters = Type.Object({
      ...properties,
      agent: Type.String({ description: taskStartAgentDescription(mode) }),
    }) as typeof taskStartToolDef.parameters;
    // registerTool() is the public path that re-wraps; wrapToolDefinition snapshots
    // description/parameters, and setActiveTools only looks up the existing wrap.
    pi.registerTool(taskStartToolDef);
  };

  const runtime = new WorkerRuntime<Worker>({
    maxErrors: MAX_ERRORS,
    maxSettled: MAX_SETTLED_META,
    normalizeError: (message) => cleanOneLine(message, 300),
    abortGraceMs: ABORT_GRACE_MS,
  });
  const workers = runtime.workers;
  const workerByHandle = (id: string): Worker | undefined =>
    findWorkerByHandle(workers.values(), id);
  const workerByInstance = (instanceId: string | undefined): Worker | undefined =>
    findWorkerByInstance(workers, instanceId);
  const compactionReserveTokensByCwd = new Map<string, number>();
  const compactionReserveTokens = (cwd: string): number => {
    const cached = compactionReserveTokensByCwd.get(cwd);
    if (cached !== undefined) return cached;
    const reserveTokens = SettingsManager.create(cwd).getCompactionSettings().reserveTokens;
    compactionReserveTokensByCwd.set(cwd, reserveTokens);
    return reserveTokens;
  };
  let nextId = 1;
  let dispatchSeq = 0;
  let agentBusy = false;
  let shuttingDown = false;
  let lastFleetKey = "";
  const dispatchWaitWakes = new Set<
    (dispatchId: string, dispatchRequest?: string) => void
  >();
  const wakeActiveTaskWaits = (dispatchId: string, dispatchRequest?: string) => {
    // Defensive copy: each woken waiter synchronously deletes itself from
    // dispatchWaitWakes via unregisterDispatch, so iterate a snapshot.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const wake of [...dispatchWaitWakes]) {
      try {
        wake(dispatchId, dispatchRequest);
      } catch {
        // ignore listener errors
      }
    }
  };

  const snapshotFleetItems = (): FleetSnapshotItem[] => {
    const live: FleetSnapshotItem[] = [];
    const history: FleetSnapshotItem[] = [];
    for (const worker of workers.values()) {
      if (worker.closed) continue;
      const isLive = isLiveLifecycle(worker.lifecycle);
      if (!isLive && worker.lifecycle !== "settled" && worker.lifecycle !== "failed") continue;
      const running = worker.ledger.running();
      const tool = running.length
        ? running.reduce((latest, activity) =>
            activity.startedAt >= latest.startedAt ? activity : latest,
          ).tool
        : undefined;
      // argsSummary already bounds each entry; the bus applies its own cap
      // before exposing file/command/query details to presentation.
      const activity = worker.ledger
        .snapshot()
        .slice(-4)
        .map((entry) => ({
          tool: entry.tool,
          summary: entry.summary,
          status: entry.status,
        }));
      const item: FleetSnapshotItem = {
        id: worker.id,
        agent: worker.agent,
        lifecycle: worker.lifecycle,
        createdAt: worker.createdAt,
        lastEventAt: worker.lastEventAt,
        phase: worker.phase,
        tool,
        turns: worker.turns,
        maxTurns: worker.maxTurns,
        generation: worker.generation,
        model: worker.model,
        waitingUi: worker.pendingUi.size,
        mission: worker.mission,
        directive: worker.directive,
        fusion: worker.fusion,
        sessionFile: worker.sessionFile,
        activity,
      };
      (isLive ? live : history).push(item);
    }
    // Running workers remain first; recently settled/failed workers fill the
    // remaining bounded history slots so peek/open remains reachable.
    history.sort((left, right) => (right.lastEventAt ?? right.createdAt) - (left.lastEventAt ?? left.createdAt));
    return [...live, ...history].slice(0, 8);
  };

  let uiCtx: ExtensionContext | undefined;
  let lastAsyncTasksStatus: string | undefined;

  // Report active background workers to non-TUI hosts (e.g. Apex Desktop RPC)
  // so idle-runtime eviction does not kill the parent session while workers run.
  const syncAsyncTasksStatus = (ctx?: ExtensionContext) => {
    if (ctx) uiCtx = ctx;
    const target = ctx ?? uiCtx;
    if (!target?.ui?.setStatus || target.mode === "tui") return;
    let active = 0;
    for (const worker of workers.values()) {
      if (!worker.closed && isLiveLifecycle(worker.lifecycle)) active += 1;
    }
    const next = active > 0 ? (active === 1 ? "1 task" : `${active} tasks`) : undefined;
    if (next === lastAsyncTasksStatus) return;
    lastAsyncTasksStatus = next;
    try {
      target.ui.setStatus("async-tasks", next);
    } catch {
      // Ignore stale UI context during reload/shutdown.
    }
  };

  const syncFleetWidget = (ctx?: ExtensionContext) => {
    syncAsyncTasksStatus(ctx);
    const items: FleetSnapshotItem[] = snapshotFleetItems();
    // Fleet consumers remount an Apex widget when a snapshot changes. Keep the
    // key structural: lastEventAt advances for every RPC delta, including the
    // streaming updates deliberately excluded from pinned-card repaint below.
    // Publishing those heartbeats would restore a second full-render path.
    const key = fleetSnapshotKey(items);
    if (key === lastFleetKey) return;
    lastFleetKey = key;
    publishFleetSnapshot(items);
  };

  const liveCount = () => runtime.liveCount();
  const pruneSettled = () => runtime.pruneSettled();
  const persistWorker = (worker: Worker) => {
    if (worker.closed) return;
    const snapshot = {
      lifecycle: worker.lifecycle,
      generation: worker.generation,
      pid: worker.pid,
    };
    if (
      worker.lastPersistedSidecar?.lifecycle === snapshot.lifecycle &&
      worker.lastPersistedSidecar.generation === snapshot.generation &&
      worker.lastPersistedSidecar.pid === snapshot.pid
    ) return;
    try {
      writeWorkerSidecar({
        version: 1,
        instanceId: worker.instanceId,
        id: worker.id,
        agent: worker.agent,
        mission: worker.mission,
        cwd: worker.cwd,
        model: worker.model,
        thinking: worker.thinking,
        allowFallback: worker.allowFallback,
        sessionDir: worker.sessionDir,
        pid: worker.pid,
        parentPid: process.pid,
        createdAt: worker.createdAt,
        updatedAt: worker.updatedAt,
        lifecycle: worker.lifecycle,
        generation: worker.generation,
        closed: false,
        fusion: worker.fusion,
        fusionParentSessionId: worker.fusionParentSessionId,
      });
      worker.lastPersistedSidecar = snapshot;
    } catch {
      // Sidecars are durability metadata; a live worker remains usable.
    }
  };
  const notifySubscribers = (worker: Worker) => {
    persistWorker(worker);
    runtime.notify(worker);
  };
  const touch = (worker: Worker) => runtime.touch(worker);
  const pushError = (worker: Worker, message: string) =>
    runtime.pushError(worker, message);
  const closeAllRunning = (
    worker: Worker,
    status: Activity["status"] = "completed",
  ) => runtime.closeActivities(worker, status);
  const clearIdle = (worker: Worker) => runtime.clearIdle(worker);
  const clearHard = (worker: Worker) => runtime.clearHard(worker);
  const clearAbortTimer = (worker: Worker) => runtime.clearAbort(worker);
  const forceKillWorker = (worker: Worker, reason: string) =>
    runtime.forceKill(worker, reason);
  const abortWorkerAndEscalate = (worker: Worker) =>
    runtime.abortAndEscalate(worker);
  const armIdle = (worker: Worker) => runtime.armIdle(worker);

  const resolveWaiters = (worker: Worker, snapshot: GenerationSnapshot) => {
    const matched: Worker["waiters"] = [];
    const remaining: Worker["waiters"] = [];
    for (const waiter of worker.waiters) {
      (waiter.generation === snapshot.generation ? matched : remaining).push(waiter);
    }
    // Detach before invoking callbacks: each waiter cleanup may inspect or
    // mutate worker.waiters, and concurrent waits must never skip one another.
    worker.waiters = remaining;
    for (const waiter of matched) {
      if (waiter.timer) clearTimeout(waiter.timer);
      try {
        waiter.resolve(snapshot);
      } catch {
        // ignore
      }
    }
  };

  const generationSnapshot = (worker: Worker): GenerationSnapshot => ({
    generation: worker.generation,
    startedAt: worker.generationStartedAt,
    settledAt: worker.generationSettledAt,
    turns: worker.turns,
    resultText: worker.latestResult || worker.latestAssistantText,
    errorText: worker.errors[worker.errors.length - 1],
    exitCode: worker.exitCode,
    killReason: worker.killReason,
  });

  const workerStatusSnapshot = (worker: Worker): WorkerStatusSnapshot => ({
    id: worker.id,
    lifecycle: worker.lifecycle,
    agent: worker.agent,
    model: worker.model,
    generation: worker.generation,
    turns: worker.turns,
    maxTurns: worker.maxTurns,
    phase: worker.phase,
    createdAt: worker.createdAt,
    lastEventAt: worker.lastEventAt,
    mission: worker.mission,
    pendingSteer: worker.pendingSteer,
    pendingFollowUp: worker.pendingFollowUp,
    killReason: worker.killReason,
    exitCode: worker.exitCode,
    latestResult: worker.latestResult,
    latestAssistantText: worker.latestAssistantText,
    running: worker.ledger.running(),
    recent: worker.ledger.snapshot(),
    errors: worker.errors,
    waitingUi: [...worker.pendingUi.values()]
      .filter((request) => request.expectsReply)
      .map((request) => ({
        id: request.id,
        method: request.method,
        title: request.title,
      })),
  });

  const workerView = (worker: Worker): WorkerView => ({
    instanceId: worker.instanceId,
    id: worker.id,
    agent: worker.agent,
    mission: worker.mission,
    ...(worker.sessionFile ? { sessionFile: worker.sessionFile } : {}),
    model: worker.model,
    thinking: worker.thinking,
    lifecycle: worker.lifecycle,
    phase: worker.phase,
    generation: worker.generation,
    turns: worker.turns,
    maxTurns: worker.maxTurns,
    createdAt: worker.createdAt,
    lastEventAt: worker.lastEventAt,
    pendingSteer: worker.pendingSteer,
    pendingFollowUp: worker.pendingFollowUp,
    activities: worker.ledger.snapshot().slice(-16),
    waitingUi: [...worker.pendingUi.values()]
      .filter((request) => request.expectsReply)
      .slice(0, 4)
      .map((request) => ({ ...request, options: request.options?.slice(0, 8) })),
    latestText: boundText(
      worker.latestResult || worker.latestAssistantText,
      STATUS_TEXT_CAP,
      STATUS_LINE_CAP,
    ).text,
    killReason: worker.killReason,
    countsTowardCap: worker.countsTowardCap,
    reportStatus: worker.reportStatus,
    cleanupComplete: worker.cleanupComplete,
    cleanupWorkers: worker.cleanupWorkers,
    cleanupMaxWorkers: worker.cleanupMaxWorkers,
  });

  type ModelFallbackResult = RuntimeFallbackResult;

  /** Persist a clean provider/model availability failure for circuit breaking. */
  const noteCircuitFailure = (worker: Worker) => {
    if (
      worker.killReason ||
      worker.circuitFailureAttempt === worker.modelAttemptIndex ||
      worker.modelAttemptUsedTools ||
      !worker.fallbackReplaySafe ||
      !!(worker.latestResult || worker.latestAssistantText)?.trim()
    ) {
      return;
    }
    const message = worker.modelError;
    if (!isQualifyingCircuitFailure(message)) return;
    try {
      getSharedModelCircuitBreaker().recordFailure(worker.model, message);
      worker.circuitFailureAttempt = worker.modelAttemptIndex;
    } catch {
      // Circuit state is advisory only.
    }
  };

  /** Close the circuit after a successful settled generation. */
  const noteCircuitSuccess = (worker: Worker) => {
    if (worker.killReason || worker.modelError) return;
    try {
      getSharedModelCircuitBreaker().recordSuccess(worker.model);
    } catch {
      // Circuit state is advisory only.
    }
  };

  /**
   * Reconcile a retained worker with the active Hydra scope before a new
   * generation: filter its fallback chain and refuse an out-of-scope current
   * model. Returns a rejection reason, or undefined when continuation may run.
   */
  const reconcileWorkerScope = (worker: Worker): string | undefined => {
    if ((worker.fusion && fusionModel() !== undefined) || worker.explicitModel || !hydraScopeProviders(process.env.PI_HYDRA_SCOPE)) return undefined;
    const scoped = scopeAttemptChain(worker.modelAttempts, worker.agent);
    if (scoped.error) return scoped.error;
    if (!modelInHydraScope(worker.model)) {
      return `${worker.id} is running ${worker.model ?? "default model"}, outside Hydra scope "${process.env.PI_HYDRA_SCOPE}"; close it or run /jippity off before continuing.`;
    }
    worker.modelAttempts = scoped.attempts;
    const idx = worker.model ? scoped.attempts.indexOf(worker.model) : -1;
    if (idx >= 0) worker.modelAttemptIndex = idx;
    return undefined;
  };

  const retryModelFallback = async (
    worker: Worker,
  ): Promise<ModelFallbackResult> => {
    if (
      !shouldRetryModelFallback({
        hasNextAttempt:
          worker.fallbackReplaySafe &&
          worker.modelAttemptIndex + 1 < worker.modelAttempts.length,
        fallbackInProgress: worker.fallbackInProgress,
        killReason: worker.killReason,
        resultText: worker.latestResult || worker.latestAssistantText,
        modelError: worker.modelError,
        activitiesStarted: worker.modelAttemptUsedTools ? 1 : 0,
      }) ||
      !worker.client ||
      worker.client.isClosed
    ) {
      return "exhausted";
    }

    // Backstop: a generation started before scope activation must never
    // retry into an out-of-scope model; drop those attempts in place.
    if (!worker.fusion && !worker.explicitModel && hydraScopeProviders(process.env.PI_HYDRA_SCOPE)) {
      const currentAttempt = worker.modelAttempts[worker.modelAttemptIndex];
      const filtered = worker.modelAttempts.filter((m) => modelInHydraScope(m));
      if (filtered.length === 0) return "exhausted";
      worker.modelAttempts = filtered;
      const idx = currentAttempt !== undefined ? filtered.indexOf(currentAttempt) : -1;
      worker.modelAttemptIndex = idx >= 0 ? idx : -1;
    }

    // Count the clean failure against the model we are leaving, then consult
    // persisted circuits so later tasks skip known-unhealthy candidates.
    noteCircuitFailure(worker);

    const decision = getSharedModelCircuitBreaker().selectAttempt(
      worker.modelAttempts,
      worker.modelAttemptIndex + 1,
    );
    if (decision.index >= worker.modelAttempts.length) {
      return "exhausted";
    }
    const nextIndex = decision.index;
    const nextModel = decision.model;
    if (decision.skipped.length) {
      pushError(
        worker,
        `circuit open; skipped ${decision.skipped.join(", ")}${decision.failSafe ? " (fail-safe retry)" : ""}`,
      );
    }
    const qualified = splitQualifiedModel(nextModel);
    if (!qualified) {
      const label = nextModel ?? "default model";
      worker.modelAttemptIndex = nextIndex;
      worker.model = label;
      worker.modelError = `fallback model must be provider-qualified: ${label}`;
      pushError(worker, worker.modelError);
      notifySubscribers(worker);
      if (nextIndex + 1 >= worker.modelAttempts.length) return "exhausted";
      worker.modelError = "model unavailable";
      return retryModelFallback(worker);
    }

    const client = worker.client;
    const generation = worker.generation;
    const fallbackEpoch = ++worker.fallbackEpoch;
    const ownsFallback = () =>
      !worker.closed &&
      worker.client === client &&
      !client.isClosed &&
      worker.generation === generation &&
      worker.fallbackEpoch === fallbackEpoch &&
      worker.fallbackReplaySafe &&
      !worker.killReason &&
      worker.lifecycle !== "aborting" &&
      worker.lifecycle !== "settled" &&
      worker.lifecycle !== "failed" &&
      worker.lifecycle !== "closed";
    const cancelIfOwned = () => {
      if (worker.fallbackEpoch !== fallbackEpoch) return;
      worker.fallbackInProgress = false;
      worker.fallbackAwaitingAgentStart = false;
      notifySubscribers(worker);
    };

    worker.fallbackInProgress = true;
    worker.fallbackAwaitingAgentStart = true;
    runtime.transitionLifecycle(worker, "RETRY");
    clearIdle(worker);
    closeAllRunning(worker, "error");
    const previousModel = worker.model ?? "default model";
    const previousError = worker.modelError ?? "provider/model error";
    pushError(
      worker,
      `${previousModel}: ${previousError}; trying fallback ${nextModel}`,
    );
    notifySubscribers(worker);

    try {
      const fresh = await client.request({ type: "new_session" }, 30_000);
      if (!ownsFallback()) {
        cancelIfOwned();
        return "cancelled";
      }
      if (!fresh.success) {
        throw new Error(fresh.error ?? "new session rejected");
      }
      const selected = await client.request(
        {
          type: "set_model",
          provider: qualified.provider,
          modelId: qualified.modelId,
        },
        30_000,
      );
      if (!ownsFallback()) {
        cancelIfOwned();
        return "cancelled";
      }
      if (!selected.success) {
        throw new Error(selected.error ?? `model unavailable: ${nextModel}`);
      }

      worker.modelAttemptIndex = nextIndex;
      worker.model = nextModel;
      worker.modelError = undefined;
      worker.modelAttemptUsedTools = false;
      worker.latestAssistantText = "";
      worker.latestResult = "";
      worker.pendingUi.clear();
      worker.pendingSteer = 0;
      worker.pendingFollowUp = 0;
      worker.directive = undefined;
      runtime.transitionLifecycle(worker, "AGENT_START");
      touch(worker);
      syncFleetWidget();

      const response = await client.request(
        { type: "prompt", message: worker.initialPrompt },
        PROMPT_ACCEPT_TIMEOUT_MS,
      );
      if (!ownsFallback()) {
        cancelIfOwned();
        return "cancelled";
      }
      if (!response.success) {
        throw new Error(response.error ?? "fallback prompt rejected");
      }
      worker.fallbackInProgress = false;
      armIdle(worker);
      notifySubscribers(worker);
      return "retried";
    } catch (error) {
      if (!ownsFallback()) {
        cancelIfOwned();
        return "cancelled";
      }
      const message = error instanceof Error ? error.message : String(error);
      worker.modelAttemptIndex = nextIndex;
      worker.model = nextModel;
      worker.modelError = message;
      worker.fallbackInProgress = false;
      runtime.transitionLifecycle(worker, "AGENT_START");
      pushError(worker, `${nextModel}: fallback setup failed: ${message}`);
      armIdle(worker);
      notifySubscribers(worker);
      return retryModelFallback(worker);
    }
  };

  const formatWorkerStatus = (worker: Worker): string =>
    formatCompactWorkerStatus(workerStatusSnapshot(worker));

  const formatWorkerWaitStatus = (worker: Worker): string =>
    formatWaitHeartbeat(workerStatusSnapshot(worker));

  const workerNotifyLine = (worker: Worker): string => {
    const result = cleanOneLine(
      worker.latestResult || worker.latestAssistantText || "(no output)",
      200,
    );
    return [
      `${worker.id}: ${worker.lifecycle}`,
      `agent=${worker.agent}`,
      `gen=${worker.generation}`,
      `turns=${worker.turns}`,
      worker.killReason ? `reason=${worker.killReason}` : undefined,
      worker.errors.length ? `error=${cleanOneLine(worker.errors.at(-1) ?? "", 300)}` : undefined,
      `result=${result}`,
    ]
      .filter(Boolean)
      .join("  ");
  };

  const drainSettledNotifications = () => {
    if (shuttingDown || agentBusy) return;
    const pending = workers
      .entries()
      .map(({ item: w }) => w)
      .filter(
        (w) =>
          !w.closed &&
          !w.suppressSettledNotice &&
          (w.lifecycle === "settled" || w.lifecycle === "failed") &&
          w.notifiedGeneration < w.generation,
      );
    if (!pending.length) return;

    for (const w of pending) w.notifiedGeneration = w.generation;

    const lines = [
      pending.length === 1
        ? "Async RPC worker settled:"
        : `${pending.length} async RPC workers settled:`,
      ...pending.map(workerNotifyLine),
      SETTLED_HINT,
    ];
    try {
      pi.sendMessage(
        {
          customType: "async-task-settled",
          content: lines.join("\n"),
          display: true,
          details: {
            workers: pending.map((w) => ({
              id: w.id,
              lifecycle: w.lifecycle,
              agent: w.agent,
              generation: w.generation,
              turns: w.turns,
              killReason: w.killReason,
              error: cleanOneLine(w.errors.at(-1) ?? "", 300),
              // Bounded preview so the transcript notice can show what the
              // worker concluded without re-parsing the prose body.
              result: cleanOneLine(
                w.latestResult || w.latestAssistantText || "",
                NOTICE_RESULT_CAP,
              ),
            })),
          },
        },
        { triggerTurn: true },
      );
    } catch {
      for (const w of pending) w.notifiedGeneration = w.generation - 1;
    }
  };

  const maybeNotifySettled = (worker: Worker) => {
    if (shuttingDown || worker.closed || worker.suppressSettledNotice) return;
    if (worker.lifecycle !== "settled" && worker.lifecycle !== "failed") return;
    if (worker.notifiedGeneration >= worker.generation) return;
    if (agentBusy) return;
    drainSettledNotifications();
  };

  // The reuse limit only gates the next unit; this keeps a running unit from
  // spending most of its tokens above it. One steer per generation.
  const guardSidekickContext = async (worker: Worker) => {
    if (
      !worker.fusion ||
      worker.closed ||
      worker.lifecycle !== "running" ||
      worker.contextGuardGeneration === worker.generation ||
      !worker.client ||
      worker.client.isClosed
    ) {
      return;
    }

    const generation = worker.generation;
    const client = worker.client;
    const tokens = isMuseWorker(worker)
      ? await refreshMuseContextTokens(worker)
      : worker.latestContextTokens;

    if (
      !worker.fusion ||
      worker.closed ||
      worker.lifecycle !== "running" ||
      worker.generation !== generation ||
      worker.client !== client ||
      client.isClosed ||
      worker.contextGuardGeneration === worker.generation ||
      tokens === undefined ||
      !fusionContextOverLimit(tokens)
    ) {
      return;
    }

    worker.contextGuardGeneration = worker.generation;
    worker.directive = { queued: true, text: "context guard: settle with handoff" };
    notifySubscribers(worker);
    client
      .request({ type: "steer", message: fusionContextGuardSteer(tokens) }, 30_000)
      .catch(() => undefined);
  };

  const notifyRecoveryConcern = (worker: Worker) => {
    if (
      shuttingDown ||
      worker.closed ||
      !isLiveLifecycle(worker.lifecycle) ||
      worker.waiters.length > 0 ||
      !worker.recoveryConcern ||
      worker.recoveryNotified
    ) {
      return;
    }
    try {
      pi.sendMessage(
        {
          customType: "async-task-recovery",
          content: `${worker.id} gen=${worker.generation}: ${cleanOneLine(worker.recoveryConcern, 600)}\nLead supervision requested, not an automatic abort. Inspect task_status and the bounded result evidence; steer or cooperatively abort only when warranted. Preserve the session; do not blindly retry, swap models, or replay side effects. Quiet tools and parked workers alone are not stuck.`,
          display: true,
          details: { id: worker.id, generation: worker.generation },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
      worker.recoveryNotified = true;
    } catch {
      // Retry delivery at the next lead settlement, without changing worker execution.
    }
  };

  const shouldRetryWorkerFallback = (worker: Worker) =>
    !worker.fusion && shouldRetryModelFallback({
      hasNextAttempt:
        worker.fallbackReplaySafe &&
        worker.modelAttemptIndex + 1 < worker.modelAttempts.length,
      fallbackInProgress: worker.fallbackInProgress,
      killReason: worker.killReason,
      resultText: worker.latestResult || worker.latestAssistantText,
      modelError: worker.modelError,
      activitiesStarted: worker.modelAttemptUsedTools ? 1 : 0,
    });

  const capturedReports = new WeakMap<Worker, { generation: number; rawText: string; evaluation: ReturnType<typeof evaluateSettledReport> }>();

  const eventHooks: WorkerRuntimeEventHooks<Worker> = {
    normalizeToolName: (name) => cleanOneLine(name, 40),
    summarizeToolArgs: argsSummary,
    extractAssistantText: (message) => extractAssistantText(message, Number.POSITIVE_INFINITY),
    onCompletedAssistantText: (worker, text) => {
      capturedReports.set(worker, { generation: worker.generation, rawText: text, evaluation: evaluateSettledReport(text, worker.reportSchema) });
    },
    shouldRetryFallback: shouldRetryWorkerFallback,
    retryFallback: retryModelFallback,
    onSuccessfulSettlement: noteCircuitSuccess,
    onFailedSettlement: noteCircuitFailure,
    beforeSettlementNotify: (worker) => {
      applySettledReport(worker);
      resolveWaiters(worker, generationSnapshot(worker));
    },
    afterSettlementNotify: maybeNotifySettled,
    onRecoveryConcern: notifyRecoveryConcern,
    onMidTurnContext: (worker) => guardSidekickContext(worker),
  };

  const applySettledReport = (worker: Worker) => {
    const captured = capturedReports.get(worker);
    const evaluation = captured?.generation === worker.generation
      ? captured.evaluation
      : evaluateSettledReport(worker.latestResult || worker.latestAssistantText || "", worker.reportSchema);
    worker.reportStatus = evaluation.status;
    worker.parsedReport = evaluation.parsed;
    worker.reportError = evaluation.error;
  };

  const applyDirectiveQueue = (worker: Worker) => {
    if (!worker.directive?.queued) return;
    if (worker.pendingSteer + worker.pendingFollowUp === 0) {
      worker.directive = { queued: false, text: worker.directive.text };
    }
  };

  const settleGeneration = (
    worker: Worker,
    lifecycle: "settled" | "failed",
    options?: { error?: string; killReason?: string },
  ) => {
    writeLastPhase(`task_settle:${lifecycle} id=${worker.id}`);
    const result = runtime.settleGeneration(worker, lifecycle, options, eventHooks);
    syncFleetWidget();
    return result;
  };

  const handleRpcEvent = (worker: Worker, event: Record<string, unknown>) => {
    const type = String(event.type ?? "");
    const priorLifecycle = worker.lifecycle;
    runtime.handleEvent(worker, event, eventHooks);
    if (type === "queue_update") applyDirectiveQueue(worker);
    // A queued follow_up starts a new generation from settled/failed via
    // agent_start; that is the delivery moment, not the prior settlement.
    if (
      type === "agent_start" &&
      (priorLifecycle === "settled" || priorLifecycle === "failed") &&
      worker.directive?.queued
    ) {
      worker.directive = { queued: false, text: worker.directive.text };
    }
    persistWorker(worker);
    syncFleetWidget();
  };

  const handleUiRequest = (
    worker: Worker,
    request: Record<string, unknown>,
  ) => {
    // extension_ui_request is handled by the normal RPC event stream. This
    // dedicated callback remains reserved for future generic auto-answers.
    void worker;
    void request;
  };

  const startGeneration = (worker: Worker) => runtime.startGeneration(worker);
  const startPromptGeneration = (worker: Worker) => {
    startGeneration(worker);
    worker.directive = undefined;
  };

  type FusionPair = {
    lead: { provider: string; modelId: string; thinking?: string };
    sidekick: { provider: string; modelId: string; thinking?: string };
  };
  let behaviorMode = process.env.PI_BEHAVIOR_MODE ?? "pi";
  // Lead inline implementation edits since the last user-turn start or
  // task_start/task_send. Counted in tool_result (orchestrate lead only);
  // drives the dispatch nudge below.
  const orchestrateCounts: Record<OrchestrateCategory, number> = { implementation: 0, "live-page": 0, gates: 0, discovery: 0 };
  const resetOrchestrateCounts = () => { for (const category of Object.keys(orchestrateCounts) as OrchestrateCategory[]) orchestrateCounts[category] = 0; };
  // Set by the lead-session session_compact event; delivered once as a
  // [fusion] re-evaluation nudge on the lead's next tool result, then
  // cleared. Compaction is the free model-switch point, and every
  // pre-compaction chain is stale afterwards — never resume steering one
  // across the boundary. Automatic model substitution is never performed;
  // the lead re-evaluates via /mode configure.
  let fusionCompactionPending = false;
  function fusionCompactionNudge(): string {
    return `[fusion] session compacted: re-evaluate the model pair with /mode configure, then start the next sidekick unit with task_start. Do not steer a pre-compaction unit.`;
  }
  type FusionSessionEntry = { parentSessionId: string; sessionFile: string; sessionId?: string; cwd: string };
  // Single owner for designated-worker sequences (readiness/reuse, config
  // ack/rollback, parking, isolation, gates). Pair state lives here, not in
  // a parallel closure variable, so modes:changed and configure stay in sync.
  const fusionLifecycle = new FusionLifecycle<Worker>({
    listWorkers: () => workers.values(),
    startGeneration: (worker) => startPromptGeneration(worker),
    settleFailed: (worker, error) => {
      settleGeneration(worker, "failed", { error });
    },
    parkWorker: (worker, reason) => {
      closeWorker(worker, reason, "sync", { cleanPark: true });
    },
    abortAndPark: async (worker, reason) => {
      const result = await abortWorkerAndEscalate(worker);
      if (!result.settled && !worker.closed) {
        closeWorker(worker, reason, "sync");
      }
    },
    notify: (worker) => notifySubscribers(worker),
    pushError: (worker, message) => pushError(worker, message),
    readBranch: () => lastBranchSnapshot,
  });
  // Last-known branch for transcript verification paths that run without a
  // calling context (configure rollback). Tool calls pass their own branch.
  let lastBranchSnapshot: readonly unknown[] = [];
  const fusionModel = () =>
    behaviorMode === "fusion" ? fusionModelId(fusionLifecycle.configured) : undefined;

  const spawnWorker = async (
    def: AgentDef,
    params: {
      prompt: string;
      cwd: string;
      rebind?: WorkerSidecar;
      missionOverride?: string;
      modelOverride?: string;
      thinkingOverride?: string;
      allowFallback?: boolean;
      reportSchema?: string;
      forkSessionFile?: string;
      extraExcludedTools?: string;
      extraCliArgs?: string[];
      systemPromptOverride?: string;
      appendSystemPrompt?: string;
      omitHandoffInstruction?: boolean;
      envOverrides?: Record<string, string>;
      suppressSettledNotice?: boolean;
      countsTowardCapOverride?: boolean;
      lastPhaseTag?: string;
      fusion?: boolean;
      /** On-demand sidekick: honor modelOverride/thinkingOverride instead of the configured pair. */
      pinnedModel?: boolean;
      fusionParentSessionId?: string;
      resumeSessionFile?: string;
      startupRetried?: boolean;
      ctx?: ExtensionContext;
    },
  ): Promise<{ worker?: Worker; error?: string; fusionObserved?: FusionObservedIdentity; priorContextTokens?: number }> => {
    const identity = params.rebind
      ? { id: createWorkerIdentity(nextId++).id, instanceId: params.rebind.instanceId }
      : createWorkerIdentity(nextId++);
    const { id, instanceId } = identity;
    writeLastPhase(
      `${params.lastPhaseTag ?? "task_start:pre-spawn"} agent=${def.name} id=${id}`,
    );
    const sessionDir = params.rebind?.sessionDir ?? ensureSessionDir(instanceId);
    const timeoutMs = (def.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000;
    // A rebound sidekick keeps its Fusion identity while the pair is still
    // configured; otherwise it resumes as an ordinary worker. Explicit
    // params.fusion (task_start/task_chain) always wins; `false` stays false.
    const rebindFusionState = rebindFusion(params.rebind, fusionModel() !== undefined || allowsPersistentSidekick());
    const isFusion = params.fusion ?? rebindFusionState.fusion;
    const maxTurns = isFusion ? Number.MAX_SAFE_INTEGER : def.maxTurns ?? DEFAULT_MAX_TURNS;
    const forcedFusionModel = isFusion && !params.pinnedModel ? fusionModel() : undefined;
    const resolved = ((!isFusion || !forcedFusionModel) && !params.rebind)
      ? resolveSubagentModelsAndThinking({
          def,
          parentThinking: pi.getThinkingLevel(),
          modelOverride: params.modelOverride,
          allowFallback: params.allowFallback,
          ctx: params.ctx,
          emitEvent: (ev, payload) => pi.events.emit(ev, payload),
        })
      : undefined;
    const thinkingRequest = parseThinkingOverride(params.thinkingOverride);
    if (thinkingRequest.error) return { error: thinkingRequest.error };
    if (resolved?.error) return { error: resolved.error };
    if (isFusion && forcedFusionModel && !modelInHydraScope(forcedFusionModel)) {
      return { error: `Hydra scope "${process.env.PI_HYDRA_SCOPE}" excludes the configured Fusion sidekick (${forcedFusionModel ?? "none"}); refusing out-of-scope spawn. Run /jippity off or reconfigure the pair.` };
    }
    if (
      thinkingRequest.thinking &&
      isFusion &&
      forcedFusionModel &&
      thinkingRequest.thinking !== fusionLifecycle.configured?.sidekick.thinking
    ) {
      return {
        error: `Fusion sidekick thinking is owned by /mode configure (${fusionLifecycle.configured?.sidekick.thinking ?? "unset"}), not a per-call override.`,
      };
    }
    const thinking = isFusion && forcedFusionModel
      ? fusionLifecycle.configured?.sidekick.thinking
      : thinkingRequest.thinking ?? params.rebind?.thinking ?? resolved?.thinking ?? resolveAgentThinking(def, pi.getThinkingLevel());
    let attempts = isFusion && forcedFusionModel
      ? [forcedFusionModel]
      : resolved?.attempts ?? modelAttempts(def, params.rebind?.model ?? params.modelOverride, params.rebind?.allowFallback ?? params.allowFallback);
    // Rebinds bypass the Hydra resolver, so scope-filter their reconstructed
    // fallback chain here; an empty remainder fails closed.
    if ((!isFusion || !forcedFusionModel) && params.rebind) {
      const scoped = scopeAttemptChain(attempts, def.name);
      if (scoped.error) return { error: scoped.error };
      attempts = scoped.attempts;
    }
    const transport = workerModelChain(attempts, forcedFusionModel ?? params.rebind?.model ?? params.modelOverride);
    if (transport.error) return { error: transport.error };
    if (transport.notice && params.ctx?.hasUI) params.ctx.ui.notify(transport.notice, "info");
    attempts = transport.attempts;
    if (thinkingRequest.thinking && !params.ctx) return { error: "Cannot verify requested thinking level without a model registry." };
    const thinkingError = params.ctx ? validateThinkingForAttempts(thinkingRequest.thinking, attempts, params.ctx.modelRegistry) : undefined;
    if (thinkingError) return { error: thinkingError };
    // Fusion has a configured sidekick model when set; in Utopia without a pair,
    // sidekick resolves via Hydra or static frontmatter.
    const initial = isFusion && forcedFusionModel
      ? { index: 0, model: forcedFusionModel, skipped: [], failSafe: false }
      : getSharedModelCircuitBreaker().selectAttempt(attempts, 0);
    const model = initial.model;
    const modelLabel = model ?? "default model";

    const worker: Worker = {
      instanceId,
      id,
      agent: def.name,
      mission: params.missionOverride?.trim()
        ? cleanOneLine(params.missionOverride, 80)
        : (params.rebind?.mission ?? missionFromPrompt(params.prompt)),
      cwd: params.cwd,
      model: modelLabel,
      thinking,
      initialPrompt: params.rebind ? "" : params.prompt,
      allowFallback: params.rebind?.allowFallback ?? params.allowFallback,
      modelAttempts: attempts,
      modelAttemptIndex: initial.index,
      explicitModel: Boolean(params.modelOverride),
      circuitFailureAttempt: undefined,
      modelAttemptUsedTools: false,
      fallbackReplaySafe: true,
      fallbackInProgress: false,
      fallbackAwaitingAgentStart: false,
      fallbackEpoch: 0,
      lifecycle: params.rebind ? "settled" : "starting",
      generation: params.rebind?.generation ?? 1,
      createdAt: params.rebind?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
      renderVersion: 0,
      phase: "none",
      turns: 0,
      maxTurns,
      timeoutMs,
      hardTimeoutMs: isFusion ? undefined : timeoutMs,
      sessionDir,
      pendingSteer: 0,
      pendingFollowUp: 0,
      ledger: new ActivityLedger({ maxActivities: MAX_ACTIVITIES }),
      errors: [],
      latestAssistantText: "",
      latestResult: "",
      exitCode: null,
      notifiedGeneration: 0,
      countsTowardCap: params.countsTowardCapOverride ?? true,
      suppressSettledNotice: params.suppressSettledNotice,
      closed: false,
      waiters: [],
      pendingUi: new Map(),
      generationStartedAt: params.rebind?.updatedAt ?? Date.now(),
      reportSchema: params.rebind ? undefined : params.reportSchema,
      parsedReport: null,
      reportStatus: params.rebind
        ? "none-requested"
        : params.reportSchema?.trim()
          ? "missing"
          : "none-requested",
      fusion: isFusion,
      pinnedModel: isFusion && params.pinnedModel ? true : undefined,
      fusionParentSessionId: isFusion
        ? (params.fusionParentSessionId ?? params.rebind?.fusionParentSessionId)
        : undefined,
      // A fresh spawn starts a new chain: this initial prompt is prompt 1.
      fusionChainPrompts: isFusion ? 1 : undefined,
      // Persistent sidekicks track phase but never arm an idle kill timer;
      // the runtime honors this on every armIdle path (startGeneration,
      // handleEvent, steering), so no local wrapper can be bypassed.
      disableIdleTimeout: isFusion ? true : undefined,
    };

    workers.set(instanceId, worker);
    if (initial.skipped.length) {
      pushError(
        worker,
        `circuit open; skipped ${initial.skipped.join(", ")}${initial.failSafe ? " (fail-safe primary)" : ""}`,
      );
    }

    const baseExcludedTools = isFusion
      ? `${EXCLUDED_CHILD_TOOLS},todo_write,intercom`
      : EXCLUDED_CHILD_TOOLS;
    const excludedTools = params.extraExcludedTools?.trim()
      ? `${baseExcludedTools},${params.extraExcludedTools.trim()}`
      : baseExcludedTools;
    const cliJs = process.argv[1];
    const args = [
      cliJs,
      "--mode",
      "rpc",
      "--session-dir",
      sessionDir,
      ...childToolArgs(def, excludedTools),
      "--name",
      `async-${def.name}-${id}`,
    ];
    // Pi CLI: --fork coexists with --session-dir (conflicts only with
    // --session/--continue/--resume/--no-session). New transcript is written
    // under sessionDir; source file is the parent session.
    if (!params.rebind && params.forkSessionFile) {
      args.push("--fork", params.forkSessionFile);
    }
    if (params.extraCliArgs?.length) {
      args.push(...params.extraCliArgs);
    }
    if (model) {
      const slash = model.indexOf("/");
      if (slash > 0) {
        args.push(
          "--provider",
          model.slice(0, slash),
          "--model",
          model.slice(slash + 1),
        );
      } else {
        args.push("--model", model);
      }
    }
    if (thinking) args.push("--thinking", thinking);
    if (!def.inheritSkills) args.push("--no-skills");
    // Async workers support steering/follow-ups and UI requests; load mode-
    // correct shared norms rather than the fire-and-forget sync preamble.
    const shared = isFusion ? {} : composeSpecialistSharedPrompts("async");
    const systemPrompt = params.systemPromptOverride !== undefined
      ? params.systemPromptOverride
      : [shared.systemPreamble, def.body].filter(Boolean).join("\n\n");
    if (systemPrompt) args.push("--system-prompt", systemPrompt);
    const appendParts = [
      shared.appendSystemPrompt,
      params.omitHandoffInstruction ? undefined : HANDOFF_INSTRUCTION,
      params.appendSystemPrompt,
      !params.rebind && params.reportSchema?.trim()
        ? reportInstruction(params.reportSchema)
        : undefined,
    ].filter(Boolean);
    if (appendParts.length) {
      args.push("--append-system-prompt", appendParts.join("\n\n"));
    }

    let client: RpcClient;
    try {
      writeLastPhase(`task_start:rpc-client id=${id}`);
      client = new RpcClient({
        args,
        cwd: params.cwd,
        env: {
          ...process.env,
          PI_SUBAGENT: "1",
          PI_TASK_PROMPT_CONTRACT: "1",
          PI_ASYNC_RPC: "1",
          PI_TASK_NOTES_DIR: sessionDir,
          PI_PROJECT_CONTEXT_CWD: process.env.PI_PROJECT_CONTEXT_CWD || params.ctx?.cwd || params.cwd,
          PI_SUBAGENT_AGENT: def.name,
          PI_SUBAGENT_MODEL: modelLabel,
          ...(isFusion ? { PI_FUSION_SIDEKICK: "1" } : {}),
          ...params.envOverrides,
        },
        onEvent: (event) => handleRpcEvent(worker, event),
        onUiRequest: (req) => handleUiRequest(worker, req),
        onExit: (code, _signal) => {
          const diagnostic =
            stderrDiagnostic(client.stderr.text) ??
            `process exited (code=${code ?? "null"})`;
          runtime.handleExit(worker, code, diagnostic, eventHooks);
          syncFleetWidget();
        },
        onError: (error) => {
          pushError(worker, `spawn error: ${error.message}`);
        },
      });
    } catch (error) {
      workers.delete(instanceId);
      const message = error instanceof Error ? error.message : String(error);
      return { error: `Failed to spawn ${id}: ${message}` };
    }

    worker.client = client;
    worker.pid = client.pid;
    persistWorker(worker);
    writeLastPhase(
      `task_start:spawned id=${id} pid=${String(client.pid ?? "none")}`,
    );

    if (params.rebind) {
      worker.killReason = "rebound after parent exit; use task_send mode=prompt to continue";
      notifySubscribers(worker);
      return { worker };
    }

    let fusionObserved: FusionObservedIdentity | undefined;
    let priorContextTokens: number | undefined;
    const applyState = (res: any) => {
        if (!res.success || !res.data || typeof res.data !== "object") return;
        const data = res.data as {
          sessionId?: string;
          sessionFile?: string;
          model?: { id?: string; provider?: string };
        };
        if (data.sessionId) worker.sessionId = String(data.sessionId);
        if (data.sessionFile) worker.sessionFile = String(data.sessionFile);
        if (data.model?.id) {
          const model = data.model.provider
            ? `${data.model.provider}/${data.model.id}`
            : data.model.id;
          if (worker.model !== model) {
            worker.model = model;
            notifySubscribers(worker);
          }
        }
      };
    // Fusion pre-prompt setup runs inside one guarded section: a transport
    // throw must close the registered worker here, never leak it to the
    // caller as an unhandled rejection with a live handle in the registry.
    if (isFusion) {
      try {
        if (params.resumeSessionFile && !fs.existsSync(params.resumeSessionFile)) {
          throw new Error(`Saved Fusion transcript is missing: ${params.resumeSessionFile}. Restore it or start a new parent session; context was not reset.`);
        }
        const resumeFile = params.resumeSessionFile;
        if (resumeFile) {
          const switched = await client.request({ type: "switch_session", sessionPath: resumeFile }, 30_000);
          if (!switched.success) {
            closeWorker(worker, "Fusion transcript restore rejected", "sync");
            return { error: `${id} could not restore Fusion transcript: ${switched.error ?? "unknown"}` };
          }
          let tokens: unknown;
          if (isMuseWorker(worker)) {
            tokens = await refreshMuseContextTokens(worker);
          } else {
            const stats = await client.request({ type: "get_session_stats" }, 30_000).catch(() => undefined);
            const statsData = stats?.success ? stats.data as { contextUsage?: { tokens?: unknown } } | undefined : undefined;
            tokens = statsData?.contextUsage?.tokens;
          }
          if (typeof tokens === "number" && Number.isFinite(tokens)) {
            worker.latestContextTokens = tokens;
            if (fusionContextOverLimit(tokens)) {
              const reset = await client.request({ type: "new_session" }, 30_000);
              if (!reset.success || (reset.data as { cancelled?: boolean } | undefined)?.cancelled) {
                closeWorker(worker, "Fusion oversized transcript reset rejected", "sync");
                return { error: `${id} could not reset oversized Fusion transcript.` };
              }
              worker.latestContextTokens = undefined;
              priorContextTokens = tokens;
            }
          }
        }
        if (forcedFusionModel) {
          const slash = forcedFusionModel.indexOf("/");
          const selected = await client.request({ type: "set_model", provider: forcedFusionModel.slice(0, slash), modelId: forcedFusionModel.slice(slash + 1) }, 30_000);
          if (!selected.success) { closeWorker(worker, "Fusion model unavailable", "sync"); return { error: `Fusion model unavailable: ${selected.error ?? forcedFusionModel}` }; }
          if (thinking) {
            const configured = await client.request({ type: "set_thinking_level", level: thinking }, 30_000);
            if (!configured.success) { closeWorker(worker, "Fusion thinking configuration rejected", "sync"); return { error: "Fusion thinking configuration rejected." }; }
          }
        }
        const stateResponse = await client.request({ type: "get_state" }, 30_000);
        applyState(stateResponse);
        fusionObserved = fusionIdentityFromState(stateResponse);
        if (!worker.sessionFile) {
          closeWorker(worker, "Fusion transcript path unavailable", "sync");
          return { error: `${id} did not report a Fusion transcript path.` };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!worker.closed) closeWorker(worker, `Fusion setup failed: ${message}`, "sync");
        return { error: `${id} Fusion setup failed during cold spawn (live workers were not affected): ${message}` };
      }
    } else {
      runtime.armHard(worker, timeoutMs);
    }

    // Fusion resolves transcript identity before prompt acceptance, so a
    // rejected prompt cannot orphan the session file: the caller persists
    // the entry even on acceptance failure (see task_start below).
    // (Identity was resolved in the guarded section above.)

    // Accept the initial prompt before returning the handle. Model/provider
    // preflight failures are eligible for the same configured fallback chain
    // as failures emitted after agent_start.
    try {
      const response = await client.request(
        { type: "prompt", message: params.prompt },
        PROMPT_ACCEPT_TIMEOUT_MS,
      );
      if (!response.success) {
        const stderr = cleanOneLine(stderrDiagnostic(client.stderr.text) ?? client.stderr.text, 600);
        const message = `${response.error ?? "prompt rejected"}${stderr ? `; stderr: ${stderr}` : ""}`;
        worker.modelError = message;
        pushError(worker, message);
        if (isFusion) {
          settleGeneration(worker, "failed", { error: message });
          return { worker, error: `${id} prompt rejected: ${message}` };
        }
        const fallbackResult = await retryModelFallback(worker);
        if (fallbackResult !== "retried") {
          const finalError = worker.modelError ?? message;
          forceKillWorker(worker, `prompt rejected: ${finalError}`);
          runtime.transitionLifecycle(worker, "DISPOSE_FAILED");
          worker.pendingUi.clear();
          try {
            deleteWorkerSidecar(worker.sessionDir);
          } catch {
            // Sidecar deletion is best effort after a rejected prompt.
          }
          clearHard(worker);
          clearIdle(worker);
          try {
            client.closeStdin();
          } catch {
            // ignore
          }
          return { error: `${id} prompt rejected: ${finalError}` };
        }
      }
    } catch (error) {
      const transportError = error instanceof Error ? error.message : String(error);
      const stderr = cleanOneLine(stderrDiagnostic(client.stderr.text) ?? client.stderr.text, 600);
      const message = `${transportError}${stderr ? `; stderr: ${stderr}` : ""}`;
      worker.modelError = message;
      pushError(worker, message);
      if (isFusion) {
        // Acceptance may have reached the child before the transport failed.
        // Close it before releasing the lead's single-writer gate.
        closeWorker(worker, `Fusion prompt acceptance unknown: ${message}`, "sync");
        return { worker, error: `${id} failed to accept prompt: ${message}` };
      }
      if (!params.startupRetried && client.isClosed && !client.receivedOutput &&
          transportError.startsWith("RPC process exited (code=")) {
        // A silent exit is the only startup transport failure we replay.
        // Use a fresh registry identity/session; never attach to dead pipes.
        closeWorker(worker, `startup process exited: ${message}`, "sync");
        workers.delete(instanceId);
        client.dispose();
        const retry = await spawnWorker(def, { ...params, startupRetried: true });
        if (retry.error) retry.error += " (retried once)";
        return retry;
      }
      const fallbackResult = await retryModelFallback(worker);
      if (fallbackResult !== "retried") {
        const finalError = worker.modelError ?? message;
        forceKillWorker(worker, `prompt accept failed: ${finalError}`);
        runtime.transitionLifecycle(worker, "DISPOSE_FAILED");
        worker.pendingUi.clear();
        try {
          deleteWorkerSidecar(worker.sessionDir);
        } catch {
          // Sidecar deletion is best effort after a failed prompt acceptance.
        }
        return { error: `${id} failed to accept prompt: ${finalError}` };
      }
    }

    // Ordinary workers retain a non-blocking state lookup; Fusion resolved
    // its transcript identity before prompt acceptance above.
    void client
      .request({ type: "get_state" }, 10_000)
      .then(applyState)
      .catch(() => {});

    if (worker.lifecycle === "starting") {
      runtime.transitionLifecycle(worker, "AGENT_START");
    }
    armIdle(worker);
    syncFleetWidget();
    return { worker, fusionObserved, priorContextTokens };
  };

  function waitWorkerGeneration(
    worker: Worker,
    targetGen: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WaitOutcome<GenerationSnapshot>>;
  function waitWorkerGeneration(
    worker: Worker,
    targetGen: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    options: { yieldOnDispatch: true },
  ): Promise<DispatchWaitOutcome<GenerationSnapshot>>;
  function waitWorkerGeneration(
    worker: Worker,
    targetGen: number,
    timeoutMs: number,
    signal?: AbortSignal,
    options?: { yieldOnDispatch?: boolean },
  ): Promise<DispatchWaitOutcome<GenerationSnapshot>> {
    const register = (
      resolve: (snapshot: GenerationSnapshot) => void,
    ) => {
      const waiter: Worker["waiters"][number] = {
        generation: targetGen,
        resolve,
        timer: undefined,
      };
      worker.waiters.push(waiter);
      notifySubscribers(worker);
      if (
        (worker.lifecycle === "settled" ||
          worker.lifecycle === "failed" ||
          worker.lifecycle === "closed") &&
        worker.generation >= targetGen
      ) {
        resolve(generationSnapshot(worker));
      }
      return () => {
        const index = worker.waiters.indexOf(waiter);
        if (index >= 0) worker.waiters.splice(index, 1);
        notifySubscribers(worker);
      };
    };
    if (options?.yieldOnDispatch) {
      return waitForSnapshot<GenerationSnapshot>({
        signal,
        timeoutMs,
        register,
        registerDispatchWake(wake) {
          dispatchWaitWakes.add(wake);
          return () => {
            dispatchWaitWakes.delete(wake);
          };
        },
      });
    }
    return waitForSnapshot<GenerationSnapshot>({
      signal,
      timeoutMs,
      register,
    });
  }

  const closeWorker = (
    worker: Worker,
    reason: string,
    mode: "async" | "sync" = "async",
    options?: { cleanPark?: boolean },
  ): string => {
    if (worker.closed) {
      return `${worker.id} is already closed.`;
    }
    const priorLifecycle = worker.lifecycle;
    const cleanCompletion =
      reason === "task_close" ||
      (options?.cleanPark === true && priorLifecycle === "settled");
    // Preserve the work lifecycle while cleanup updates the canonical card's
    // final child row in place. Normal close is a successful completion, not a
    // failure or a separate detached receipt.
    if (worker.hasPinnedSurface) worker.pinnedLifecycle = priorLifecycle;
    worker.fallbackEpoch += 1;
    worker.fallbackInProgress = false;
    worker.fallbackAwaitingAgentStart = false;
    runtime.transitionLifecycle(worker, "CLOSE");
    worker.pendingUi.clear();
    worker.pendingSteer = 0;
    worker.pendingFollowUp = 0;
    worker.phase = "none";
    // Normal cleanup and routine transcript parking of a settled sidekick are
    // not failures and must not become a red `×` killReason on the work card.
    // Preserve only real stop/kill reasons.
    if (!cleanCompletion) worker.killReason = worker.killReason ?? reason;
    clearHard(worker);
    clearIdle(worker);
    clearAbortTimer(worker);
    closeAllRunning(worker, "error");

    // Resolve detached waiters so callback cleanup cannot mutate the array
    // being iterated and orphan another concurrent wait.
    const waiters = worker.waiters;
    worker.waiters = [];
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      try {
        waiter.resolve(generationSnapshot(worker));
      } catch {
        // ignore
      }
    }

    try {
      worker.client?.closeStdin();
    } catch {
      // ignore
    }
    worker.client?.dispose();

    const pid = worker.pid ?? worker.client?.pid;
    if (pid != null) {
      try {
        if (mode === "sync") killProcessTreeSync(pid);
        else killProcessTree(pid);
      } catch {
        // ignore
      }
    }
    worker.client = undefined;
    worker.pid = undefined;
    worker.updatedAt = Date.now();
    try {
      deleteWorkerSidecar(worker.sessionDir);
    } catch {
      // Clean shutdown must not revive this worker; deletion is best effort.
    }
    if (worker.hasPinnedSurface && cleanCompletion) {
      worker.cleanupComplete = true;
      worker.cleanupWorkers = liveCount();
      worker.cleanupMaxWorkers = MAX_LIVE_WORKERS;
    }
    notifySubscribers(worker);
    worker.pinnedInvalidate = undefined;
    pruneSettled();
    syncFleetWidget();
    return `${worker.id} closed (${reason}).`;
  };

  // ------------------------------------------------------------ tools

  const taskStartParams = Type.Object({
    agent: Type.String({
      description: taskStartAgentDescription(),
    }),
    prompt: Type.String({
      description:
        "Complete self-contained work order: goal, scope, context, evidence, validation, and expected return format.",
    }),
    cwd: Type.Optional(
      Type.String({
        description: "Working directory for the agent (defaults to current)",
      }),
    ),
    model: Type.Optional(
      Type.String({
        description:
          "Optional explicit model override. Leave unset to use the agent's configured default (plus automatic fallback chain). Set only when the user explicitly requested a different model for this delegation; it replaces the primary; explicit overrides do not fall back unless allowFallback is true.",
      }),
    ),
    allowFallback: Type.Optional(
      Type.Boolean({
        description: "Defaults to false with an explicit model, otherwise true. Set true to permit declared fallbacks.",
      }),
    ),
    thinking: Type.Optional(
      Type.String({
        description: THINKING_OVERRIDE_DESCRIPTION,
      }),
    ),
    reportSchema: Type.Optional(
      Type.String({
        description:
          "JSON Schema subset (object; properties string|number|boolean; required[]; optional enum). Child final message must include a ```report``` JSON fence matching it.",
      }),
    ),
    context: Type.Optional(
      Type.Union([Type.Literal("fresh"), Type.Literal("fork")], {
        description:
          "fresh (default) starts empty. fork copies this parent session unfiltered, including prior task_* calls. Falls back to fresh if the parent session is not yet persisted.",
      }),
    ),
    reuse: Type.Optional(
      Type.String({
        description:
          "Sidekick only: id (task_N) of the idle sidekick whose cached context this unit continues. Omit to continue the earliest idle sidekick, or to start a parallel one when all are busy.",
      }),
    ),
  });
  const taskStartToolDef: ToolDefinition<typeof taskStartParams> = {
    name: "task_start",
    label: "Task Start",
    description: taskStartDescription(),
    promptSnippet:
      "Start an async RPC specialist (returns handle immediately; use task_wait/task_send/task_close).",
    promptGuidelines: [
      "After deciding to delegate, prefer task_start so the conversation can continue while the worker runs. Mode-specific roster restrictions still apply.",
      "Use synchronous task only for a short result needed immediately or a specialist the active mode exposes only synchronously.",
      "After task_start, continue useful work or respond to the user while the worker runs. You may end the conversational turn: completion automatically wakes the idle lead. Use task_wait when a result is needed now or to retrieve a completed report. Do not poll or invent work to fill a wait; a wait timeout leaves the worker running.",
      "Close accepted one-shot workers to release their slots. Keep Fusion/Utopia sidekicks warm when related follow-up is likely, following the active mode's lifecycle rules.",
      "Do not nest task/task_* tools inside workers (they are excluded).",
    ],
    parameters: taskStartParams,
    executionMode: "parallel",
    async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
      syncFleetWidget(ctx);
      let params = rawParams;
      let def = agents.get(params.agent);
      // Fusion's only async worker is the sidekick: an on-demand request for
      // any other roster agent runs as a sidekick unit instead of failing.
      let agentNote: string | undefined;
      if (
        def &&
        persistentSidekickMode() &&
        params.agent !== "sidekick" &&
        !isWorkCrewAgent(params.agent) &&
        agents.has("sidekick")
      ) {
        agentNote = `requested agent: ${params.agent} (Fusion runs it as a sidekick unit)`;
        params = { ...params, agent: "sidekick" };
        def = agents.get("sidekick");
      }
      if (!def) {
        return textResult(
          `Unknown agent "${params.agent}". Available: ${[...agents.keys()].join(", ")}`,
          true,
        );
      }
      if (!params.prompt?.trim()) {
        return textResult("prompt is required.", true);
      }
      const modelResolution = resolveModelOverride(params.model, def.model, ctx.modelRegistry);
      if (modelResolution.error) return textResult(modelResolution.error, true);
      if (modelResolution.model !== params.model) params = { ...params, model: modelResolution.model };
      const thinkingRequest = parseThinkingOverride(params.thinking);
      if (thinkingRequest.error) return textResult(thinkingRequest.error, true);
      const sidekickMode = persistentSidekickMode();
      const isSidekickSpawn = Boolean(sidekickMode || (allowsPersistentSidekick() && params.agent === "sidekick"));
      // Only the first sidekick resumes the persisted transcript; parallel
      // clean units start fresh so workers never share one transcript file.
      let fusionResume = false;
      let priorContextTokens: number | undefined;
      if (sidekickMode && params.agent !== "sidekick") {
        return textResult(`Fusion permits task_start only for sidekick.`, true);
      }
      if (params.reuse?.trim() && !isSidekickSpawn) {
        return textResult(`reuse applies only to sidekick units; ${params.agent} always starts a new worker.`, true);
      }
      if (isSidekickSpawn) {
        if (process.env.PI_FUSION_SIDEKICK === "1") return textResult(`Fusion sidekick cannot spawn workers.`, true);
        if (hydraScopeProviders(process.env.PI_HYDRA_SCOPE)) {
          for (const candidate of fusionLifecycle.findAll()) {
            if (
              !candidate.closed &&
              (candidate.lifecycle === "settled" || candidate.lifecycle === "failed") &&
              !modelInHydraScope(candidate.model)
            ) {
              closeWorker(candidate, `Hydra scope changed (${process.env.PI_HYDRA_SCOPE}); parking out-of-scope sidekick`, "sync", { cleanPark: true });
            }
          }
        }
        const outcome = await fusionLifecycle.reuse(
          params.prompt,
          {
            model: params.model,
            thinking: params.thinking,
            context: params.context,
            reportSchema: params.reportSchema,
            cwd: params.cwd ? resolveCwd(params.cwd, ctx.cwd) : undefined,
            workerId: params.reuse,
          },
          PROMPT_ACCEPT_TIMEOUT_MS,
        );
        const sidekickLabel = behaviorMode === "utopia" ? "Utopia" : "Fusion";
        if (outcome.kind === "conflict" || outcome.kind === "invalid") return textResult(outcome.reason, true);
        if (outcome.kind === "reused") {
          const pair = fusionLifecycle.configured;
          const identity = pair ? fusionIdentityReceipt(pair, outcome.observed) : [];
          return textResult([
            `reused ${outcome.worker.id} ${sidekickLabel} sidekick context (generation ${outcome.worker.generation ?? "?"}; new unit, prompt 1).`,
            ...identity,
          ].join("\n"));
        }
        if (outcome.kind === "failed") return textResult(`${outcome.worker.id} ${outcome.reason}`, true);
        if (outcome.kind === "fresh") priorContextTokens = outcome.priorContextTokens;
        // "parked" resumes a saved transcript; "none" creates the first
        // sidekick or a fresh parallel worker for a disjoint clean unit.
        // "fresh" declined the cached findings, so it never resumes one.
        if (sidekickMode && !fusionLifecycle.configured) return textResult(`Fusion sidekick configuration is unavailable.`, true);
        fusionResume = outcome.kind !== "fresh"
          && (outcome.kind === "parked" || fusionLifecycle.findAll().length === 0);
        // Idle sidekicks stay warm across a fresh unit until their slot is needed.
        if (outcome.kind === "fresh" && !runtime.canStart()) fusionLifecycle.parkIdleForCapacity();
        if (!runtime.canStart()) {
          const busy = fusionLifecycle.live().map((worker) => worker.id).join(", ");
          return textResult(
            `Async RPC capacity full (max ${MAX_LIVE_WORKERS} live workers); sidekicks are busy${busy ? ` (${busy})` : ""}. task_wait a unit, then reuse its worker with task_start or free a slot with task_close.`,
            true,
          );
        }
      }
      if (behaviorMode !== "work" && isWorkCrewAgent(params.agent)) {
        return textResult(`Work crew agents (${WORK_CREW_AGENTS.join(", ")}) are Work-only — ${params.agent} cannot run in this mode; switch to Work or dispatch advisor, librarian, or scout.`, true);
      }
      if (!allowsPersistentSidekick() && isFusionOnlyAgent(params.agent)) {
        return textResult(`sidekick is Fusion/Utopia-only — ${params.agent} cannot run in this mode; switch to Fusion or Utopia, or dispatch an Apex specialist.`, true);
      }
      if (behaviorMode === "work" && !isWorkCrewAgent(params.agent)) {
        return textResult(`Work permits task_start only for ${WORK_CREW_AGENTS.join(", ")}; ${params.agent} is not in the Work crew — dispatch strategist, researcher, author, or clerk instead, or switch modes.`, true);
      }
      if (!runtime.canStart()) {
        return textResult(
          `Async RPC capacity full (max ${MAX_LIVE_WORKERS} live workers). Close a settled worker with task_close to free a slot. If none are settled, task_wait the oldest live one, then task_close it. Persistent workers count against the cap until closed.`,
          true,
        );
      }
      const cwd = resolveCwd(params.cwd, ctx.cwd);
      const cwdError = validateCwd(cwd);
      if (cwdError) return textResult(cwdError, true);

      let reportSchema = params.reportSchema?.trim() || undefined;
      if (reportSchema) {
        const parsed = parseReportSchema(reportSchema);
        if (parsed.error) {
          return textResult(`Invalid reportSchema: ${parsed.error}`, true);
        }
      }

      let forkSessionFile: string | undefined;
      let contextNote = "context: fresh";
      if (params.context === "fork") {
        let parentFile: string | undefined;
        try {
          parentFile = ctx.sessionManager?.getSessionFile?.();
        } catch {
          parentFile = undefined;
        }
        if (parentFile && fs.existsSync(parentFile)) {
          forkSessionFile = parentFile;
          contextNote = "context: fork";
        } else {
          contextNote = "context: fresh (parent session not yet persisted)";
        }
      }

      const parentSessionId = ctx.sessionManager?.getSessionId?.();
      const attachedTranscripts = new Set(
        fusionLifecycle.findAll().map((worker) => worker.sessionFile).filter((file): file is string => !!file),
      );
      const onDemand = isSidekickSpawn
        ? sidekickOverride(fusionLifecycle.configured, params.model, thinkingRequest.thinking)
        : undefined;
      const savedFusion = isSidekickSpawn && fusionResume && !onDemand
        ? fusionLifecycle.findTranscript(ctx.sessionManager?.getBranch?.() ?? [], ctx.sessionManager?.getSessionId?.(), attachedTranscripts)
        : undefined;
      const modelOverride = onDemand ? onDemand.model : params.model?.trim() || undefined;
      const { worker, error, fusionObserved, priorContextTokens: restoredContextTokens } = await spawnWorker(def, {
        prompt: params.prompt,
        cwd,
        modelOverride,
        thinkingOverride: thinkingRequest.thinking,
        allowFallback: taskAllowsFallback(modelOverride, params.allowFallback),
        reportSchema,
        forkSessionFile,
        fusion: isSidekickSpawn,
        pinnedModel: Boolean(onDemand),
        fusionParentSessionId: parentSessionId,
        resumeSessionFile: savedFusion && savedFusion.parentSessionId === parentSessionId ? savedFusion.sessionFile : undefined,
        ctx,
      });
      // On-demand sidekicks are one-off: their transcript is never offered for resume.
      if (worker?.fusion && !worker.pinnedModel && worker.sessionFile) {
        // Persist the transcript even when prompt acceptance failed: the failed
        // generation settles but the session file stays resumable.
        if (!parentSessionId || ctx.sessionManager?.getSessionId?.() !== parentSessionId) {
          closeWorker(worker, `Fusion parent session changed before transcript persistence`, "sync");
          return textResult(`Fusion transcript was not persisted because the parent session changed.`, true);
        }
        try {
          pi.appendEntry("fusion-sidekick-session", {
            parentSessionId,
            sessionFile: worker.sessionFile,
            sessionId: worker.sessionId,
            cwd,
          } satisfies FusionSessionEntry);
        } catch (cause) {
          closeWorker(worker, `Fusion transcript persistence failed`, "sync");
          return textResult(`Fusion transcript persistence failed: ${cause instanceof Error ? cause.message : String(cause)}`, true);
        }
      }
      if (error || !worker) {
        const priorNote =
          priorContextTokens !== undefined
            ? ` (prior sidekick transcript was ~${Math.round(priorContextTokens / 1000)}k tokens and was parked after exceeding the 100k reuse limit)`
            : "";
        return textResult(`${error ?? "Failed to start worker."}${priorNote}`, true);
      }

      priorContextTokens ??= restoredContextTokens;
      const identityLines = worker.pinnedModel
        ? [
            `on-demand sidekick: ${worker.model ?? "default"} (thinking ${worker.thinking ?? "default"}); configured pair unchanged, not reused by later units`,
            fusionObserved
              ? `child-reported now: ${fusionObserved.model ?? "unknown"} (thinking ${fusionObserved.thinking ?? "unknown"})`
              : undefined,
          ].filter((line): line is string => Boolean(line))
        : worker.fusion && fusionLifecycle.configured
        ? fusionIdentityReceipt(fusionLifecycle.configured, fusionObserved)
        : [
            `model: ${worker.model ?? "default"}`,
            worker.thinking ? `thinking: ${worker.thinking}` : undefined,
          ].filter((line): line is string => Boolean(line));
      const text = [
        `started ${worker.id}`,
        `agent: ${worker.agent}`,
        agentNote,
        ...identityLines,
        `generation: ${worker.generation}`,
        contextNote,
        priorContextTokens === undefined ? undefined : `started fresh: prior sidekick transcript was ~${Math.round(priorContextTokens / 1000)}k tokens (over 100k limit); brief must carry decisions, commands, and evidence.`,
        reportSchema ? "reportSchema: requested" : undefined,
        `mission: ${cleanOneLine(worker.mission, 140)}`,
        `live_workers: ${liveCount()}/${MAX_LIVE_WORKERS}`,
        "Running in the background. Continue work or reply to the user; completion wakes the idle lead. Use task_wait when you need the result. task_status is for blockers, not polling.",
      ]
        .filter((line): line is string => Boolean(line))
        .join("\n");
      return textResult(text, false, { worker: workerView(worker) });
    },
    ...withTaskPresentation({
      renderShell: "self" as const,
      renderCall(
        args: any,
        theme: any,
        context: ToolRenderContext<AsyncRenderState, any>,
      ) {
        context.state.startedAt ??= Date.now();
        const def = args.agent ? agents.get(args.agent) : undefined;
        const view: WorkerView = {
          id: "starting",
          agent: args.agent ?? "agent",
          mission: missionFromPrompt(args.prompt ?? "Mission"),
          model: def?.model,
          thinking: parseThinkingOverride(args.thinking).thinking
            ?? (def ? resolveAgentThinking(def, pi.getThinkingLevel()) : undefined),
          lifecycle: "starting",
          phase: "none",
          generation: 1,
          turns: 0,
          maxTurns: def?.maxTurns ?? DEFAULT_MAX_TURNS,
          createdAt: context.state.startedAt,
          pendingSteer: 0,
          pendingFollowUp: 0,
          activities: [],
          waitingUi: [],
          latestText: "",
          countsTowardCap: true,
        };
        const call = renderLaunchReceipt(view, theme);
        if (context.expanded) {
          noteExpandedCardRender("worker-call", call.render(80));
        }
        return new WidthText((width) =>
          context.state.hasResult ? [] : call.render(width),
        );
      },
      renderResult(
        result: any,
        options: { expanded: boolean; isPartial: boolean },
        theme: any,
        context: ToolRenderContext<AsyncRenderState, any>,
      ) {
        // The launch receipt morphs in place into the canonical live worker card:
        // same transcript item, no disappear/reappear. renderCall stops drawing
        // once hasResult is set, so exactly one surface is visible at a time.
        context.state.hasResult = true;
        const initial = viewFromDetails(result.details);
        if (!initial) {
          return new WidthText(() => [textContent(result) || "(no output)"]);
        }
        const workerInstanceId = initial.instanceId;
        const pinned = workerByInstance(workerInstanceId);
        if (pinned) {
          pinned.hasPinnedSurface = true;
          pinned.pinnedInvalidate = () => {
            paintTaskPinnedSurface(() => context.invalidate());
          };
        }
        // Last observed live state, so the card keeps its final appearance if the
        // worker is later reaped out of the registry by pruneSettled.
        let lastView: WorkerView = initial;
        let cached:
          | {
              width: number;
              expanded: boolean;
              waiting: boolean;
              renderVersion: number;
              timeBucket: number;
              lines: string[];
            }
          | undefined;
        return new WidthText((width) => {
          // Read the registry on every render so the card never shows a stale
          // snapshot captured at result time.
          const live = workerByInstance(workerInstanceId);
          if (live) {
            lastView = workerView(live);
            if (live.closed && live.pinnedLifecycle) {
              lastView.lifecycle = live.pinnedLifecycle;
            }
          }
          const expanded = context.expanded || options.expanded;
          const waiting = !!live?.waiters.length;
          const renderVersion = live?.renderVersion ?? -1;
          const timeBucket = Math.floor(Date.now() / 1000);
          if (
            cached?.width === width &&
            cached.expanded === expanded &&
            cached.waiting === waiting &&
            cached.renderVersion === renderVersion &&
            cached.timeBucket === timeBucket
          ) {
            return cached.lines;
          }
          const lines = renderWorkerCard(
            lastView,
            theme,
            expanded,
            waiting,
          ).render(width);
          const capped = expanded ? capRenderedCardLines(lines) : lines;
          if (expanded && cached?.expanded !== true) {
            noteExpandedCardRender("worker", capped);
          }
          cached = {
            width,
            expanded,
            waiting,
            renderVersion,
            timeBucket,
            lines: capped,
          };
          return capped;
        }, "[async worker display unavailable]");
      },
    }),
  };

  pi.registerTool(taskStartToolDef);

  pi.registerTool({
    name: "task_chain",
    label: "Task Chain",
    description:
      "Run 1-6 specialists sequentially in one live-worker slot. Each step's bounded report replaces every {{prev}} in the next prompt. For mechanical pipelines only; no mid-chain steering. Not rebindable. First failed/killed step stops the chain.",
    promptSnippet:
      "Sequential 1-6 specialist pipeline; {{prev}} substitution; one slot; not rebindable.",
    parameters: Type.Object({
      steps: Type.Array(
        Type.Object({
          agent: Type.String({
            description: `Agent to run. One of: ${[...apexAgents.keys()].join(", ")}. See task_start for specialist routing.`,
          }),
          prompt: Type.String({
            description:
              "Work order for this step. Use {{prev}} to insert the previous step's bounded report.",
          }),
          thinking: Type.Optional(
            Type.String({
              description: THINKING_OVERRIDE_DESCRIPTION,
            }),
          ),
        }),
        {
          minItems: 1,
          maxItems: 6,
          description: "1-6 sequential steps; max 6.",
        },
      ),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      syncFleetWidget(ctx);
      if (behaviorMode === "fusion" || process.env.PI_FUSION_SIDEKICK === "1") return textResult("task_chain cannot spawn workers in Fusion.", true);
      const steps = params.steps ?? [];
      if (!Array.isArray(steps) || steps.length < 1) {
        return textResult("steps must contain at least one {agent, prompt}.", true);
      }
      if (steps.length > 6) {
        return textResult("task_chain supports at most 6 steps.", true);
      }
      for (const [i, step] of steps.entries()) {
        if (!agents.get(step.agent)) {
          return textResult(
            `Unknown agent "${step.agent}" at step ${i + 1}. Available: ${[...agents.keys()].join(", ")}`,
            true,
          );
        }
        if (behaviorMode !== "work" && isWorkCrewAgent(step.agent)) {
          return textResult(
            `Work crew agents (${WORK_CREW_AGENTS.join(", ")}) are Work-only — ${step.agent} cannot run in this mode at step ${i + 1}; switch to Work or dispatch advisor, librarian, or scout.`,
            true,
          );
        }
        if (isFusionOnlyAgent(step.agent)) {
          return textResult(
            `sidekick is Fusion/Utopia-only — ${step.agent} cannot run in this mode at step ${i + 1}; switch to Fusion or Utopia, or dispatch an Apex specialist.`,
            true,
          );
        }
        if (!step.prompt?.trim()) {
          return textResult(`prompt is required at step ${i + 1}.`, true);
        }
        const stepThinking = parseThinkingOverride(step.thinking);
        if (stepThinking.error) {
          return textResult(`${stepThinking.error} (step ${i + 1})`, true);
        }
      }
      if (!runtime.canStart()) {
        return textResult(
          `Async RPC capacity full (max ${MAX_LIVE_WORKERS} live workers). Close a settled worker with task_close to free a slot. If none are settled, task_wait the oldest live one, then task_close it.`,
          true,
        );
      }
      const cwd = resolveCwd(undefined, ctx.cwd);
      const cwdError = validateCwd(cwd);
      if (cwdError) return textResult(cwdError, true);

      const digest: string[] = [];
      const sessionFiles: string[] = [];
      const noteSession = (worker: { sessionFile?: string }) => {
        if (worker.sessionFile && !sessionFiles.includes(worker.sessionFile)) sessionFiles.push(worker.sessionFile);
      };
      let prevText = "";
      let lastReport = "";
      let failed = false;

      for (let i = 0; i < steps.length; i++) {
        if (signal?.aborted) {
          digest.push(`stopped: aborted before step ${i + 1}`);
          failed = true;
          break;
        }
        const step = steps[i];
        const def = agents.get(step.agent)!;
        const prompt = substitutePrev(step.prompt, prevText);
        writeLastPhase(`task_chain:spawn step=${i + 1}/${steps.length}`);
        const { worker, error } = await spawnWorker(def, {
          prompt,
          cwd,
          thinkingOverride: parseThinkingOverride(step.thinking).thinking,
          lastPhaseTag: `task_chain:spawn step=${i + 1}/${steps.length}`,
          ctx,
        });
        if (error || !worker) {
          digest.push(`step ${i + 1} failed ${step.agent} · ${error ?? "spawn failed"}`);
          failed = true;
          break;
        }

        const startedAt = Date.now();
        const snapshot = await waitWorkerGeneration(
          worker,
          worker.generation,
          worker.timeoutMs,
          signal,
        );
        const elapsed = formatDuration(Date.now() - startedAt);

        if (snapshot === "interrupted") {
          noteSession(worker);
          closeWorker(worker, "task_chain abort", "sync");
          digest.push(`step ${i + 1} aborted ${step.agent} · ${elapsed}`);
          digest.push(`stopped: abort signal killed step ${i + 1}`);
          failed = true;
          break;
        }
        if (snapshot === "timeout") {
          noteSession(worker);
          closeWorker(worker, "task_chain timeout", "sync");
          digest.push(`step ${i + 1} timeout ${step.agent} · ${elapsed}`);
          digest.push(`stopped: step ${i + 1} wait timed out`);
          failed = true;
          break;
        }

        const reportLine = reportStatusLine(worker.reportStatus, worker.parsedReport);
        const ok = worker.lifecycle === "settled" && !worker.killReason;
        const errorLine = snapshot.killReason || snapshot.errorText;
        digest.push(
          `step ${i + 1} ${ok ? "ok" : "failed"} ${step.agent} · ${elapsed} · ${reportLine}`,
        );
        const bound = formatDeliveredResult(snapshot.resultText,
          worker.lifecycle === "failed" ? workerStatusSnapshot(worker) : undefined);
        lastReport = bound.text;
        prevText = boundText(bound.text, SETTLED_RESULT_CHARS, Number.POSITIVE_INFINITY).text;
        noteSession(worker);
        closeWorker(worker, "task_chain step complete", "sync");
        if (!ok) {
          if (errorLine) digest.push(`stopped: step ${i + 1} ${errorLine}`);
          else digest.push(`stopped: step ${i + 1} lifecycle=${worker.lifecycle}`);
          failed = true;
          break;
        }
      }

      const delivered = formatDeliveredResult(
        assembleChainDigest(digest, lastReport || "(empty)", Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY).text,
      );
      return textResult(delivered.text, failed, { sessionFiles });
    },
  });

  pi.registerTool({
    name: "task_rebind",
    label: "Task Rebind",
    description:
      "Recover dead async RPC workers after a parent crash. Live orphan processes are reported but never attached to or killed because their stdio pipes are not stolen.",
    promptSnippet:
      "After a parent crash or resume, call task_rebind; historical handles are not valid until task_status confirms a rebound worker.",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "Optional prior task handle or durable instance id." })),
    }),
    executionMode: "parallel",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      syncFleetWidget(ctx);
      const requested = params.id?.trim();
      const lines: string[] = [];
      let stoppedForCap = false;
      for (const sidecar of listWorkerSidecars(rpcSessionRoot())) {
        if (requested && sidecar.id !== requested && sidecar.instanceId !== requested) continue;
        const classification = classifyWorkerSidecar(sidecar, {
          registered: !!workerByInstance(sidecar.instanceId),
          pidAlive: isPidAlive,
        });
        if (classification === "skip") continue;
        if (classification === "orphan") {
          lines.push(`orphan pid=${sidecar.pid ?? "missing"} session_dir=${sidecar.sessionDir} (not rebound; pipes are not stolen)`);
          continue;
        }
        if (stoppedForCap || liveCount() >= MAX_LIVE_WORKERS) {
          stoppedForCap = true;
          lines.push(`skipped-for-cap instance=${sidecar.instanceId}`);
          continue;
        }
        const def = discoverAgents().get(sidecar.agent);
        if (!def) {
          lines.push(`error instance=${sidecar.instanceId}: agent "${sidecar.agent}" is unavailable`);
          continue;
        }
        const { worker, error } = await spawnWorker(def, {
          prompt: "",
          cwd: sidecar.cwd,
          rebind: sidecar,
        });
        lines.push(error
          ? `error instance=${sidecar.instanceId}: ${error}`
          : `rebound ${worker!.id} instance=${sidecar.instanceId} session_dir=${sidecar.sessionDir}`);
      }
      return textResult(lines.length ? lines.slice(0, 32).join("\n") : "No eligible worker sidecars found.", false);
    },
    ...controlRenderers("task_rebind", (result, theme, width, expanded) =>
      controlLines(theme, width, "task_rebind", {
        operation: "recover",
        kind: result?.isError ? "failed" : "succeeded",
        message: cleanOneLine(textContent(result), 240),
      }, expanded)),
  });

  pi.registerTool({
    name: "task_status",
    label: "Task Status",
    description:
      "Compact lifecycle snapshot for one async RPC worker (id, agent, turns, running tool, last-event age, waiting UI). Live status omits the result body. Use for blockers (waiting UI, stall, kill reason), not polling.",
    promptSnippet: "Inspect one worker's compact lifecycle when blocked; do not poll with this.",
    parameters: Type.Object({
      id: Type.String({ description: "Worker id from task_start (e.g. task_1)." }),
    }),
    executionMode: "parallel",
    async execute(_toolCallId, params) {
      const id = params.id?.trim();
      if (!id) return textResult("id is required.", true);
      const worker = workerByHandle(id);
      if (!worker) {
        return textResult(
          `Unknown worker "${id}". Use task_list to see workers.`,
          true,
        );
      }
      return textResult(formatWorkerStatus(worker), false, {
        id: worker.id,
        lifecycle: worker.lifecycle,
        generation: worker.generation,
        turns: worker.turns,
        worker: workerView(worker),
      });
    },
    ...controlRenderers("task_status", (result, theme, width, expanded) => {
      const view = viewFromDetails(result?.details);
      if (!view) {
        return controlFallbackLines(
          theme,
          width,
          "task_status",
          textContent(result),
          Boolean(result?.isError),
        );
      }
      // An observed worker that already owns a pinned task_start card must not
      // get a second full card here; report the observation compactly instead.
      if (workerByInstance(view.instanceId)?.hasPinnedSurface) {
        const running = view.activities.filter(
          (activity) => activity.status === "running",
        ).length;
        return controlLines(
          theme,
          width,
          "task_status",
          {
            id: view.id,
            operation: "observe",
            meta: metaText([
              view.agent,
              `gen ${view.generation}`,
              turnCountText(view.turns, view.maxTurns),
              running ? `${running} running` : undefined,
              view.waitingUi.length
                ? `${view.waitingUi.length} awaiting reply`
                : undefined,
            ]),
            kind: lifecycleKind(view.lifecycle),
            label: workerStateLabel(view),
            message: view.killReason
              ? cleanOneLine(view.killReason, 200)
              : undefined,
            notes: tailLines(view.latestText, expanded ? 4 : 1, 200),
            duration: spanText(view.createdAt, undefined, Date.now()),
          },
          expanded,
        );
      }
      return renderWorkerCard(view, theme, expanded).render(width);
    }),
  });

  pi.registerTool({
    name: "task_list",
    label: "Task List",
    description:
      "Compact roster of async RPC workers (id, lifecycle, agent, turns, last-event age, mission). Persistent live workers count against the concurrency cap until task_close. Prefer this over repeated task_status when checking several workers.",
    promptSnippet: "List async RPC workers without dumping result bodies.",
    parameters: Type.Object({
      include_settled: Type.Optional(
        Type.Boolean({
          description:
            "Include settled/failed/closed workers (default true). Set false for cap-holding live workers only.",
        }),
      ),
    }),
    executionMode: "parallel",
    async execute(_toolCallId, params) {
      const includeSettled = params.include_settled !== false;
      const now = Date.now();
      const rows = workers
        .entries()
        .map(({ item: w }) => w)
        .filter((w) => {
          if (includeSettled) return true;
          return w.countsTowardCap && !w.closed;
        });

      const live = rows.filter((w) => w.countsTowardCap && !w.closed).length;
      // The renderer reads this structured list; it never parses the text body.
      const listDetails = {
        list: {
          includeSettled,
          live,
          total: rows.length,
          maxWorkers: MAX_LIVE_WORKERS,
          workers: rows.map((w) => workerView(w)),
        },
      };

      if (!rows.length) {
        return textResult(
          includeSettled
            ? "No async RPC workers."
            : "No live async RPC workers.",
          false,
          listDetails,
        );
      }

      const lines = [
        `async RPC workers (${live} live / ${rows.length} shown; cap ${MAX_LIVE_WORKERS}):`,
        ...rows.map((w) => {
          const age = formatAge(now - w.createdAt);
          const last =
            w.lastEventAt != null
              ? formatAge(now - w.lastEventAt)
              : "n/a";
          return `${w.id}  ${w.lifecycle.padEnd(10)} agent=${w.agent} model=${w.model ?? "default"} gen=${w.generation} turns=${w.turns} cap=${w.countsTowardCap} age=${age} last=${last}  ${w.mission}`;
        }),
      ];
      return textResult(lines.join("\n"), false, listDetails);
    },
    ...controlRenderers("task_list", (result, theme, width, expanded) => {
      const list = detailRecord(detailRecord(result?.details)?.list);
      const views = Array.isArray(list?.workers)
        ? (list.workers as unknown[])
            .map(viewFromDetails)
            .filter((view): view is WorkerView => !!view)
        : undefined;
      if (!views) {
        return controlFallbackLines(
          theme,
          width,
          "task_list",
          textContent(result),
          Boolean(result?.isError),
        );
      }
      const includeSettled = list?.includeSettled !== false;
      if (!views.length) {
        return emptyStateLines(
          theme,
          width,
          "task_list",
          includeSettled ? "no async workers" : "nothing live",
          "task_start launches a specialist worker and returns a task_N handle.",
        );
      }

      const now = Date.now();
      const live =
        finiteNumber(list?.live) ??
        views.filter((view) => view.countsTowardCap).length;
      const max = finiteNumber(list?.maxWorkers) ?? MAX_LIVE_WORKERS;
      const header = receiptHeader(theme, width, {
        tool: "task_list",
        subject: `${live}/${max} live`,
        meta: metaText([
          views.length !== live ? `${views.length} shown` : undefined,
          includeSettled ? undefined : "live only",
        ]),
      });

      const limit = expanded ? 24 : 8;
      const shown = views.slice(-limit);
      const hidden = views.length - shown.length;
      const rows: TreeRow[] = [];
      if (hidden > 0) {
        rows.push(noteRow(theme, width, `${hidden} older workers hidden`, "muted"));
      }
      for (const view of shown) {
        const kind = lifecycleKind(view.lifecycle);
        rows.push(
          detailRow(theme, width, {
            kind,
            id: view.id,
            // Missions are capped hard here so the state metadata to the right
            // survives at normal terminal widths.
            text: cleanOneLine(view.mission || view.agent, expanded ? 90 : 48),
            detail: metaText([
              view.agent,
              workerStateLabel(view),
              `gen ${view.generation}`,
              turnCountText(view.turns, view.maxTurns),
              view.countsTowardCap ? "holds slot" : undefined,
              expanded ? view.model : undefined,
            ]),
            duration: spanText(view.createdAt, undefined, now),
          }),
        );
      }
      return buildTreeLines(theme, width, header, rows);
    }),
  });

  /** task_send modes shared by the tool and the fleet control channel. */
  type SendMode = "steer" | "follow_up" | "prompt" | "note";

  const executeTaskSend = async (params: { id?: string; message?: string; mode?: SendMode }) => {
      const id = params.id?.trim();
      const message = params.message?.trim();
      const mode = params.mode;
      // Structured send receipt: the renderer reads this instead of the prose.
      const sendDetails = (outcome: string, note?: string) => ({
        send: {
          id: id ?? "",
          mode: mode ?? "",
          outcome,
          note,
          message,
          lifecycle: workerByHandle(id ?? "")?.lifecycle,
          pendingSteer: workerByHandle(id ?? "")?.pendingSteer,
          pendingFollowUp: workerByHandle(id ?? "")?.pendingFollowUp,
        },
      });
      if (!id) return textResult("id is required.", true, sendDetails("rejected", "id is required"));
      if (!message)
        return textResult("message is required.", true, sendDetails("rejected", "message is required"));
      if (!mode)
        return textResult("mode is required.", true, sendDetails("rejected", "mode is required"));
      const worker = workerByHandle(id);
      if (!worker) {
        return textResult(`Unknown worker "${id}".`, true, sendDetails("rejected", "unknown worker"));
      }
      if (persistentSidekickMode() && !worker.fusion) {
        return textResult(`Fusion task_send targets only sidekicks.`, true, sendDetails("rejected", "not persistent sidekick"));
      }
      if (worker.closed || worker.lifecycle === "closed") {
        return textResult(`${id} is closed.`, true, sendDetails("rejected", "worker closed"));
      }
      if (mode === "note") {
        try {
          const noteId = writePassiveNote(worker.sessionDir, message);
          return textResult(`${id} note ${noteId} stored. It will be included in the next request; no turn or generation was started. Latest 20 notes are projected; receipts remain in the worker notes directory.`, false, sendDetails("delivered", "passive context for the next request"));
        } catch (error) {
          return textResult(`${id} note failed: ${error instanceof Error ? error.message : String(error)}`, true, sendDetails("failed"));
        }
      }
      if (!worker.client || worker.client.isClosed) {
        return textResult(
          deadWorkerConnectionMessage(worker),
          true,
          sendDetails("rejected", "no live RPC connection"),
        );
      }

      // Steer rides the next model-call boundary, so it needs a live worker.
      // Settled/failed generations take follow_up (queued) or prompt (new
      // generation) instead; the peek and /agents steer paths share this refusal.
      if (mode === "steer" && !sendModeAllowed(worker.lifecycle, "steer")) {
        return textResult(
          `${id} is ${worker.lifecycle}; steer needs a live worker. Use follow_up to queue for the next generation, or prompt to start one.`,
          true,
          sendDetails("rejected", `worker is ${worker.lifecycle}; steer needs live`),
        );
      }

      if (mode === "prompt") {
        if (worker.fusion) {
          const chainBlock = fusionLifecycle.chainPromptBlock(worker);
          if (chainBlock) {
            return textResult(
              chainBlock,
              true,
              sendDetails("rejected", "Fusion unit prompt budget exhausted"),
            );
          }
        }
        if (!sendModeAllowed(worker.lifecycle, "prompt")) {
          return textResult(
            `${id} is ${worker.lifecycle}; prompt mode is only allowed when settled/failed. Use steer or follow_up while running, or wait first.`,
            true,
            sendDetails("rejected", `worker is ${worker.lifecycle}; prompt needs settled`),
          );
        }
        const scopeBlock = reconcileWorkerScope(worker);
        if (scopeBlock) {
          return textResult(scopeBlock, true, sendDetails("rejected", scopeBlock));
        }
        try {
          worker.initialPrompt = message;
          worker.mission = missionFromPrompt(message);
          worker.fallbackReplaySafe = true;
          writeLastPhase(`task_send:prompt:enter id=${id}`);
          startPromptGeneration(worker);
          syncFleetWidget();
          writeLastPhase(`task_send:prompt:rpc id=${id} gen=${worker.generation}`);
          // Settlement-or-park semantics live in the Fusion lifecycle owner:
          // rejection settles (known-safe), transport failure holds the
          // single-writer gate via abort-and-park instead of releasing it.
          const outcome = await fusionLifecycle.acceptPrompt(worker, worker.client, message, PROMPT_ACCEPT_TIMEOUT_MS);
          if (outcome.kind === "failed") {
            return textResult(
              `${id} ${outcome.reason}`,
              true,
              sendDetails(outcome.reason.startsWith("prompt rejected") ? "rejected" : "failed", outcome.reason),
            );
          }
          writeLastPhase(`task_send:prompt:accepted id=${id} gen=${worker.generation}`);
          // Chain accounting lives in the Fusion lifecycle owner. The final
          // accepted correction carries a receipt; later prompts are blocked.
          const chainNudge = worker.fusion ? fusionLifecycle.noteChainPrompt(worker) : undefined;
          const acceptedLines = [
            `${id} accepted new prompt (generation ${worker.generation}${worker.fusion ? `, unit prompt ${worker.fusionChainPrompts ?? "?"}` : ""}).`,
            `lifecycle: ${worker.lifecycle}`,
            "A new generation is running.",
          ];
          if (chainNudge) acceptedLines.push(chainNudge);
          return textResult(
            acceptedLines.join("\n"),
            false,
            sendDetails("accepted", `generation ${worker.generation} running`),
          );
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return textResult(`${id} prompt failed: ${msg}`, true, sendDetails("failed", msg));
        }
      }

      if (mode === "steer") {
        // Prefer dedicated steer command; if agent is not streaming this still queues/accepts.
        try {
          const response = await worker.client.request(
            { type: "steer", message },
            30_000,
          );
          if (!response.success) {
            // Fallback: prompt with streamingBehavior steer when required.
            const fallback = await worker.client.request(
              {
                type: "prompt",
                message,
                streamingBehavior: "steer",
              },
              30_000,
            );
            if (!fallback.success) {
              return textResult(
                `${id} steer rejected: ${fallback.error ?? response.error ?? "unknown"}`,
                true,
                sendDetails("rejected", fallback.error ?? response.error ?? "unknown"),
              );
            }
          }
          worker.pendingSteer += 1;
          worker.directive = { queued: true, text: missionFromPrompt(message) };
          worker.fallbackReplaySafe = false;
          worker.modelError = undefined;
          worker.fallbackEpoch += 1;
          worker.fallbackInProgress = false;
          worker.fallbackAwaitingAgentStart = false;
          if (worker.lifecycle === "retrying") runtime.transitionLifecycle(worker, "AGENT_START");
          armIdle(worker);
          notifySubscribers(worker);
          syncFleetWidget();
          return textResult(
            [
              `${id} steer queued.`,
              "Semantics: steer is delivered after the current assistant turn finishes its tool calls, before the next LLM call.",
              "It cannot interrupt current inference or in-flight tools.",
              `lifecycle: ${worker.lifecycle}`,
              `pending_steer (local estimate): ${worker.pendingSteer}`,
            ].join("\n"),
            false,
            sendDetails("queued", "delivered at the next model-call boundary"),
          );
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return textResult(`${id} steer failed: ${msg}`, true, sendDetails("failed", msg));
        }
      }

      // follow_up
      const followUpScopeBlock = reconcileWorkerScope(worker);
      if (followUpScopeBlock) {
        return textResult(followUpScopeBlock, true, sendDetails("rejected", followUpScopeBlock));
      }
      try {
        const response = await worker.client.request(
          { type: "follow_up", message },
          30_000,
        );
        if (!response.success) {
          const fallback = await worker.client.request(
            {
              type: "prompt",
              message,
              streamingBehavior: "followUp",
            },
            30_000,
          );
          if (!fallback.success) {
            return textResult(
              `${id} follow_up rejected: ${fallback.error ?? response.error ?? "unknown"}`,
              true,
              sendDetails("rejected", fallback.error ?? response.error ?? "unknown"),
            );
          }
        }
        worker.pendingFollowUp += 1;
        worker.directive = { queued: true, text: missionFromPrompt(message) };
        worker.fallbackReplaySafe = false;
        worker.modelError = undefined;
        worker.fallbackEpoch += 1;
        worker.fallbackInProgress = false;
        worker.fallbackAwaitingAgentStart = false;
        if (worker.lifecycle === "retrying") runtime.transitionLifecycle(worker, "AGENT_START");
        armIdle(worker);
        notifySubscribers(worker);
        syncFleetWidget();
        return textResult(
          [
            `${id} follow_up queued.`,
            "Semantics: follow_up is delivered only when the agent has fully settled (no more tool calls or steering).",
            `lifecycle: ${worker.lifecycle}`,
            `pending_follow_up (local estimate): ${worker.pendingFollowUp}`,
          ].join("\n"),
          false,
          sendDetails("queued", "delivered after the worker settles"),
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`${id} follow_up failed: ${msg}`, true, sendDetails("failed", msg));
      }
  };

  pi.registerTool({
    name: "task_send",
    label: "Task Send",
    description: `Send a message to an existing async RPC worker.

Modes:
- note: Persist passive context for the next request without waking the worker or starting a generation. Latest 20 notes are included; receipts stay on disk.
- steer: Queued until the next model-call boundary. Cannot interrupt current inference or in-flight tools; delivered after the current assistant turn finishes its tool calls, before the next LLM call.
- follow_up: Delivered only after the agent fully settles (no more tool calls or steering).
- prompt: Only allowed when the worker is settled; starts a new generation.

Truthfully reports queueing semantics. Steer is never mid-inference interrupt.`,
    promptSnippet:
      "Send steer/follow_up (or settled prompt) to an async RPC worker.",
    parameters: Type.Object({
      id: Type.String({ description: "Worker id from task_start." }),
      message: Type.String({ description: "Message to send to the worker." }),
      mode: Type.Union(
        [
          Type.Literal("note"),
          Type.Literal("steer"),
          Type.Literal("follow_up"),
          Type.Literal("prompt"),
        ],
        {
          description:
            "note = passive context, no wake; steer = next model-call boundary; follow_up = after settle; prompt = new generation only when settled.",
        },
      ),
    }),
    executionMode: "parallel",
    async execute(_toolCallId, params) {
      return executeTaskSend(params);
    },
    ...controlRenderers("task_send", (result, theme, width, expanded) => {
      const send = detailRecord(detailRecord(result?.details)?.send);
      if (!send) {
        return controlFallbackLines(
          theme,
          width,
          "task_send",
          textContent(result),
          Boolean(result?.isError),
        );
      }
      const outcome = safeLine(send.outcome, 20) || "unknown";
      const pending = finiteNumber(
        send.mode === "follow_up" ? send.pendingFollowUp : send.pendingSteer,
      );
      const sentMessage = safeLine(send.message, 400);
      const outcomeNote = safeLine(send.note, 200);
      const showSentMessage = ["accepted", "delivered", "queued"].includes(outcome);
      return controlLines(
        theme,
        width,
        "task_send",
        {
          id: safeLine(send.id, 40) || undefined,
          operation: safeLine(send.mode, 20) || undefined,
          meta: metaText([
            safeLine(send.lifecycle, 20) || undefined,
            outcome === "queued" && pending !== undefined
              ? `${pending} pending`
              : undefined,
          ]),
          kind: outcomeKind(outcome),
          label: outcome,
          message:
            showSentMessage && sentMessage
              ? `sent: ${sentMessage}`
              : outcomeNote || undefined,
          notes: showSentMessage
            ? outcomeNote
              ? [outcomeNote]
              : []
            : expanded
              ? tailLines(send.message, 3, 200)
              : [],
        },
        expanded,
      );
    }),
  });

  const isSettledWorker = (worker: Worker) =>
    worker.lifecycle === "settled" || worker.lifecycle === "failed" || worker.closed || worker.lifecycle === "closed";
  const waitCollected = (worker: Worker) =>
    isSettledWorker(worker) && worker.waitDeliveredGeneration === worker.generation;
  const waitGuardLine = (worker: Worker) =>
    worker.fusion && worker.contextGuardGeneration === worker.generation
      ? fusionContextGuardReceipt(worker.id)
      : undefined;
  /** One line naming the other workers of a multi-id wait and what is left to collect. */
  const waitPeersLine = (peers: Worker[]) => {
    if (!peers.length) return undefined;
    const rows = peers.map((peer) => `${peer.id} ${waitCollected(peer) ? "collected" : peer.lifecycle}`);
    const open = peers.filter((peer) => !waitCollected(peer)).map((peer) => peer.id);
    return open.length
      ? `others: ${rows.join(", ")}. Call task_wait with ids [${open.join(", ")}] for the next result.`
      : `others: ${rows.join(", ")}. Every listed worker is now collected.`;
  };
  const deliverAlreadySettled = (worker: Worker, id: string, generation: number, peers: Worker[] = []) => {
    worker.waitDeliveredGeneration = generation;
    const bound = formatDeliveredResult(
      worker.latestResult || worker.latestAssistantText,
      worker.lifecycle === "failed" ? workerStatusSnapshot(worker) : undefined,
    );
    return textResult(
      [
        `${id} already settled (generation ${generation}, lifecycle=${worker.lifecycle}).`,
        `turns: ${worker.turns}`,
        reportStatusLine(worker.reportStatus, worker.parsedReport),
        worker.killReason ? `kill_reason: ${worker.killReason}` : undefined,
        waitGuardLine(worker),
        waitPeersLine(peers),
        "",
        `--- result ---`,
        bound.text || "(empty)",
      ]
        .filter(Boolean)
        .join("\n"),
      worker.lifecycle === "failed",
      {
        worker: workerView(worker),
        waiting: false,
        parsedReport: worker.parsedReport,
        reportStatus: worker.reportStatus,
      },
    );
  };
  const deliverSettled = (worker: Worker, id: string, snapshot: GenerationSnapshot, peers: Worker[] = []) => {
    worker.waitDeliveredGeneration = snapshot.generation;
    const bound = formatDeliveredResult(snapshot.resultText,
      worker.lifecycle === "failed" ? workerStatusSnapshot(worker) : undefined);
    return textResult(
      [
        `${id} settled (generation ${snapshot.generation}).`,
        `lifecycle: ${worker.lifecycle}`,
        `turns: ${snapshot.turns}`,
        reportStatusLine(worker.reportStatus, worker.parsedReport),
        snapshot.killReason
          ? `kill_reason: ${snapshot.killReason}`
          : undefined,
        snapshot.errorText ? `error: ${snapshot.errorText}` : undefined,
        worker.reportError ? `report_error: ${worker.reportError}` : undefined,
        worker.fusion && worker.lifecycle === "failed"
          ? `[fusion] generation failed: reassess the contract (outcome, owned paths, acceptance) before any new dispatch — do not re-run the same brief. Two unconverged corrections means close-and-respawn or pull-back, not another prompt.`
          : undefined,
        waitGuardLine(worker),
        waitPeersLine(peers),
        "",
        `--- result ---`,
        bound.text || "(empty)",
      ]
        .filter(Boolean)
        .join("\n"),
      worker.lifecycle === "failed",
      {
        worker: workerView(worker),
        waiting: false,
        parsedReport: worker.parsedReport,
        reportStatus: worker.reportStatus,
      },
    );
  };
  const waitCheckpoint = (ctx: ExtensionContext) => {
    let contextUsage: ReturnType<ExtensionContext["getContextUsage"]>;
    try {
      contextUsage = ctx.getContextUsage();
    } catch {
      contextUsage = undefined;
    }
    const reserveTokens = compactionReserveTokens(ctx.cwd);
    return {
      checkpoint: shouldCheckpointTimedOutWait(contextUsage, reserveTokens),
      note: contextCheckpointNote(contextUsage, reserveTokens),
    };
  };

  /** Settle-any wait over several workers: returns the first uncollected result. */
  const waitAnyWorker = async (
    ids: string[],
    params: { timeoutSec?: number; generation?: number },
    signal: AbortSignal | undefined,
    onUpdate: ((update: any) => void) | undefined,
    ctx: ExtensionContext,
  ) => {
    if (params.generation !== undefined) {
      return textResult("generation applies to a single id; omit it when waiting on several workers.", true);
    }
    const workers: Worker[] = [];
    for (const id of ids) {
      const worker = workerByHandle(id);
      if (!worker) return textResult(`Unknown worker "${id}".`, true);
      if (!workers.includes(worker)) workers.push(worker);
    }
    const peersOf = (worker: Worker) => workers.filter((other) => other !== worker);
    const open = workers.filter((worker) => !waitCollected(worker));
    if (!open.length) {
      return textResult(
        `Every listed worker is already collected: ${workers.map((worker) => `${worker.id} ${worker.lifecycle}`).join(", ")}. Nothing left to wait for.`,
        false,
        { worker: workerView(workers[0]), waiting: false },
      );
    }
    const ready = open.find(isSettledWorker);
    if (ready) return deliverAlreadySettled(ready, ready.id, ready.generation, peersOf(ready));

    const rewaits = open.map((worker) => ({
      worker,
      rewait: evaluateRewait({
        generation: worker.generation,
        lastWaitTimeoutAt: worker.lastWaitTimeoutAt,
        lastWaitTimeoutSec: worker.lastWaitTimeoutSec,
        lastWaitGeneration: worker.lastWaitGeneration,
        explicitTimeoutSec: params.timeoutSec,
      }),
    }));
    const waitable: Worker[] = [];
    const blocked: Array<{ worker: Worker; rewait: Extract<ReturnType<typeof evaluateRewait>, { allow: false }> }> = [];
    for (const { worker, rewait } of rewaits) {
      if (rewait.allow) waitable.push(worker);
      else blocked.push({ worker, rewait });
    }
    if (blocked.length) {
      const { worker, rewait } = blocked[0];
      return textResult(
        [
          formatRewaitRejected({
            id: blocked.map((entry) => entry.worker.id).join(", "),
            remainingSec: rewait.remainingSec,
            lastTimeoutSec: rewait.lastTimeoutSec,
          }),
          "",
          ...open.map((entry) => formatWorkerWaitStatus(entry)),
        ].join("\n"),
        true,
        { worker: workerView(worker), waiting: false },
      );
    }
    const timeoutSec = Math.max(
      ...waitable.map((worker) => resolveWaitTimeoutSec({ explicitTimeoutSec: params.timeoutSec, agent: worker.agent })),
    );
    const timeoutMs = Math.max(0, timeoutSec) * 1000;

    const subscriptions: Array<() => void> = [];
    for (const worker of waitable) {
      if (worker.hasPinnedSurface) continue;
      const notifyLive = () => {
        onUpdate?.({
          content: [{ type: "text", text: formatWorkerWaitStatus(worker) }],
          details: { worker: workerView(worker), waiting: true },
        });
      };
      worker.subscribers = worker.subscribers || new Set();
      worker.subscribers.add(notifyLive);
      subscriptions.push(() => worker.subscribers?.delete(notifyLive));
    }

    // Losing waits are cancelled through their own signal: cancelling a wait
    // only stops waiting, so the other workers keep running untouched.
    const race = new AbortController();
    const forwardAbort = () => race.abort();
    if (signal?.aborted) race.abort();
    else signal?.addEventListener("abort", forwardAbort, { once: true });
    let first: { worker: Worker; snapshot: DispatchWaitOutcome<GenerationSnapshot> };
    try {
      first = await Promise.race(
        waitable.map((worker) =>
          waitWorkerGeneration(worker, worker.generation, timeoutMs, race.signal, { yieldOnDispatch: true })
            .then((snapshot) => ({ worker, snapshot })),
        ),
      );
    } finally {
      race.abort();
      signal?.removeEventListener("abort", forwardAbort);
      for (const unsubscribe of subscriptions) unsubscribe();
    }
    const { worker, snapshot } = first;
    const statusBlock = waitable.map((entry) => formatWorkerWaitStatus(entry)).join("\n\n");

    if (snapshot && typeof snapshot === "object" && "dispatchId" in snapshot) {
      for (const entry of waitable) {
        entry.lastWaitTimeoutAt = undefined;
        entry.lastWaitTimeoutSec = undefined;
        entry.lastWaitGeneration = undefined;
        notifyRecoveryConcern(entry);
      }
      return textResult(
        [formatDispatchWaitYield(snapshot.dispatchId, snapshot.dispatchRequest), "", statusBlock].join("\n"),
        false,
        { worker: workerView(worker), waiting: false, dispatchYield: true },
      );
    }
    if (snapshot === "interrupted") {
      for (const entry of waitable) notifyRecoveryConcern(entry);
      return textResult(
        [
          `wait on ${waitable.map((entry) => entry.id).join(", ")} interrupted; no worker was aborted.`,
          "The workers continue in the background; use task_wait to reconnect, or task_abort to stop one explicitly.",
          "",
          statusBlock,
        ].join("\n"),
        false,
        { worker: workerView(worker), waiting: false },
      );
    }
    if (snapshot === "timeout") {
      const now = Date.now();
      for (const entry of waitable) {
        entry.lastWaitTimeoutAt = now;
        entry.lastWaitTimeoutSec = timeoutSec;
        entry.lastWaitGeneration = entry.generation;
        notifyRecoveryConcern(entry);
      }
      const { checkpoint, note } = waitCheckpoint(ctx);
      return {
        ...textResult(
          [
            `${waitable.map((entry) => entry.id).join(", ")} wait timed out after ${timeoutSec}s; none settled.`,
            "No worker was killed. Timeout is not a poll cue and does not abort a worker.",
            "Do independent lead work before re-waiting. Same-generation re-wait is blocked for 60s unless timeoutSec is longer than this wait.",
            note,
            "",
            statusBlock,
          ]
            .filter(Boolean)
            .join("\n"),
          false,
          { worker: workerView(worker), waiting: false, contextCheckpoint: checkpoint },
        ),
        ...(checkpoint ? { terminate: true } : {}),
      };
    }
    return deliverSettled(worker, worker.id, snapshot, peersOf(worker));
  };

  pi.registerTool({
    name: "task_wait",
    label: "Task Wait",
    description:
      `Wait until the worker's current generation settles (agent_settled). Pass ids to wait on several workers at once: the call returns as soon as one settles, with that worker's result and one status line for the others; call again with the remaining ids to collect the next (results already returned are skipped). Default timeout is ${WAIT_DEFAULT_TIMEOUT_SEC}s, 900s for machinist/artisan, and 1200s for oracle/stevedore/inspector. On timeout, returns a compact heartbeat without killing the worker; an intact worker-authored compact handoff is returned on settlement, with a path to the complete report. Read that file with read (offset/limit) for supporting detail. Missing or oversized handoffs fall back to full-file retrieval without substituting an excerpt. Reports remain retrievable after task_close. Same-generation re-wait is blocked for 60s after a timeout unless timeoutSec is longer than the last wait. Cancelling this tool call only stops waiting. When a wait times out at Pi's configured compaction reserve boundary, task_wait requests that the current tool-only turn end so Pi can auto-compact. Use task_abort to stop the worker explicitly.`,
    promptSnippet:
      "Wait for an async RPC worker generation to settle; agent-aware default; timeout is a heartbeat, not a poll cue.",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "Worker id from task_start. Required unless ids is given." })),
      ids: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Several worker ids from task_start. Returns the first to settle; call again with the remaining ids.",
        }),
      ),
      timeoutSec: Type.Optional(
        Type.Number({
          description:
            "Max seconds to wait (default 600s, or the agent wait default). On timeout, returns a compact heartbeat without killing. During the 60s post-timeout cooldown, same-generation re-wait requires a longer timeoutSec.",
        }),
      ),
      generation: Type.Optional(
        Type.Number({
          description:
            "Specific generation to wait for (default: current generation at call time).",
        }),
      ),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      syncFleetWidget(ctx);
      const requested = [
        ...new Set(
          [params.id, ...(params.ids ?? [])]
            .map((value) => value?.trim())
            .filter((value): value is string => Boolean(value)),
        ),
      ];
      if (!requested.length) return textResult("id or ids is required.", true);
      if (behaviorMode === "fusion") {
        const reason = fusionLifecycle.gateLead("task_wait", requested);
        if (reason) return textResult(reason, true);
      }
      if (requested.length > 1) return waitAnyWorker(requested, params, signal, onUpdate, ctx);
      const id = requested[0];
      const worker = workerByHandle(id);
      if (!worker) {
        return textResult(`Unknown worker "${id}".`, true);
      }
      const targetGen = params.generation ?? worker.generation;
      if (targetGen !== worker.generation) {
        return textResult(
          `${id} is currently generation ${worker.generation}; generation ${targetGen} is not retained. Wait on the current generation or omit generation.`,
          true,
          { worker: workerView(worker), waiting: false },
        );
      }
      const alreadySettled =
        (worker.lifecycle === "settled" || worker.lifecycle === "failed" || worker.closed || worker.lifecycle === "closed") &&
        worker.generation === targetGen;
      if (alreadySettled) return deliverAlreadySettled(worker, id, targetGen);
      const rewait = evaluateRewait({
        generation: targetGen,
        lastWaitTimeoutAt: worker.lastWaitTimeoutAt,
        lastWaitTimeoutSec: worker.lastWaitTimeoutSec,
        lastWaitGeneration: worker.lastWaitGeneration,
        explicitTimeoutSec: params.timeoutSec,
      });
      if (!rewait.allow) {
        return textResult(
          [
            formatRewaitRejected({
              id,
              remainingSec: rewait.remainingSec,
              lastTimeoutSec: rewait.lastTimeoutSec,
            }),
            "",
            formatWorkerWaitStatus(worker),
          ].join("\n"),
          true,
          { worker: workerView(worker), waiting: false },
        );
      }
      const timeoutSec = resolveWaitTimeoutSec({
        explicitTimeoutSec: params.timeoutSec,
        agent: worker.agent,
      });
      const timeoutMs = Math.max(0, timeoutSec) * 1000;

      const notifyLive = () => {
        if (worker.hasPinnedSurface) return;
        const text = formatWorkerWaitStatus(worker);
        onUpdate?.({
          content: [{ type: "text", text }],
          details: { worker: workerView(worker), waiting: true },
        });
      };
      if (!worker.hasPinnedSurface) {
        worker.subscribers = worker.subscribers || new Set();
        worker.subscribers.add(notifyLive);
        notifyLive();
      }

      const snapshot = await waitWorkerGeneration(
        worker,
        targetGen,
        timeoutMs,
        signal,
        { yieldOnDispatch: true },
      );

      worker.subscribers?.delete(notifyLive);

      if (
        snapshot &&
        typeof snapshot === "object" &&
        "dispatchId" in snapshot
      ) {
        worker.lastWaitTimeoutAt = undefined;
        worker.lastWaitTimeoutSec = undefined;
        worker.lastWaitGeneration = undefined;
        notifyRecoveryConcern(worker);
        return textResult(
          [
            formatDispatchWaitYield(
              snapshot.dispatchId,
              snapshot.dispatchRequest,
            ),
            "",
            formatWorkerWaitStatus(worker),
          ].join("\n"),
          false,
          { worker: workerView(worker), waiting: false, dispatchYield: true },
        );
      }

      if (snapshot === "interrupted") {
        notifyRecoveryConcern(worker);
        // A cancelled parent turn must not become an implicit task_abort. The
        // worker is independent and may still be doing useful work; callers
        // that intend to stop it have the explicit task_abort control.
        return textResult(
          [
            `${id} wait interrupted; worker was NOT aborted.`,
            "The worker continues in the background; use task_wait to reconnect, or task_abort to stop it explicitly.",
            "",
            formatWorkerWaitStatus(worker),
          ].join("\n"),
          false,
          { worker: workerView(worker), waiting: false },
        );
      }

      if (snapshot === "timeout") {
        worker.lastWaitTimeoutAt = Date.now();
        worker.lastWaitTimeoutSec = timeoutSec;
        worker.lastWaitGeneration = targetGen;
        notifyRecoveryConcern(worker);
        const { checkpoint, note: checkpointNote } = waitCheckpoint(ctx);
        return {
          ...textResult(
            [
              `${id} wait timed out after ${timeoutSec}s (generation ${targetGen} still ${worker.lifecycle}).`,
              "Worker was NOT killed. Timeout is not a poll cue and does not abort the worker.",
              "Do independent lead work, start another independent slice, or wait a different live worker before re-waiting this generation.",
              "Same-generation re-wait is blocked for 60s unless timeoutSec is longer than this wait.",
              checkpointNote,
              "",
              formatWorkerWaitStatus(worker),
            ]
              .filter(Boolean)
              .join("\n"),
            false,
            {
              worker: workerView(worker),
              waiting: false,
              contextCheckpoint: checkpoint,
            },
          ),
          ...(checkpoint ? { terminate: true } : {}),
        };
      }

      return deliverSettled(worker, id, snapshot);
    },
    ...withTaskPresentation({
      renderShell: "self" as const,
      renderCall(
        args: any,
        theme: any,
        context: ToolRenderContext<AsyncRenderState, any>,
      ) {
        context.state.startedAt ??= Date.now();
        const worker = args.id ? workerByHandle(String(args.id)) : undefined;
        // The worker already owns a canonical pinned card from task_start; a
        // second card here would duplicate title/activity, so stay silent.
        if (worker?.hasPinnedSurface) return new WidthText(() => []);
        const view = worker
          ? workerView(worker)
          : {
              id: String(args.id ?? (Array.isArray(args.ids) ? args.ids.join(", ") : "worker")),
              agent: "agent",
              mission: "Waiting for async worker",
              lifecycle: "starting" as const,
              phase: "none" as const,
              generation: Number(args.generation ?? 1),
              turns: 0,
              maxTurns: DEFAULT_MAX_TURNS,
              createdAt: context.state.startedAt,
              pendingSteer: 0,
              pendingFollowUp: 0,
              activities: [],
              waitingUi: [],
              latestText: "",
              countsTowardCap: true,
            };
        const call = renderWorkerCard(view, theme, context.expanded, true);
        return new WidthText((width) =>
          context.state.hasResult ? [] : call.render(width),
        );
      },
      renderResult(
        result: any,
        options: { expanded: boolean; isPartial: boolean },
        theme: any,
        context: ToolRenderContext<AsyncRenderState, any>,
      ) {
        context.state.hasResult = true;
        const view = viewFromDetails(result.details);
        const waitId =
          view?.id ??
          (context.args?.id != null ? String(context.args.id) : undefined);
        const pinned = view
          ? workerByInstance(view.instanceId)
          : waitId
            ? workerByHandle(waitId)
            : undefined;
        const resultText = textContent(result);
        const isError = Boolean((result as { isError?: boolean }).isError);
        const isTimeout = /wait timed out/i.test(resultText);
        if (pinned?.hasPinnedSurface && !isError && !isTimeout) {
          // Normal progress and settlement live on the canonical pinned card.
          return new WidthText(() => []);
        }
        if (pinned?.hasPinnedSurface) {
          // Timeout/validation failures are control outcomes the worker card
          // cannot express. Render them as receipts rather than detached alert
          // text so a routine wait timeout does not look like a warning.
          if (isTimeout && !isError) {
            const timeout =
              finiteNumber(context.args?.timeoutSec) ??
              resolveWaitTimeoutSec({ agent: view?.agent ?? pinned?.agent });
            return new WidthText((width) => [
              receiptHeader(theme, width, {
                tool: "task_wait",
                id: waitId,
                subject: `wait ended after ${timeout}s`,
                meta: metaText([
                  safeLine(view?.lifecycle, 20) || undefined,
                  view ? `gen ${view.generation}` : undefined,
                  "worker continues",
                ]),
                kind: "waiting",
                label: (result.details as { contextCheckpoint?: boolean })
                  ?.contextCheckpoint
                  ? "context checkpoint"
                  : "still running",
                rootGlyph: TREE.receipt,
              }),
            ]);
          }
          return new WidthText((width) =>
            controlLines(
              theme,
              width,
              "task_wait",
              {
                id: waitId,
                operation: "failed",
                kind: "failed",
                message: cleanOneLine(resultText, 240),
              },
              options.expanded,
            ),
          );
        }
        if (!view) return new WidthText(() => [resultText || "(no output)"]);
        const waiting = Boolean((result.details as { waiting?: boolean })?.waiting);
        return renderWorkerCard(view, theme, options.expanded, waiting);
      },
      }),
  });

  const executeTaskAbort = async (params: { id?: string }, ctx?: ExtensionContext) => {
      syncFleetWidget(ctx);
      const id = params.id?.trim();
      const abortDetails = (
        outcome: string,
        note: string,
        extra?: Record<string, unknown>,
      ) => ({
        abort: { id: id ?? "", outcome, note, ...extra },
      });
      if (!id)
        return textResult("id is required.", true, abortDetails("rejected", "id is required"));
      const worker = workerByHandle(id);
      if (!worker) {
        return textResult(
          `Unknown worker "${id}".`,
          true,
          abortDetails("rejected", "unknown worker"),
        );
      }
      if (worker.closed || worker.lifecycle === "closed") {
        return textResult(
          `${id} is already closed.`,
          true,
          abortDetails("rejected", "worker already closed"),
        );
      }
      if (
        worker.lifecycle === "settled" ||
        worker.lifecycle === "failed"
      ) {
        return textResult(
          `${id} is already ${worker.lifecycle}; nothing to abort.\n\n${formatWorkerStatus(worker)}`,
          false,
          {
            worker: workerView(worker),
            waiting: false,
            ...abortDetails("noop", `already ${worker.lifecycle}; nothing to abort`),
          },
        );
      }

      const outcome = await abortWorkerAndEscalate(worker);

      if (outcome.escalated) {
        return textResult(
          [
            outcome.exited
              ? `${id} abort escalated to process-tree kill; exit confirmed.`
              : `${id} abort escalated to process-tree kill; exit is not yet confirmed and capacity remains reserved.`,
            `cooperative=${outcome.cooperative} settled=${outcome.settled}`,
            "Worker metadata is retained; use task_status to inspect and task_close to reap.",
            "",
            formatWorkerStatus(worker),
          ].join("\n"),
          !outcome.exited,
          {
            worker: workerView(worker),
            waiting: false,
            ...abortDetails(
              outcome.exited ? "escalated" : "unconfirmed",
              outcome.exited
                ? "process tree killed; exit confirmed"
                : "process tree kill requested; exit not confirmed, slot still held",
              { cooperative: outcome.cooperative, escalated: true, exited: outcome.exited },
            ),
          },
        );
      }

      return textResult(
        [
          `${id} abort completed cooperatively (or settled during grace).`,
          `lifecycle: ${worker.lifecycle}`,
          "Worker/session preserved. You may task_send mode=prompt for a new generation, or task_close to reap.",
          "",
          formatWorkerStatus(worker),
        ].join("\n"),
        false,
        {
          worker: workerView(worker),
          waiting: false,
          ...abortDetails(
            "settled",
            "stopped cooperatively; worker/session preserved for task_send or task_close",
            { cooperative: outcome.cooperative, escalated: false, exited: outcome.exited },
          ),
        },
      );
  };

  pi.registerTool({
    name: "task_abort",
    label: "Task Abort",
    description:
      "Cooperatively abort the worker's current inference/tool run via RPC abort. Waits a short grace period (~5s) for agent_settled; if unresponsive, escalates to Windows taskkill /F /T (or POSIX kill). Preserves the worker/session when cooperative abort succeeds so you can send a new prompt later.",
    promptSnippet:
      "Cooperatively abort current async worker run; force-kill only if unresponsive.",
    parameters: Type.Object({
      id: Type.String({ description: "Worker id from task_start." }),
    }),
    executionMode: "parallel",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return executeTaskAbort(params, ctx);
    },
    ...controlRenderers("task_abort", (result, theme, width, expanded) => {
      const abort = detailRecord(detailRecord(result?.details)?.abort);
      if (!abort) {
        return controlFallbackLines(
          theme,
          width,
          "task_abort",
          textContent(result),
          Boolean(result?.isError),
        );
      }
      const view = viewFromDetails(result?.details);
      const outcome = safeLine(abort.outcome, 20) || "unknown";
      return controlLines(
        theme,
        width,
        "task_abort",
        {
          id: safeLine(abort.id, 40) || undefined,
          operation: abort.escalated === true ? "force kill" : "cooperative abort",
          meta: metaText([
            view ? `${view.agent}` : undefined,
            view ? statusLabel(lifecycleKind(view.lifecycle)) : undefined,
            view && !view.countsTowardCap ? "slot released" : undefined,
          ]),
          kind: outcomeKind(outcome),
          label: outcome,
          message: safeLine(abort.note, 200) || undefined,
          notes:
            expanded && view?.killReason
              ? [cleanOneLine(view.killReason, 200)]
              : [],
        },
        expanded,
      );
    }),
  });

  const executeTaskClose = async (params: { id?: string }, ctx?: ExtensionContext) => {
      syncFleetWidget(ctx);
      const id = params.id?.trim();
      if (!id) return textResult("id is required.", true);
      const worker = workerByHandle(id);
      if (!worker) {
        return textResult(`Unknown worker "${id}".`, true);
      }
      const message = closeWorker(worker, "task_close", "async");
      await new Promise((r) => setTimeout(r, 100));
      return textResult(
        [
          message,
          `live_workers: ${liveCount()}/${MAX_LIVE_WORKERS}`,
          "",
          formatWorkerStatus(worker),
        ].join("\n"),
        false,
        {
          worker: workerView(worker),
          close: {
            message,
            liveWorkers: liveCount(),
            maxWorkers: MAX_LIVE_WORKERS,
            exitCode: worker.exitCode,
            sessionId: worker.sessionId,
            sessionFile: worker.sessionFile,
            errors: worker.errors.slice(-5),
          },
        },
      );
  };

  pi.registerTool({
    name: "task_close",
    label: "Task Close",
    description:
      "Close and reap a persistent async RPC worker and its process tree. Frees the concurrency slot. Bounded settled metadata may be retained briefly for status.",
    promptSnippet: "Close/reap an async RPC worker and free its capacity slot.",
    parameters: Type.Object({
      id: Type.String({ description: "Worker id from task_start." }),
    }),
    executionMode: "parallel",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return executeTaskClose(params, ctx);
    },
    ...withTaskPresentation({
      renderShell: "self" as const,
      renderCall(
        args: any,
        theme: any,
        context: ToolRenderContext<AsyncRenderState, any>,
      ) {
        const id = cleanOneLine(args.id ?? "worker", 40);
        const worker = args.id ? workerByHandle(String(args.id)) : undefined;
        if (worker?.hasPinnedSurface) return new WidthText(() => []);
        return new WidthText((width) =>
          context.state.hasResult
            ? []
            : [
                fitLine(
                  `${theme.fg("dim", TREE.receipt)} ${theme.fg("text", id)}`,
                  theme.fg("warning", "closing"),
                  width,
                ),
              ],
        );
      },
      renderResult(
        result: any,
        options: { expanded: boolean; isPartial: boolean },
        theme: any,
        context: ToolRenderContext<AsyncRenderState, any>,
      ) {
        // Replace the transient "closing" call row in the same tool surface;
        // do not leave it above the final compact close receipt.
        context.state.hasResult = true;
        const details = result.details as
          | {
              worker?: WorkerView;
              close?: {
                message?: string;
                liveWorkers?: number;
                maxWorkers?: number;
                exitCode?: number | null;
                sessionId?: string;
                sessionFile?: string;
                errors?: string[];
              };
            }
          | undefined;
        const view = details?.worker;
        const close = details?.close;
        if (!view || !close) {
          let entered = false;
          let exited = false;
          return new WidthText((width) => {
            if (!entered) {
              entered = true;
              writeLastPhase("task_close:receipt-render:enter fallback");
            }
            const lines = controlFallbackLines(
              theme,
              width,
              "task_close",
              textContent(result),
              Boolean((result as { isError?: boolean }).isError),
            );
            if (!exited) {
              exited = true;
              writeLastPhase("task_close:receipt-render:exit fallback");
            }
            return lines;
          }, "[task_close result unavailable]");
        }
        // A pinned worker reports completion inside its canonical card. Keep the
        // task_close tool surface silent; legacy/unpinned workers retain this
        // standalone receipt as a fallback.
        const live = workerByInstance(view.instanceId);
        if (live?.hasPinnedSurface) return new WidthText(() => []);
        let entered = false;
        let exited = false;
        return new WidthText((width) => {
          if (!entered) {
            entered = true;
            writeLastPhase(`task_close:receipt-render:enter id=${view.id} standalone`);
          }
          const released = !view.countsTowardCap;
          const left = released
            ? `${theme.fg("success", TREE.statusActive)} ${theme.fg("muted", view.id)} ${theme.fg("muted", view.agent)}`
            : `${theme.fg("warning", TREE.statusActive)} ${theme.fg("muted", view.id)} ${theme.fg("muted", view.agent)}`;
          const right = released
            ? `${theme.fg("success", "task complete")} ${theme.fg("dim", `· slot released · ${close.liveWorkers}/${close.maxWorkers} workers`)}`
            : theme.fg("warning", "closing · slot retained");
          const lines = [fitLine(left, right, width)];
          if (!options.expanded) {
            if (!exited) {
              exited = true;
              writeLastPhase(`task_close:receipt-render:exit id=${view.id} standalone`);
            }
            return lines;
          }

          const diagnostics = [
            `lifecycle: ${view.lifecycle}`,
            `exit_code: ${close.exitCode ?? "pending"}`,
            view.killReason ? `reason: ${view.killReason}` : undefined,
            close.sessionId ? `session_id: ${close.sessionId}` : undefined,
            close.sessionFile
              ? `session_file: ${cleanOneLine(close.sessionFile, 240)}`
              : undefined,
            ...(close.errors ?? []).map((error) => `error: ${error}`),
          ].filter((line): line is string => !!line);
          for (let index = 0; index < diagnostics.length; index++) {
            const rail = index === diagnostics.length - 1 ? TREE.last : TREE.branch;
            lines.push(
              safeTruncateToWidth(
                `${theme.fg("dim", rail)} ${theme.fg("dim", diagnostics[index])}`,
                width,
              ),
            );
          }
          const capped = options.expanded ? capRenderedCardLines(lines) : lines;
          if (options.expanded) noteExpandedCardRender("task_close", capped);
          if (!exited) {
            exited = true;
            writeLastPhase(`task_close:receipt-render:exit id=${view.id} standalone`);
          }
          return capped;
        });
      },
      }),
  });

  pi.registerTool({
    name: "task_reply",
    label: "Task Reply",
    description: `Answer a child worker's extension_ui_request dialog (select/confirm/input/editor) by request id. Use task_status to see waiting_ui_requests. Fire-and-forget UI methods (notify/setStatus/...) do not need a reply.

This is the supported checkpoint/interaction seam: Pi RPC exposes extension_ui_request events that block the child until extension_ui_response is sent.`,
    promptSnippet:
      "Reply to a waiting extension_ui_request on an async RPC worker.",
    parameters: Type.Object({
      id: Type.String({ description: "Worker id from task_start." }),
      request_id: Type.String({
        description: "extension_ui_request id from task_status.",
      }),
      value: Type.Optional(
        Type.String({
          description: "Value for select/input/editor responses.",
        }),
      ),
      confirmed: Type.Optional(
        Type.Boolean({ description: "Value for confirm responses." }),
      ),
      cancelled: Type.Optional(
        Type.Boolean({
          description: "If true, cancel the dialog (child receives undefined/false).",
        }),
      ),
    }),
    executionMode: "parallel",
    async execute(_toolCallId, params) {
      const id = params.id?.trim();
      const requestId = params.request_id?.trim();
      const replyDetails = (
        outcome: string,
        note: string,
        method?: string,
      ) => ({
        reply: {
          id: id ?? "",
          requestId: requestId ?? "",
          method,
          outcome,
          note,
        },
      });
      if (!id)
        return textResult("id is required.", true, replyDetails("rejected", "id is required"));
      if (!requestId)
        return textResult(
          "request_id is required.",
          true,
          replyDetails("rejected", "request_id is required"),
        );
      const worker = workerByHandle(id);
      if (!worker) {
        return textResult(
          `Unknown worker "${id}".`,
          true,
          replyDetails("rejected", "unknown worker"),
        );
      }
      if (worker.closed || !worker.client || worker.client.isClosed) {
        return textResult(
          deadWorkerConnectionMessage(worker),
          true,
          replyDetails("rejected", "no live RPC connection"),
        );
      }
      const pending = worker.pendingUi.get(requestId);
      if (!pending) {
        return textResult(
          `No waiting UI request "${requestId}" on ${id}. Use task_status to list waiting_ui_requests.`,
          true,
          replyDetails("rejected", "no such waiting UI request"),
        );
      }

      const response: Record<string, unknown> = {
        type: "extension_ui_response",
        id: requestId,
      };
      if (params.cancelled) {
        response.cancelled = true;
      } else if (pending.method === "confirm") {
        response.confirmed = params.confirmed === true;
      } else {
        if (params.value == null) {
          return textResult(
            `value is required for method ${pending.method} (or set cancelled=true).`,
            true,
            replyDetails(
              "rejected",
              `value is required for ${pending.method}`,
              pending.method,
            ),
          );
        }
        response.value = params.value;
      }

      const ok = worker.client.write(response);
      if (!ok) {
        return textResult(
          `${id} failed to write extension_ui_response.`,
          true,
          replyDetails("failed", "could not write the response", pending.method),
        );
      }
      worker.pendingUi.delete(requestId);
      // The fin holds station while a worker waits on a reply; releasing it
      // here means it resumes immediately rather than at the next RPC event.
      notifySubscribers(worker);
      const answer = params.cancelled
        ? "cancelled"
        : pending.method === "confirm"
          ? `confirmed=${params.confirmed === true}`
          : cleanOneLine(params.value, 120);
      return textResult(
        `${id} replied to UI request ${requestId} (method=${pending.method}).`,
        false,
        replyDetails(
          params.cancelled ? "cancelled" : "delivered",
          answer,
          pending.method,
        ),
      );
    },
    ...controlRenderers("task_reply", (result, theme, width, expanded) => {
      const reply = detailRecord(detailRecord(result?.details)?.reply);
      if (!reply) {
        return controlFallbackLines(
          theme,
          width,
          "task_reply",
          textContent(result),
          Boolean(result?.isError),
        );
      }
      const outcome = safeLine(reply.outcome, 20) || "unknown";
      return controlLines(
        theme,
        width,
        "task_reply",
        {
          id: safeLine(reply.id, 40) || undefined,
          operation: safeLine(reply.method, 20) || "reply",
          meta: metaText([safeLine(reply.requestId, 40) || undefined]),
          kind: outcomeKind(outcome),
          label: outcome,
          message: safeLine(reply.note, 200) || undefined,
        },
        expanded,
      );
    }),
  });

  // ------------------------------------------------- fleet control channel

  //
  // Peek/command management without the lead model: the kit calls this object
  // over the process-global control key (no cross-extension import). Every
  // method routes through the same shared functions the tools above use, so
  // lifecycle checks, Fusion correction limits, queueing semantics, slot
  // accounting, and fleet republish apply unchanged.
  const toControlResult = (result: {
    content?: unknown;
    isError?: boolean;
  }): FleetControlResult => ({
    ok: !result.isError,
    message: boundControlMessage(textContent(result)) || "no result text",
  });
  const fleetControl: FleetControl = {
    send: async (id, mode, text) =>
      toControlResult(await executeTaskSend({ id, mode, message: text })),
    abort: async (id) => toControlResult(await executeTaskAbort({ id })),
    close: async (id) => toControlResult(await executeTaskClose({ id })),
  };
  installFleetControl(fleetControl);

  const extensionRunner: TaskExtensionRunner = {
    async spawn(req: TaskExtensionSpawnRequest) {
      let baseDef = agents.get(req.agent);
      if (!baseDef) {
        const refreshed = discoverAgents(req.cwd);
        for (const [k, v] of refreshed) agents.set(k, v);
        baseDef = agents.get(req.agent);
      }
      if (!baseDef) {
        return { ok: false, error: `Unknown subagent "${req.agent}".` };
      }
      const effectiveDef: AgentDef = {
        ...baseDef,
        ...(req.toolsOverride !== undefined ? { tools: req.toolsOverride } : {}),
        ...(req.inheritSkillsOverride !== undefined
          ? { inheritSkills: req.inheritSkillsOverride }
          : {}),
        ...(req.maxTurnsOverride !== undefined
          ? { maxTurns: req.maxTurnsOverride }
          : {}),
        ...(req.timeoutSecOverride !== undefined
          ? { timeoutSec: req.timeoutSecOverride }
          : {}),
      };
      const startedAt = Date.now();
      const spawned = await spawnWorker(effectiveDef, {
        prompt: req.prompt,
        cwd: req.cwd,
        missionOverride: req.mission,
        forkSessionFile: req.forkSessionFile,
        modelOverride: req.modelOverride,
        thinkingOverride: req.thinkingOverride,
        extraExcludedTools: req.extraExcludedTools,
        extraCliArgs: req.extraCliArgs,
        systemPromptOverride: req.systemPromptOverride,
        appendSystemPrompt: req.appendSystemPrompt,
        omitHandoffInstruction: req.omitHandoffInstruction,
        envOverrides: req.envOverrides,
        suppressSettledNotice: true,
        countsTowardCapOverride: false,
        lastPhaseTag: `ext_spawn:${req.agent}`,
        fusion: false,
        ctx: req.ctx as ExtensionContext | undefined,
      });
      if (spawned.error || !spawned.worker) {
        return { ok: false, error: spawned.error ?? "Failed to spawn worker" };
      }
      const worker = spawned.worker;

      const toSnapshot = (w: Worker): TaskExtensionWorkerSnapshot => {
        const running = w.ledger.running();
        const latestTool = running.length
          ? running.reduce((latest, activity) =>
              activity.startedAt >= latest.startedAt ? activity : latest,
            )
          : undefined;
        return {
          id: w.id,
          agent: w.agent,
          model: w.model ?? "default model",
          lifecycle: w.lifecycle,
          phase: w.phase,
          tool: latestTool?.tool,
          toolSummary: latestTool?.summary,
          turns: w.turns,
          sessionFile: w.sessionFile,
        };
      };

      let cancelledByCaller = false;
      let finalized = false;
      let resolveOutcome!: (outcome: TaskExtensionOutcome) => void;
      const promise = new Promise<TaskExtensionOutcome>((resolve) => {
        resolveOutcome = resolve;
      });

      const finalize = () => {
        if (finalized) return;
        finalized = true;
        worker.subscribers?.delete(onWorkerNotify);
        const elapsedMs = Date.now() - startedAt;
        const isCancelled =
          cancelledByCaller ||
          worker.closed ||
          (typeof worker.killReason === "string" &&
            (worker.killReason.includes("abort") ||
              worker.killReason === "task_close" ||
              worker.killReason === "cancelled"));
        if (isCancelled) {
          if (!worker.closed) {
            closeWorker(worker, "cancelled");
          }
          resolveOutcome({
            status: "cancelled",
            id: worker.id,
            elapsedMs,
          });
          return;
        }

        // Reap ONLY the child process & sidecar without setting worker.closed = true,
        // so the settled/failed run stays visible in the /agents dock history.
        clearHard(worker);
        clearIdle(worker);
        clearAbortTimer(worker);
        runtime.transitionLifecycle(worker, "RELEASE");
        try {
          worker.client?.closeStdin();
        } catch {
          // ignore
        }
        worker.client?.dispose();
        const pid = worker.pid ?? worker.client?.pid;
        if (pid != null) {
          try {
            killProcessTree(pid);
          } catch {
            // ignore
          }
        }
        worker.client = undefined;
        worker.pid = undefined;
        try {
          deleteWorkerSidecar(worker.sessionDir);
        } catch {
          // ignore
        }
        syncFleetWidget();

        const captured = capturedReports.get(worker);
        const rawText =
          captured?.generation === worker.generation
            ? captured.rawText
            : worker.latestAssistantText;
        if (worker.lifecycle === "settled") {
          resolveOutcome({
            status: "settled",
            id: worker.id,
            agent: worker.agent,
            model: worker.model ?? "default model",
            turns: worker.turns,
            elapsedMs,
            rawText,
            sessionFile: worker.sessionFile,
          });
          return;
        }
        resolveOutcome({
          status: "failed",
          id: worker.id,
          agent: worker.agent,
          model: worker.model ?? "default model",
          turns: worker.turns,
          elapsedMs,
          error:
            worker.killReason ??
            worker.modelError ??
            worker.errors.at(-1) ??
            "worker failed",
          rawText: rawText || undefined,
          sessionFile: worker.sessionFile,
        });
      };

      const onWorkerNotify = () => {
        if (finalized) return;
        try {
          req.onUpdate?.(toSnapshot(worker));
        } catch {
          // Listener errors must not break worker settlement.
        }
        if (
          worker.closed ||
          worker.lifecycle === "settled" ||
          worker.lifecycle === "failed"
        ) {
          finalize();
        }
      };

      worker.subscribers ??= new Set();
      worker.subscribers.add(onWorkerNotify);
      if (
        worker.closed ||
        worker.lifecycle === "settled" ||
        worker.lifecycle === "failed"
      ) {
        finalize();
      }

      const handle: TaskExtensionRunHandle = {
        id: worker.id,
        agent: worker.agent,
        model: worker.model ?? "default model",
        startedAt,
        snapshot: () => toSnapshot(worker),
        cancel: async () => {
          cancelledByCaller = true;
          if (!worker.closed) {
            closeWorker(worker, "cancelled");
          }
          finalize();
        },
        promise,
      };
      return { ok: true, handle };
    },
  };
  if (process.env.PI_SUBAGENT !== "1") {
    installTaskExtensionRunner(extensionRunner);
  }

  // ---------------------------------------------------- settlement notice

  // Without this the settlement message renders as a raw `[async-task-settled]`
  // prose block that reads like a user turn. The renderer keeps worker id,
  // status, agent, generation/turns and the follow-up commands, but presents
  // them as a bounded background receipt.
  pi.registerMessageRenderer<{ workers?: unknown }>(
    "async-task-settled",
    (message, options, theme) => {
      if (!taskPresentationEnabled()) return undefined;
      const raw = Array.isArray(message.details?.workers)
        ? message.details.workers
        : [];
      const rows: NoticeRow[] = [];
      for (const entry of raw.slice(0, 24)) {
        const record = detailRecord(entry);
        if (!record) continue;
        const id = safeLine(record.id, 40);
        if (!id) continue;
        const generation = finiteNumber(record.generation);
        const turns = finiteNumber(record.turns);
        rows.push({
          kind: lifecycleKind(record.lifecycle),
          id,
          subject: safeLine(record.agent, 40) || undefined,
          detail: metaText([
            generation !== undefined ? `gen ${generation}` : undefined,
            turns !== undefined ? `${turns} turns` : undefined,
            safeLine(record.killReason, 80) || undefined,
          ]),
          preview: safeLine(record.result, NOTICE_RESULT_CAP) || undefined,
        });
      }
      // No structured workers means a malformed payload; fall through to Pi's
      // default rendering rather than showing an empty receipt.
      if (!rows.length) return undefined;
      return noticeComponent(theme, {
        channel: "async task",
        rows,
        hint: SETTLED_HINT,
        expanded: options.expanded,
        pad: options.outputPad,
      });
    },
  );

  pi.registerCommand("task", {
    description:
      "Ask the parent to launch a worker for additional work as soon as it can safely do so",
    handler: async (args, ctx) => {
      const request = args.trim();
      if (!request) {
        ctx.ui.notify(DISPATCH_USAGE, "warning");
        return;
      }
      if (ctx.model?.provider === "agy-acp") {
        ctx.ui.notify("Send the worker request as a normal Antigravity chat message so the ACP session can request Pi delegation.", "info");
        return;
      }
      dispatchSeq += 1;
      const id = nextDispatchId(Date.now(), dispatchSeq);
      try {
        pi.appendEntry(DISPATCH_ENTRY_TYPE, {
          id,
          request,
          createdAt: Date.now(),
        });
      } catch (error) {
        ctx.ui.notify(
          `Could not record /task: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
        return;
      }
      const prompt = formatDispatchPrompt(id, request);
      // Extension sendMessage is void and swallows async errors; this is a
      // steering request, not confirmed delivery. Hidden custom message uses
      // agent.steer when busy (deliverAs steer + triggerTurn).
      pi.sendMessage(
        {
          customType: DISPATCH_ENTRY_TYPE,
          content: prompt,
          display: false,
          details: { id },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
      wakeActiveTaskWaits(id, request);
      ctx.ui.notify(formatDispatchAck(id), "info");
    },
  });

  // ------------------------------------------------------------ lifecycle

  pi.events.on("pi:modes:query-busy", (payload: unknown) => {
    const event = payload as { busy: boolean };
    event.busy ||= workers.entries().some(({ item }) => !item.closed && (item.lifecycle !== "settled" && item.lifecycle !== "failed" && item.lifecycle !== "closed"));
  });
  pi.events.on("pi:modes:changed", (payload: unknown) => {
    const event = payload as { mode?: string; fusion?: FusionPair };
    behaviorMode = event.mode ?? "pi";
    fusionLifecycle.trackPair(behaviorMode === "fusion" ? event.fusion : undefined);
    applyTaskStartAdvertisement();
    if (!allowsPersistentSidekick()) {
      fusionLifecycle.parkForModeLeave();
    }
  });
  // Handshake contract mirrored in the lifecycle owner (see
  // runtime/fusion-lifecycle.ts attachConfigure): acknowledged is set
  // synchronously because the bus swallows listener exceptions, and
  // rollback restores the prior pair plus live worker identity.
  pi.events.on("pi:fusion:configure", (payload: unknown) => {
    fusionLifecycle.attachConfigure(payload as FusionConfigureEvent);
  });
  // Synchronous `task` (amp-task.ts) forwards sidekick requests here so an
  // on-demand sub-agent starts on the first call. The bus swallows listener
  // exceptions, so the request carries the promise back to the caller.
  pi.events.on("pi:task:start-sidekick", (payload: unknown) => {
    const request = payload as {
      toolCallId: string;
      params: Parameters<typeof taskStartToolDef.execute>[1];
      signal?: AbortSignal;
      ctx: Parameters<typeof taskStartToolDef.execute>[4];
      promise?: ReturnType<typeof taskStartToolDef.execute>;
    };
    if (!allowsPersistentSidekick()) return;
    request.promise = taskStartToolDef.execute(request.toolCallId, request.params, request.signal, undefined, request.ctx);
  });

  pi.on("tool_call", event => {
    const sidekickReason = process.env.PI_FUSION_SIDEKICK === "1"
      ? fusionLifecycle.gateSidekick(event.toolName)
      : undefined;
    if (sidekickReason) return { block: true, reason: sidekickReason };
    if (event.toolName === "task_start" || event.toolName === "task_send") resetOrchestrateCounts();
    if (behaviorMode !== "fusion") return;
    const rawInput = event.input as { id?: string; ids?: string[] } | undefined;
    const requestedIds = [rawInput?.id, ...(Array.isArray(rawInput?.ids) ? rawInput.ids : [])]
      .map((value) => (typeof value === "string" ? value.trim() : ""))
      .filter(Boolean);
    const leadReason = fusionLifecycle.gateLead(
      event.toolName,
      requestedIds.length ? requestedIds : undefined,
    );
    if (leadReason) return { block: true, reason: leadReason };
  });
  pi.on("tool_result", event => {
    const sidekick = process.env.PI_FUSION_SIDEKICK === "1";
    const nudges: string[] = [];
    if (behaviorMode === "fusion" && !sidekick) {
      if (fusionCompactionPending) {
        fusionCompactionPending = false;
        nudges.push(fusionCompactionNudge());
      }
    }
    // Orchestrate backstop: the lead stays off
    // the tools while a writer is live, so local glue never nudges.
    if (behaviorMode === "apex-orchestrate" && !sidekick && process.env.PI_SUBAGENT !== "1") {
      const category = orchestrateCategory((event.toolName ?? "").toLowerCase(), event.input);
      const agent = category === "discovery" ? "scout" : category === "live-page" ? "inspector" : category === "gates" ? "stevedore" : undefined;
      const specialistLive = workers.entries().some(({ item }) => !item.closed && item.lifecycle !== "settled" && item.lifecycle !== "failed" && item.lifecycle !== "closed" && (agent ? item.agent === agent : item.agent === "machinist" || item.agent === "artisan"));
      if (category && !specialistLive) {
        const count = ++orchestrateCounts[category];
        if (count % ORCHESTRATE_THRESHOLDS[category] === 0) nudges.push(orchestrateInlineNudge(category, count));
      }
    }
    if (!nudges.length) return;
    const existing = Array.isArray(event.content) ? event.content : [];
    return {
      content: [...existing, ...nudges.map(text => ({ type: "text" as const, text }))],
    };
  });
  // Lead-session compaction is the free model-switch point: every retained
  // sidekick chain is stale afterwards. Flag it here; the tool_result
  // wrapper above delivers the one-shot re-evaluation nudge on the lead's
  // next tool result (any tool, including the next task_start/task_send).
  pi.on("session_compact", () => {
    fusionCompactionPending = true;
  });
  pi.on("agent_end", async event => {
    if (behaviorMode !== "fusion") return;
    const last = event.messages.at(-1) as { role?: string; stopReason?: string } | undefined;
    if (last?.role === "assistant" && (last.stopReason === "aborted" || last.stopReason === "error")) {
      await Promise.all(fusionLifecycle.live().map((worker) => abortWorkerAndEscalate(worker)));
    }
  });

  // Busy gate is start → settled only (same pattern as bg-process).
  // agent_start also bounds the orchestrate inline-edit window: one user turn.
  pi.on("agent_start", () => {
    agentBusy = true;
    resetOrchestrateCounts();
  });
  pi.on("agent_settled", () => {
    agentBusy = false;
    for (const { item: worker } of workers.entries()) notifyRecoveryConcern(worker);
    drainSettledNotifications();
    syncFleetWidget();
  });

  let removeFusionInputListener: (() => void) | undefined;
  let uiPromptDepth = 0;
  pi.on("ui_prompt_start", () => {
    uiPromptDepth += 1;
  });
  pi.on("ui_prompt_end", () => {
    uiPromptDepth = Math.max(0, uiPromptDepth - 1);
  });
  pi.on("session_start", (_event, ctx) => {
    installFleetControl(fleetControl);
    if (process.env.PI_SUBAGENT !== "1") {
      installTaskExtensionRunner(extensionRunner);
    }
    removeFusionInputListener?.();
    try {
      lastBranchSnapshot = ctx?.sessionManager?.getBranch?.() ?? [];
    } catch {
      lastBranchSnapshot = [];
    }
    fusionLifecycle.isolateSession(ctx?.sessionManager?.getSessionId?.());
    if (ctx?.hasUI) removeFusionInputListener = ctx.ui.onTerminalInput(data => {
      if (data === "\u001b" && persistentSidekickMode() && uiPromptDepth === 0) {
        // Overlay handleInput does not consume TUI listeners. Skip abort while
        // the opaque Agents workspace owns Esc as "back to lead".
        if (isAgentWorkspaceOpen()) return undefined;
        for (const worker of fusionLifecycle.live()) void abortWorkerAndEscalate(worker);
      }
      return undefined;
    });
    dispatchSeq = 0;
    dispatchWaitWakes.clear();
    lastAsyncTasksStatus = undefined;
    syncFleetWidget(ctx);
  });

  pi.on("session_shutdown", (_event, _ctx: ExtensionContext) => {
    removeFleetControl(fleetControl);
    removeTaskExtensionRunner(extensionRunner);
    removeFusionInputListener?.();
    uiPromptDepth = 0;
    shuttingDown = true;
    dispatchWaitWakes.clear();
    try {
      for (const { item: worker } of workers.entries()) {
        if (worker.closed) continue;
        try {
          closeWorker(worker, "session_shutdown", "sync");
        } catch {
          // best effort
        }
      }
    } finally {
      for (const worker of workers.values()) {
        worker.pinnedInvalidate = undefined;
      }
      workers.clear();
      syncAsyncTasksStatus();
      uiCtx = undefined;
      lastAsyncTasksStatus = undefined;
      lastFleetKey = "";
      publishFleetSnapshot([]);
    }
  });
}

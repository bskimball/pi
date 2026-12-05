import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import { Type } from "typebox";
import { evaluateJev } from "./internal/client.ts";
import type { JevAnswer, JevQuestion } from "./internal/client.ts";
import { buildJudgeQuestions, collectFindings, evidenceSufficientNoul, formatJudgeAdvisory, isJudgeableFile, truncateForJudging, UNTRUSTED_EVIDENCE_FRAMING } from "./internal/code-judge.ts";
import { loadFeatureConfig } from "./internal/feature-config.ts";
import { noteWait, pollAdvisory, readWaitObservation, readWaitResult, reportStatusAdvisory, resetLifecycleState } from "./internal/lifecycle.ts";
import { looksSecretish, buildMemoryTriageQuestions, collectMemoryTriageFindings, formatMemoryState, formatMemoryTriageAdvisory, parseMemoryEntry } from "./internal/memory-triage.ts";
import {
  buildOracleTriggerQuestions,
  collectOracleTriggerFindings,
  formatOracleTriggerAdvisory,
  OracleTriggerDeduper,
  shouldSkipOracleTrigger,
} from "./internal/oracle-trigger.ts";
import { buildRoutingQuestions, collectGuardFindings, formatRoutingAdvisory } from "./internal/routing-advisory.ts";
import { buildHydraQuestions, extractRecentAssistantContext, formatHydraAdvisory, isHydraActive, MIN_HYDRA_PROMPT_CHARS, parseHydraSignal } from "./internal/hydra-signal.ts";
import { buildTodoEvidenceQuestions, collectTodoEvidenceFindings, diffTodoTransitions, formatTodoEvidenceAdvisory, formatTodoState, nextTodoStatusMap, snapshotTodos } from "./internal/todo-evidence.ts";
import { BREADTH_ID, buildSkillBreadthQuestion, buildSkillQuestion, buildSkillRelevanceQuestions, formatSkillAdvisory, resolveSkillChoice, resolveSkillSuggestions, type SkillCandidate, type SuggestedSkill } from "./internal/skill-router.ts";
import { extractWorkflowIndex, MAX_CONTEXT_CHARS } from "./internal/workflow-index.ts";
export { extractWorkflowIndex };
import { JEV_SUGGESTION_TYPE, registerSuggestionReceipt, type JevHydraDetails, type JevSuggestionDetails } from "./internal/suggestion-receipt.ts";
import { logTelemetry, nextEphemeralId, normalizeToolPath, workspaceIdForCwd, type EvaluationStatus } from "./internal/telemetry.ts";

const MAX_CONTENT_CHARS = 30_000;
/** Caps classifier latency added to the task_wait result path (evaluateJev's own cap is 30s). */
const CLASSIFIER_DEADLINE_MS = 2_500;
/** Choice needs at least one real skill beside none_needed, and client.ts caps options at 32. */
const MAX_ROUTED_SKILLS = 31;
/** Below this, a prompt carries too little signal to classify; skips the call entirely. */
const MIN_PROMPT_CHARS = 24;
/** Bounds the prompt text sent to Jev. Well under the client's 64,000-char request cap. */
const MAX_PROMPT_CHARS = 8_000;
/** Bounds the project-context slice sent with the prompt. Keeps per-turn input near current cost. */
export { MAX_CONTEXT_CHARS };

interface AdvisoryResult {
  status: "completed";
  answers: Record<string, JevAnswer>;
  usage: { input_tokens: number; output_tokens: number };
  elapsedMs: number;
  evaluationId: string;
}

interface AdvisoryFailure {
  status: Exclude<EvaluationStatus, "success" | "no-match" | "skipped">;
  elapsedMs: number;
  evaluationId: string;
}

type AdvisoryOutcome = AdvisoryResult | AdvisoryFailure;

/** Footer key for the ambient advisory status line. */
const STATUS_KEY = "jev";

interface AdvisoryMeter {
  calls: number;
  tokens: number;
}

/** Record one automatic call and publish the running per-session total to the footer. */
function publishStatus(ctx: { ui?: { setStatus?: (key: string, text: string | undefined) => void } }, meter: AdvisoryMeter, result: AdvisoryResult, note: string): void {
  meter.calls += 1;
  meter.tokens += result.usage.input_tokens + result.usage.output_tokens;
  try {
    const label = meter.calls === 1 ? "call" : "calls";
    ctx.ui?.setStatus?.(STATUS_KEY, `jev ${note} · ${meter.calls} ${label}, ${meter.tokens.toLocaleString()} tok`);
  } catch {
    // The footer is cosmetic; never let it affect a turn.
  }
}

/**
 * Run one advisory evaluation under its own deadline, chained to the turn's signal.
 * Returns a metadata-only failure outcome: advisory features never interrupt a turn.
 */
async function evaluateAdvisory(
  state: string,
  questions: Record<string, JevQuestion>,
  deadlineMs: number,
  parent: AbortSignal | undefined,
  modelRegistry: Parameters<typeof evaluateJev>[2],
): Promise<AdvisoryOutcome> {
  const evaluationId = nextEphemeralId("eval");
  const startedAt = Date.now();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), deadlineMs);
  try {
    const signal = parent ? AbortSignal.any([parent, deadline.signal]) : deadline.signal;
    const response = await evaluateJev({ state, questions }, signal, modelRegistry);
    return {
      status: "completed",
      answers: response.answers,
      usage: response.usage,
      elapsedMs: Date.now() - startedAt,
      evaluationId,
    };
  } catch {
    const status = parent?.aborted ? "cancelled" : deadline.signal.aborted ? "timeout" : "error";
    return { status, elapsedMs: Date.now() - startedAt, evaluationId };
  } finally {
    clearTimeout(timer);
  }
}

const CriterionSchema = Type.Union([Type.String(), Type.Record(Type.String(), Type.Unknown()), Type.Array(Type.Unknown())]);

const QuestionsSchema = Type.Record(
  Type.String(),
  Type.Union([
    Type.Object({
      type: Type.Literal("choice"),
      instructions: Type.String({ minLength: 1 }),
      criteria: Type.Record(Type.String(), CriterionSchema),
    }),
    Type.Object({
      type: Type.Literal("score"),
      instructions: Type.String({ minLength: 1 }),
      criteria: Type.Array(CriterionSchema, { minItems: 2, maxItems: 10 }),
    }),
    Type.Object({
      type: Type.Literal("noul"),
      instructions: Type.String({ minLength: 1 }),
      criteria: Type.Optional(
        Type.Object({
          true: Type.Optional(Type.String()),
          false: Type.Optional(Type.String()),
        }),
      ),
    }),
  ]),
  { minProperties: 1, maxProperties: 16 },
);

type OutAnswer = Record<string, unknown>;

function turnSources(config: ReturnType<typeof loadFeatureConfig>): string[] {
  return [config.skillRouter.enabled ? "skill-router" : undefined, config.routingAdvisory.enabled ? "routing-advisory" : undefined].filter((source): source is string => !!source);
}

function skillRouterThresholds(config: ReturnType<typeof loadFeatureConfig>) {
  return {
    minConfidence: config.skillRouter.minConfidence,
    minProbability: config.skillRouter.threshold,
    minMargin: config.skillRouter.minMargin,
  };
}

function stripProbabilities(answers: OutAnswer): OutAnswer {
  const out: OutAnswer = Object.create(null);
  for (const [id, answer] of Object.entries(answers)) {
    if (answer && typeof answer === "object" && "probabilities" in (answer as Record<string, unknown>)) {
      const { probabilities: _dropped, ...rest } = answer as Record<string, unknown>;
      out[id] = rest;
    } else {
      out[id] = answer;
    }
  }
  return out;
}

function stripLegends(answers: OutAnswer): OutAnswer {
  const out: OutAnswer = Object.create(null);
  for (const [id, answer] of Object.entries(answers)) {
    if (answer && typeof answer === "object" && "legend" in (answer as Record<string, unknown>)) {
      const { legend: _dropped, ...rest } = answer as Record<string, unknown>;
      out[id] = rest;
    } else {
      out[id] = answer;
    }
  }
  return out;
}

export default function (pi: ExtensionAPI): void {
  registerSuggestionReceipt(pi);

  let sessionId = nextEphemeralId("session");
  let workspaceId = workspaceIdForCwd(process.cwd());
  let sessionEpoch = 0;
  const advisoryMeter: AdvisoryMeter = { calls: 0, tokens: 0 };
  const pendingSkills = new Map<string, string>();
  const pendingCode = new Map<string, { suggestionId: string; originatingToolCallId: string }>();
  const oracleDeduper = new OracleTriggerDeduper();
  let lastTodoStatus = new Map<string, string>();

  const resetSessionState = (ctx?: { cwd?: string; ui?: { setStatus?: (key: string, text: string | undefined) => void } }) => {
    sessionId = nextEphemeralId("session");
    workspaceId = workspaceIdForCwd(ctx?.cwd ?? process.cwd());
    sessionEpoch += 1;
    pendingSkills.clear();
    pendingCode.clear();
    oracleDeduper.clear();
    lastTodoStatus = new Map();
    advisoryMeter.calls = 0;
    advisoryMeter.tokens = 0;
    resetLifecycleState();
    try {
      ctx?.ui?.setStatus?.(STATUS_KEY, undefined);
    } catch {}
  };

  pi.on("session_start", (_event, ctx) => resetSessionState(ctx));

  pi.registerTool({
    name: "jev",
    label: "Jev Decision",
    description: [
      "Jev is a fast, calibrated classification and decision model. Pass state (the text or JSON evidence) and up to 16 questions; it returns typed judgments with probabilities, not prose.",
      "Choice picks one option from a defined set (include a none/no-match option when nothing may fit). Score places the state on 2-10 ordered, self-describing levels. Noul returns the probability that a stated condition holds.",
      "Questions in one call run in parallel over the same state and cannot see each other's answers. Question IDs are not sent to the model, so each instructions string must carry its full meaning.",
      "It judges only the state you pass: no tools, no fresh facts, no generation or summaries. Advisory only; you decide and act.",
    ].join(" "),
    promptSnippet: "Fast calibrated decision model: classify, triage, rank, route, or verify text/JSON evidence with Choice/Score/Noul probabilities.",
    promptGuidelines: [
      "Use jev as a consistent decider or second opinion when you must classify something, pick between options, rank or triage candidates, or check whether evidence satisfies a requirement, especially when the same judgment repeats across items or needs a threshold.",
      "jev knows nothing about the conversation: put every fact the judgment needs into state (named JSON fields when there are several parts), and write instructions and criteria a stranger could apply.",
      "Ask one narrow judgment per question and batch independent questions over the same state into one call. Use a separate Noul per label when several labels may apply.",
      "Read results as evidence, not verdicts: Choice/Score confidence measures how concentrated the answer is, not whether it is correct, and a Noul near 0.5 means undecided. Act on clear signals; on weak ones gather evidence, escalate, or ask. Set includeProbabilities only when you need runner-up margins.",
    ],
    parameters: Type.Object({
      state: Type.String({ minLength: 1 }),
      questions: QuestionsSchema,
      includeProbabilities: Type.Optional(Type.Boolean()),
    }),
    executionMode: "parallel",
    async execute(_id, params, signal, _onUpdate, ctx) {
      const includeProbabilities = params?.includeProbabilities === true;
      const response = await evaluateJev({ state: params?.state, questions: params?.questions }, signal, ctx.modelRegistry);
      let answersOut: OutAnswer = Object.create(null);
      for (const [id, answer] of Object.entries(response.answers)) {
        if (answer.type === "choice") {
          answersOut[id] = includeProbabilities
            ? answer
            : {
                type: answer.type,
                choice: answer.choice,
                confidence: answer.confidence,
              };
        } else if (answer.type === "score") {
          answersOut[id] = includeProbabilities
            ? answer
            : {
                type: answer.type,
                score: answer.score,
                confidence: answer.confidence,
                legend: answer.legend,
              };
        } else {
          answersOut[id] = answer;
        }
      }
      const notices: string[] = [];
      let probabilitiesOmitted = false;
      let legendsOmitted = false;
      const render = (answers: OutAnswer): string =>
        JSON.stringify({
          model: response.model,
          answers,
          usage: response.usage,
          ...(probabilitiesOmitted ? { probabilitiesOmitted: true } : {}),
          ...(legendsOmitted ? { legendsOmitted: true } : {}),
          ...(notices.length ? { notice: notices.join(" ") } : {}),
        });
      let text = render(answersOut);
      if (text.length > MAX_CONTENT_CHARS && includeProbabilities) {
        answersOut = stripProbabilities(answersOut);
        probabilitiesOmitted = true;
        notices.push("Probability distributions omitted to fit the 30,000-character tool-output bound; full answers remain in details.");
        text = render(answersOut);
      }
      if (text.length > MAX_CONTENT_CHARS) {
        answersOut = stripLegends(answersOut);
        legendsOmitted = true;
        notices.push("Score legends omitted to fit the 30,000-character tool-output bound; full answers remain in details.");
        text = render(answersOut);
      }
      if (text.length > MAX_CONTENT_CHARS) {
        throw new Error(`Jev response exceeds the ${MAX_CONTENT_CHARS}-character output bound even without distributions or legends. Request fewer questions; no result was truncated.`);
      }
      return {
        content: [{ type: "text" as const, text }],
        details: {
          model: response.model,
          answers: response.answers,
          usage: response.usage,
        },
      };
    },
  });

  // Skill routing and the routing advisory share one call: Jev evaluates every
  // question in a request in parallel, so the second feature is near-free once
  // the first has paid the round trip.
  pi.on("before_agent_start", async (event, ctx) => {
    if (event.messageType === "custom") return undefined;
    // Antigravity ACP turns forward only the user's prompt, so a Jev advisory would be
    // computed and then discarded; skip the call.
    if (ctx.model?.provider === "agy-acp") return undefined;
    workspaceId = workspaceIdForCwd(ctx.cwd);
    const config = loadFeatureConfig();
    const hydraActive = isHydraActive();
    if (!config.skillRouter.enabled && !config.routingAdvisory.enabled && !hydraActive) return undefined;

    const prompt = event.prompt?.trim() ?? "";
    const minChars = hydraActive ? MIN_HYDRA_PROMPT_CHARS : MIN_PROMPT_CHARS;
    if (prompt.length < minChars) {
      logTelemetry({
        event: "evaluation",
        sessionId,
        workspaceId,
        sources: turnSources(config),
        status: "skipped",
        skipReason: "short-prompt",
        thresholds: {
          skill: config.skillRouter.enabled ? skillRouterThresholds(config) : undefined,
          risk: config.routingAdvisory.enabled ? config.routingAdvisory.threshold : undefined,
        },
      });
      return undefined;
    }
    const trimmed = prompt.length > MAX_PROMPT_CHARS ? prompt.slice(0, MAX_PROMPT_CHARS) : prompt;
    const allowFullAdvisory = prompt.length >= MIN_PROMPT_CHARS;

    // Skills that opt out of model invocation are never auto-suggested.
    const candidates: SkillCandidate[] = (event.systemPromptOptions?.skills ?? [])
      .filter((skill) => !skill.disableModelInvocation && skill.name && skill.description && skill.filePath)
      .map((skill) => ({
        name: skill.name,
        description: skill.description,
        filePath: skill.filePath,
      }))
      .slice(0, MAX_ROUTED_SKILLS);

    const questions: Record<string, JevQuestion> = Object.create(null);
    const routeSkills = allowFullAdvisory && config.skillRouter.enabled && candidates.length > 0;
    if (routeSkills) {
      try {
        questions.skill = buildSkillQuestion(candidates);
        questions[BREADTH_ID] = buildSkillBreadthQuestion(candidates);
      } catch {
        // A malformed catalog disables routing for this turn, never the turn itself.
      }
    }
    if (allowFullAdvisory && config.routingAdvisory.enabled) Object.assign(questions, buildRoutingQuestions());
    if (hydraActive) Object.assign(questions, buildHydraQuestions());
    if (Object.keys(questions).length === 0) {
      logTelemetry({
        event: "evaluation",
        sessionId,
        workspaceId,
        sources: turnSources(config),
        status: "skipped",
        skipReason: "no-questions",
        thresholds: {
          skill: config.skillRouter.enabled ? skillRouterThresholds(config) : undefined,
          risk: config.routingAdvisory.enabled ? config.routingAdvisory.threshold : undefined,
        },
      });
      return undefined;
    }

    const sources = [
      ...(allowFullAdvisory ? turnSources(config).filter((source) => source !== "skill-router" || !!questions.skill) : []),
      ...(hydraActive ? ["hydra-router"] : []),
    ];
    const deadlineMs = Math.max(
      questions.skill ? config.skillRouter.deadlineMs : 0,
      allowFullAdvisory && config.routingAdvisory.enabled ? config.routingAdvisory.deadlineMs : 0,
      hydraActive ? CLASSIFIER_DEADLINE_MS : 0,
    );
    // Bare request plus the host workflow index: which project skills own which
    // workflows. Case 16:511 needed this ("missed work-wise" named none of
    // mail/calendar/Teams, but AGENTS.md maps those workflows to m365).
    // Appended only when a skill Choice is actually being asked, so the
    // routing-advisory-only path (bare prompt, guard Nouls) is untouched.
    const workflowIndex = questions.skill
      ? extractWorkflowIndex(event.systemPromptOptions?.contextFiles, ctx.cwd)
      : undefined;
    const recentAssistant = hydraActive
      ? extractRecentAssistantContext(ctx.sessionManager?.getBranch?.())
      : undefined;
    const stateParts: string[] = [];
    if (recentAssistant) stateParts.push(recentAssistant);
    if (workflowIndex || recentAssistant) {
      stateParts.push(`User request:\n${trimmed}`);
      if (workflowIndex) stateParts.push(workflowIndex);
    } else {
      stateParts.push(trimmed);
    }
    const state = stateParts.join("\n\n");
    const epoch = sessionEpoch;
    const firstStartedAt = Date.now();
    const result = await evaluateAdvisory(state, questions, deadlineMs, ctx.signal, ctx.modelRegistry);
    if (epoch !== sessionEpoch) return undefined;
    if (result.status !== "completed") {
      logTelemetry({
        event: "evaluation",
        sessionId,
        workspaceId,
        evaluationId: result.evaluationId,
        sources,
        status: result.status,
        elapsedMs: result.elapsedMs,
        thresholds: {
          skill: questions.skill ? skillRouterThresholds(config) : undefined,
          risk: config.routingAdvisory.enabled ? config.routingAdvisory.threshold : undefined,
        },
      });
      return undefined;
    }

    const lines: string[] = [];
    const notes: string[] = [];
    let selectedSkill: { name: string; probability: number } | undefined;
    let suggested: SuggestedSkill[] = [];
    const breadthAnswer = result.answers[BREADTH_ID];
    const breadth = breadthAnswer?.type === "noul" && Number.isFinite(breadthAnswer.noul) ? breadthAnswer.noul : undefined;
    let skillDecision: ReturnType<typeof resolveSkillChoice> | undefined;
    const receiptFindings: JevSuggestionDetails["findings"] = [];
    if (questions.skill) {
      const decision = resolveSkillChoice(result.answers.skill, candidates, {
        minConfidence: config.skillRouter.minConfidence,
        minProbability: config.skillRouter.threshold,
        minMargin: config.skillRouter.minMargin,
      });
      skillDecision = decision;
      let relevance: Record<string, JevAnswer> | undefined;
      let asked: Record<string, JevQuestion> | undefined;
      if (decision.skill && breadth !== undefined && breadth >= config.skillRouter.breadthThreshold) {
        const remaining = config.skillRouter.deadlineMs - (Date.now() - firstStartedAt);
        if (remaining > 0 && !ctx.signal?.aborted) {
          asked = buildSkillRelevanceQuestions(candidates, result.answers.skill);
          const second = await evaluateAdvisory(state, asked, Math.min(config.skillRouter.deadlineMs, remaining), ctx.signal, ctx.modelRegistry);
          if (epoch !== sessionEpoch) return undefined;
          logTelemetry({
            event: "evaluation", sessionId, workspaceId, evaluationId: second.evaluationId,
            sources: ["skill-router"], status: second.status === "completed" ? "success" : second.status,
            elapsedMs: second.elapsedMs,
            ...(second.status === "completed" ? { inputTokens: second.usage.input_tokens, outputTokens: second.usage.output_tokens } : {}),
            breadth,
          });
          if (second.status === "completed") {
            relevance = second.answers;
            publishStatus(ctx, advisoryMeter, second, "skill breadth");
          }
        }
      }
      suggested = resolveSkillSuggestions(decision, candidates, breadth ?? 0, config.skillRouter.breadthThreshold, relevance, asked);
      if (suggested.length) {
        lines.push(formatSkillAdvisory(suggested));
        notes.push(`skill=${suggested[0]!.skill.name}`);
        selectedSkill = { name: suggested[0]!.skill.name, probability: suggested[0]!.probability };
      }
    }
    if (config.routingAdvisory.enabled) {
      const findings = collectGuardFindings(result.answers, config.routingAdvisory.threshold);
      const advisory = formatRoutingAdvisory(findings);
      if (advisory) {
        lines.push(advisory);
        notes.push(`${findings.length} guard${findings.length === 1 ? "" : "s"}`);
        receiptFindings.push(
          ...findings.map((finding) => ({
            id: finding.id,
            label: finding.label,
            probability: finding.probability,
          })),
        );
      }
    }
    let hydraDetails: JevHydraDetails | undefined;
    if (hydraActive) {
      const hydraSignal = parseHydraSignal(result.answers);
      if (hydraSignal) {
        let selectedModel: string | undefined;
        let selectedThinking: string | undefined;
        let score: number | undefined;
        let switchedModel: boolean | undefined;
        try {
          const payload: {
            reasoningDepth: number;
            depthConfidence: number;
            domain: typeof hydraSignal.domain;
            domainConfidence: number;
            ctx: typeof ctx;
            promise?: Promise<void>;
            selectedModel?: string;
            selectedThinking?: string;
            score?: number;
            switchedModel?: boolean;
          } = { ...hydraSignal, ctx };
          pi.events.emit("pi:jev:turn-signal", payload);
          if (payload.promise) await payload.promise;
          selectedModel = payload.selectedModel;
          selectedThinking = payload.selectedThinking;
          score = payload.score;
          switchedModel = payload.switchedModel;
        } catch {
          // Never let an event listener failure interrupt the turn.
        }
        hydraDetails = {
          reasoningDepth: hydraSignal.reasoningDepth,
          depthConfidence: hydraSignal.depthConfidence,
          domain: hydraSignal.domain,
          domainConfidence: hydraSignal.domainConfidence,
          model: selectedModel,
          thinking: selectedThinking,
          score,
          switchedModel,
        };
        lines.push(formatHydraAdvisory(hydraSignal, hydraDetails));
        const shortModel = selectedModel?.includes("/")
          ? selectedModel.slice(selectedModel.indexOf("/") + 1)
          : selectedModel;
        notes.push(
          shortModel
            ? `hydra=${shortModel}${selectedThinking ? `(${selectedThinking})` : ""} d${hydraSignal.reasoningDepth.toFixed(1)}/${hydraSignal.domain}`
            : `hydra=d${hydraSignal.reasoningDepth.toFixed(1)}/${hydraSignal.domain}`,
        );
      }
    }
    const evaluationStatus = lines.length > 0 ? "success" : "no-match";
    logTelemetry({
      event: "evaluation",
      sessionId,
      workspaceId,
      evaluationId: result.evaluationId,
      sources,
      status: evaluationStatus,
      elapsedMs: result.elapsedMs,
      inputTokens: result.usage.input_tokens,
      outputTokens: result.usage.output_tokens,
      skill: selectedSkill?.name,
      probability: selectedSkill?.probability,
      skills: suggested.map(({ skill, probability }) => ({ name: skill.name.slice(0, 80), probability })),
      breadth,
      findings: receiptFindings.map(({ id, probability }) => ({
        id,
        probability,
      })),
      hydra: hydraDetails,
      template: questions.skill ? "skill-router@1" : undefined,
      skillDecision: skillDecision
        ? {
            reason: skillDecision.reason,
            winner: skillDecision.winner.slice(0, 80),
            probability: skillDecision.probability,
            runnerUp: skillDecision.runnerUp.slice(0, 80),
            margin: skillDecision.margin,
            confidence: skillDecision.confidence,
            threshold: config.skillRouter.threshold,
            candidateCount: candidates.length,
          }
        : undefined,
      thresholds: {
        skill: questions.skill ? skillRouterThresholds(config) : undefined,
        risk: config.routingAdvisory.enabled ? config.routingAdvisory.threshold : undefined,
      },
      contextIncluded: questions.skill ? workflowIndex !== undefined : undefined,
    });
    publishStatus(ctx, advisoryMeter, result, notes.length > 0 ? notes.join(" · ") : "quiet");
    if (lines.length === 0) return undefined;

    const suggestionId = nextEphemeralId("suggestion");
    for (const { skill } of suggested) {
      const skillPath = normalizeToolPath(skill.filePath, ctx.cwd);
      // Latest suggestion wins per target, so one later read cannot double-credit stale prompts.
      pendingSkills.set(skillPath, suggestionId);
    }
    logTelemetry({
      event: "suggestion",
      sessionId,
      workspaceId,
      evaluationId: result.evaluationId,
      suggestionId,
      sources,
      status: "success",
      skill: selectedSkill?.name,
      probability: selectedSkill?.probability,
      skills: suggested.map(({ skill, probability }) => ({ name: skill.name.slice(0, 80), probability })),
      breadth,
      findings: receiptFindings.map(({ id, probability }) => ({
        id,
        probability,
      })),
      hydra: hydraDetails,
    });
    const details: JevSuggestionDetails = {
      kind: "turn",
      skill: selectedSkill,
      skills: suggested.map(({ skill, probability }) => ({ name: skill.name, probability })),
      hydra: hydraDetails,
      findings: receiptFindings,
    };
    return {
      message: {
        customType: JEV_SUGGESTION_TYPE,
        content: [{ type: "text" as const, text: lines.join("\n") }],
        display: true,
        details,
      },
    };
  });

  pi.on("tool_result", async (event, ctx) => {
    workspaceId = workspaceIdForCwd(ctx.cwd);
    const eventEpoch = sessionEpoch;
    const rawPath = typeof event.input?.path === "string" ? event.input.path : "";
    const normalizedPath = rawPath ? normalizeToolPath(rawPath, ctx.cwd) : "";

    if (!event.isError && event.toolName === "read" && normalizedPath) {
      const suggestionId = pendingSkills.get(normalizedPath);
      if (suggestionId) {
        pendingSkills.delete(normalizedPath);
        logTelemetry({
          event: "read-after-suggestion",
          sessionId,
          workspaceId,
          suggestionId,
          toolCallId: event.toolCallId,
          proxy: "read-after-suggestion",
        });
      }
    }

    if (!event.isError && (event.toolName === "edit" || event.toolName === "write") && normalizedPath) {
      const finding = pendingCode.get(normalizedPath);
      if (finding && finding.originatingToolCallId !== event.toolCallId) {
        pendingCode.delete(normalizedPath);
        logTelemetry({
          event: "edit-after-finding",
          sessionId,
          workspaceId,
          suggestionId: finding.suggestionId,
          toolCallId: event.toolCallId,
          originatingToolCallId: finding.originatingToolCallId,
          proxy: "edit-after-finding",
        });
      }
    }

    const config = loadFeatureConfig();
    if (config.codeJudge.enabled && !event.isError && (event.toolName === "edit" || event.toolName === "write")) {
      const path = rawPath;
      if (path && isJudgeableFile(path)) {
        // write carries full content; edit carries only a unified patch in details.
        const patch = (event.details as { patch?: unknown } | undefined)?.patch;
        const source = typeof event.input?.content === "string" ? event.input.content : typeof patch === "string" ? patch : "";
        if (source.trim().length > 0) {
          const result = await evaluateAdvisory(
            `${UNTRUSTED_EVIDENCE_FRAMING}\n\nfile: ${path}\n\n${truncateForJudging(source, config.codeJudge.maxChars)}`,
            buildJudgeQuestions(),
            config.codeJudge.deadlineMs,
            ctx.signal,
            ctx.modelRegistry,
          );
          if (eventEpoch !== sessionEpoch) return undefined;
          if (result.status !== "completed") {
            logTelemetry({
              event: "evaluation",
              sessionId,
              workspaceId,
              evaluationId: result.evaluationId,
              source: "code-judge",
              template: "code-judge@1",
              status: result.status,
              elapsedMs: result.elapsedMs,
              thresholds: { code: config.codeJudge.threshold },
              toolCallId: event.toolCallId,
            });
          } else {
            const evidenceNoul = evidenceSufficientNoul(result.answers);
            const evidenceSuppressed = evidenceNoul < config.codeJudge.evidenceBar;
            const findings = collectFindings(result.answers, config.codeJudge.threshold, {
              evidenceBar: config.codeJudge.evidenceBar,
              goodTraitBar: config.codeJudge.goodTraitBar,
            });
            const hint = formatJudgeAdvisory(path, findings);
            logTelemetry({
              event: "evaluation",
              sessionId,
              workspaceId,
              evaluationId: result.evaluationId,
              source: "code-judge",
              template: "code-judge@1",
              status: findings.length > 0 ? "success" : "no-match",
              elapsedMs: result.elapsedMs,
              inputTokens: result.usage.input_tokens,
              outputTokens: result.usage.output_tokens,
              findings: findings.map(({ id, probability }) => ({
                id,
                probability,
              })),
              evidenceSufficient: evidenceNoul,
              evidenceSuppressed,
              thresholds: { code: config.codeJudge.threshold },
              toolCallId: event.toolCallId,
            });
            publishStatus(ctx, advisoryMeter, result, findings.length > 0 ? `judge ${findings.length} on ${basename(path)}` : "no findings");
            if (hint) {
              const suggestionId = nextEphemeralId("suggestion");
              const receiptFindings = findings.map(({ id, label, probability }) => ({ id, label, probability }));
              // Latest finding wins per file, preventing one later edit from crediting stale findings.
              pendingCode.set(normalizedPath, {
                suggestionId,
                originatingToolCallId: event.toolCallId,
              });
              logTelemetry({
                event: "suggestion",
                sessionId,
                workspaceId,
                evaluationId: result.evaluationId,
                suggestionId,
                source: "code-judge",
                template: "code-judge@1",
                status: "success",
                findings: findings.map(({ id, probability }) => ({
                  id,
                  probability,
                })),
                originatingToolCallId: event.toolCallId,
              });
              pi.appendEntry<JevSuggestionDetails>(JEV_SUGGESTION_TYPE, {
                kind: "code",
                file: basename(path)
                  .replace(/[\r\n\t]+/g, " ")
                  .slice(0, 100),
                findings: receiptFindings,
              });
              return {
                content: [...(Array.isArray(event.content) ? event.content : []), { type: "text" as const, text: hint }],
              };
            }
          }
        }
      }
    }

    if (!event.isError && event.toolName === "todo_write") {
      const snapshot = snapshotTodos(event.input, event.details);
      const transitions = diffTodoTransitions(lastTodoStatus, snapshot);
      lastTodoStatus = nextTodoStatusMap(snapshot);
      const item = config.todoEvidence.enabled ? transitions.at(-1) : undefined;
      if (item) {
        const result = await evaluateAdvisory(
          formatTodoState(item),
          buildTodoEvidenceQuestions(),
          config.todoEvidence.deadlineMs,
          ctx.signal,
          ctx.modelRegistry,
        );
        if (eventEpoch !== sessionEpoch) return undefined;
        if (result.status !== "completed") {
          logTelemetry({
            event: "evaluation",
            sessionId,
            workspaceId,
            evaluationId: result.evaluationId,
            source: "todo-evidence",
            template: "todo-evidence@1",
            status: result.status,
            elapsedMs: result.elapsedMs,
            thresholds: { todo: config.todoEvidence.threshold },
            toolCallId: event.toolCallId,
          });
        } else {
          const findings = collectTodoEvidenceFindings(result.answers, config.todoEvidence.threshold);
          const hint = formatTodoEvidenceAdvisory(item.title, findings);
          logTelemetry({
            event: "evaluation",
            sessionId,
            workspaceId,
            evaluationId: result.evaluationId,
            source: "todo-evidence",
            template: "todo-evidence@1",
            status: findings.length > 0 ? "success" : "no-match",
            elapsedMs: result.elapsedMs,
            inputTokens: result.usage.input_tokens,
            outputTokens: result.usage.output_tokens,
            findings: findings.map(({ id, probability }) => ({ id, probability })),
            thresholds: { todo: config.todoEvidence.threshold },
            toolCallId: event.toolCallId,
          });
          publishStatus(ctx, advisoryMeter, result, findings.length > 0 ? "todo evidence" : "no findings");
          if (hint) {
            const suggestionId = nextEphemeralId("suggestion");
            logTelemetry({
              event: "suggestion",
              sessionId,
              workspaceId,
              evaluationId: result.evaluationId,
              suggestionId,
              source: "todo-evidence",
              template: "todo-evidence@1",
              status: "success",
              findings: findings.map(({ id, probability }) => ({ id, probability })),
              originatingToolCallId: event.toolCallId,
            });
            pi.appendEntry<JevSuggestionDetails>(JEV_SUGGESTION_TYPE, {
              kind: "todo",
              findings: findings.map(({ id, label, probability }) => ({ id, label, probability })),
            });
            return {
              content: [...(Array.isArray(event.content) ? event.content : []), { type: "text" as const, text: hint }],
            };
          }
        }
      }
    }

    if (config.memoryTriage.enabled && !event.isError && event.toolName === "memory_write") {
      const entry = parseMemoryEntry(event.input, event.content, event.details);
      if (entry) {
        const combined = `${entry.title}\n${entry.content}\n${entry.reason}`;
        if (looksSecretish(combined)) {
          const hint = "Jev memory hint: secret-shaped content was not classified; prefer local scope. Advisory only.";
          pi.appendEntry<JevSuggestionDetails>(JEV_SUGGESTION_TYPE, {
            kind: "memory",
            findings: [{ id: "secretish", label: "secret-shaped content skipped", probability: 1 }],
          });
          return {
            content: [...(Array.isArray(event.content) ? event.content : []), { type: "text" as const, text: hint }],
          };
        }
        const result = await evaluateAdvisory(
          formatMemoryState(entry),
          buildMemoryTriageQuestions(),
          config.memoryTriage.deadlineMs,
          ctx.signal,
          ctx.modelRegistry,
        );
        if (eventEpoch !== sessionEpoch) return undefined;
        if (result.status !== "completed") {
          logTelemetry({
            event: "evaluation",
            sessionId,
            workspaceId,
            evaluationId: result.evaluationId,
            source: "memory-triage",
            template: "memory-triage@1",
            status: result.status,
            elapsedMs: result.elapsedMs,
            thresholds: { memory: config.memoryTriage.threshold },
            toolCallId: event.toolCallId,
          });
        } else {
          const findings = collectMemoryTriageFindings(result.answers, { threshold: config.memoryTriage.threshold });
          const hint = formatMemoryTriageAdvisory(findings);
          logTelemetry({
            event: "evaluation",
            sessionId,
            workspaceId,
            evaluationId: result.evaluationId,
            source: "memory-triage",
            template: "memory-triage@1",
            status: findings.length > 0 ? "success" : "no-match",
            elapsedMs: result.elapsedMs,
            inputTokens: result.usage.input_tokens,
            outputTokens: result.usage.output_tokens,
            findings: findings.map(({ id, probability }) => ({ id, probability })),
            thresholds: { memory: config.memoryTriage.threshold },
            toolCallId: event.toolCallId,
          });
          publishStatus(ctx, advisoryMeter, result, findings.length > 0 ? "memory triage" : "no findings");
          if (hint) {
            const suggestionId = nextEphemeralId("suggestion");
            logTelemetry({
              event: "suggestion",
              sessionId,
              workspaceId,
              evaluationId: result.evaluationId,
              suggestionId,
              source: "memory-triage",
              template: "memory-triage@1",
              status: "success",
              findings: findings.map(({ id, probability }) => ({ id, probability })),
              originatingToolCallId: event.toolCallId,
            });
            pi.appendEntry<JevSuggestionDetails>(JEV_SUGGESTION_TYPE, {
              kind: "memory",
              findings: findings.map(({ id, label, probability }) => ({ id, label, probability })),
            });
            return {
              content: [...(Array.isArray(event.content) ? event.content : []), { type: "text" as const, text: hint }],
            };
          }
        }
      }
    }

    const observation = readWaitObservation(event.toolName, event.content, event.details);
    if (!observation) return undefined;

    const consecutive = noteWait(observation.workerId, observation.generation, observation.settled);
    const advisories: string[] = [];
    const pollNote = pollAdvisory(consecutive, observation.workerId);
    if (pollNote) advisories.push(pollNote);

    const audit = observation.settled ? readWaitResult(event.toolName, event.content, event.details) : null;
    if (audit) {
      const statusNote = reportStatusAdvisory(audit);
      if (statusNote) advisories.push(statusNote);

      if (audit.agent === "oracle") oracleDeduper.noteOracleSettled();
      const broken = audit.reportStatus === "missing" || audit.reportStatus === "invalid";
      if (!broken && audit.reportBody.trim().length >= 200 && audit.mission.trim().length > 0) {
        const report = audit.reportBody.length > 6000 ? audit.reportBody.slice(audit.reportBody.length - 6000) : audit.reportBody;
        const auditQuestions: Record<string, JevQuestion> = {
          concrete_outcome: {
            type: "noul",
            instructions: "Does this report state a concrete outcome or conclusion, rather than only describing what was attempted?",
          },
          matches_mission: {
            type: "noul",
            instructions: "Is this report about the stated mission topic?",
          },
        };
        const askOracleTrigger = config.oracleTrigger.enabled && !shouldSkipOracleTrigger(audit.agent);
        if (askOracleTrigger) Object.assign(auditQuestions, buildOracleTriggerQuestions());
        const auditDeadline = askOracleTrigger
          ? Math.min(config.oracleTrigger.deadlineMs, CLASSIFIER_DEADLINE_MS)
          : CLASSIFIER_DEADLINE_MS;
        const outcome = await evaluateAdvisory(
          `mission:\n${audit.mission}\n\nreport:\n${report}`,
          auditQuestions,
          auditDeadline,
          ctx.signal,
          ctx.modelRegistry,
        );
        if (eventEpoch !== sessionEpoch) return undefined;
        if (outcome.status !== "completed") {
          logTelemetry({
            event: "evaluation",
            sessionId,
            workspaceId,
            evaluationId: outcome.evaluationId,
            source: "task-wait-audit",
            status: outcome.status,
            elapsedMs: outcome.elapsedMs,
            toolCallId: event.toolCallId,
          });
        } else {
          const concrete = outcome.answers.concrete_outcome;
          if (concrete?.type === "noul" && concrete.noul < 0.3) {
            advisories.push(`Jev: report looks like attempt-description rather than a concrete outcome (noul=${concrete.noul}).`);
          }
          const matches = outcome.answers.matches_mission;
          if (matches?.type === "noul" && matches.noul < 0.3) {
            advisories.push(`Jev: report does not appear to address the stated mission (noul=${matches.noul}).`);
          }
          const rawOracleFindings = askOracleTrigger
            ? collectOracleTriggerFindings(outcome.answers, config.oracleTrigger.threshold)
            : [];
          const oracleFindings = oracleDeduper.filter(rawOracleFindings, {
            workerId: audit.workerId,
            generation: audit.generation,
          });
          const oracleHint = formatOracleTriggerAdvisory(oracleFindings);
          if (oracleHint) {
            advisories.push(oracleHint);
            pi.appendEntry<JevSuggestionDetails>(JEV_SUGGESTION_TYPE, {
              kind: "review",
              findings: oracleFindings.map(({ id, label, probability }) => ({ id, label, probability })),
            });
          }
          const auditHit = advisories.some((item) => item.startsWith("Jev:")) || !!oracleHint;
          logTelemetry({
            event: "evaluation",
            sessionId,
            workspaceId,
            evaluationId: outcome.evaluationId,
            source: "task-wait-audit",
            status: auditHit ? "success" : "no-match",
            elapsedMs: outcome.elapsedMs,
            inputTokens: outcome.usage.input_tokens,
            outputTokens: outcome.usage.output_tokens,
            findings: oracleFindings.map(({ id, probability }) => ({ id, probability })),
            thresholds: config.oracleTrigger.enabled ? { oracle: config.oracleTrigger.threshold } : undefined,
            toolCallId: event.toolCallId,
          });
          publishStatus(ctx, advisoryMeter, outcome, auditHit ? "report finding" : "no findings");
        }
      }
    }

    if (advisories.length === 0) return undefined;
    return {
      content: [...(Array.isArray(event.content) ? event.content : []), { type: "text" as const, text: advisories.join("\n") }],
    };
  });
}

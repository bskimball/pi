import { createTransitionController } from "./transition-controller.ts";
import { join } from "node:path";
import { clampThinkingLevel, getCurrentSystemMessage, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type BuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { MODES, clearParentCuaState, hasCliFlag, isComputerUseTool, isMode, isSubagentCuaEnabled, readPreferences, restoreMode, savePreferences, synchronizeFusionModel, toolsForMode, writeParentCuaState, type Mode, type ModelChoice, type ModeState, type FusionPair, type Preferences } from "./mode-state.ts";
import { pickFusionModel } from "./model-picker.ts";
import { registerPresentationSwitch } from "./presentation-switch.ts";
import { AA_STALE_MS, readAaCatalog, syncAaCatalog } from "./hydra/aa-sync.ts";
import { QUOTA_STALE_MS, quotaKeyForModel, quotaMultiplierForModel, quotaRemainingForModel, readOpenCircuits, readQuotaSnapshot, recordQuotaHeaders, syncQuotaSnapshot } from "./hydra/quota-sync.ts";
import { hydraRoutable, HYDRA_SCOPE_PROVIDERS, HYDRA_TIERS, isHydraTier, isReliableHydraSignal, rankModelsForHydra, selectThinkingForModel, subagentHydraProfile, type ActiveHydraTier, type HydraScope, type HydraTier, type HydraTurnSignalInput } from "./hydra/scorer.ts";
import { readUsageCounts, recordHydraUsage } from "./hydra/usage.ts";

const labels: Record<Mode, string> = { pi: "Pi", apex: "Apex", "apex-orchestrate": "Apex Orchestrate", fusion: "Fusion", utopia: "Utopia", work: "Work" };
const usesPersistentSidekick = (mode: Mode): mode is "fusion" => mode === "fusion";

export function formatModeStatus(state: Pick<ModeState, "mode" | "fusion">): string {
  switch (state.mode) {
    case "pi":
      return "Pi \u00b7 Direct";
    case "apex":
      return "Apex \u00b7 Inline";
    case "apex-orchestrate":
      return "Apex Orchestrate \u00b7 Pipeline";
    case "fusion": {
      const sidekick = state.fusion?.sidekick?.modelId?.trim();
      return sidekick ? `Fusion \u00b7 +${sidekick}` : "Fusion \u00b7 Sidekick";
    }
    case "utopia":
      return "Utopia \u00b7 +Sidekick";
    case "work":
      return "Work \u00b7 Crew";
  }
}
const CACHE_TTL_MS = 30 * 60_000;
/** Subscription-wide exhaustion (not transient per-request 429s, which Pi retries). */
const SUBSCRIPTION_LIMIT_PATTERN = /quota (?:exceeded|exhausted)|session limit|usage limit|weekly limit|five_hour|seven_day/i;
const RATE_LIMIT_PATTERN = /\b429\b|rate.?limit(?:ed)?|too many requests/i;
const DEFAULT_FAMILY_COOLDOWN_MS = 30 * 60_000;

/** Parse a provider's "resets 5:40:00 PM" notice as the next local occurrence of that time. */
export function parseLimitResetAt(message: string, now = Date.now()): number | undefined {
  const iso = /resets?\s+at\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i.exec(message);
  if (iso) {
    const reset = Date.parse(iso[1]!);
    if (Number.isFinite(reset) && reset > now) return reset;
  }
  const match = /resets\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)/i.exec(message);
  if (!match) return undefined;
  const hour12 = Number(match[1]);
  if (hour12 < 1 || hour12 > 12) return undefined;
  const hour = (hour12 % 12) + (match[4]!.toUpperCase() === "PM" ? 12 : 0);
  const reset = new Date(now);
  reset.setHours(hour, Number(match[2]), Number(match[3] ?? 0), 0);
  if (reset.getTime() <= now) reset.setDate(reset.getDate() + 1);
  return reset.getTime();
}

/**
 * Pi's builder appends project context and skills to a custom prompt, but its
 * stock tool-description/guideline section is only emitted for the stock
 * coding prompt. Preserve the active extension-provided tool guidance here
 * without bringing that coding-first base prompt into Work mode.
 */
function workToolGuidance(options: BuildSystemPromptOptions, selectedTools: readonly string[]): string | undefined {
  const snippets = selectedTools
    .map(name => options.toolSnippets?.[name] ? `- ${name}: ${options.toolSnippets[name]}` : undefined)
    .filter((line): line is string => line !== undefined);
  const guidelines = (options.promptGuidelines ?? []).map(line => line.trim()).filter(Boolean);
  if (snippets.length === 0 && guidelines.length === 0) return undefined;
  return [
    snippets.length ? `## Active tool guidance\n${snippets.join("\n")}` : undefined,
    guidelines.length ? `## Active tool rules\n${guidelines.map(line => `- ${line}`).join("\n")}` : undefined,
  ].filter(Boolean).join("\n\n");
}

function joinPromptAppends(...sections: Array<string | undefined>): string {
  return sections.filter((section): section is string => Boolean(section?.trim())).join("\n\n");
}

export function registerModes(pi: ExtensionAPI, regular: string, orchestrate: string, fusion: string, work: string, fusionPreface = "", piBlock = "", utopia = ""): void {
  pi.on("after_provider_response", (event, ctx) => {
    if (ctx.model) recordQuotaHeaders(event.headers, ctx.model.provider, ctx.model.id);
  });
  // Workers inherit Hydra's tier and /cua state without installing lead routing or commands.
  // Count their actual responses here, including fallback models, just like the lead.
  pi.on("message_end", (event) => {
    const tier = process.env.PI_HYDRA_TIER;
    const message = event.message;
    if (!isHydraTier(tier) || tier === "off" || message.role !== "assistant") return;
    if ((message.stopReason === "error" || message.stopReason === "aborted") && message.usage.totalTokens === 0) return;
    recordHydraUsage(message.provider, message.model);
  });
  if (process.env.PI_SUBAGENT === "1") {
    const subagentCuaEnabled = () => isSubagentCuaEnabled();
    pi.on("before_agent_start", () => {
      const active = pi.getActiveTools();
      if (!subagentCuaEnabled()) {
        if (active.some(isComputerUseTool)) {
          pi.setActiveTools(active.filter(name => !isComputerUseTool(name)));
        }
        return;
      }
      const directCua = (pi.getAllTools?.() ?? [])
        .filter(tool => isComputerUseTool(tool.name) && (!tool.exposure || tool.exposure === "direct" || (tool.exposure as string) === "model-only"))
        .map(tool => tool.name);
      if (directCua.some(name => !active.includes(name))) {
        pi.setActiveTools([...new Set([...active, ...directCua])]);
      }
    });
    pi.on("tool_call", (event) => {
      if (!subagentCuaEnabled() && isComputerUseTool(event.toolName)) {
        return { block: true, reason: "Computer-use execution is off. Ask the user to enable /cua on first." };
      }
      return undefined;
    });
    return;
  }
  const preferencePath = join(getAgentDir(), "mode-settings.json");
  let preferences = readPreferences(preferencePath);
  let state: ModeState = structuredClone(preferences);
  const lifecycle = createTransitionController();
  pi.events.on?.("pi:modes:query-busy", (payload: unknown) => {
    if (payload && typeof payload === "object" && "busy" in payload && lifecycle.busy) payload.busy = true;
  });
  let modeGeneration = 0;
  let cuaEnabled = true;
  const availableTools = () => pi.getAllTools()
    .filter(tool => !isComputerUseTool(tool.name) || !tool.exposure || tool.exposure === "direct" || (tool.exposure as string) === "model-only")
    .map(tool => tool.name);
  const applyModeTools = (mode: Mode) => pi.setActiveTools(toolsForMode(mode, availableTools(), cuaEnabled));

  // Set when a mode switch fails and its compensation is incomplete: input
  // stays blocked until a later /mode succeeds. Deliberately separate from
  // modelBlocked so /model and thinking selection cannot clear it.

  const fusionPairLabel = (pair: FusionPair) =>
    `Lead ${pair.lead.provider}/${pair.lead.modelId} (${pair.lead.thinking}); sidekick ${pair.sidekick.provider}/${pair.sidekick.modelId} (${pair.sidekick.thinking}).`;
  const persist = (setDefault = false) => {
    synchronizeFusionModel(state);
    pi.appendEntry("behavior-mode", structuredClone(state));
    const latest = readPreferences(preferencePath);
    latest.models[state.mode] = state.models[state.mode];
    if (usesPersistentSidekick(state.mode)) latest.fusion = structuredClone(state.fusion);
    if (state.hydra && state.hydra !== "off") latest.hydra = state.hydra;
    else delete latest.hydra;
    if (latest.hydra && state.hydraScope) latest.hydraScope = state.hydraScope;
    else delete latest.hydraScope;
    synchronizeFusionModel(latest);
    if (setDefault && state.mode !== "apex-orchestrate") latest.mode = state.mode;
    savePreferences(preferencePath, latest);
  };
  let lastTurnAt = 0;
  const activeHydra = (): ActiveHydraTier | undefined =>
    state.hydra && state.hydra !== "off" ? state.hydra : undefined;
  // Structured pair for non-TUI hosts (desktop over RPC). TUI is skipped so
  // raw JSON never reaches the terminal footer; cleared outside Fusion.
  const publishPair = (ctx: ExtensionContext) => {
    const tier = activeHydra();
    if (ctx.hasUI) {
      ctx.ui.setStatus("mode", formatModeStatus(state));
      const scope = tier && state.hydraScope === "openai" ? "\u00b7jippity" : "";
      ctx.ui.setStatus("hydra", tier ? `hydra:${tier}${scope}` : undefined);
    }
    if (ctx.mode === "tui") return;
    ctx.ui.setStatus("fusion-pair", usesPersistentSidekick(state.mode) && state.fusion ? JSON.stringify(state.fusion) : undefined);
  };
  const announce = () => {
    process.env.PI_BEHAVIOR_MODE = state.mode;
    const tier = activeHydra();
    if (tier) process.env.PI_HYDRA_TIER = tier;
    else delete process.env.PI_HYDRA_TIER;
    if (tier && state.hydraScope) process.env.PI_HYDRA_SCOPE = state.hydraScope;
    else delete process.env.PI_HYDRA_SCOPE;
    process.env.PI_CUA_ENABLED = cuaEnabled ? "1" : "0";
    process.env.PI_CUA_PARENT_PID = String(process.pid);
    writeParentCuaState(cuaEnabled);
    pi.events.emit("pi:modes:changed", { mode: state.mode, fusion: state.fusion, hydra: state.hydra, hydraScope: state.hydraScope, cuaEnabled });
  };
  const idle = (ctx: ExtensionContext) => {
    const query = { busy: !ctx.isIdle() || lifecycle.busy };
    pi.events.emit("pi:modes:query-busy", query);
    if (query.busy) ctx.ui.notify("Stop active agent work before switching modes or UI.", "warning");
    return !query.busy;
  };
  const current = (ctx: ExtensionContext): ModelChoice | undefined => ctx.model ? { provider: ctx.model.provider, modelId: ctx.model.id, thinking: pi.getThinkingLevel() } : undefined;
  async function chooseModel(ctx: ExtensionContext, role: string, previous?: ModelChoice): Promise<ModelChoice | undefined> {
    const model = await pickFusionModel(ctx, role, previous);
    if (!model) return undefined;
    const levels: string[] = [...getSupportedThinkingLevels(model)];
    if (previous && levels.includes(previous.thinking)) levels.sort((a, b) => Number(b === previous.thinking) - Number(a === previous.thinking));
    const thinking = await ctx.ui.select(`${role} thinking level${role.toLowerCase().includes("lead") ? " (high recommended)" : role.toLowerCase().includes("sidekick") ? " (medium/low usually enough)" : ""}`, levels);
    return thinking ? { provider: model.provider, modelId: model.id, thinking } : undefined;
  }
  async function configureFusion(ctx: ExtensionContext): Promise<FusionPair | undefined> {
    const lead = await chooseModel(ctx, "Fusion lead", state.fusion?.lead ?? current(ctx));
    if (!lead) return undefined;
    const sidekick = await chooseModel(ctx, "Fusion sidekick", state.fusion?.sidekick);
    return sidekick ? { lead, sidekick } : undefined;
  }
  async function applyModel(ctx: ExtensionContext, choice?: ModelChoice): Promise<void> {
    if (!choice) return;
    let model = ctx.modelRegistry.find(choice.provider, choice.modelId);
    let selected = model ? await pi.setModel(model) : false;
    if (!selected && ctx.modelRegistry.refresh) {
      const refreshed = await ctx.modelRegistry.refresh({ allowNetwork: false });
      model = ctx.modelRegistry.find(choice.provider, choice.modelId);
      selected = model ? await pi.setModel(model) : false;
      if (!selected) {
        const cause = refreshed?.errors.get(choice.provider)?.message ?? ctx.modelRegistry.getError?.();
        if (cause) throw new Error(`Model unavailable: ${choice.provider}/${choice.modelId}: ${cause}`);
      }
    }
    if (!model) throw new Error(`Model unavailable: ${choice.provider}/${choice.modelId} is not in the model registry.`);
    if (!selected) throw new Error(`Model unavailable: ${choice.provider}/${choice.modelId}; provider authentication is not configured. Check /login.`);
    pi.setThinkingLevel(choice.thinking as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
    choice.thinking = pi.getThinkingLevel();
  }
  function parseEntryTimestampMs(entry: any): number {
    const candidates = [entry?.timestamp, entry?.message?.timestamp];
    for (const raw of candidates) {
      if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
      if (typeof raw === "string" && raw.trim()) {
        const parsed = Date.parse(raw);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
    }
    return 0;
  }
  function isSessionCacheWarm(ctx: ExtensionContext): boolean {
    const entries = ctx.sessionManager?.getBranch?.() ?? [];
    let latestMessageTs = 0;
    let hasMessages = false;
    for (const entry of entries) {
      if (entry?.type === "message") {
        hasMessages = true;
        const ts = parseEntryTimestampMs(entry);
        if (ts > latestMessageTs) latestMessageTs = ts;
      }
    }
    if (!hasMessages) return false;
    const anchorTs = Math.max(lastTurnAt, latestMessageTs);
    if (anchorTs <= 0) return false;
    if (Date.now() - anchorTs > CACHE_TTL_MS) return false;
    return true;
  }
  // The worker circuit breaker cannot see lead errors. Track lead cooldowns
  // by subscription allowance until the provider's reset time.
  const quotaCooldowns = new Map<string, number>();
  let quotaRefreshForced = false;

  // A manual /model pick holds for the user's next run instead of being re-routed.

  const quotaCooling = (provider: string, modelId: string): boolean => {
    const key = quotaKeyForModel(provider, modelId);
    const until = quotaCooldowns.get(key);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    quotaCooldowns.delete(key);
    return false;
  };
  const openCircuitsFor = (keys: Iterable<string>): Set<string> => {
    const open = readOpenCircuits();
    for (const key of keys) {
      const slash = key.indexOf("/");
      if (slash > 0 && quotaCooling(key.slice(0, slash), key.slice(slash + 1))) open.add(key);
    }
    return open;
  };
  function rankForCurrentScope(
    ctx: ExtensionContext,
    tier: ActiveHydraTier,
    signal?: HydraTurnSignalInput,
    cacheWarm = false,
    allowAcp = false,
  ) {
    const scopeProviders = state.hydraScope ? HYDRA_SCOPE_PROVIDERS[state.hydraScope] : undefined;
    const available = ctx.modelRegistry?.getAvailable?.() ?? [];
    const models = scopeProviders ? available.filter((m) => scopeProviders.has(m.provider)) : available;
    const scopedKeys = new Set(
      (ctx.scopedModels ?? []).map(({ model }: any) => `${model.provider}/${model.id}`),
    );
    const catalog = readAaCatalog().models;
    const quota = readQuotaSnapshot();
    const openCircuits = openCircuitsFor(models.map((m) => `${m.provider}/${m.id}`));
    const currentKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
    return rankModelsForHydra({
      models,
      scopedKeys,
      catalog,
      quota,
      openCircuits,
      tier,
      signal,
      currentModelKey: currentKey,
      cacheWarm,
      allowAcp,
      usage: readUsageCounts(),
    });
  }
  let lastQuotaAttempt = 0;
  async function refreshQuotaIfStale(): Promise<void> {
    const now = Date.now();
    const forced = quotaRefreshForced;
    quotaRefreshForced = false;
    // Passive observations must not postpone polling other subscriptions.
    if (!forced && now - lastQuotaAttempt <= QUOTA_STALE_MS) return;
    lastQuotaAttempt = now;
    try { await syncQuotaSnapshot(); }
    catch { /* Keep the last known snapshot when the management API is unavailable. */ }
  }
  let hydraRouteChain: Promise<void> = Promise.resolve();
  let lastJevTurnSignal: HydraTurnSignalInput | undefined;
  let jevRoutedThisTurn = false;
  interface HydraRouteResult {
    summary: string;
    model: string;
    thinking: string;
    score?: number;
    switchedModel: boolean;
  }
  async function routeWithHydra(
    ctx: ExtensionContext,
    tier: ActiveHydraTier,
    signal?: HydraTurnSignalInput,
    forceModelPick = false,
    ownerToken?: number,
  ): Promise<HydraRouteResult | undefined> {
    const generation = modeGeneration;
    let outcome: HydraRouteResult | undefined;
    const run = async () => {
      if (generation !== modeGeneration || activeHydra() !== tier) return;
      const routeToken = ownerToken ?? lifecycle.begin("routing");
      if (routeToken === undefined) return;
      try {
        await refreshQuotaIfStale();
        if (generation !== modeGeneration || activeHydra() !== tier) return;
        signal = isReliableHydraSignal(signal) ? signal : undefined;
        if (!forceModelPick) lastJevTurnSignal = signal;
        if (forceModelPick) lifecycle.manualPin = false;
        if (lifecycle.manualPin && ctx.model) {
          outcome = {
            summary: `${ctx.model.provider}/${ctx.model.id} (${pi.getThinkingLevel()}, manual selection)`,
            model: `${ctx.model.provider}/${ctx.model.id}`,
            thinking: pi.getThinkingLevel(),
            switchedModel: false,
          };
          return;
        }
        const scope = state.hydraScope ? HYDRA_SCOPE_PROVIDERS[state.hydraScope] : undefined;
        const currentKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
        const isFusionSidekickEligible = (sidekick: ModelChoice | undefined, profileTier: ActiveHydraTier): boolean => {
          if (!sidekick) return false;
          if (scope && !scope.has(sidekick.provider)) return false;
          const key = `${sidekick.provider}/${sidekick.modelId}`;
          return quotaMultiplierForModel(sidekick.provider, sidekick.modelId, profileTier, openCircuitsFor([key]), readQuotaSnapshot()).multiplier > 0;
        };
        const acpHealthy = !!ctx.model && !!currentKey && ctx.model.provider === "agy-acp"
          && (!scope || scope.has(ctx.model.provider))
          && quotaMultiplierForModel(ctx.model.provider, ctx.model.id, tier, openCircuitsFor([currentKey]), readQuotaSnapshot()).multiplier > 0;
        if (acpHealthy && !forceModelPick) {
          const nextThinking = signal ? selectThinkingForModel(ctx.model!, tier, signal) : pi.getThinkingLevel();
          if (nextThinking !== pi.getThinkingLevel()) {
            pi.setThinkingLevel(nextThinking as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
            const actualThinking = pi.getThinkingLevel();
            const activeChoice = usesPersistentSidekick(state.mode) ? state.fusion?.lead : state.models[state.mode];
            if (activeChoice) {
              activeChoice.thinking = actualThinking;
              persist();
            }
          }
          outcome = {
            summary: `${currentKey} (${pi.getThinkingLevel()}, sticky ACP lead)`,
            model: currentKey!,
            thinking: pi.getThinkingLevel(),
            switchedModel: false,
          };
          return;
        }
        const cacheWarm = !forceModelPick && isSessionCacheWarm(ctx);
        const ranked = rankForCurrentScope(ctx, tier, signal, cacheWarm);
        const winner = ranked[0];
        // A missing catalog match is not itself evidence that an available model is unhealthy.
        const allowed = (ctx.modelRegistry?.getAvailable?.() ?? []).filter(m =>
          hydraRoutable(m.provider) && (!scope || scope.has(m.provider)));
        const scopedKeys = new Set((ctx.scopedModels ?? []).map(({ model }: any) => `${model.provider}/${model.id}`));
        const scoped = allowed.filter(m => scopedKeys.has(`${m.provider}/${m.id}`));
        const pool = scoped.length ? scoped : allowed;
        const eligible = !!currentKey && !!ctx.model && pool.some(m => `${m.provider}/${m.id}` === currentKey) &&
          quotaMultiplierForModel(ctx.model.provider, ctx.model.id, tier, openCircuitsFor([currentKey]), readQuotaSnapshot()).multiplier > 0;
        if (!winner) {
          if (eligible && ctx.model) outcome = { summary: `${currentKey} (${pi.getThinkingLevel()}, held)`, model: currentKey!, thinking: pi.getThinkingLevel(), switchedModel: false };
          return;
        }
        const holdUncertain = !forceModelPick && !signal && eligible;
        const currentRanked = currentKey ? ranked.find((c) => c.key === currentKey ||
          (ctx.model?.id.startsWith("muse-") && c.key === `${currentKey}-contributor`)) : undefined;
        const shallowTurn = !!signal && (signal.domain === "fast_edit" || signal.reasoningDepth < 1.75);
        const capableForShallow = shallowTurn && (currentRanked?.aa.codingScore ?? 0) >= 40;
        // Keep the lead model session-sticky while its cache is warm and it remains
        // eligible and meets the task's quality floor (or is a capable model on a
        // shallow turn where speed weights would otherwise down-shift to a fast model);
        // modulate thinking effort per turn.
        const shouldSwitchModel = !holdUncertain && (
          forceModelPick ||
          !cacheWarm ||
          !currentKey ||
          !currentRanked ||
          (signal !== undefined && !currentRanked.meetsQuality && !capableForShallow) ||
          (ctx.model?.id.startsWith("muse-") && winner.key === `${currentKey}-contributor`));

        const prevState = structuredClone(state);
        const prevModel = current(ctx);
        const prevPreferences = readPreferences(preferencePath);
        let rollback: (() => Promise<void>) | undefined;
        try {
          if (shouldSwitchModel && winner.key !== currentKey) {
            const choice: ModelChoice = {
              provider: winner.model.provider,
              modelId: winner.model.id,
              thinking: winner.recommendedThinking,
            };
            const stagedChoice = structuredClone(choice);
            await applyModel(ctx, stagedChoice);
            choice.thinking = stagedChoice.thinking;

            if (usesPersistentSidekick(state.mode)) {
              const sidekickProfile = subagentHydraProfile("sidekick", tier);
              const sidekickRanked = rankForCurrentScope(
                ctx,
                sidekickProfile.tier,
                sidekickProfile.signal,
                false,
                true,
              );
              const sidekickWinner = sidekickRanked[0] ?? winner;
              const existingSidekick = state.fusion?.sidekick;
              const nextPair: FusionPair = {
                lead: choice,
                // Keep an existing sidekick only while it satisfies the active Hydra scope and remains healthy.
                sidekick: isFusionSidekickEligible(existingSidekick, sidekickProfile.tier)
                  ? existingSidekick!
                  : {
                    provider: sidekickWinner.model.provider,
                    modelId: sidekickWinner.model.id,
                    thinking: sidekickWinner.recommendedThinking,
                  },
              };
              const request: {
                fusion: FusionPair;
                acknowledged?: boolean;
                error?: string;
                promise?: Promise<void>;
                rollback?: () => Promise<void>;
              } = {
                fusion: structuredClone(nextPair),
              };
              pi.events.emit("pi:fusion:configure", request);
              if (!request.acknowledged) {
                throw new Error(`${labels[state.mode]} runtime did not acknowledge sidekick configuration.`);
              }
              rollback = request.rollback;
              if (request.promise) await request.promise;
              if (request.error) throw new Error(request.error);
              state.fusion = nextPair;
            }

            state.models[state.mode] = choice;
            persist();
            publishPair(ctx);
            outcome = {
              summary: `${winner.key} (${choice.thinking}, score ${winner.finalScore.toFixed(2)})`,
              model: winner.key,
              thinking: choice.thinking,
              score: winner.finalScore,
              switchedModel: true,
            };
            return;
          }

          // Keep current lead model and dynamically adjust thinking effort.
          const activeModel = ctx.model ?? winner.model;
          const activeKey = `${activeModel.provider}/${activeModel.id}`;
          const activeScore = ranked.find((c) => c.key === activeKey ||
            (activeModel.id.startsWith("muse-") && c.key === `${activeKey}-contributor`))?.finalScore;
          const nextThinking = holdUncertain ? pi.getThinkingLevel() : selectThinkingForModel(activeModel, tier, signal);
          if (nextThinking !== pi.getThinkingLevel()) {
            pi.setThinkingLevel(nextThinking as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
            const actualThinking = pi.getThinkingLevel();
            const activeChoice = usesPersistentSidekick(state.mode) ? state.fusion?.lead : state.models[state.mode];
            if (activeChoice) {
              activeChoice.thinking = actualThinking;
              persist();
            }
          }
          // The lead held, but an active Hydra scope or quota/circuit cooldown may invalidate the Fusion sidekick.
          if (usesPersistentSidekick(state.mode) && state.fusion) {
            const sidekickProfile = subagentHydraProfile("sidekick", tier);
            if (!isFusionSidekickEligible(state.fusion.sidekick, sidekickProfile.tier)) {
              const sidekickRanked = rankForCurrentScope(
                ctx,
                sidekickProfile.tier,
                sidekickProfile.signal,
                false,
                true,
              );
              const outOfScope = Boolean(scope && !scope.has(state.fusion.sidekick.provider));
              const sidekickWinner = sidekickRanked[0] ?? (outOfScope ? winner : undefined);
              if (sidekickWinner) {
                const nextPair: FusionPair = {
                  lead: { provider: activeModel.provider, modelId: activeModel.id, thinking: pi.getThinkingLevel() },
                  sidekick: {
                    provider: sidekickWinner.model.provider,
                    modelId: sidekickWinner.model.id,
                    thinking: sidekickWinner.recommendedThinking,
                  },
                };
                const request: {
                  fusion: FusionPair;
                  acknowledged?: boolean;
                  error?: string;
                  promise?: Promise<void>;
                  rollback?: () => Promise<void>;
                } = { fusion: structuredClone(nextPair) };
                pi.events.emit("pi:fusion:configure", request);
                if (!request.acknowledged) {
                  throw new Error(`${labels[state.mode]} runtime did not acknowledge sidekick configuration.`);
                }
                rollback = request.rollback;
                if (request.promise) await request.promise;
                if (request.error) throw new Error(request.error);
                state.fusion = nextPair;
                persist();
              }
            }
          }
          publishPair(ctx);
          const actualThinking = pi.getThinkingLevel();
          outcome = {
            summary: `${activeKey} (${actualThinking}, ${activeScore === undefined ? "held; no AA score" : `score ${activeScore.toFixed(2)}`})`,
            model: activeKey,
            thinking: actualThinking,
            score: activeScore,
            switchedModel: false,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const failures: string[] = [];
          try { await rollback?.(); }
          catch (rollbackError) { failures.push(`sidekick rollback: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`); }
          const repairTarget = usesPersistentSidekick(prevState.mode) ? prevState.fusion?.lead : prevState.models[prevState.mode];
          try {
            await applyModel(ctx, repairTarget ? structuredClone(repairTarget) : (prevModel ? structuredClone(prevModel) : undefined));
          } catch (modelError) {
            failures.push(`model restore: ${modelError instanceof Error ? modelError.message : String(modelError)}`);
          }
          state = prevState;
          try {
            const latest = readPreferences(preferencePath);
            latest.models[prevState.mode] = prevPreferences.models[prevState.mode];
            latest.fusion = prevPreferences.fusion;
            savePreferences(preferencePath, latest);
          } catch (prefsError) { failures.push(`preferences restore: ${String(prefsError)}`); }
          try { pi.appendEntry("behavior-mode", structuredClone(prevState)); }
          catch (entryError) { failures.push(`session entry: ${entryError instanceof Error ? entryError.message : String(entryError)}`); }
          try { publishPair(ctx); } catch { /* cosmetic */ }
          if (failures.length) {
            lifecycle.recoveryBlocked = `Hydra routing in ${labels[prevState.mode]} failed (${message}) and recovery is incomplete: ${failures.join("; ")}. Retry /mode when ready.`;
            ctx.ui.notify(lifecycle.recoveryBlocked, "error");
          } else {
            ctx.ui.notify(`Hydra routing failed (${message}); restored ${labels[prevState.mode]} model.`, "error");
          }
          outcome = undefined;
        }
      } finally { if (ownerToken === undefined) lifecycle.end(routeToken); }
    };
    const next = hydraRouteChain.then(run, run);
    hydraRouteChain = next.then(() => undefined, () => undefined);
    await next;
    return outcome;
  }
  async function switchMode(mode: Mode, ctx: ExtensionContext, pair?: FusionPair): Promise<void> {
    if (!idle(ctx)) return;
    if (usesPersistentSidekick(mode) && !pair && !state.fusion) {
      pair = await configureFusion(ctx);
      if (!pair) return;
    }
    if (!idle(ctx)) return;
    const nextFusion = pair ?? state.fusion;
    if (usesPersistentSidekick(mode) && !nextFusion) {
      ctx.ui.notify(`${labels[mode]} sidekick configuration is unavailable.`, "error");
      return;
    }
    // Stage the full next state and every handle needed to restore coherent
    // behavior. Nothing observable applies until the sequence below runs:
    // announce (tool advertisement, sidekick parking, env) stays last.
    const prevState = structuredClone(state);
    const prevModel = current(ctx);
    const prevActiveTools = [...pi.getActiveTools()];
    // The prefs file must be readable before mutation: recovery rewrites our
    // default from this snapshot, and an unreadable file aborts the switch.
    let prevPrefs: Preferences;
    try {
      prevPrefs = readPreferences(preferencePath);
    } catch (prefsError) {
      ctx.ui.notify(`Mode preferences unreadable (${prefsError instanceof Error ? prefsError.message : String(prefsError)}); switch aborted before any change.`, "error");
      return;
    }
    const nextState = structuredClone(state);
    if (prevModel && !lifecycle.recoveryBlocked && !lifecycle.modelBlocked) nextState.models[nextState.mode] = structuredClone(prevModel);
    if (!nextState.models[mode] && prevModel) nextState.models[mode] = structuredClone(prevModel);
    nextState.mode = mode;
    nextState.fusion = structuredClone(nextFusion);
    if (mode === "utopia") {
      nextState.hydra = activeHydra() ?? "high";
      if (!state.hydra || state.hydra === "off") delete nextState.hydraScope;
    } else {
      delete nextState.hydra;
      delete nextState.hydraScope;
    }
    // Hydra owns lead selection: keep the current (cache-warm) model and let the
    // route below hold or replace it, instead of flashing a stale slot model.
    const hydraOwnsLead = !usesPersistentSidekick(mode) && !!nextState.hydra && !!prevModel && !lifecycle.modelBlocked && !lifecycle.recoveryBlocked;
    if (hydraOwnsLead) nextState.models[mode] = structuredClone(prevModel);
    const targetModel = usesPersistentSidekick(mode) ? nextFusion?.lead : hydraOwnsLead ? undefined : nextState.models[mode];
    let persisted = false;
    let rollback: (() => Promise<void>) | undefined;
    const prevBlocked = lifecycle.recoveryBlocked;
    const switchToken = lifecycle.begin("switching");
    if (switchToken === undefined) return;
    modeGeneration++;
    try {
      // Apply to a staged copy and record the actual (possibly clamped) Pi
      // thinking level, so persisted state agrees with reality.
      const stagedTarget = targetModel ? structuredClone(targetModel) : undefined;
      await applyModel(ctx, stagedTarget);
      if (stagedTarget) {
        if (usesPersistentSidekick(mode) && nextState.fusion) nextState.fusion.lead.thinking = stagedTarget.thinking;
        else if (nextState.models[mode]) nextState.models[mode]!.thinking = stagedTarget.thinking;
      }
      rollback = undefined;
      if (usesPersistentSidekick(mode) && nextFusion) {
        // Explicit handshake: the bus swallows listener exceptions, so a
        // missing synchronous acknowledgement is itself a failure.
        const request: { fusion: FusionPair; acknowledged?: boolean; error?: string; promise?: Promise<void>; rollback?: () => Promise<void> } = { fusion: structuredClone(nextState.fusion!) };
        pi.events.emit("pi:fusion:configure", request);
        if (!request.acknowledged) throw new Error(`${labels[mode]} runtime did not acknowledge sidekick configuration. Retry or choose a replacement.`);
        rollback = request.rollback;
        if (request.promise) await request.promise;
        if (request.error) throw new Error(request.error);
      }
      state = nextState;
      applyModeTools(mode);
      persist(true);
      persisted = true;
      announce();
      lifecycle.modelBlocked = false;
      lifecycle.recoveryBlocked = false;
      ctx.ui.setStatus("mode", formatModeStatus(state));
      publishPair(ctx);
      const switchedHydra = activeHydra();
      const routed = switchedHydra ? await routeWithHydra(ctx, switchedHydra, undefined, false, switchToken) : undefined;
      const identity = usesPersistentSidekick(mode) && state.fusion
        ? ` ${fusionPairLabel(state.fusion)}`
        : routed
          ? ` Hydra (${switchedHydra}): ${routed.summary}.`
          : "";
      ctx.ui.notify(`Mode: ${labels[mode]}. ${mode === "apex-orchestrate" ? "Current session only." : "Default for new sessions updated."}${identity}`, "info");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Compensate in reverse order. Every step reports; none fail silently.
      const failures: string[] = [];
      try { await rollback?.(); }
      catch (rollbackError) { failures.push(`sidekick rollback: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`); }
      // Repair from the persisted desired lead, not the possibly
      // half-applied actual model: current() may reflect a failed apply.
      const repairTarget = usesPersistentSidekick(prevState.mode) ? prevState.fusion?.lead : prevState.models[prevState.mode];
      try { await applyModel(ctx, repairTarget ? structuredClone(repairTarget) : (prevModel ? structuredClone(prevModel) : undefined)); }
      catch (modelError) { failures.push(`model restore: ${modelError instanceof Error ? modelError.message : String(modelError)}`); }
      try { pi.setActiveTools(prevActiveTools); }
      catch (toolsError) { failures.push(`tool restore: ${toolsError instanceof Error ? toolsError.message : String(toolsError)}`); }
      state = prevState;
      try { announce(); }
      catch (announceError) { failures.push(`announce: ${announceError instanceof Error ? announceError.message : String(announceError)}`); }
      // Compensation branch entry so the session reflects restored reality.
      // The prefs file saves atomically (tmp+rename), so it is either fully
      // updated or untouched: rewrite our default only when our save landed,
      // re-reading latest first to preserve unrelated concurrent changes.
      try { pi.appendEntry("behavior-mode", structuredClone(prevState)); }
      catch (entryError) { failures.push(`session entry: ${entryError instanceof Error ? entryError.message : String(entryError)}`); }
      if (persisted) {
        try {
          const latest = readPreferences(preferencePath);
          latest.mode = prevPrefs.mode;
          if (prevPrefs.hydra && prevPrefs.hydra !== "off") latest.hydra = prevPrefs.hydra;
          else delete latest.hydra;
          if (latest.hydra && prevPrefs.hydraScope) latest.hydraScope = prevPrefs.hydraScope;
          else delete latest.hydraScope;
          if (prevPrefs.models[mode] !== undefined) latest.models[mode] = structuredClone(prevPrefs.models[mode]) as ModelChoice;
          else delete latest.models[mode];
          if (usesPersistentSidekick(mode)) {
            if (prevPrefs.fusion !== undefined) latest.fusion = structuredClone(prevPrefs.fusion);
            else delete latest.fusion;
          }
          savePreferences(preferencePath, latest);
        } catch (prefsError) { failures.push(`preferences restore: ${prefsError instanceof Error ? prefsError.message : String(prefsError)}`); }
      }
      // A preexisting block survives until a SUCCESSFUL switch, not merely a
      // cleanly compensated failure.
      if (failures.length) {
        lifecycle.recoveryBlocked = `Mode switch to ${labels[mode]} failed (${message}) and recovery is incomplete: ${failures.join("; ")}. Retry /mode when ready.`;
      } else if (prevBlocked) {
        lifecycle.recoveryBlocked = prevBlocked;
      } else {
        lifecycle.recoveryBlocked = false;
      }
      try { ctx.ui.setStatus("mode", formatModeStatus(prevState)); publishPair(ctx); } catch { /* cosmetic */ }
      let note = `Mode switch to ${labels[mode]} failed (${message}); restored ${labels[prevState.mode]}.`;
      if (typeof lifecycle.recoveryBlocked === "string") {
        note = failures.length ? lifecycle.recoveryBlocked : `${note} Prior recovery block still in effect: ${lifecycle.recoveryBlocked}`;
      }
      ctx.ui.notify(note, "error");
    } finally { lifecycle.end(switchToken); }
  }
  async function configureHydra<T>(ctx: ExtensionContext, change: (token: number) => Promise<T>): Promise<{ value: T } | undefined> {
    if (!idle(ctx)) return;
    const token = lifecycle.begin("switching");
    if (token === undefined) return;
    modeGeneration++;
    const previous = structuredClone(state);
    const previousPin = lifecycle.manualPin;
    let saved: Preferences | undefined;
    try {
      saved = readPreferences(preferencePath);
      state = structuredClone(state);
      return { value: await change(token) };
    } catch (error) {
      const failures: string[] = [];
      state = previous;
      lifecycle.manualPin = previousPin;
      try { announce(); } catch (restoreError) { failures.push(`announcement: ${String(restoreError)}`); }
      try { pi.appendEntry("behavior-mode", structuredClone(previous)); }
      catch (restoreError) { failures.push(`session entry: ${String(restoreError)}`); }
      if (saved) {
        try {
          const latest = readPreferences(preferencePath);
          latest.hydra = saved.hydra;
          latest.hydraScope = saved.hydraScope;
          latest.models[previous.mode] = saved.models[previous.mode];
          latest.fusion = saved.fusion;
          savePreferences(preferencePath, latest);
        } catch (restoreError) { failures.push(`preferences: ${String(restoreError)}`); }
      }
      try { publishPair(ctx); } catch { /* cosmetic */ }
      if (failures.length) lifecycle.recoveryBlocked = `Hydra configuration recovery incomplete: ${failures.join("; ")}. Retry /mode.`;
      ctx.ui.notify(`Hydra configuration failed (${String(error)}).${failures.length ? ` ${lifecycle.recoveryBlocked}` : " Previous configuration restored."}`, "error");
      return;
    } finally { lifecycle.end(token); }
  }
  async function handleHydraCommand(subArgs: string[], ctx: ExtensionContext): Promise<void> {
    let sub = subArgs[0]?.toLowerCase() ?? "";
    if (!sub) {
      const currentTier = state.hydra ?? "off";
      const options = [
        ...HYDRA_TIERS.map(t => `${t} — ${t === "off" ? "Disable automatic stats routing" : `Hydra ${t} effort routing`}${t === currentTier ? " (active)" : ""}`),
        "status — Show ranked AA models, quota health, and current selection",
        "sync — Refresh Artificial Analysis metrics and native subscription quotas",
      ];
      const picked = await ctx.ui.select("Hydra model router", options);
      if (!picked) return;
      sub = picked.split(" — ")[0]!;
    }
    if (sub === "sync") {
      try {
        const aa = await syncAaCatalog();
        const q = await syncQuotaSnapshot();
        ctx.ui.notify(`Hydra synced: ${aa.models.length} AA models (${aa.source}); ${q.note}.`, "info");
      } catch (err) {
        ctx.ui.notify(`Hydra sync failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
      return;
    }
    if (sub === "status") {
      await refreshQuotaIfStale();
      const tier: ActiveHydraTier = activeHydra() ?? "high";
      const aaSnap = readAaCatalog();
      const quotaSnap = readQuotaSnapshot();
      const openCircuits = readOpenCircuits();
      const ranked = rankForCurrentScope(ctx, tier, undefined, isSessionCacheWarm(ctx));
      const top = ranked.slice(0, 4).map((r, idx) =>
        `${idx + 1}. ${r.key} (${r.recommendedThinking}) score=${r.finalScore.toFixed(2)} [code=${r.aa.codingScore.toFixed(0)} intel=${(r.aa.intelligenceIndex ?? 0).toFixed(0)}${typeof r.aa.designArenaElo === "number" ? ` da=${r.aa.designArenaElo.toFixed(0)}` : ""} tps=${(r.aa.outputSpeedTps ?? 0).toFixed(0)} $${(r.aa.blendedPricePer1m ?? 0).toFixed(2)}${r.quotaReason ? ` ${r.quotaReason}` : ""}]`
      );
      const now = Date.now();
      const age = (timestamp: unknown) => typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0 && timestamp <= now
        ? `${Math.floor((now - timestamp) / 60_000)}m` : "unknown";
      const aaStale = !Number.isFinite(aaSnap.updatedAt) || aaSnap.updatedAt <= 0 || aaSnap.updatedAt > now || now - aaSnap.updatedAt > AA_STALE_MS;
      const quotaStale = !Number.isFinite(quotaSnap.updatedAt) || quotaSnap.updatedAt <= 0 || quotaSnap.updatedAt > now || now - quotaSnap.updatedAt > QUOTA_STALE_MS;
      const header = `Hydra: ${state.hydra ?? "off"}${state.hydraScope ? ` [${state.hydraScope} only]` : ""} (previewing tier=${tier}, AA=${aaSnap.source} snapshot age=${age(aaSnap.updatedAt)}${aaStale ? " stale/last-known" : ""} ${aaSnap.models.length} models, quota=${quotaSnap.source} snapshot age=${age(quotaSnap.updatedAt)}${quotaStale ? " stale/last-known" : ""}, openCircuits=${openCircuits.size})`;
      const quotaDetails = Object.entries({ ...quotaSnap.providers, ...quotaSnap.models }).map(([family, entry]) => {
        const observed = entry.remainingObservedAt === undefined ? quotaSnap.updatedAt : entry.remainingObservedAt;
        const raw = typeof entry.remainingPercent === "number" && Number.isFinite(entry.remainingPercent) ? `${entry.remainingPercent}%` : "unknown";
        const slash = family.indexOf("/");
        const stale = entry.remainingPercent != null && quotaRemainingForModel(slash < 0 ? family : family.slice(0, slash), slash < 0 ? "" : family.slice(slash + 1), quotaSnap) === null;
        return `${family}: ${raw} age=${age(observed)}${stale ? " stale/last-known (ignored)" : ""}${entry.disabled ? " disabled (last-known)" : ""}${entry.inCooldown ? " cooldown (last-known)" : ""}`;
      });
      const usage = Object.entries(readUsageCounts()).sort((a, b) => b[1] - a[1]);
      const usageLine = `24h calls: (not cost) ${usage.length ? usage.map(([family, n]) => `${family} ${n}`).join(", ") : "none"}`;
      ctx.ui.notify([header, ...(quotaDetails.length ? [`Quota: ${quotaDetails.join("; ")}`] : []), usageLine, ...(top.length ? top : ["No matching AA models in current provider scope."])].join("\n"), "info");
      return;
    }
    if (sub === "on" || sub === "toggle") {
      sub = activeHydra() ? "off" : "high";
    }
    if (!isHydraTier(sub)) {
      ctx.ui.notify("Usage: /mode hydra [off|standard|high|max|status|sync]", "warning");
      return;
    }
    try {
      readPreferences(preferencePath);
    } catch (prefsError) {
      ctx.ui.notify(`Mode preferences unreadable (${prefsError instanceof Error ? prefsError.message : String(prefsError)}); switch aborted before any change.`, "error");
      return;
    }
    const nextTier: HydraTier = sub;
    const configured = await configureHydra(ctx, async token => {
      state.hydra = nextTier === "off" ? undefined : nextTier;
      if (nextTier === "off") delete state.hydraScope;
      persist();
      announce();
      publishPair(ctx);
      return nextTier === "off"
        ? undefined
        : routeWithHydra(ctx, nextTier, undefined, !(ctx.model?.provider === "agy-acp" && !state.hydraScope), token);
    });
    if (!configured) return;
    const picked = configured.value;
    ctx.ui.notify(nextTier === "off"
      ? "Hydra model router: off (using pinned mode model)."
      : `Hydra model router: ${nextTier}.${picked ? ` Selected ${picked.summary}.` : " No matching AA model available in current scope; keeping active model."}`, "info");
  }

  pi.registerCommand("mode", {
    description: "Switch Pi, Apex, Apex Orchestrate, Fusion, Work, or Hydra (/mode hydra [off|standard|high|max|status|sync]); /mode configure edits the pair",
    handler: async (args, ctx) => {
      if (!idle(ctx)) return;
      let value = args.trim().toLowerCase();
      const parts = args.trim().split(/\s+/).filter(Boolean);
      if (parts[0]?.toLowerCase() === "hydra") {
        await handleHydraCommand(parts.slice(1), ctx);
        return;
      }
      if (value.split(/\s+/)[0] === "fusion-set") {
        const parts = args.trim().split(/\s+/);
        const [, role, field, selection] = parts;
        if (parts.length !== 4 || (role !== "lead" && role !== "sidekick") || (field !== "model" && field !== "thinking")) {
          ctx.ui.notify("Usage: /mode fusion-set <lead|sidekick> model <provider>/<modelId> or /mode fusion-set <lead|sidekick> thinking <level>", "warning");
          return;
        }
        if (state.mode !== "fusion" || !state.fusion) {
          ctx.ui.notify("Fusion pair changes require an active, configured Fusion mode.", "warning");
          return;
        }
        const pair = structuredClone(state.fusion);
        const choice = pair[role];
        const slash = selection.indexOf("/");
        const provider = field === "model" ? selection.slice(0, slash) : choice.provider;
        const modelId = field === "model" ? selection.slice(slash + 1) : choice.modelId;
        const model = ctx.modelRegistry.getAvailable().find(model => model.provider === provider && model.id === modelId);
        if ((field === "model" && slash <= 0) || !model) {
          ctx.ui.notify(`Model unavailable: ${field === "model" ? selection : `${provider}/${modelId}`}. Choose an available configured model.`, "error");
          return;
        }
        if (field === "thinking") {
          const levels: string[] = getSupportedThinkingLevels(model);
          if (!levels.includes(selection)) {
            ctx.ui.notify(`Unsupported thinking level: ${selection}. Supported: ${levels.join(", ")}.`, "error");
            return;
          }
          choice.thinking = selection;
        } else {
          choice.provider = model.provider;
          choice.modelId = model.id;
          choice.thinking = clampThinkingLevel(model, choice.thinking as Parameters<typeof clampThinkingLevel>[1]);
        }
        await switchMode("fusion", ctx, pair);
        return;
      }
      if (value === "configure") {
        if (state.mode === "work") {
          ctx.ui.notify("Work mode has no lead/sidekick pair to configure \u2014 it dispatches strategist, researcher, author, and clerk. Switch to Fusion to configure a pair.", "info");
          return;
        }
        const pair = await configureFusion(ctx);
        if (pair) await switchMode("fusion", ctx, pair);
        return;
      }
      if (!value) {
        const hydraSuffix = activeHydra() ? ` (active: ${activeHydra()})` : "";
        const selected = await ctx.ui.select("Behavior mode", [
          ...MODES.map(mode => `${mode} — ${labels[mode]}`),
          `hydra — Hydra stats router${hydraSuffix}`,
        ]);
        if (!selected) return;
        value = selected.split(" — ")[0];
        if (value === "hydra") {
          await handleHydraCommand([], ctx);
          return;
        }
      }
      if (!isMode(value)) { ctx.ui.notify("Usage: /mode [pi|apex|apex-orchestrate|fusion|utopia|work|hydra|configure]", "warning"); return; }
      await switchMode(value, ctx);
    },
  });
  pi.registerCommand("jippity", {
    description: "Hydra routing restricted to OpenAI (ChatGPT) models: /jippity [on|off]",
    handler: async (args, ctx) => {
      if (!idle(ctx)) return;
      const value = args.trim().toLowerCase();
      if (!["", "toggle", "on", "off"].includes(value)) { ctx.ui.notify("Usage: /jippity [on|off]", "warning"); return; }
      const enable = value === "on" || ((value === "" || value === "toggle") && state.hydraScope !== "openai");
      try {
        readPreferences(preferencePath);
      } catch (prefsError) {
        ctx.ui.notify(`Mode preferences unreadable (${prefsError instanceof Error ? prefsError.message : String(prefsError)}); switch aborted before any change.`, "error");
        return;
      }
      const configured = await configureHydra(ctx, async token => {
        let activationPrev: { hydra: HydraTier | undefined; hydraScope: HydraScope | undefined } | undefined;
        if (enable) {
          const tier = activeHydra() ?? "high";
          // Reject activation when the OpenAI pool is empty: enabling first and
          // keeping the current model would silently run out of scope.
          const prevHydra = state.hydra;
          const prevScope = state.hydraScope;
          activationPrev = { hydra: prevHydra, hydraScope: prevScope };
          state.hydra = tier;
          state.hydraScope = "openai";
          const ranked = rankForCurrentScope(ctx, tier, undefined, false);
          if (ranked.length === 0) {
            state.hydra = prevHydra;
            if (prevScope) state.hydraScope = prevScope;
            else delete state.hydraScope;
            ctx.ui.notify("Jippity unavailable: no OpenAI model is available to Hydra (check ChatGPT sign-in, quota, or open circuits). Scope not enabled; current routing unchanged.", "error");
            return;
          }
        } else {
          delete state.hydraScope;
        }
        persist();
        announce();
        publishPair(ctx);
        const tier = activeHydra();
        const picked = tier ? await routeWithHydra(ctx, tier, undefined, true, token) : undefined;
        if (enable && !picked && activationPrev) {
          // Routing failed and rolled the model/pair back: undo the scope
          // activation too, so status, env, and preferences never advertise
          // OpenAI-only routing while an out-of-scope model serves.
          state.hydra = activationPrev.hydra;
          if (activationPrev.hydraScope) state.hydraScope = activationPrev.hydraScope;
          else delete state.hydraScope;
          persist();
          announce();
          publishPair(ctx);
          ctx.ui.notify("Jippity activation failed; scope not enabled and previous routing restored. See the Hydra routing error above.", "error");
          return;
        }
        return { tier, picked };
      });
      if (!configured?.value) return;
      const { tier, picked } = configured.value;
      const label = enable ? `Jippity: Hydra ${tier} on OpenAI models only.` : `Jippity off: Hydra ${tier ?? "off"} across all subscriptions.`;
      ctx.ui.notify(`${label}${picked ? ` Selected ${picked.summary}.` : tier ? " No matching OpenAI model available; keeping active model." : ""}`, "info");
    },
  });
  pi.registerCommand("orchestrate", {
    description: "Shortcut for Apex / Apex Orchestrate",
    handler: async (args, ctx) => {
      const value = args.trim().toLowerCase();
      if (!["", "toggle", "on", "off"].includes(value)) { ctx.ui.notify("Usage: /orchestrate [on|off]", "warning"); return; }
      await switchMode(value === "on" || ((value === "" || value === "toggle") && state.mode !== "apex-orchestrate") ? "apex-orchestrate" : "apex", ctx);
    },
  });
  pi.registerCommand("cua", {
    description: "Toggle @amaster.ai/pi-computer-use tools in active model context: /cua [on|off|toggle]",
    handler: async (args, ctx) => {
      const value = args.trim().toLowerCase();
      if (!["", "toggle", "on", "off"].includes(value)) { ctx.ui.notify("Usage: /cua [on|off|toggle]", "warning"); return; }
      if (!idle(ctx)) return;
      const nextCua = value === "on" || ((value === "" || value === "toggle") && !cuaEnabled);
      try {
        writeParentCuaState(nextCua);
      } catch (error) {
        ctx.ui.notify(`Failed to sync /cua state (${error instanceof Error ? error.message : String(error)}); state unchanged.`, "error");
        return;
      }
      cuaEnabled = nextCua;
      process.env.PI_CUA_ENABLED = cuaEnabled ? "1" : "0";
      process.env.PI_CUA_PARENT_PID = String(process.pid);
      const active = pi.getActiveTools();
      pi.setActiveTools(toolsForMode(state.mode, cuaEnabled
        ? [...new Set([...active, ...availableTools().filter(isComputerUseTool)])]
        : active, cuaEnabled));
      if (ctx.hasUI) ctx.ui.setStatus("cua", cuaEnabled ? "cua:on" : undefined);
      ctx.ui.notify(
        cuaEnabled
          ? "Computer-use tools enabled in active toolset."
          : "Computer-use execution disabled; discovery remains available (use /cua on when needed).",
        "info",
      );
    },
  });
  pi.on("tool_call", (event) => {
    if (!cuaEnabled && isComputerUseTool(event.toolName)) {
      return { block: true, reason: "Computer-use execution is off. Ask the user to enable /cua on first." };
    }
    return undefined;
  });
  pi.on("session_start", async (event, ctx) => {
    const restoreToken = await lifecycle.acquire("restoring");
    modeGeneration++;
    try {
      cuaEnabled = true;
      if (ctx.hasUI) ctx.ui.setStatus("cua", "cua:on");
      preferences = readPreferences(preferencePath);
      lifecycle.recoveryBlocked = false;
      lastTurnAt = 0;
      lastJevTurnSignal = undefined;
      jevRoutedThisTurn = false;
      lifecycle.manualPin = false;
      const entries = ctx.sessionManager.getBranch();
      const fresh = event.reason === "new" || (event.reason === "startup" && !entries.some(entry => entry.type === "message"));
      state = synchronizeFusionModel(restoreMode(entries, preferences, fresh));
      const cliModelOverride = event.reason === "startup" && !usesPersistentSidekick(state.mode) && hasCliFlag(process.argv, "--model") && Boolean(ctx.model);
      const cliThinkingOverride = event.reason === "startup" && !usesPersistentSidekick(state.mode) && hasCliFlag(process.argv, "--thinking");
      if (cliModelOverride && ctx.model) {
        const thinking = cliThinkingOverride ? pi.getThinkingLevel() : (state.models[state.mode]?.thinking ?? pi.getThinkingLevel());
        state.models[state.mode] = { provider: ctx.model.provider, modelId: ctx.model.id, thinking };
      } else if (cliThinkingOverride && state.models[state.mode]) {
        state.models[state.mode]!.thinking = pi.getThinkingLevel();
      }
      lifecycle.modelBlocked = usesPersistentSidekick(state.mode) && !state.fusion
        ? "Fusion pair configuration is unavailable. Run /mode configure."
        : false;
      // Restore through a clone: applyModel records the actual (possibly
      // clamped) Pi level on its input, which must not overwrite the stored
      // desired choice that a later switch recovery repairs from.
      const restoreChoice = usesPersistentSidekick(state.mode) ? state.fusion?.lead : state.models[state.mode];
      try { await applyModel(ctx, restoreChoice ? structuredClone(restoreChoice) : undefined); }
      catch (error) {
        lifecycle.modelBlocked = `Could not restore ${labels[state.mode]} mode: ${error instanceof Error ? error.message : String(error)} Retry /mode ${state.mode} or explicitly select a replacement with /model.`;
        ctx.ui.notify(lifecycle.modelBlocked, "error");
      }
      applyModeTools(state.mode);
      announce();
      if (cliModelOverride || cliThinkingOverride) persist();
      else pi.appendEntry("behavior-mode", structuredClone(state));
      if (ctx.hasUI) ctx.ui.setStatus("mode", formatModeStatus(state));
      publishPair(ctx);
      const startupHydra = activeHydra();
      if (startupHydra && !cliModelOverride) {
        // AA metrics can refresh in the background; quota must be known before routing.
        const aaSnap = readAaCatalog();
        if (Date.now() - aaSnap.updatedAt > AA_STALE_MS) {
          syncAaCatalog().catch(() => undefined);
        }
        const forcePick = (fresh || !isSessionCacheWarm(ctx)) && !(ctx.model?.provider === "agy-acp" && !state.hydraScope);
        const routed = await routeWithHydra(ctx, startupHydra, undefined, forcePick, restoreToken);
        if (routed?.switchedModel) lifecycle.modelBlocked = false;
      }
    } catch (error) {
      lifecycle.recoveryBlocked = `Session mode restore incomplete (${String(error)}). Retry /mode.`;
      ctx.ui.notify(lifecycle.recoveryBlocked, "error");
    } finally { lifecycle.end(restoreToken); }
  });
  pi.events.on?.("pi:jev:turn-signal", (payload: unknown) => {
    const generation = modeGeneration;
    const tier = activeHydra();
    if (!tier || !payload || typeof payload !== "object") return;
    const rec = payload as HydraTurnSignalInput & {
      ctx?: ExtensionContext;
      promise?: Promise<void>;
      selectedModel?: string;
      selectedThinking?: string;
      score?: number;
      switchedModel?: boolean;
      summary?: string;
    };
    if (!rec.ctx) return;
    rec.promise = routeWithHydra(rec.ctx, tier, {
      reasoningDepth: rec.reasoningDepth,
      depthConfidence: rec.depthConfidence,
      domain: rec.domain,
      domainConfidence: rec.domainConfidence,
    }, false).then((res) => {
      if (generation !== modeGeneration) return;
      lastTurnAt = Date.now();
      if (res) {
        jevRoutedThisTurn = true;
        rec.selectedModel = res.model;
        rec.selectedThinking = res.thinking;
        rec.score = res.score;
        rec.switchedModel = res.switchedModel;
        rec.summary = res.summary;
        try {
          rec.ctx?.ui?.notify?.(
            `Jev Hydra (${tier}): ${res.model} (${res.thinking}) · depth ${rec.reasoningDepth.toFixed(1)} ${rec.domain}${typeof res.score === "number" ? ` (score ${res.score.toFixed(2)})` : ""}`,
            "info",
          );
        } catch {
          // Cosmetic notification must never interrupt turn routing.
        }
      }
    });
  });
  pi.events.on?.("pi:hydra:subagent-route", (payload: unknown) => {
    const tier = activeHydra();
    if (!tier || !payload || typeof payload !== "object") return;
    const req = payload as {
      agent?: string;
      ctx?: ExtensionContext;
      signal?: HydraTurnSignalInput;
      models?: string[];
      fallbackModels?: string[];
      thinking?: string;
      scope?: string;
      scopeExhausted?: boolean;
    };
    if (!req.agent || !req.ctx) return;
    req.scope = state.hydraScope;
    const profile = subagentHydraProfile(req.agent, tier);
    const quota = readQuotaSnapshot();
    const circuits = openCircuitsFor(req.fallbackModels ?? []);
    req.fallbackModels = req.fallbackModels?.filter(key => {
      const slash = key.indexOf("/");
      const provider = slash < 0 ? "" : key.slice(0, slash);
      const modelId = slash < 0 ? key : key.slice(slash + 1);
      return quotaMultiplierForModel(provider, modelId, profile.tier, circuits, quota).multiplier > 0;
    });
    const role = req.agent.toLowerCase();
    const effectiveSignal: HydraTurnSignalInput = req.signal ?? (
      // Only engineering turns inform machinist; short approvals classified as
      // conversation must not demote an implementation worker below its floor.
      role === "machinist" && (lastJevTurnSignal?.domain === "coding" || lastJevTurnSignal?.domain === "reasoning")
        ? { ...lastJevTurnSignal, domain: "coding", reasoningDepth: Math.max(profile.signal.reasoningDepth, lastJevTurnSignal.reasoningDepth) }
        : role === "artisan" && lastJevTurnSignal?.domain === "design"
          ? { ...lastJevTurnSignal, reasoningDepth: Math.max(profile.signal.reasoningDepth, lastJevTurnSignal.reasoningDepth) }
          : profile.signal
    );
    const ranked = rankForCurrentScope(req.ctx, profile.tier, effectiveSignal, false, true);
    if (ranked.length === 0) {
      // Signal exhaustion explicitly so workers fail closed under a scope
      // instead of falling back to out-of-scope static models.
      req.models = [];
      req.scopeExhausted = true;
      return;
    }
    const qualityRanked = ranked.filter((r) => r.meetsQuality);
    const baseSelected = qualityRanked.length > 0 ? qualityRanked : ranked;
    const nativeSelected = profile.preferNativeTools
      ? baseSelected.filter((r) => r.model.provider.toLowerCase() !== "muse-code")
      : baseSelected;
    const selected = nativeSelected.length > 0 ? nativeSelected : baseSelected;
    req.models = selected.map((r) => r.key);
    req.thinking = selected[0]!.recommendedThinking;
  });
  pi.on("message_end", (event) => {
    const message = event.message;
    if (message.role !== "assistant") return;
    lifecycle.failedLead = undefined;
    if (message.stopReason === "error" && (SUBSCRIPTION_LIMIT_PATTERN.test(message.errorMessage ?? "") || RATE_LIMIT_PATTERN.test(message.errorMessage ?? ""))) {
      const now = Date.now();
      const until = parseLimitResetAt(message.errorMessage ?? "", now) ?? now + DEFAULT_FAMILY_COOLDOWN_MS;
      quotaCooldowns.set(quotaKeyForModel(message.provider, message.model), until);
      quotaRefreshForced = true;
      if (activeHydra()) lifecycle.failedLead = `${message.provider}/${message.model}`;
    } else if (message.stopReason !== "error" && message.stopReason !== "aborted") {
      quotaCooldowns.delete(quotaKeyForModel(message.provider, message.model));
    }
  });
  pi.on("agent_end", async (_event, ctx) => {
    const generation = modeGeneration;
    lifecycle.manualPin = false;
    const failed = lifecycle.failedLead;
    lifecycle.failedLead = undefined;
    const tier = activeHydra();
    if (!failed || !tier || !ctx.model || `${ctx.model.provider}/${ctx.model.id}` !== failed) return;
    const result = await routeWithHydra(ctx, tier, lastJevTurnSignal, true);
    if (generation !== modeGeneration) return;
    if (!result?.switchedModel) {
      ctx.ui.notify("Hydra could not recover from the lead rate limit: no eligible replacement model was selected.", "warning");
      return;
    }
    ctx.ui.notify(`Hydra recovered from ${failed}: ${result.model} (${result.thinking}). Continuing the interrupted turn.`, "info");
    pi.sendMessage({
      customType: "hydra-recovery",
      content: "The previous model hit its rate or subscription limit. Continue the interrupted task from the existing conversation; do not repeat completed actions.",
      display: false,
    }, { triggerTurn: true });
  });
  pi.on("model_select", (event, ctx) => {
    if (lifecycle.busy || event.source === "restore") return;
    if (activeHydra()) lifecycle.manualPin = true;
    lifecycle.modelBlocked = false;
    const choice = { provider: event.model.provider, modelId: event.model.id, thinking: pi.getThinkingLevel() };
    state.models[state.mode] = choice;
    if (usesPersistentSidekick(state.mode) && state.fusion) state.fusion.lead = choice;
    persist();
    publishPair(ctx);
  });
  pi.on("thinking_level_select", (event, ctx) => {
    if (lifecycle.busy) return;
    const choice = usesPersistentSidekick(state.mode) ? state.fusion?.lead : state.models[state.mode];
    if (choice) { choice.thinking = event.level; persist(); publishPair(ctx); }
  });
  pi.on("input", (_event, ctx) => {
    if (lifecycle.recoveryBlocked) {
      ctx.ui.notify(lifecycle.recoveryBlocked, "error");
      return { action: "handled" as const };
    }
    if (lifecycle.modelBlocked) {
      ctx.ui.notify(lifecycle.modelBlocked, "error");
      return { action: "handled" as const };
    }
    return undefined;
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (!cuaEnabled && pi.getActiveTools().some(isComputerUseTool)) {
      pi.setActiveTools(toolsForMode(state.mode, pi.getActiveTools(), false));
    }
    await hydraRouteChain;
    const tier = activeHydra();
    if (tier && ctx && !jevRoutedThisTurn) {
      lastJevTurnSignal = undefined;
      await routeWithHydra(ctx, tier, undefined, false);
    }
    jevRoutedThisTurn = false;
    lastTurnAt = Date.now();
    const options = event.systemPromptOptions;
    let nativeGuidance = "";
    if (state.mode === "apex") nativeGuidance = regular;
    else if (state.mode === "utopia") nativeGuidance = utopia || regular;
    else if (state.mode === "apex-orchestrate") nativeGuidance = orchestrate;
    else if (state.mode === "fusion") nativeGuidance = fusionPreface + fusion;
    if (ctx?.model?.provider === "agy-acp") {
      const workCard = joinPromptAppends(work, workToolGuidance(options, pi.getActiveTools()));
      const acpCard = state.mode === "work" ? workCard : state.mode === "pi" ? piBlock : nativeGuidance;
      pi.events.emit("pi:antigravity:mode", { mode: state.mode, instructions: acpCard });
    }
    pi.events.emit("pi:modes:guidance", { mode: state.mode, instructions: nativeGuidance });
    if (state.mode === "apex") options.appendSystemPrompt = joinPromptAppends(options.appendSystemPrompt, regular);
    else if (state.mode === "utopia") options.appendSystemPrompt = joinPromptAppends(options.appendSystemPrompt, utopia || regular);
    else if (state.mode === "apex-orchestrate") options.appendSystemPrompt = joinPromptAppends(options.appendSystemPrompt, orchestrate);
    else if (state.mode === "fusion") {
      if (options.customPrompt) options.customPrompt = fusionPreface + options.customPrompt;
      options.appendSystemPrompt = joinPromptAppends(options.appendSystemPrompt, options.customPrompt ? fusion : fusionPreface + fusion);
    } else if (state.mode === "work") {
      options.customPrompt = work;
      options.appendSystemPrompt = joinPromptAppends(options.appendSystemPrompt, workToolGuidance(options, pi.getActiveTools()));
    } else {
      options.customPrompt = undefined;
      options.appendSystemPrompt = joinPromptAppends(options.appendSystemPrompt, piBlock);
    }
  });
  const warned = new Set<string>();
  pi.on("context_with_system", (event, ctx) => {
    const system = getCurrentSystemMessage(event.messages);
    if (!system) return;
    const marker = ({ apex: regular, utopia: utopia || regular, "apex-orchestrate": orchestrate, fusion, pi: piBlock, work })[state.mode].trim().split("\n")[0];
    const problem = marker && !Object.values(system.sections ?? {}).join("\n").includes(marker)
      ? `missing ${labels[state.mode]} mode block` : undefined;
    if (problem && !warned.has(problem)) {
      warned.add(problem);
      ctx.ui.notify(`Prompt delivery: ${problem}; check option-projecting providers such as claude-bridge.`, "warning");
    }
  });
  pi.on("session_shutdown", () => {
    modeGeneration++;
    clearParentCuaState();
  });
  registerPresentationSwitch(pi);
}

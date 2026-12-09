// Artificial Analysis (https://artificialanalysis.ai/models) scraper, parser,
// and cached catalog store for Hydra model routing.
//
// Extracts the structured `initialModels` array from the Next.js RSC stream on
// artificialanalysis.ai/models and falls back to a built-in baseline snapshot
// when offline or before the first sync.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export const AA_MODELS_URL = "https://artificialanalysis.ai/models";
export const DESIGN_ARENA_LEADERBOARD_URL = "https://www.designarena.ai/api/leaderboard";
export const DESIGN_ARENA_REGISTRY_URL = "https://www.designarena.ai/api/registry";
export const AA_STALE_MS = 24 * 60 * 60_000; // 24 hours

export interface AaModelMetrics {
  slug: string;
  name: string;
  releaseSlug?: string;
  creatorSlug?: string;
  intelligenceIndex: number | null;
  engineeringIndex: number | null;
  frontierCode20: number | null;
  terminalBench40: number | null;
  /** Combined coding score on [0..100], derived from engineering, frontierCode20, and terminalBench40. */
  codingScore: number;
  /** Median output speed in tokens/sec. */
  outputSpeedTps: number | null;
  /** Median time to first chunk/token in seconds. */
  ttftSeconds: number | null;
  /** Blended price (USD per 1M tokens, 7:2:1 or 3:1). */
  blendedPricePer1m: number | null;
  inputPricePer1m: number | null;
  outputPricePer1m: number | null;
  cacheHitPricePer1m: number | null;
  contextWindowTokens: number | null;
  isReasoning: boolean;
  // Broader AA measurements; absent or null when AA has not evaluated the model.
  /** AA-Omniscience hallucination rate on [0..1]; lower is better. */
  hallucinationRate?: number | null;
  /** GDPval-AA Elo: agentic real-world work tasks. */
  gdpvalElo?: number | null;
  /** AA-Briefcase presentation Elo. */
  presentationElo?: number | null;
  /** AA-3D Elo: interactive 3D experiences built in code. */
  aa3dElo?: number | null;
  /** Code2Video-AA Elo: product and brand videos designed in code. */
  code2videoElo?: number | null;
  /** Design Arena Overall Frontend (Text-to-HTML) code leaderboard Elo. */
  designArenaElo?: number | null;
  /** AA-PersonalityBench index percentiles on [0..100]; `slop` is higher-is-worse. */
  personality?: Partial<Record<AaPersonalityIndex, number>>;
}

export const AA_PERSONALITY_INDEXES = [
  "expressiveness",
  "organization",
  "informativeness",
  "transparency",
  "warmth",
  "conviction",
  "imagination",
  "slop",
] as const;
export type AaPersonalityIndex = (typeof AA_PERSONALITY_INDEXES)[number];

export interface AaCatalogSnapshot {
  schema: 1;
  updatedAt: number;
  source: "live" | "seed";
  models: AaModelMetrics[];
}

/**
 * Seed baseline captured from artificialanalysis.ai/models so Hydra works
 * out-of-the-box offline or before the first `/mode hydra sync` completes.
 */
export const SEED_AA_MODELS: AaModelMetrics[] = [
  {
    slug: "claude-fable-5-2",
    name: "Claude Fable 5.2 (Max, Default Fallback)",
    releaseSlug: "claude-fable-5-2",
    creatorSlug: "anthropic",
    intelligenceIndex: 64.7656159586463,
    engineeringIndex: 72.7903746212121,
    frontierCode20: 0.487597222222222,
    terminalBench40: 0.595959595959596,
    codingScore: 62.28,
    outputSpeedTps: 110.629976459727,
    ttftSeconds: 232.283522816334,
    blendedPricePer1m: 5.74,
    inputPricePer1m: 8,
    outputPricePer1m: 40,
    cacheHitPricePer1m: 0.2,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    hallucinationRate: 0.5926517571884984,
    gdpvalElo: 1829.88,
    presentationElo: null,
    aa3dElo: 1271.4151,
    code2videoElo: null,
    designArenaElo: 1460,
    personality: {
      expressiveness: 81.52,
      organization: 64.36,
      informativeness: 59.08,
      transparency: 82.84,
      warmth: 81.52,
      conviction: 70.96,
      imagination: 70.96,
      slop: 18.16,
    },
  },
  {
    slug: "gpt-6-2-astra",
    name: "GPT-6.2 Astra (Max)",
    releaseSlug: "gpt-6-2-astra",
    creatorSlug: "openai",
    intelligenceIndex: 62.189304109902,
    engineeringIndex: 66.6541219155844,
    frontierCode20: 0.453801767676768,
    terminalBench40: 0.641414141414141,
    codingScore: 59.64,
    outputSpeedTps: 38.1158189400658,
    ttftSeconds: 223.992755592188,
    blendedPricePer1m: 5.88,
    inputPricePer1m: 8,
    outputPricePer1m: 40,
    cacheHitPricePer1m: 0.4,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    hallucinationRate: 0.5906680805938495,
    gdpvalElo: 1563.06,
    presentationElo: null,
    aa3dElo: 1317.6168,
    code2videoElo: null,
    designArenaElo: 1440,
    personality: {
      expressiveness: 63.040000000000006,
      organization: 11.56,
      informativeness: 28.720000000000002,
      transparency: 37.96,
      warmth: 64.36,
      conviction: 57.760000000000005,
      imagination: 61.72,
      slop: 6.28,
    },
  },
  {
    slug: "gemini-4-neon",
    name: "Gemini 4 Neon (Xhigh)",
    releaseSlug: "gemini-4-neon",
    creatorSlug: "google",
    intelligenceIndex: 61.5497642907825,
    engineeringIndex: 66.9525284090909,
    frontierCode20: 0.444105303030303,
    terminalBench40: 0.636363636363636,
    codingScore: 59.36,
    outputSpeedTps: 94.4989777901029,
    ttftSeconds: 58.4143810296483,
    blendedPricePer1m: 2.205,
    inputPricePer1m: 3,
    outputPricePer1m: 15,
    cacheHitPricePer1m: 0.15,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    hallucinationRate: 0.14418212478920742,
    gdpvalElo: null,
    presentationElo: null,
    aa3dElo: 1246.4944,
    code2videoElo: null,
    designArenaElo: 1433,
    personality: {
      expressiveness: 90.75999999999999,
      organization: 76.24,
      informativeness: 86.8,
      transparency: 59.08,
      warmth: 88.12,
      conviction: 35.32,
      imagination: 81.52,
      slop: 70.96,
    },
  },
  {
    slug: "gpt-6-2-sol",
    name: "GPT-6.2 Sol (Max)",
    releaseSlug: "gpt-6-2-sol",
    creatorSlug: "openai",
    intelligenceIndex: 57.2576209885477,
    engineeringIndex: 61.164913474026,
    frontierCode20: 0.443797727272727,
    terminalBench40: 0.601010101010101,
    codingScore: 55.86,
    outputSpeedTps: 62.7875935407436,
    ttftSeconds: 108.001980189558,
    blendedPricePer1m: 1.47,
    inputPricePer1m: 2,
    outputPricePer1m: 10,
    cacheHitPricePer1m: 0.1,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    hallucinationRate: 0.5543006081668115,
    gdpvalElo: 1551.12,
    presentationElo: null,
    aa3dElo: 1259.2763,
    code2videoElo: null,
    designArenaElo: 1459,
    personality: {
      expressiveness: 40.6,
      organization: 28.720000000000002,
      informativeness: 36.64,
      transparency: 56.440000000000005,
      warmth: 47.2,
      conviction: 53.8,
      imagination: 57.760000000000005,
      slop: 8.92,
    },
  },
  {
    slug: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen (Xhigh)",
    releaseSlug: "gemini-4-hydrogen",
    creatorSlug: "google",
    intelligenceIndex: 54.0707438832693,
    engineeringIndex: 60.2164332251082,
    frontierCode20: 0.389591919191919,
    terminalBench40: 0.535353535353535,
    codingScore: 52.17,
    outputSpeedTps: 181.342931785238,
    ttftSeconds: 44.9837412622043,
    blendedPricePer1m: 1.1025,
    inputPricePer1m: 1.5,
    outputPricePer1m: 7.5,
    cacheHitPricePer1m: 0.075,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    hallucinationRate: 0.0847913862718708,
    gdpvalElo: null,
    presentationElo: null,
    aa3dElo: 1196.0114,
    code2videoElo: null,
    designArenaElo: 1379,
    personality: {
      expressiveness: 80.2,
      organization: 57.760000000000005,
      informativeness: 89.44,
      transparency: 53.8,
      warmth: 74.92,
      conviction: 43.24,
      imagination: 60.4,
      slop: 67,
    },
  },
  {
    slug: "muse-ember-1-1",
    name: "Muse Ember 1.1 (Max)",
    releaseSlug: "muse-ember-1-1",
    creatorSlug: "meta",
    intelligenceIndex: 40.76129367865,
    engineeringIndex: 45.5352876082251,
    frontierCode20: 0.297312878787879,
    terminalBench40: null,
    codingScore: 39.21,
    outputSpeedTps: 341.893867988249,
    ttftSeconds: 8.23054270798194,
    blendedPricePer1m: 0.0504,
    inputPricePer1m: 0.07,
    outputPricePer1m: 0.35,
    cacheHitPricePer1m: 0.002,
    contextWindowTokens: 1_048_576,
    isReasoning: true,
    hallucinationRate: 0.2416703687250111,
    gdpvalElo: null,
    presentationElo: null,
    aa3dElo: 1150.1834,
    code2videoElo: null,
  },
  {
    slug: "gemini-4-carbon",
    name: "Gemini 4 Carbon (High)",
    creatorSlug: "google",
    intelligenceIndex: 59.4,
    engineeringIndex: 64.7,
    frontierCode20: 0.41,
    terminalBench40: 0.65,
    codingScore: 60.2,
    outputSpeedTps: 99.8,
    ttftSeconds: 97.5,
    blendedPricePer1m: 2.94,
    inputPricePer1m: 2.0,
    outputPricePer1m: 12.0,
    cacheHitPricePer1m: 0.2,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    designArenaElo: 1430,
  },
  {
    // Metrics originally captured from artificialanalysis.ai/models/gemini-4-argon.
    slug: "gemini-4-argon",
    name: "Gemini 4 Argon (High)",
    creatorSlug: "google",
    intelligenceIndex: 50.4,
    engineeringIndex: 57.3,
    frontierCode20: 0.257,
    terminalBench40: 0.571,
    codingScore: 47.77,
    outputSpeedTps: 82.9,
    ttftSeconds: 47.4210000314937,
    blendedPricePer1m: 8.0,
    inputPricePer1m: 4.0,
    outputPricePer1m: 20.0,
    cacheHitPricePer1m: 0.2,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    hallucinationRate: 0.043,
    gdpvalElo: 1631.1,
    presentationElo: 1305.2,
    aa3dElo: 1152.6,
    code2videoElo: 1259.4,
    designArenaElo: 1381,
    personality: {
      expressiveness: 82.7,
      organization: 48.0,
      informativeness: 80.2,
      transparency: 15.9,
      warmth: 75.3,
      conviction: 57.9,
      imagination: 43.1,
      slop: 70.3,
    },
  },
  {
    slug: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    creatorSlug: "anthropic",
    intelligenceIndex: 58.4,
    engineeringIndex: 64.6,
    frontierCode20: 0.464,
    terminalBench40: 0.596,
    codingScore: 60.5,
    outputSpeedTps: 98.3,
    ttftSeconds: 688.0,
    blendedPricePer1m: 2.94,
    inputPricePer1m: 4.0,
    outputPricePer1m: 20.0,
    cacheHitPricePer1m: 0.2,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    designArenaElo: 1440,
  },
  {
    slug: "gpt-6-astra",
    name: "GPT-6 Astra",
    creatorSlug: "openai",
    intelligenceIndex: 56.9,
    engineeringIndex: 61.8,
    frontierCode20: 0.42,
    terminalBench40: 0.59,
    codingScore: 58.0,
    outputSpeedTps: 73.1,
    ttftSeconds: 262.9,
    blendedPricePer1m: 7.7,
    inputPricePer1m: 5.0,
    outputPricePer1m: 25.0,
    cacheHitPricePer1m: 0.5,
    contextWindowTokens: 400_000,
    isReasoning: true,
    designArenaElo: 1451,
  },
  {
    slug: "gpt-6-1-sol",
    name: "GPT-6.1 Sol",
    creatorSlug: "openai",
    intelligenceIndex: 54.5,
    engineeringIndex: 59.3,
    frontierCode20: 0.41,
    terminalBench40: 0.56,
    codingScore: 55.6,
    outputSpeedTps: 79.3,
    ttftSeconds: 251.4,
    blendedPricePer1m: 1.47,
    inputPricePer1m: 1.5,
    outputPricePer1m: 6.0,
    cacheHitPricePer1m: 0.15,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    designArenaElo: 1413,
  },
  {
    slug: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    creatorSlug: "anthropic",
    intelligenceIndex: 54.2,
    engineeringIndex: 58.2,
    frontierCode20: 0.42,
    terminalBench40: 0.64,
    codingScore: 57.5,
    outputSpeedTps: 136.9,
    ttftSeconds: 463.2,
    blendedPricePer1m: 1.47,
    inputPricePer1m: 2.0,
    outputPricePer1m: 10.0,
    cacheHitPricePer1m: 0.1,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    designArenaElo: 1415,
  },
  {
    slug: "gpt-6-1-terra",
    name: "GPT-6.1 Terra",
    creatorSlug: "openai",
    intelligenceIndex: 51.0,
    engineeringIndex: 54.4,
    frontierCode20: 0.42,
    terminalBench40: 0.56,
    codingScore: 53.2,
    outputSpeedTps: 90.9,
    ttftSeconds: 144.2,
    blendedPricePer1m: 0.735,
    inputPricePer1m: 0.75,
    outputPricePer1m: 3.0,
    cacheHitPricePer1m: 0.075,
    contextWindowTokens: 400_000,
    isReasoning: true,
    designArenaElo: 1355,
  },
  {
    slug: "muse-wonder-full",
    name: "Muse Wonder Full",
    creatorSlug: "meta",
    intelligenceIndex: 49.7,
    engineeringIndex: 54.9,
    frontierCode20: 0.38,
    terminalBench40: 0.57,
    codingScore: 52.4,
    outputSpeedTps: 150.0,
    ttftSeconds: 30.0,
    blendedPricePer1m: 2.94,
    inputPricePer1m: null,
    outputPricePer1m: null,
    cacheHitPricePer1m: null,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    designArenaElo: 1462,
  },
  {
    slug: "claude-fable-5-1",
    name: "Claude Fable 5.1",
    creatorSlug: "anthropic",
    intelligenceIndex: 49.0,
    engineeringIndex: 56.6,
    frontierCode20: 0.32,
    terminalBench40: 0.52,
    codingScore: 50.3,
    outputSpeedTps: 64.3,
    ttftSeconds: 133.8,
    blendedPricePer1m: 7.175,
    inputPricePer1m: 10,
    outputPricePer1m: 50,
    cacheHitPricePer1m: 0.25,
    contextWindowTokens: 220_000,
    isReasoning: true,
    designArenaElo: 1384,
  },
  {
    slug: "kimi-k3-1-pro",
    name: "Kimi K3.1 Pro",
    creatorSlug: "kimi",
    intelligenceIndex: 46.0,
    engineeringIndex: 50.4,
    frontierCode20: 0.25,
    terminalBench40: 0.67,
    codingScore: 49.5,
    outputSpeedTps: 35.7,
    ttftSeconds: 3.0,
    blendedPricePer1m: 1.54,
    inputPricePer1m: 2,
    outputPricePer1m: 10,
    cacheHitPricePer1m: 0.2,
    contextWindowTokens: 220_000,
    isReasoning: true,
    designArenaElo: 1405,
  },
  {
    slug: "muse-wonder",
    name: "Muse Wonder",
    creatorSlug: "meta",
    intelligenceIndex: 43.3,
    engineeringIndex: 49.3,
    frontierCode20: 0.28,
    terminalBench40: 0.52,
    codingScore: 45.7,
    outputSpeedTps: 197.4,
    ttftSeconds: 23.6,
    blendedPricePer1m: 2.94,
    inputPricePer1m: 4,
    outputPricePer1m: 20,
    cacheHitPricePer1m: 0.2,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    designArenaElo: 1446,
  },
  {
    slug: "muse-ember",
    name: "Muse Ember (Max)",
    creatorSlug: "meta",
    intelligenceIndex: 36.0212987864912,
    engineeringIndex: 41.7630534090909,
    frontierCode20: 0.271696212121212,
    terminalBench40: 0.409090909090909,
    codingScore: 37.17,
    outputSpeedTps: 445.8,
    ttftSeconds: 4.37,
    blendedPricePer1m: 0.0728,
    inputPricePer1m: 0.1,
    outputPricePer1m: 0.5,
    cacheHitPricePer1m: 0.004,
    contextWindowTokens: 1_048_576,
    isReasoning: true,
    hallucinationRate: 0.1735641891891892,
    presentationElo: 1424.8,
    designArenaElo: 1407,
  },
  {
    slug: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    creatorSlug: "anthropic",
    intelligenceIndex: 36.2,
    engineeringIndex: 42.3,
    frontierCode20: 0.35,
    terminalBench40: 0.33,
    codingScore: 39.2,
    outputSpeedTps: 240.0,
    ttftSeconds: 340.7,
    blendedPricePer1m: 0.077,
    inputPricePer1m: 0.1,
    outputPricePer1m: 0.5,
    cacheHitPricePer1m: 0.01,
    contextWindowTokens: 200_000,
    isReasoning: true,
    designArenaElo: 1337,
  },
  {
    slug: "grok-4-7",
    name: "Grok 4.7",
    creatorSlug: "xai",
    intelligenceIndex: 34.3,
    engineeringIndex: 41.0,
    frontierCode20: 0.29,
    terminalBench40: 0.26,
    codingScore: 36.0,
    outputSpeedTps: 104.1,
    ttftSeconds: 30.6,
    blendedPricePer1m: 1.35,
    inputPricePer1m: 2.0,
    outputPricePer1m: 6.0,
    cacheHitPricePer1m: 0.5,
    contextWindowTokens: 500_000,
    isReasoning: true,
    designArenaElo: 1320,
  },
  {
    slug: "deepseek-v4-1-flash-1017",
    name: "DeepSeek V4.1 Flash",
    creatorSlug: "deepseek",
    intelligenceIndex: 32.5,
    engineeringIndex: 37.5,
    frontierCode20: 0.28,
    terminalBench40: 0.34,
    codingScore: 35.2,
    outputSpeedTps: 178.3,
    ttftSeconds: 1.2,
    blendedPricePer1m: 0.184,
    inputPricePer1m: 0.3,
    outputPricePer1m: 1.2,
    cacheHitPricePer1m: 0.006,
    contextWindowTokens: 131_072,
    isReasoning: true,
    designArenaElo: 1362,
  },
  {
    slug: "glm-5-3",
    name: "GLM-5.3",
    creatorSlug: "zai",
    intelligenceIndex: 31.7,
    engineeringIndex: 37.6,
    frontierCode20: 0.22,
    terminalBench40: 0.42,
    codingScore: 35.8,
    outputSpeedTps: 74.2,
    ttftSeconds: 2.2,
    blendedPricePer1m: 0.902,
    inputPricePer1m: 1.4,
    outputPricePer1m: 4.4,
    cacheHitPricePer1m: 0.26,
    contextWindowTokens: 220_000,
    isReasoning: true,
    designArenaElo: 1338,
  },
  {
    slug: "gemini-3-8-flash",
    name: "Gemini 3.8 Flash",
    creatorSlug: "google",
    intelligenceIndex: 30.5,
    engineeringIndex: 38.5,
    frontierCode20: 0.19,
    terminalBench40: 0.20,
    codingScore: 31.0,
    outputSpeedTps: 140.4,
    ttftSeconds: 25.6,
    blendedPricePer1m: 0.578,
    inputPricePer1m: 0.75,
    outputPricePer1m: 3.75,
    cacheHitPricePer1m: 0.075,
    contextWindowTokens: 220_000,
    isReasoning: true,
    designArenaElo: 1345,
  },
  {
    slug: "gpt-6-luna",
    name: "GPT-6 Luna",
    creatorSlug: "openai",
    intelligenceIndex: 27.8,
    engineeringIndex: 33.2,
    frontierCode20: 0.25,
    terminalBench40: 0.13,
    codingScore: 28.0,
    outputSpeedTps: 120.6,
    ttftSeconds: 73.5,
    blendedPricePer1m: 0.077,
    inputPricePer1m: 0.1,
    outputPricePer1m: 0.5,
    cacheHitPricePer1m: 0.01,
    contextWindowTokens: 220_000,
    isReasoning: true,
    designArenaElo: 1311,
  },
  {
    slug: "muse-spark-1-3",
    name: "Muse Spark 1.3 (Max)",
    creatorSlug: "meta",
    intelligenceIndex: 36.4172039139368,
    engineeringIndex: 43.8583411255411,
    frontierCode20: 0.231107070707071,
    terminalBench40: 0.333333333333333,
    codingScore: 35,
    outputSpeedTps: 168.14197420442,
    ttftSeconds: 35.5771671005,
    blendedPricePer1m: 0.78,
    inputPricePer1m: 1.25,
    outputPricePer1m: 4.25,
    cacheHitPricePer1m: 0.15,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    hallucinationRate: 0.25161290322580643,
    gdpvalElo: 1680.99,
    presentationElo: 1525.38,
    aa3dElo: 1033.4636,
    code2videoElo: 1018.78,
    designArenaElo: 1404,
    personality: {
      expressiveness: 65.35,
      organization: 57.925,
      informativeness: 100,
      transparency: 38.125,
      warmth: 95.05,
      conviction: 75.25,
      imagination: 100,
      slop: 80.2,
    },
  },
  {
    slug: "muse-spark-open",
    name: "Muse Spark",
    creatorSlug: "meta",
    intelligenceIndex: 24.7,
    engineeringIndex: 34.9,
    frontierCode20: 0.08,
    terminalBench40: 0.08,
    codingScore: 23.4,
    outputSpeedTps: 140.9,
    ttftSeconds: 0.7,
    blendedPricePer1m: 0.78,
    inputPricePer1m: 1.25,
    outputPricePer1m: 4.25,
    cacheHitPricePer1m: 0.15,
    contextWindowTokens: 1_000_000,
    isReasoning: true,
    designArenaElo: 1354,
  },
];

export function defaultAaCatalogPath(): string {
  const configuredAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  const agentDir = configuredAgentDir || join(homedir(), ".pi", "agent");
  return join(agentDir, "harness", "aa-models.json");
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function computeCodingScore(input: {
  intelligenceIndex: number | null;
  engineeringIndex: number | null;
  frontierCode20: number | null;
  terminalBench40: number | null;
}): number {
  const parts: Array<{ value: number; weight: number }> = [];
  if (input.engineeringIndex !== null) parts.push({ value: input.engineeringIndex, weight: 0.45 });
  if (input.frontierCode20 !== null) parts.push({ value: input.frontierCode20 * 100, weight: 0.30 });
  if (input.terminalBench40 !== null) parts.push({ value: input.terminalBench40 * 100, weight: 0.25 });
  if (parts.length === 0) {
    return input.intelligenceIndex ?? 0;
  }
  const totalWeight = parts.reduce((sum, p) => sum + p.weight, 0);
  return Number((parts.reduce((sum, p) => sum + p.value * p.weight, 0) / totalWeight).toFixed(2));
}

function decodeRscPayload(html: string): string {
  const parts = html.split('self.__next_f.push([1,"');
  let full = "";
  for (let i = 1; i < parts.length; i++) {
    const end = parts[i]!.indexOf('"])</script>');
    if (end !== -1) {
      try {
        full += JSON.parse(`"${parts[i]!.slice(0, end)}"`);
      } catch {
        // Skip malformed chunk.
      }
    }
  }
  return full || html;
}

function recordToMetrics(rec: Record<string, unknown>): AaModelMetrics | undefined {
  const slug = typeof rec.slug === "string" ? rec.slug.trim() : "";
  if (!slug) return undefined;
  const name = typeof rec.name === "string" ? rec.name.trim() : slug;
  const obj = (value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  const release = obj(rec.release);
  const creator = obj(rec.creator);
  const capabilities = obj(rec.capabilities);
  const timescale = obj(rec.timescaleData);
  const headline = obj(rec.headline);
  const briefcase = obj(rec.briefcaseBreakdown);
  const indexScores = obj(obj(rec.personalityBench)?.indexScores);

  const intelligenceIndex = finiteOrNull(rec.intelligenceIndex);
  const engineeringIndex = finiteOrNull(capabilities?.engineering);
  const frontierCode20 = finiteOrNull(rec.frontierCode20 ?? rec.frontierCode);
  const terminalBench40 = finiteOrNull(rec.terminalBench40 ?? rec.terminalBench21);
  const codingScore = computeCodingScore({ intelligenceIndex, engineeringIndex, frontierCode20, terminalBench40 });

  let personality: AaModelMetrics["personality"];
  for (const key of AA_PERSONALITY_INDEXES) {
    const value = finiteOrNull(indexScores?.[key]);
    if (value !== null) (personality ??= {})[key] = value;
  }

  return {
    slug,
    name,
    releaseSlug: typeof release?.slug === "string" ? release.slug : undefined,
    creatorSlug: typeof creator?.slug === "string" ? creator.slug : undefined,
    intelligenceIndex,
    engineeringIndex,
    frontierCode20,
    terminalBench40,
    codingScore,
    outputSpeedTps: finiteOrNull(timescale?.medianOutputSpeed ?? headline?.outputSpeed),
    ttftSeconds: finiteOrNull(timescale?.medianTimeToFirstChunk ?? headline?.timeToFirstAnswerToken ?? headline?.timeToFirstToken),
    blendedPricePer1m: finiteOrNull(rec.price1mBlended7To2To1 ?? rec.price1mBlended0To3To1),
    inputPricePer1m: finiteOrNull(rec.price1mInputTokens),
    outputPricePer1m: finiteOrNull(rec.price1mOutputTokens),
    cacheHitPricePer1m: finiteOrNull(rec.cacheHitPrice),
    contextWindowTokens: finiteOrNull(rec.contextWindowTokens),
    isReasoning: rec.isReasoning !== false,
    hallucinationRate: finiteOrNull(rec.omniscienceHallucinationRate),
    gdpvalElo: finiteOrNull(rec.gdpval),
    presentationElo: finiteOrNull(obj(briefcase?.presentation)?.elo),
    aa3dElo: finiteOrNull(rec.aa3dElo),
    code2videoElo: finiteOrNull(rec.code2videoElo),
    personality,
  };
}

/** Extract the JSON value (object or array) that opens at `start`. */
function sliceJsonValue(payload: string, start: number): string | undefined {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < payload.length; i++) {
    const ch = payload[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === "\\") {
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return payload.slice(start, i + 1);
    }
  }
  return undefined;
}

/**
 * Parse one model's record from its `artificialanalysis.ai/models/<slug>` page.
 * Used for models AA omits from the `/models` listing.
 */
export function parseAaModelPage(html: string, slug: string): AaModelMetrics | undefined {
  const payload = decodeRscPayload(html);
  const needle = `"slug":"${slug}"`;
  // One string-aware forward pass: remember the innermost open object at each slug key.
  const owners: number[] = [];
  const stack: number[] = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < payload.length; i++) {
    const ch = payload[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      if (stack.length && payload.startsWith(needle, i)) owners.push(stack[stack.length - 1]!);
      inStr = true;
    } else if (ch === "{") stack.push(i);
    else if (ch === "}") stack.pop();
  }

  let best: Record<string, unknown> | undefined;
  for (const open of owners) {
    const text = sliceJsonValue(payload, open);
    if (!text) continue;
    try {
      const rec = JSON.parse(text) as Record<string, unknown>;
      if (finiteOrNull(rec.intelligenceIndex) === null) continue;
      if (!best || Object.keys(rec).length > Object.keys(best).length) best = rec;
    } catch {
      // Not a standalone JSON object; keep scanning.
    }
  }
  return best ? recordToMetrics(best) : undefined;
}

/**
 * Parse the `initialModels` array from Artificial Analysis's `/models` HTML.
 */
export function parseAaModelsHtml(html: string): AaModelMetrics[] {
  const payload = decodeRscPayload(html);
  const marker = '"initialModels":[';
  const pos = payload.indexOf(marker);
  if (pos === -1) return [];

  const text = sliceJsonValue(payload, pos + marker.length - 1);
  if (!text) return [];
  let rawList: unknown;
  try {
    rawList = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(rawList)) return [];

  const models: AaModelMetrics[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const metrics = recordToMetrics(item as Record<string, unknown>);
    if (metrics) models.push(metrics);
  }
  return models;
}

function preserveMeasurements(live: AaModelMetrics, previous?: AaModelMetrics, seed?: AaModelMetrics): AaModelMetrics {
  return {
    ...live,
    outputSpeedTps: live.outputSpeedTps ?? previous?.outputSpeedTps ?? seed?.outputSpeedTps ?? null,
    ttftSeconds: live.ttftSeconds ?? previous?.ttftSeconds ?? seed?.ttftSeconds ?? null,
    blendedPricePer1m: live.blendedPricePer1m ?? previous?.blendedPricePer1m ?? seed?.blendedPricePer1m ?? null,
    designArenaElo: live.designArenaElo ?? previous?.designArenaElo ?? seed?.designArenaElo,
  };
}

export function readAaCatalog(path = defaultAaCatalogPath()): AaCatalogSnapshot {
  try {
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, "utf8"));
      if (raw && typeof raw === "object" && Array.isArray(raw.models) && raw.models.length > 0) {
        const seedBySlug = new Map(SEED_AA_MODELS.map((s) => [s.slug, s]));
        const models = (raw.models as AaModelMetrics[]).map((m) => {
          const seed = seedBySlug.get(m.slug);
          return preserveMeasurements(m, undefined, seed);
        });
        // Seeds added after the last sync still need to be scoreable.
        const known = new Set(models.map((m) => m.slug));
        return {
          schema: 1,
          updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
          source: raw.source === "live" ? "live" : "seed",
          models: [...models, ...SEED_AA_MODELS.filter((s) => !known.has(s.slug))],
        };
      }
    }
  } catch {
    // Fall back to seed snapshot.
  }
  return {
    schema: 1,
    updatedAt: 0,
    source: "seed",
    models: SEED_AA_MODELS,
  };
}

/**
 * Parse Design Arena's `/api/leaderboard` (Overall Frontend Text-to-HTML code arena)
 * and optional `/api/registry` (codename -> displayName mapping) into a normalized
 * model-slug -> Elo map.
 */
export function parseDesignArenaLeaderboard(
  leaderboardPayload: unknown,
  registryPayload?: unknown,
): Map<string, number> {
  const scores = new Map<string, number>();
  const data =
    leaderboardPayload &&
    typeof leaderboardPayload === "object" &&
    Array.isArray((leaderboardPayload as { data?: unknown }).data)
      ? ((leaderboardPayload as { data: unknown[] }).data)
      : [];
  const regModels =
    registryPayload &&
    typeof registryPayload === "object" &&
    (registryPayload as { models?: unknown }).models &&
    typeof (registryPayload as { models?: unknown }).models === "object"
      ? ((registryPayload as { models: Record<string, { displayName?: unknown }> }).models)
      : {};

  const toKey = (raw: string): string => {
    const norm = normalizeToken(raw);
    return normalizeToken(EXPLICIT_ALIASES[norm] ?? norm);
  };

  for (const row of data) {
    if (!row || typeof row !== "object") continue;
    const rec = row as Record<string, unknown>;
    const modelId = typeof rec.modelId === "string" ? rec.modelId.trim() : "";
    const elo = finiteOrNull(rec.elo);
    if (!modelId || elo === null) continue;
    const direct = toKey(modelId);
    if (direct && !scores.has(direct)) scores.set(direct, elo);
    const rawDisplay = regModels[modelId]?.displayName;
    const displayName =
      typeof rawDisplay === "string" ? rawDisplay.replace(/\s*\([^)]*\)\s*$/g, "").trim() : "";
    if (displayName) {
      const byDisplay = toKey(displayName);
      if (byDisplay && !scores.has(byDisplay)) scores.set(byDisplay, elo);
    }
  }
  return scores;
}

export function saveAaCatalog(snapshot: AaCatalogSnapshot, path = defaultAaCatalogPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

export async function syncAaCatalog(options?: {
  path?: string;
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<AaCatalogSnapshot> {
  const path = options?.path ?? defaultAaCatalogPath();
  const url = options?.url ?? AA_MODELS_URL;
  const timeoutMs = options?.timeoutMs ?? 8_000;
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      signal: controller.signal,
      headers: { Accept: "text/html,application/xhtml+xml" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const parsed = parseAaModelsHtml(html);
    if (parsed.length === 0) throw new Error("No AA model entries found in response");

    // Merge with seed entries so models not in the top 28 default chart still retain baseline scores.
    const previousBySlug = new Map(readAaCatalog(path).models.map(model => [model.slug, model]));
    const seedBySlug = new Map<string, AaModelMetrics>();
    const bySlug = new Map<string, AaModelMetrics>();
    for (const seed of SEED_AA_MODELS) {
      seedBySlug.set(seed.slug, seed);
      bySlug.set(seed.slug, seed);
    }
    for (const live of parsed) {
      const seed = seedBySlug.get(live.slug);
      bySlug.set(live.slug, preserveMeasurements(live, previousBySlug.get(live.slug), seed));
    }

    // Seeded models AA leaves off the listing (e.g. Gemini 4 Argon) still have full
    // records on their own pages; refresh them so every AA measurement is current.
    const listed = new Set(parsed.map((m) => m.slug));
    const [, designArenaScores] = await Promise.all([
      Promise.all(
        SEED_AA_MODELS.filter((seed) => !listed.has(seed.slug)).map(async (seed) => {
          try {
            const page = await fetchFn(`${url}/${seed.slug}`, {
              signal: controller.signal,
              headers: { Accept: "text/html,application/xhtml+xml" },
            });
            if (!page.ok) return;
            const metrics = parseAaModelPage(await page.text(), seed.slug);
            if (metrics) {
              bySlug.set(
                seed.slug,
                preserveMeasurements(metrics, previousBySlug.get(seed.slug), seed),
              );
            }
          } catch {
            // Keep the seed baseline for this model.
          }
        }),
      ),
      (async (): Promise<Map<string, number>> => {
        try {
          const [lbRes, regRes] = await Promise.all([
            fetchFn(DESIGN_ARENA_LEADERBOARD_URL, {
              method: "POST",
              signal: controller.signal,
              headers: { "Content-Type": "application/json", Accept: "application/json" },
              body: JSON.stringify({ arenaType: "models", category: "allcategories", inputModality: "text" }),
            }),
            fetchFn(DESIGN_ARENA_REGISTRY_URL, {
              signal: controller.signal,
              headers: { Accept: "application/json" },
            }).catch(() => undefined),
          ]);
          if (!lbRes.ok) return new Map();
          const lbJson = await lbRes.json();
          const regJson = regRes?.ok ? await regRes.json().catch(() => undefined) : undefined;
          return parseDesignArenaLeaderboard(lbJson, regJson);
        } catch {
          return new Map();
        }
      })(),
    ]);

    if (designArenaScores.size > 0) {
      for (const [slug, entry] of bySlug) {
        const key = normalizeToken(EXPLICIT_ALIASES[normalizeToken(slug)] ?? slug);
        const daElo = designArenaScores.get(key);
        if (daElo !== undefined) {
          bySlug.set(slug, { ...entry, designArenaElo: daElo });
        }
      }
    }

    const snapshot: AaCatalogSnapshot = {
      schema: 1,
      updatedAt: Date.now(),
      source: "live",
      models: [...bySlug.values()],
    };
    saveAaCatalog(snapshot, path);
    return snapshot;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeToken(value: string): string {
  return value
    .toLowerCase()
    .replace(/^@cf\/[^/]+\//, "")
    .replace(/-(?:thinking|preview|contributor|non-reasoning|reasoning|default-fallback)$/g, "")
    .replace(/-(?:20\d{6}|\d{4})$/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Exact same-model slug normalization only (never aliases an older model
 * generation onto a newer generation's benchmark scores).
 */
const EXPLICIT_ALIASES: Record<string, string> = {
  "claude-opus-5-5": "claude-opus-5-5",
  "claude-fable-5-1": "claude-fable-5-1",
  "claude-fable-5-2": "claude-fable-5-2",
  "claude-sonnet-5-5": "claude-sonnet-5-5",
  "claude-haiku-5-5": "claude-haiku-5-5",
  "gpt-6-astra": "gpt-6-astra",
  "gpt-6-1-sol": "gpt-6-1-sol",
  "gpt-6-1-terra": "gpt-6-1-terra",
  "gpt-6-2-astra": "gpt-6-2-astra",
  "gpt-6-2-sol": "gpt-6-2-sol",
  "gpt-6-luna": "gpt-6-luna",
  "grok-4-7": "grok-4-7",
  "gemini-4-carbon": "gemini-4-carbon",
  "gemini-4-argon": "gemini-4-argon",
  "gemini-4-neon": "gemini-4-neon",
  "gemini-4-hydrogen": "gemini-4-hydrogen",
  "gemini-3-8-flash-high": "gemini-3-8-flash",
  "gemini-3-8-flash": "gemini-3-8-flash",
  "muse-wonder-1-0": "muse-wonder",
  "muse-wonder": "muse-wonder",
  "muse-ember-1-0": "muse-ember",
  "muse-ember-1-1": "muse-ember-1-1",
  "muse-ember": "muse-ember",
  "muse-spark-open": "muse-spark-open",
  "glm-5-3": "glm-5-3",
  "deepseek-v4-1-flash-1017": "deepseek-v4-1-flash-1017",
  "deepseek-v4-1-flash": "deepseek-v4-1-flash-1017",
  "kimi-k3-1-pro": "kimi-k3-1-pro",
  "qwen3-8-27b": "qwen3-8-27b",
};

/**
 * Match a Pi model ID (e.g. `claude-opus-5-5`, `openai/gpt-6.1-sol`,
 * `@cf/zai-org/glm-5.3`) to its Artificial Analysis metrics entry.
 */
export function matchAaMetrics(
  modelId: string,
  catalog: readonly AaModelMetrics[],
): AaModelMetrics | undefined {
  const rawId = modelId.includes("/") && !modelId.startsWith("@cf/")
    ? modelId.slice(modelId.indexOf("/") + 1)
    : modelId;
  const norm = normalizeToken(rawId);
  const bySlug = new Map<string, AaModelMetrics>();
  for (const entry of catalog) {
    bySlug.set(normalizeToken(entry.slug), entry);
    if (entry.releaseSlug) bySlug.set(normalizeToken(entry.releaseSlug), entry);
  }

  if (bySlug.has(norm)) return bySlug.get(norm);
  const aliased = EXPLICIT_ALIASES[norm];
  if (aliased && bySlug.has(normalizeToken(aliased))) {
    return bySlug.get(normalizeToken(aliased));
  }
  return undefined;
}

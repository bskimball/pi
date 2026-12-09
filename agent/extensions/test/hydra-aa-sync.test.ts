import assert from "node:assert/strict";
import { test } from "node:test";
import { matchAaMetrics, SEED_AA_MODELS } from "../prompt-commands/hydra/aa-sync.ts";

test("Hydra matches frontier model IDs against the offline AA seed", () => {
  const cases = [
    ["gemini-4-neon", "gemini-4-neon"],
    ["gemini-4-carbon", "gemini-4-carbon"],
    ["gemini-4-hydrogen", "gemini-4-hydrogen"],
    ["gpt-6.2-sol", "gpt-6-2-sol"],
    ["gpt-6.2-astra", "gpt-6-2-astra"],
    ["gpt-6.1-terra", "gpt-6-1-terra"],
    ["gpt-6-luna", "gpt-6-luna"],
    ["claude-opus-5-5", "claude-opus-5-5"],
    ["claude-sonnet-5-5", "claude-sonnet-5-5"],
    ["claude-haiku-5-5", "claude-haiku-5-5"],
    ["claude-fable-5-2", "claude-fable-5-2"],
    ["grok-4.7", "grok-4-7"],
    ["muse-spark-1.3-contributor", "muse-spark-1-3"],
    ["muse-ember-1.0", "muse-ember"],
    ["muse-ember-1.1", "muse-ember-1-1"],
    ["@cf/zai-org/glm-5.3", "glm-5-3"],
    ["gpt-6-astra", "gpt-6-astra"],
    ["gpt-6.1-sol", "gpt-6-1-sol"],
    ["claude-fable-5-1", "claude-fable-5-1"],
  ] as const;

  assert.deepEqual(cases.map(([id]) => [id, matchAaMetrics(id, SEED_AA_MODELS)?.slug]), cases);
});

test("Hydra leaves unlisted model IDs unmatched", () => {
  for (const id of ["unknown-provider/unknown-model", "gpt-6.3-sol", "muse-ember-1.2"]) {
    assert.equal(matchAaMetrics(id, SEED_AA_MODELS), undefined, id);
  }
});

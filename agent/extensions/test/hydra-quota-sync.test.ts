import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { quotaMultiplierForModel, quotaRemainingForModel, readQuotaSnapshot, syncQuotaSnapshot } from "../prompt-commands/hydra/quota-sync.ts";

const openaiUrl = "https://chatgpt.com/backend-api/wham/usage";
const anthropicUrl = "https://api.anthropic.com/api/oauth/usage";
const grokUrl = "https://cli-chat-proxy.grok.com/v1/billing";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "hydra-quota-sync-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agentDir = join(home, "agent");
  return {
    home, agentDir, path: join(agentDir, "harness", "quota-snapshot.json"), timeoutMs: 123,
    fetchImpl: async (): Promise<Response> => { throw new Error("No network in quota tests"); },
    museUsage: async () => ({}),
  };
}

function writeJson(path: string, payload: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(payload));
}

test("native Google AI Ultra does not inherit Antigravity quota or probe with Google credentials", async t => {
  const options = fixture(t);
  const now = Date.now();
  writeJson(options.path, {
    schema: 1, source: "live", updatedAt: now,
    providers: { google: { provider: "google", remainingPercent: 0, inCooldown: true, disabled: false } },
  });
  writeJson(join(options.agentDir, "auth.json"), { "google-ai-ultra": { type: "oauth", access: "test-ultra", expires: now + 60_000 } });
  let requests = 0;
  const { snapshot, note } = await syncQuotaSnapshot({ ...options, fetchImpl: async () => {
    requests++;
    return new Response(null, { status: 503 });
  } });
  assert.equal(requests, 0);
  assert.equal(snapshot.providers.google.remainingObservedAt, now);
  assert.equal(quotaRemainingForModel("agy-acp", "gemini-4-neon", snapshot), 0);
  assert.equal(quotaRemainingForModel("google-ai-ultra", "gemini-4-neon", snapshot), null);
  assert.deepEqual(quotaMultiplierForModel("google-ai-ultra", "gemini-4-neon", "high", new Set(), snapshot), { multiplier: 1 });
  assert.match(note, /native quota sync \(anthropic, meta, openai, xai\)/);
});

test("Grok combines credits and monthly billing and treats a present empty protobuf amount as zero", async t => {
  const options = fixture(t);
  writeJson(join(options.agentDir, "auth.json"), { xai: { type: "oauth", access: "test-grok", expires: Date.now() + 60_000 } });
  for (const [credits, used, monthlyLimit, remaining] of [
    ["75", 10, { val: 100 }, 25],
    [25, { val: "50" }, 100, 50],
    [undefined, {}, { val: "100" }, 100],
    [25, 0, {}, 75],
  ] as const) {
    const requests: string[] = [];
    const { snapshot } = await syncQuotaSnapshot({ ...options, fetchImpl: async (input, init) => {
      const url = String(input);
      requests.push(url);
      assert.equal(init?.redirect, "error");
      assert.equal(init?.method, "GET");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer test-grok");
      assert.equal(headers.get("accept"), "application/json");
      assert.equal(headers.get("x-xai-token-auth"), "xai-grok-cli");
      if (url === `${grokUrl}?format=credits`) {
        return credits === undefined ? new Response(null, { status: 503 }) : Response.json({ config: { creditUsagePercent: credits } });
      }
      assert.equal(url, grokUrl);
      return Response.json({ config: { used, monthlyLimit } });
    } });
    assert.deepEqual(requests.sort(), [grokUrl, `${grokUrl}?format=credits`]);
    assert.equal(snapshot.providers.xai.remainingPercent, remaining);
  }
});

test("Grok does not fetch billing with expired OAuth", async t => {
  const options = fixture(t);
  writeJson(join(options.agentDir, "auth.json"), { xai: { type: "oauth", access: "expired-test", expires: Date.now() - 1 } });
  let requests = 0;
  const { snapshot, note } = await syncQuotaSnapshot({ ...options, fetchImpl: async () => {
    requests++;
    return Response.json({ config: { creditUsagePercent: 40 } });
  } });
  assert.equal(requests, 0);
  assert.equal(snapshot.providers.xai, undefined);
  assert.match(note, /unavailable: .*\bxai\b/);
});

test("OpenAI accepts array and record model gates with canonical IDs and never follows redirects", async t => {
  const options = fixture(t);
  writeJson(join(options.home, ".codex", "auth.json"), { tokens: { access_token: "test-openai", account_id: "test-account" } });
  const sync = (modelUsage: unknown, includeWindow = true) => syncQuotaSnapshot({ ...options, fetchImpl: async (input, init) => {
    assert.equal(input, openaiUrl);
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer test-openai");
    assert.equal(headers.get("chatgpt-account-id"), "test-account");
    const rateLimit = includeWindow ? { primary_window: { used_percent: 40 } } : undefined;
    return Response.json({ rate_limit: rateLimit, model_usage: modelUsage });
  } });
  const array = (await sync([
    { model_id: "gpt-array", available: false }, { available: false }, null, { model_id: "gpt-available", available: true },
  ])).snapshot;
  assert.equal(array.providers.openai.remainingPercent, 60);
  assert.deepEqual(Object.keys(array.models ?? {}), ["openai/gpt-array"]);
  assert.equal(quotaRemainingForModel("openai-codex", "gpt-array", array), 0);

  const record = (await sync({
    "gpt-record": { available: false }, alias: { model_id: "gpt-canonical", available: false }, ignored: null,
  })).snapshot;
  assert.deepEqual(Object.keys(record.models ?? {}).sort(), ["openai/gpt-canonical", "openai/gpt-record"]);
  assert.equal(record.models?.["openai/gpt-canonical"].remainingPercent, 0);
  assert.equal(record.models?.["openai/gpt-record"].remainingPercent, 0);

  const gatesOnly = (await sync([{ model_id: "gpt-gates-only", available: false }], false)).snapshot;
  assert.deepEqual(gatesOnly.providers.openai, record.providers.openai);
  assert.equal(quotaRemainingForModel("openai-codex", "gpt-gates-only", gatesOnly), 0);
});

test("Anthropic's tighter weekly windows apply only to their model families", async t => {
  const options = fixture(t);
  writeJson(join(options.agentDir, "auth.json"), { anthropic: { access: "test-anthropic" } });
  const sync = (opus: number, sonnet: number) => syncQuotaSnapshot({ ...options, fetchImpl: async (input, init) => {
    assert.equal(input, anthropicUrl);
    assert.equal(init?.redirect, "error");
    return Response.json({ five_hour: { utilization: 40 }, seven_day: { utilization: 30 },
      seven_day_opus: { utilization: opus }, seven_day_sonnet: { utilization: sonnet } });
  } });
  const { snapshot } = await sync(85, 60);
  assert.equal(snapshot.providers.anthropic.remainingPercent, 60);
  assert.equal(quotaRemainingForModel("claude-bridge", "claude-opus-4-6", snapshot), 15);
  assert.equal(quotaRemainingForModel("anthropic", "claude-3-5-sonnet-latest", snapshot), 40);
  assert.equal(quotaRemainingForModel("anthropic", "claude-haiku-4-5", snapshot), 60);
  const next = (await sync(20, 25)).snapshot;
  assert.deepEqual(next.models, {});
  assert.equal(quotaRemainingForModel("anthropic", "claude-opus-4-6", next), 60);
});

test("Muse timestamps valid usage at polling time when asOfMs is absent or null", async t => {
  const options = fixture(t);
  for (const time of [{}, { asOfMs: null }]) {
    const before = Date.now();
    const { snapshot } = await syncQuotaSnapshot({ ...options, museUsage: async () => ({ allowance: {
      ...time, weekly: { usedPercent: 65 }, window: { usedPercent: 20 },
    } }) });
    const muse = snapshot.providers.meta;
    assert.equal(muse.remainingPercent, 35);
    assert.ok(muse.remainingObservedAt! >= before && muse.remainingObservedAt! <= Date.now());
  }
});

test("a failed probe retains persisted provider/model observations and their original age beside fresh readings", async t => {
  const options = fixture(t);
  writeJson(join(options.home, ".codex", "auth.json"), { tokens: { access_token: "test-openai" } });
  const old = Date.now() - 60_000;
  const initial = await syncQuotaSnapshot({ ...options,
    fetchImpl: async () => Response.json({ rate_limit: { primary_window: { used_percent: 40 } }, model_usage: [{ model_id: "gpt-array", available: false }] }),
    museUsage: async () => ({ allowance: { asOfMs: old, weekly: { usedPercent: 30 } } }),
  });
  const next = await syncQuotaSnapshot({ ...options,
    fetchImpl: async () => new Response(null, { status: 503 }),
  });
  assert.match(next.note, /unavailable: anthropic, meta, openai, xai \(last-known observations retained\)/);
  const { providers, models } = readQuotaSnapshot(options.path);
  assert.deepEqual(providers.openai, initial.snapshot.providers.openai);
  assert.deepEqual(models?.["openai/gpt-array"], initial.snapshot.models?.["openai/gpt-array"]);
  assert.equal(providers.meta.remainingPercent, 70);
  assert.equal(providers.meta.remainingObservedAt, old);
});

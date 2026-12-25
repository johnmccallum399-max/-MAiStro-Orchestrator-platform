import { test } from "node:test";
import assert from "node:assert/strict";
import { RateLimiter } from "../src/rateLimiter.ts";
import type { Clock } from "../src/rateLimiter.ts";
import { HttpError, ModelRouter } from "../src/modelRouter.ts";
import { estimateTokens, packLines, SpeechCache } from "../src/gemini.ts";

class VirtualClock implements Clock {
  t = Date.UTC(2026, 11, 25, 12, 0, 0);
  now(): number { return this.t; }
  sleep(ms: number): Promise<void> { this.t += ms; return Promise.resolve(); }
}

test("rpm window: 90% headroom, then wait for the window", async () => {
  const clock = new VirtualClock();
  const limiter = new RateLimiter({ rpm: 10, tpm: 1_000_000, rpd: 1000 }, clock);
  for (let i = 0; i < 9; i++) await limiter.acquire(1); // 90% of 10
  assert.ok(limiter.waitMs(1) > 0);
  const before = clock.t;
  await limiter.acquire(1);
  assert.ok(clock.t - before >= 60_000);
});

test("tpm window blocks on tokens, not just count", async () => {
  const clock = new VirtualClock();
  const limiter = new RateLimiter({ rpm: 1000, tpm: 1000, rpd: 1000 }, clock);
  await limiter.acquire(800); // cap is 900
  assert.ok(limiter.waitMs(200) > 0);
  assert.equal(limiter.waitMs(100), 0);
});

test("daily quota exhausts and resets next day", async () => {
  const clock = new VirtualClock();
  const limiter = new RateLimiter({ rpm: 1000, tpm: 1_000_000, rpd: 10 }, clock);
  for (let i = 0; i < 9; i++) await limiter.acquire(1);
  assert.equal(limiter.dailyExhausted(), true);
  await assert.rejects(() => limiter.acquire(1), /daily quota/);
  clock.t += 24 * 60 * 60 * 1000;
  assert.equal(limiter.dailyExhausted(), false);
});

test("router uses first model with room", async () => {
  const clock = new VirtualClock();
  const router = new ModelRouter([
    { id: "a", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
    { id: "b", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
  ], { clock });
  const { modelId, result } = await router.run(["a", "b"], "hi", async (m) => `from ${m}`);
  assert.equal(modelId, "a");
  assert.equal(result, "from a");
});

test("router fails over on 5xx after retries", async () => {
  const clock = new VirtualClock();
  const router = new ModelRouter([
    { id: "a", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
    { id: "b", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
  ], { clock, maxRetriesPerModel: 1, baseBackoffMs: 100 });
  let aCalls = 0;
  const { modelId } = await router.run(["a", "b"], "hi", async (m) => {
    if (m === "a") { aCalls++; throw new HttpError(503, "down"); }
    return "ok";
  });
  assert.equal(aCalls, 2);
  assert.equal(modelId, "b");
});

test("router honours Retry-After on 429", async () => {
  const clock = new VirtualClock();
  const router = new ModelRouter([
    { id: "a", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
  ], { clock, maxRetriesPerModel: 1 });
  let calls = 0;
  const before = clock.t;
  const { result } = await router.run(["a"], "hi", async () => {
    calls++;
    if (calls === 1) throw new HttpError(429, "slow down", 5000);
    return "ok";
  });
  assert.equal(result, "ok");
  assert.ok(clock.t - before >= 5000);
});

test("long Retry-After 429 marks model done for the day and fails over", async () => {
  const clock = new VirtualClock();
  const router = new ModelRouter([
    { id: "a", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
    { id: "b", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
  ], { clock });
  const { modelId } = await router.run(["a", "b"], "hi", async (m) => {
    if (m === "a") throw new HttpError(429, "daily", 13 * 60 * 60 * 1000);
    return "ok";
  });
  assert.equal(modelId, "b");
  assert.equal(router.limiter("a").dailyExhausted(), true);
});

test("non-429 4xx throws immediately, no failover", async () => {
  const clock = new VirtualClock();
  const router = new ModelRouter([
    { id: "a", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
    { id: "b", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
  ], { clock });
  let bCalls = 0;
  await assert.rejects(
    () => router.run(["a", "b"], "hi", async (m) => {
      if (m === "b") bCalls++;
      throw new HttpError(400, "bad request");
    }),
    /bad request/,
  );
  assert.equal(bCalls, 0);
});

test("backoff grows between retries", async () => {
  const clock = new VirtualClock();
  const router = new ModelRouter([
    { id: "a", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
  ], { clock, maxRetriesPerModel: 2, baseBackoffMs: 1000 });
  const before = clock.t;
  await assert.rejects(() => router.run(["a"], "hi", async () => {
    throw new HttpError(500, "boom");
  }), /boom/);
  assert.ok(clock.t - before >= 3000); // 1000 + 2000
});

test("packLines, estimateTokens, SpeechCache", () => {
  assert.deepEqual(packLines(["one", "two", "three"], 7), ["one\ntwo", "three"]);
  assert.deepEqual(packLines(["", "  ", "x"]), ["x"]);
  assert.equal(estimateTokens("12345678"), 2);
  const cache = new SpeechCache();
  cache.set("Kore", "hello", "AUDIO");
  assert.equal(cache.get("Kore", "hello"), "AUDIO");
  assert.equal(cache.get("Puck", "hello"), undefined);
});

test("overflow: burst spills to second model instead of queueing 60s", async () => {
  const clock = new VirtualClock();
  const router = new ModelRouter([
    { id: "a", limits: { rpm: 10, tpm: 100000, rpd: 100 } },
    { id: "b", limits: { rpm: 10, tpm: 100000, rpd: 100 } },
  ], { clock });
  for (let i = 0; i < 9; i++) router.limiter("a").record(1); // a at 90% cap
  const before = clock.t;
  const { modelId } = await router.run(["a", "b"], "hi", async (m) => m);
  assert.equal(modelId, "b");
  assert.equal(clock.t, before); // no 60s sleep
});

test("daily reset follows Pacific midnight, not UTC", async () => {
  const clock = new VirtualClock();
  clock.t = Date.UTC(2026, 11, 25, 6, 0, 0); // Dec 24, 10pm Pacific
  const limiter = new RateLimiter({ rpm: 1000, tpm: 1000000, rpd: 10 }, clock);
  for (let i = 0; i < 9; i++) await limiter.acquire(1);
  assert.equal(limiter.dailyExhausted(), true);
  clock.t = Date.UTC(2026, 11, 25, 7, 0, 0); // UTC date changed, Pacific not yet (11pm)
  assert.equal(limiter.dailyExhausted(), true);
  clock.t = Date.UTC(2026, 11, 25, 8, 30, 0); // past Pacific midnight
  assert.equal(limiter.dailyExhausted(), false);
});

test("daily-quota 429 detected from error body, no retries burned", async () => {
  const clock = new VirtualClock();
  const router = new ModelRouter([
    { id: "a", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
    { id: "b", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
  ], { clock });
  let aCalls = 0;
  const { modelId } = await router.run(["a", "b"], "hi", async (m) => {
    if (m === "a") { aCalls++; throw new HttpError(429, "Quota exceeded: GenerateRequestsPerDayPerProjectPerModel"); }
    return "ok";
  });
  assert.equal(aCalls, 1);
  assert.equal(modelId, "b");
  assert.equal(router.limiter("a").dailyExhausted(), true);
});

test("per-minute 429 cools model down for other requests", async () => {
  const clock = new VirtualClock();
  const router = new ModelRouter([
    { id: "a", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
    { id: "b", limits: { rpm: 100, tpm: 100000, rpd: 100 } },
  ], { clock, maxRetriesPerModel: 0 });
  await assert.rejects(() => router.run(["a"], "hi", async () => {
    throw new HttpError(429, "slow down", 30_000);
  }));
  assert.ok(router.limiter("a").waitMs(1) >= 30_000);
  const { modelId } = await router.run(["a", "b"], "hi", async (m) => m);
  assert.equal(modelId, "b"); // overflow while a cools down
});

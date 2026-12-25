import { RateLimiter, systemClock } from "./rateLimiter.ts";
import type { Clock, ModelLimits } from "./rateLimiter.ts";

export interface ModelSpec {
  id: string;
  limits: ModelLimits;
}

export class HttpError extends Error {
  status: number;
  retryAfterMs?: number;
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export type Transport<Req, Res> = (modelId: string, request: Req) => Promise<Res>;

export interface RouterOptions {
  clock?: Clock;
  headroom?: number;
  maxRetriesPerModel?: number;
  baseBackoffMs?: number;
  estimateTokens?: (request: unknown) => number;
  /** Longest a request queues on one model before overflowing. */
  queueLimitMs?: number;
}

/**
 * Sends each request to the first model in its fallback chain that has
 * room. On 429/5xx it backs off (honouring Retry-After) and fails over.
 * A model whose daily quota is spent is skipped for the rest of the day.
 * Other 4xx errors are the caller's fault and throw immediately.
 */
export class ModelRouter {
  private readonly limiters = new Map<string, RateLimiter>();
  private readonly clock: Clock;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly estimateTokens: (request: unknown) => number;
  private readonly queueLimitMs: number;

  constructor(models: ModelSpec[], options: RouterOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.maxRetries = options.maxRetriesPerModel ?? 2;
    this.baseBackoffMs = options.baseBackoffMs ?? 500;
    this.estimateTokens = options.estimateTokens ?? (() => 1);
    this.queueLimitMs = options.queueLimitMs ?? 2000;
    for (const m of models) {
      this.limiters.set(m.id, new RateLimiter(m.limits, this.clock, options.headroom));
    }
  }

  limiter(modelId: string): RateLimiter {
    const l = this.limiters.get(modelId);
    if (!l) throw new Error(`unknown model: ${modelId}`);
    return l;
  }

  async run<Req, Res>(
    chain: string[],
    request: Req,
    transport: Transport<Req, Res>,
  ): Promise<{ modelId: string; result: Res }> {
    const tokens = Math.max(1, this.estimateTokens(request));
    let lastError: unknown = new Error("empty fallback chain");
    // Overflow: prefer chain order, but skip a model whose queue wait
    // exceeds the limit when a later model fits sooner. If none fit
    // within the limit, use the shortest wait.
    const waits = chain.map((id) => this.limiter(id).waitMs(tokens));
    const ordered = chain
      .map((id, i) => ({ id, wait: waits[i], i }))
      .filter((x) => x.wait !== Infinity)
      .sort((a, b) => {
        const aFits = a.wait <= this.queueLimitMs;
        const bFits = b.wait <= this.queueLimitMs;
        if (aFits && bFits) return a.i - b.i;
        if (aFits !== bFits) return aFits ? -1 : 1;
        return a.wait - b.wait || a.i - b.i;
      })
      .map((x) => x.id);

    for (const modelId of ordered) {
      const limiter = this.limiter(modelId);
      if (limiter.dailyExhausted()) continue;

      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        if (limiter.dailyExhausted()) break;
        try {
          await limiter.acquire(tokens);
        } catch {
          break; // daily quota spent while queueing; fail over
        }
        try {
          const result = await transport(modelId, request);
          return { modelId, result };
        } catch (err) {
          lastError = err;
          const status = err instanceof HttpError ? err.status : 0;
          if (status >= 400 && status < 500 && status !== 429) throw err;
          const retryAfter = err instanceof HttpError ? err.retryAfterMs : undefined;
          if (status === 429) {
            const daily = /perday|per day|daily|requests per day/i.test(
              err instanceof Error ? err.message : "",
            ) || (retryAfter !== undefined && retryAfter > 60_000);
            if (daily) {
              limiter.exhaustDaily();
              break;
            }
            // Per-minute limit: cool the model down for every queued
            // request, not just this one.
            limiter.coolDown(retryAfter ?? this.baseBackoffMs * 2 ** attempt);
          }
          if (attempt < this.maxRetries) {
            const backoff = retryAfter ?? this.baseBackoffMs * 2 ** attempt;
            await this.clock.sleep(backoff);
          }
        }
      }
    }
    throw lastError;
  }
}

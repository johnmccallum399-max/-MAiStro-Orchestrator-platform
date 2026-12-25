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

  constructor(models: ModelSpec[], options: RouterOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.maxRetries = options.maxRetriesPerModel ?? 2;
    this.baseBackoffMs = options.baseBackoffMs ?? 500;
    this.estimateTokens = options.estimateTokens ?? (() => 1);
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

    for (const modelId of chain) {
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
          if (status === 429 && retryAfter !== undefined && retryAfter > 60_000) {
            // A long Retry-After on a 429 almost always means the daily
            // quota, not the minute window. Skip this model today.
            limiter.exhaustDaily();
            break;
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

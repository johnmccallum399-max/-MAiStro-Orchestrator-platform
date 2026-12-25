export interface ModelLimits {
  rpm: number;
  tpm: number;
  rpd: number;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

interface Stamp { at: number; tokens: number; }

/**
 * Per-model sliding-window limiter.
 * Stays at `headroom` (default 90%) of every ceiling so a burst from
 * another process sharing the same project does not tip us into a 429.
 * Requests queue FIFO per model. Daily counts reset at midnight
 * Pacific, matching Google's RPD reset.
 */
export class RateLimiter {
  readonly limits: ModelLimits;
  private readonly clock: Clock;
  private readonly headroom: number;
  private stamps: Stamp[] = [];
  private dayKey = "";
  private dayCount = 0;
  private queue: Promise<void> = Promise.resolve();
  private cooldownUntil = 0;

  constructor(limits: ModelLimits, clock: Clock = systemClock, headroom = 0.9) {
    this.limits = limits;
    this.clock = clock;
    this.headroom = headroom;
  }

  private cap(n: number): number {
    return Math.max(1, Math.floor(n * this.headroom));
  }

  private rollDay(now: number): void {
    const key = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date(now));
    if (key !== this.dayKey) {
      this.dayKey = key;
      this.dayCount = 0;
    }
  }

  /** True when today's request budget (at headroom) is spent. */
  dailyExhausted(): boolean {
    this.rollDay(this.clock.now());
    return this.dayCount >= this.cap(this.limits.rpd);
  }

  /** Milliseconds until a request of `tokens` fits, or 0 if it fits now. Does not record. */
  waitMs(tokens: number): number {
    const now = this.clock.now();
    this.rollDay(now);
    if (this.dayCount >= this.cap(this.limits.rpd)) return Infinity;
    const cooldown = this.cooldownUntil - now;
    this.stamps = this.stamps.filter((s) => now - s.at < 60_000);
    const rpmCap = this.cap(this.limits.rpm);
    const tpmCap = this.cap(this.limits.tpm);
    const usedTokens = this.stamps.reduce((a, s) => a + s.tokens, 0);
    if (this.stamps.length < rpmCap && usedTokens + tokens <= tpmCap) return Math.max(0, cooldown);
    // Wait until enough old stamps age out of the 60s window.
    let count = this.stamps.length;
    let toks = usedTokens;
    for (const s of this.stamps) {
      if (count < rpmCap && toks + tokens <= tpmCap) break;
      count -= 1;
      toks -= s.tokens;
      if (count < rpmCap && toks + tokens <= tpmCap) {
        return Math.max(0, cooldown, s.at + 60_000 - now);
      }
    }
    // A single request bigger than the whole TPM budget: let it through
    // alone rather than deadlock, once the window is empty.
    if (tokens > tpmCap && this.stamps.length > 0) {
      return Math.max(0, cooldown, this.stamps[this.stamps.length - 1].at + 60_000 - now);
    }
    return Math.max(0, cooldown);
  }

  /** Block this model for all queued requests (e.g. after a 429). */
  coolDown(ms: number): void {
    this.cooldownUntil = Math.max(this.cooldownUntil, this.clock.now() + ms);
  }

  /** Record a request now. Caller must have checked waitMs. */
  record(tokens: number): void {
    const now = this.clock.now();
    this.rollDay(now);
    this.stamps.push({ at: now, tokens });
    this.dayCount += 1;
  }

  /** Mark the daily quota as spent (e.g. a 429 that says so). */
  exhaustDaily(): void {
    this.rollDay(this.clock.now());
    this.dayCount = this.cap(this.limits.rpd);
  }

  /** Wait (FIFO) until the request fits, then record it. */
  acquire(tokens: number): Promise<void> {
    const run = async (): Promise<void> => {
      for (;;) {
        const wait = this.waitMs(tokens);
        if (wait === Infinity) throw new Error("daily quota exhausted");
        if (wait <= 0) {
          this.record(tokens);
          return;
        }
        await this.clock.sleep(wait);
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
}

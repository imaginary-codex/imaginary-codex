import { type Clock, systemClock } from './clock.js';

export const BWIKI_API_MIN_REFILL_INTERVAL_MS = 5_000;
export const BWIKI_API_DEFAULT_REFILL_INTERVAL_MS = 6_000;
export const BWIKI_API_DEFAULT_BURST_CAPACITY = 2;
export const BWIKI_API_DEFAULT_MIN_SPACING_MS = 1_000;

export const BWIKI_PAGE_DEFAULT_BURST_CAPACITY = 2;
export const BWIKI_PAGE_DEFAULT_REFILL_INTERVAL_MS = 3_000;
export const BWIKI_PAGE_DEFAULT_MIN_SPACING_MS = 1_200;

export const BWIKI_HOST_DEFAULT_MIN_SPACING_MS = 1_200;
export const BWIKI_HOST_DEFAULT_MAX_QUEUE_DEPTH = 4;

export class RateLimitQueueOverflowError extends Error {
  public readonly maxQueueDepth: number;
  public readonly currentPending: number;

  constructor(maxQueueDepth: number, currentPending: number) {
    super(
      `Upstream request queue is full (${currentPending}/${maxQueueDepth} pending); reduce parallel batch size to <=2.`,
    );
    this.name = 'RateLimitQueueOverflowError';
    this.maxQueueDepth = maxQueueDepth;
    this.currentPending = currentPending;
  }
}

export interface TokenBucketOptions {
  /** Maximum burst tokens held by the bucket. */
  capacity: number;
  /** Milliseconds to regenerate 1 token. */
  refillIntervalMs: number;
  /** Minimum spacing in milliseconds between any two consecutive requests. */
  minSpacingMs: number;
  /** Hard lower bound applied to refillIntervalMs (optional safety clamp). */
  minRefillIntervalMs?: number;
  /** Optional upper bound on total active + queued callers before fast-failing. */
  maxQueueDepth?: number;
  /** Injectable clock for deterministic testing. */
  clock?: Clock;
}

/**
 * Single-concurrency (maxConcurrency = 1) FIFO token-bucket rate limiter.
 * Guarantees polite spacing, bounded burst, and deterministic steady-state rate.
 */
export class TokenBucketRateLimiter {
  public readonly capacity: number;
  public readonly refillIntervalMs: number;
  public readonly minSpacingMs: number;
  public readonly maxQueueDepth: number | null;
  public readonly maxConcurrency = 1 as const;

  private readonly clock: Clock;
  private tokens: number;
  private lastRefillTime: number;
  private lastGrantTime: number | null = null;
  private pendingCount = 0;
  private queueTail: Promise<void> = Promise.resolve();

  constructor(options: TokenBucketOptions) {
    if (options.capacity < 1) {
      throw new Error('TokenBucket capacity must be >= 1');
    }
    const clampFloor = options.minRefillIntervalMs ?? 0;
    this.capacity = Math.floor(options.capacity);
    this.refillIntervalMs = Math.max(clampFloor, Math.floor(options.refillIntervalMs));
    this.minSpacingMs = Math.max(0, Math.floor(options.minSpacingMs));
    this.maxQueueDepth =
      options.maxQueueDepth !== undefined
        ? Math.max(1, Math.floor(options.maxQueueDepth))
        : null;
    this.clock = options.clock ?? systemClock;
    this.tokens = this.capacity;
    this.lastRefillTime = this.clock.now();
  }

  private refill(): void {
    const now = this.clock.now();
    if (this.tokens >= this.capacity) {
      this.lastRefillTime = now;
      return;
    }
    const elapsed = now - this.lastRefillTime;
    if (elapsed >= this.refillIntervalMs) {
      const gained = Math.floor(elapsed / this.refillIntervalMs);
      this.tokens = Math.min(this.capacity, this.tokens + gained);
      if (this.tokens >= this.capacity) {
        this.lastRefillTime = now;
      } else {
        this.lastRefillTime += gained * this.refillIntervalMs;
      }
    }
  }

  private async waitForSlot(): Promise<void> {
    // 1. Enforce minimum spacing since the previous granted call
    if (this.lastGrantTime !== null && this.minSpacingMs > 0) {
      const sinceLast = this.clock.now() - this.lastGrantTime;
      const spacingWait = this.minSpacingMs - sinceLast;
      if (spacingWait > 0) {
        await this.clock.sleep(spacingWait);
      }
    }

    // 2. Refill tokens and wait if bucket is empty
    this.refill();
    while (this.tokens < 1) {
      const elapsed = this.clock.now() - this.lastRefillTime;
      const waitMs = Math.max(1, this.refillIntervalMs - elapsed);
      await this.clock.sleep(waitMs);
      this.refill();
    }

    // 3. Consume 1 token; if bucket was full, start refill timer from now
    const now = this.clock.now();
    if (this.tokens === this.capacity) {
      this.lastRefillTime = now;
    }
    this.tokens -= 1;
    this.lastGrantTime = now;
  }

  /**
   * Executes `fn` sequentially (maxConcurrency = 1) once a token and spacing slot are granted.
   * Optional `preFlightCheck` runs at queue head BEFORE waiting or consuming a token, allowing
   * queued callers to fail fast in 0ms if a circuit breaker opened while queued.
   */
  public schedule<T>(
    fn: () => Promise<T>,
    options?: { preFlightCheck?: () => void },
  ): Promise<T> {
    if (
      this.maxQueueDepth !== null &&
      this.pendingCount >= this.maxQueueDepth
    ) {
      try {
        options?.preFlightCheck?.();
      } catch (err) {
        return Promise.reject(err);
      }
      return Promise.reject(
        new RateLimitQueueOverflowError(this.maxQueueDepth, this.pendingCount),
      );
    }

    this.pendingCount += 1;
    const run = async (): Promise<T> => {
      try {
        options?.preFlightCheck?.();
        await this.waitForSlot();
        return await fn();
      } finally {
        this.pendingCount = Math.max(0, this.pendingCount - 1);
      }
    };

    const resultPromise = this.queueTail.then(run, run);
    // Keep queue moving regardless of whether `fn` succeeded or threw
    this.queueTail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  public getPendingCount(): number {
    return this.pendingCount;
  }

  public getAvailableTokens(): number {
    this.refill();
    return this.tokens;
  }
}

/**
 * Locked G1 BWIKI `/ys/api.php` limiter:
 * burst = 2, steady refill = 1 token / 6 s (hard floor >= 5 s), minSpacing = 1 s, maxConcurrency = 1.
 */
export function createBwikiApiRateLimiter(options?: {
  refillIntervalMs?: number;
  clock?: Clock;
}): TokenBucketRateLimiter {
  return new TokenBucketRateLimiter({
    capacity: BWIKI_API_DEFAULT_BURST_CAPACITY,
    refillIntervalMs:
      options?.refillIntervalMs ?? BWIKI_API_DEFAULT_REFILL_INTERVAL_MS,
    minRefillIntervalMs: BWIKI_API_MIN_REFILL_INTERVAL_MS,
    minSpacingMs: BWIKI_API_DEFAULT_MIN_SPACING_MS,
    clock: options?.clock,
  });
}

/**
 * Polite single-concurrency token-bucket limiter for BWIKI `/ys/<Title>` page reads:
 * burst = 2 with 1.2 s minimum spacing and 1 token / 3 s steady refill.
 */
export function createBwikiPageRateLimiter(options?: {
  clock?: Clock;
}): TokenBucketRateLimiter {
  return new TokenBucketRateLimiter({
    capacity: BWIKI_PAGE_DEFAULT_BURST_CAPACITY,
    refillIntervalMs: BWIKI_PAGE_DEFAULT_REFILL_INTERVAL_MS,
    minSpacingMs: BWIKI_PAGE_DEFAULT_MIN_SPACING_MS,
    clock: options?.clock,
  });
}

/**
 * Host-level shared serial gate across BWIKI page and API channels:
 * enforces strict global maxConcurrency = 1, shared minimum spacing (1.2 s),
 * and bounded queue depth (4) so concurrent bursts never hit the host simultaneously.
 */
export function createBwikiHostRateLimiter(options?: {
  clock?: Clock;
  maxQueueDepth?: number;
}): TokenBucketRateLimiter {
  return new TokenBucketRateLimiter({
    capacity: 1,
    refillIntervalMs: BWIKI_HOST_DEFAULT_MIN_SPACING_MS,
    minSpacingMs: BWIKI_HOST_DEFAULT_MIN_SPACING_MS,
    maxQueueDepth:
      options?.maxQueueDepth ?? BWIKI_HOST_DEFAULT_MAX_QUEUE_DEPTH,
    clock: options?.clock,
  });
}

/**
 * Polite single-concurrency limiter for Fandom `/api.php` calls.
 */
export function createFandomRateLimiter(options?: {
  clock?: Clock;
}): TokenBucketRateLimiter {
  return new TokenBucketRateLimiter({
    capacity: 1,
    refillIntervalMs: 500,
    minSpacingMs: 500,
    clock: options?.clock,
  });
}

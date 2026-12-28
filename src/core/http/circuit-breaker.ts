import { type Clock, systemClock } from './clock.js';

export type CircuitDomain = 'fandom' | 'bwiki_api' | 'bwiki_page';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitDomainConfig {
  cooldownMs: number;
  backoffStepsMs?: readonly number[];
}

export interface CircuitFailureOptions {
  /** Explicit one-off cooldown duration overriding default/backoff duration. */
  cooldownMs?: number;
  /** Whether this failure increments the domain's consecutive-failure backoff counter (default true). */
  countTowardsBackoff?: boolean;
  /** When true (default), never shorten an already-active longer OPEN cooldown window. */
  preserveLongerCooldown?: boolean;
}

export interface CircuitCheckResult {
  allowed: boolean;
  state: CircuitState;
  retryAfterSeconds: number;
  lastReason: string | null;
}

export interface CircuitSnapshot {
  domain: CircuitDomain;
  state: CircuitState;
  openUntil: number | null;
  retryAfterSeconds: number;
  lastReason: string | null;
}

interface InternalDomainState {
  state: CircuitState;
  openUntil: number | null;
  lastReason: string | null;
  probeInFlight: boolean;
  consecutiveFailures: number;
}

export const DEFAULT_CIRCUIT_COOLDOWNS_MS: Record<CircuitDomain, number> = {
  fandom: 600_000, // 10 minutes
  bwiki_api: 180_000, // 180 seconds
  bwiki_page: 180_000, // 180 seconds cap
};

/**
 * Exponential backoff ladder for BWIKI CDN HTML reads (`bwiki_page`):
 * 30s -> 60s -> 120s -> 180s cap, reset to 0 on first successful read.
 */
export const DEFAULT_BWIKI_PAGE_BACKOFF_MS: readonly number[] = [
  30_000,
  60_000,
  120_000,
  180_000,
];

/**
 * Short protective cooldown applied to `bwiki_api` when `bwiki_page` hits an
 * access/rate-limit block, preventing immediate double-hits without locking
 * a healthy `/ys/api.php` channel for the full 180s.
 */
export const DEFAULT_BWIKI_LINKED_API_COOLDOWN_MS = 15_000;

/**
 * Session-level circuit breaker maintaining independent state across tool calls
 * for `fandom`, `bwiki_api`, and `bwiki_page`.
 */
export class SessionCircuitBreaker {
  private readonly clock: Clock;
  private readonly configs: Record<CircuitDomain, CircuitDomainConfig>;
  private readonly states: Record<CircuitDomain, InternalDomainState>;

  constructor(options?: {
    clock?: Clock;
    cooldownsMs?: Partial<Record<CircuitDomain, number>>;
    backoffStepsMs?: Partial<Record<CircuitDomain, readonly number[]>>;
  }) {
    this.clock = options?.clock ?? systemClock;
    const explicitPageCooldown = options?.cooldownsMs?.bwiki_page;
    const pageBackoff =
      options?.backoffStepsMs?.bwiki_page ??
      (explicitPageCooldown === undefined
        ? DEFAULT_BWIKI_PAGE_BACKOFF_MS
        : undefined);

    this.configs = {
      fandom: {
        cooldownMs:
          options?.cooldownsMs?.fandom ?? DEFAULT_CIRCUIT_COOLDOWNS_MS.fandom,
        ...(options?.backoffStepsMs?.fandom
          ? { backoffStepsMs: options.backoffStepsMs.fandom }
          : {}),
      },
      bwiki_api: {
        cooldownMs:
          options?.cooldownsMs?.bwiki_api ??
          DEFAULT_CIRCUIT_COOLDOWNS_MS.bwiki_api,
        ...(options?.backoffStepsMs?.bwiki_api
          ? { backoffStepsMs: options.backoffStepsMs.bwiki_api }
          : {}),
      },
      bwiki_page: {
        cooldownMs:
          explicitPageCooldown ?? DEFAULT_CIRCUIT_COOLDOWNS_MS.bwiki_page,
        ...(pageBackoff ? { backoffStepsMs: pageBackoff } : {}),
      },
    };

    this.states = {
      fandom: {
        state: 'CLOSED',
        openUntil: null,
        lastReason: null,
        probeInFlight: false,
        consecutiveFailures: 0,
      },
      bwiki_api: {
        state: 'CLOSED',
        openUntil: null,
        lastReason: null,
        probeInFlight: false,
        consecutiveFailures: 0,
      },
      bwiki_page: {
        state: 'CLOSED',
        openUntil: null,
        lastReason: null,
        probeInFlight: false,
        consecutiveFailures: 0,
      },
    };
  }

  private refreshState(domain: CircuitDomain): InternalDomainState {
    const entry = this.states[domain];
    if (
      entry.state === 'OPEN' &&
      entry.openUntil !== null &&
      this.clock.now() >= entry.openUntil
    ) {
      entry.state = 'HALF_OPEN';
      entry.openUntil = null;
      entry.probeInFlight = false;
    }
    return entry;
  }

  /**
   * Checks whether a call to `domain` is permitted right now.
   * When transitioning to HALF_OPEN, grants a single probe slot until success/failure is recorded.
   */
  public tryAcquire(domain: CircuitDomain): CircuitCheckResult {
    const entry = this.refreshState(domain);

    if (entry.state === 'CLOSED') {
      return {
        allowed: true,
        state: 'CLOSED',
        retryAfterSeconds: 0,
        lastReason: entry.lastReason,
      };
    }

    if (entry.state === 'HALF_OPEN') {
      if (!entry.probeInFlight) {
        entry.probeInFlight = true;
        return {
          allowed: true,
          state: 'HALF_OPEN',
          retryAfterSeconds: 0,
          lastReason: entry.lastReason,
        };
      }
      return {
        allowed: false,
        state: 'HALF_OPEN',
        retryAfterSeconds: 1,
        lastReason: entry.lastReason,
      };
    }

    const remainingMs = Math.max(0, (entry.openUntil ?? 0) - this.clock.now());
    return {
      allowed: false,
      state: 'OPEN',
      retryAfterSeconds: Math.ceil(remainingMs / 1000),
      lastReason: entry.lastReason,
    };
  }

  public recordSuccess(domain: CircuitDomain): void {
    const entry = this.states[domain];
    entry.state = 'CLOSED';
    entry.openUntil = null;
    entry.lastReason = null;
    entry.probeInFlight = false;
    entry.consecutiveFailures = 0;
  }

  public recordFailure(
    domain: CircuitDomain,
    reason: string,
    options?: CircuitFailureOptions,
  ): void {
    const entry = this.refreshState(domain);
    const config = this.configs[domain];
    const now = this.clock.now();

    let cooldownMs: number;
    if (
      options?.cooldownMs !== undefined &&
      Number.isFinite(options.cooldownMs)
    ) {
      cooldownMs = Math.max(0, Math.floor(options.cooldownMs));
    } else if (config.backoffStepsMs && config.backoffStepsMs.length > 0) {
      const idx = Math.min(
        entry.consecutiveFailures,
        config.backoffStepsMs.length - 1,
      );
      cooldownMs = config.backoffStepsMs[idx] ?? config.cooldownMs;
    } else {
      cooldownMs = config.cooldownMs;
    }

    const candidateOpenUntil = now + cooldownMs;
    const preserveLonger = options?.preserveLongerCooldown ?? true;
    if (
      preserveLonger &&
      entry.state === 'OPEN' &&
      entry.openUntil !== null &&
      entry.openUntil > candidateOpenUntil
    ) {
      entry.probeInFlight = false;
      return;
    }

    if (options?.countTowardsBackoff ?? true) {
      entry.consecutiveFailures += 1;
    }

    entry.state = 'OPEN';
    entry.openUntil = candidateOpenUntil;
    entry.lastReason = reason;
    entry.probeInFlight = false;
  }

  /**
   * Applies a short protective cooldown to a sibling domain without incrementing
   * its own backoff counter or shortening an already-active longer cooldown.
   */
  public recordLinkedCooldown(
    domain: CircuitDomain,
    reason: string,
    cooldownMs: number,
  ): void {
    this.recordFailure(domain, reason, {
      cooldownMs,
      countTowardsBackoff: false,
      preserveLongerCooldown: true,
    });
  }

  /**
   * Releases an in-flight HALF_OPEN probe slot without recording success or failure
   * (e.g. when a probe was rejected locally by input/whitelist validation).
   */
  public releaseProbe(domain: CircuitDomain): void {
    const entry = this.states[domain];
    if (entry.state === 'HALF_OPEN') {
      entry.probeInFlight = false;
    }
  }

  public getSnapshot(domain: CircuitDomain): CircuitSnapshot {
    const entry = this.refreshState(domain);
    const remainingMs =
      entry.state === 'OPEN' && entry.openUntil !== null
        ? Math.max(0, entry.openUntil - this.clock.now())
        : 0;
    return {
      domain,
      state: entry.state,
      openUntil: entry.openUntil,
      retryAfterSeconds: Math.ceil(remainingMs / 1000),
      lastReason: entry.lastReason,
    };
  }
}

import { type Clock, systemClock } from './clock.js';

export type CircuitDomain = 'fandom' | 'bwiki_api' | 'bwiki_page';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitDomainConfig {
  cooldownMs: number;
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
}

export const DEFAULT_CIRCUIT_COOLDOWNS_MS: Record<CircuitDomain, number> = {
  fandom: 600_000, // 10 minutes
  bwiki_api: 180_000, // 180 seconds
  bwiki_page: 180_000, // 180 seconds
};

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
  }) {
    this.clock = options?.clock ?? systemClock;
    this.configs = {
      fandom: {
        cooldownMs:
          options?.cooldownsMs?.fandom ?? DEFAULT_CIRCUIT_COOLDOWNS_MS.fandom,
      },
      bwiki_api: {
        cooldownMs:
          options?.cooldownsMs?.bwiki_api ??
          DEFAULT_CIRCUIT_COOLDOWNS_MS.bwiki_api,
      },
      bwiki_page: {
        cooldownMs:
          options?.cooldownsMs?.bwiki_page ??
          DEFAULT_CIRCUIT_COOLDOWNS_MS.bwiki_page,
      },
    };

    this.states = {
      fandom: {
        state: 'CLOSED',
        openUntil: null,
        lastReason: null,
        probeInFlight: false,
      },
      bwiki_api: {
        state: 'CLOSED',
        openUntil: null,
        lastReason: null,
        probeInFlight: false,
      },
      bwiki_page: {
        state: 'CLOSED',
        openUntil: null,
        lastReason: null,
        probeInFlight: false,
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
  }

  public recordFailure(domain: CircuitDomain, reason: string): void {
    const entry = this.states[domain];
    entry.state = 'OPEN';
    entry.openUntil = this.clock.now() + this.configs[domain].cooldownMs;
    entry.lastReason = reason;
    entry.probeInFlight = false;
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

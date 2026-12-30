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
  /** Minimum cooldown floor (e.g. from upstream Retry-After), applied via Math.max without overriding backoff ladder. */
  minCooldownMs?: number;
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

/** Upper cap (30 minutes) when honoring an upstream `Retry-After` header. */
export const MAX_RETRY_AFTER_MS = 1_800_000;

const HTTP_WEEKDAY_PREFIX_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/i;
const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} (?:GMT|UTC)$/i;
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} (?:GMT|UTC)$/i;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/i;

function parseSingleRetryAfterMs(
  trimmed: string,
  nowMs: number,
  cappedMaxMs: number,
): number | undefined {
  if (!trimmed) {
    return undefined;
  }

  if (/^\d+$/.test(trimmed)) {
    if (/^0+$/.test(trimmed)) {
      return undefined;
    }
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds * 1000 >= cappedMaxMs) {
      return cappedMaxMs;
    }
    return Math.min(cappedMaxMs, Math.ceil(seconds * 1000));
  }

  let dateInput: string | null = null;
  if (IMF_FIXDATE_RE.test(trimmed) || RFC850_DATE_RE.test(trimmed)) {
    dateInput = trimmed;
  } else if (ASCTIME_DATE_RE.test(trimmed)) {
    // RFC 9110 §5.6.7: asctime-date is implicitly GMT; append GMT to avoid local-TZ drift.
    dateInput = `${trimmed} GMT`;
  }

  if (!dateInput) {
    return undefined;
  }

  const parsedDateMs = Date.parse(dateInput);
  if (!Number.isFinite(parsedDateMs)) {
    return undefined;
  }
  const delayMs = parsedDateMs - nowMs;
  if (!Number.isFinite(delayMs) || delayMs <= 0) {
    return undefined;
  }
  return Math.min(cappedMaxMs, Math.ceil(delayMs));
}

function splitRetryAfterHeaderValues(raw: string): string[] {
  const parts = raw.split(',');
  const merged: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!.trim();
    if (!part) {
      continue;
    }
    if (HTTP_WEEKDAY_PREFIX_RE.test(part) && i + 1 < parts.length) {
      merged.push(`${part}, ${parts[i + 1]!.trim()}`);
      i += 1;
    } else {
      merged.push(part);
    }
  }
  return merged;
}

/**
 * Parses an HTTP `Retry-After` header value (delta-seconds or RFC 9110 HTTP-date,
 * including comma-joined duplicate headers) relative to `nowMs`. Returns a positive
 * delay in milliseconds clamped to `maxMs`, or `undefined` when absent, invalid, or
 * in the past.
 */
export function parseRetryAfterMs(
  headerValue: string | undefined,
  nowMs: number,
  maxMs: number = MAX_RETRY_AFTER_MS,
): number | undefined {
  const cappedMaxMs = Math.floor(maxMs);
  if (
    !headerValue ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(cappedMaxMs) ||
    cappedMaxMs <= 0
  ) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return undefined;
  }

  const candidates = trimmed.includes(',')
    ? splitRetryAfterHeaderValues(trimmed)
    : [trimmed];

  let longest: number | undefined;
  for (const candidate of candidates) {
    const parsed = parseSingleRetryAfterMs(candidate, nowMs, cappedMaxMs);
    if (parsed !== undefined && (longest === undefined || parsed > longest)) {
      longest = parsed;
    }
  }
  return longest;
}

/**
 * Case-insensitively extracts and parses `Retry-After` from a response header map.
 */
export function parseRetryAfterFromHeaders(
  headers: Record<string, string> | undefined,
  nowMs: number,
  maxMs: number = MAX_RETRY_AFTER_MS,
): number | undefined {
  if (!headers) {
    return undefined;
  }
  const direct = headers['retry-after'];
  if (direct !== undefined) {
    return parseRetryAfterMs(direct, nowMs, maxMs);
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'retry-after') {
      return parseRetryAfterMs(value, nowMs, maxMs);
    }
  }
  return undefined;
}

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

    if (
      options?.minCooldownMs !== undefined &&
      Number.isFinite(options.minCooldownMs) &&
      options.minCooldownMs > 0
    ) {
      cooldownMs = Math.max(cooldownMs, Math.floor(options.minCooldownMs));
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

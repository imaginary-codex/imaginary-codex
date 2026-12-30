import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/core/http/clock.js';
import {
  DEFAULT_BWIKI_LINKED_API_COOLDOWN_MS,
  DEFAULT_BWIKI_PAGE_BACKOFF_MS,
  DEFAULT_CIRCUIT_COOLDOWNS_MS,
  MAX_RETRY_AFTER_MS,
  parseRetryAfterFromHeaders,
  parseRetryAfterMs,
  SessionCircuitBreaker,
} from '../src/core/http/circuit-breaker.js';
import {
  CompliantHttpClient,
  type HttpResponse,
  type HttpTransport,
} from '../src/core/http/http-client.js';
import {
  loadRuntimeConfig,
  MAX_BWIKI_API_INTERVAL_MS,
  MAX_FANDOM_COOLDOWN_MS,
  MAX_FANDOM_TIMEOUT_MS,
  MIN_FANDOM_COOLDOWN_MS,
  MIN_FANDOM_TIMEOUT_MS,
} from '../src/config/runtime-config.js';
import { BwikiProvider } from '../src/providers/bwiki-provider.js';
import { FandomProvider } from '../src/providers/fandom-provider.js';

describe('Session-level circuit breaker state machine', () => {
  it('opens fandom circuit for 10 minutes across tool calls and recovers via HALF_OPEN', () => {
    const clock = new VirtualClock(10_000_000);
    const breaker = new SessionCircuitBreaker({ clock });

    expect(breaker.tryAcquire('fandom').allowed).toBe(true);

    // Timeout / 403 / 429 triggers immediate 10-minute session cooldown
    breaker.recordFailure('fandom', 'SOURCE_TIMEOUT');

    const blocked1 = breaker.tryAcquire('fandom');
    expect(blocked1.allowed).toBe(false);
    expect(blocked1.state).toBe('OPEN');
    expect(blocked1.retryAfterSeconds).toBe(600);

    // Still open after 5 minutes (across subsequent tool calls)
    clock.advance(300_000);
    const blocked2 = breaker.tryAcquire('fandom');
    expect(blocked2.allowed).toBe(false);
    expect(blocked2.retryAfterSeconds).toBe(300);

    // Cooldown elapsed -> HALF_OPEN grants exactly one probe
    clock.advance(300_000);
    const probe1 = breaker.tryAcquire('fandom');
    expect(probe1.allowed).toBe(true);
    expect(probe1.state).toBe('HALF_OPEN');

    // Second concurrent call while probe in flight is blocked
    const concurrent = breaker.tryAcquire('fandom');
    expect(concurrent.allowed).toBe(false);
    expect(concurrent.state).toBe('HALF_OPEN');

    // Probe succeeds -> CLOSED
    breaker.recordSuccess('fandom');
    const recovered = breaker.tryAcquire('fandom');
    expect(recovered.allowed).toBe(true);
    expect(recovered.state).toBe('CLOSED');
  });

  it('isolates bwiki_api 180s cooldown from bwiki_page CDN reads and fandom', () => {
    const clock = new VirtualClock(20_000_000);
    const breaker = new SessionCircuitBreaker({ clock });

    // HTTP 567 / 429 on BWIKI API triggers immediate 180s cooldown
    breaker.recordFailure('bwiki_api', 'HTTP_567');

    const apiCheck = breaker.tryAcquire('bwiki_api');
    expect(apiCheck.allowed).toBe(false);
    expect(apiCheck.state).toBe('OPEN');
    expect(apiCheck.retryAfterSeconds).toBe(
      DEFAULT_CIRCUIT_COOLDOWNS_MS.bwiki_api / 1000,
    );

    // CDN HTML page reads and Fandom remain unaffected
    expect(breaker.tryAcquire('bwiki_page').allowed).toBe(true);
    expect(breaker.tryAcquire('fandom').allowed).toBe(true);

    // If HALF_OPEN probe fails again, re-enters full 180s cooldown
    clock.advance(180_000);
    expect(breaker.tryAcquire('bwiki_api').state).toBe('HALF_OPEN');
    breaker.recordFailure('bwiki_api', 'HTTP_429');
    const reopened = breaker.tryAcquire('bwiki_api');
    expect(reopened.allowed).toBe(false);
    expect(reopened.retryAfterSeconds).toBe(180);
  });

  it('parses IMAGINARY_CODEX_SOURCES=zh cleanly without conflating with failure', () => {
    const cfgZh = loadRuntimeConfig({ IMAGINARY_CODEX_SOURCES: 'zh' });
    expect(cfgZh.sources).toBe('zh');

    const cfgDefault = loadRuntimeConfig({});
    expect(cfgDefault.sources).toBe('both');
  });

  it('applies exponential backoff (30s->60s->120s->180s) to bwiki_page and resets on success, while linked bwiki_api cooldown stays short and never shortens an active 180s lock', () => {
    const clock = new VirtualClock(30_000_000);
    const breaker = new SessionCircuitBreaker({ clock });

    // 1. bwiki_page exponential backoff steps: 30s -> 60s -> 120s -> 180s -> 180s
    const expectedSeconds = DEFAULT_BWIKI_PAGE_BACKOFF_MS.map((ms) => ms / 1000);
    for (const sec of [...expectedSeconds, expectedSeconds[expectedSeconds.length - 1]!]) {
      breaker.recordFailure('bwiki_page', 'http_567');
      const snap = breaker.getSnapshot('bwiki_page');
      expect(snap.state).toBe('OPEN');
      expect(snap.retryAfterSeconds).toBe(sec);
      clock.advance(sec * 1000);
      expect(breaker.tryAcquire('bwiki_page').state).toBe('HALF_OPEN');
    }

    // Success resets consecutive failures back to step 0 (30s)
    breaker.recordSuccess('bwiki_page');
    breaker.recordFailure('bwiki_page', 'http_567');
    expect(breaker.getSnapshot('bwiki_page').retryAfterSeconds).toBe(30);

    // 2. Linked short cooldown on bwiki_api expires in 15s (not 180s)
    breaker.recordLinkedCooldown(
      'bwiki_api',
      'linked_page_http_567',
      DEFAULT_BWIKI_LINKED_API_COOLDOWN_MS,
    );
    expect(breaker.getSnapshot('bwiki_api').retryAfterSeconds).toBe(15);
    clock.advance(15_000);
    expect(breaker.tryAcquire('bwiki_api')).toMatchObject({
      allowed: true,
      state: 'HALF_OPEN',
    });
    breaker.recordSuccess('bwiki_api');

    // 3. Linked short cooldown MUST NOT shorten an existing 180s bwiki_api cooldown
    breaker.recordFailure('bwiki_api', 'http_567');
    expect(breaker.getSnapshot('bwiki_api').retryAfterSeconds).toBe(180);
    clock.advance(30_000); // 150s remaining
    breaker.recordLinkedCooldown(
      'bwiki_api',
      'linked_page_http_567',
      DEFAULT_BWIKI_LINKED_API_COOLDOWN_MS,
    );
    expect(breaker.getSnapshot('bwiki_api').retryAfterSeconds).toBe(150);
    expect(breaker.getSnapshot('bwiki_api').lastReason).toBe('http_567');

    // 4. preserveLongerCooldown short-circuit must NOT bump consecutiveFailures, and NaN cooldown must not wedge domain
    const clockEdge = new VirtualClock(40_000_000);
    const edgeBreaker = new SessionCircuitBreaker({ clock: clockEdge });
    edgeBreaker.recordFailure('bwiki_page', 'http_567'); // step 0 -> 30s, consecutiveFailures=1
    expect(edgeBreaker.getSnapshot('bwiki_page').retryAfterSeconds).toBe(30);
    // Shorter secondary failure while already OPEN for 30s must NOT advance backoff counter
    edgeBreaker.recordFailure('bwiki_page', 'timeout', { cooldownMs: 5_000 });
    clockEdge.advance(30_000);
    expect(edgeBreaker.tryAcquire('bwiki_page').state).toBe('HALF_OPEN');
    // Next real failure should be step 1 (60s), NOT step 2 (120s)
    edgeBreaker.recordFailure('bwiki_page', 'http_567');
    expect(edgeBreaker.getSnapshot('bwiki_page').retryAfterSeconds).toBe(60);

    // Non-finite cooldownMs falls back safely instead of wedging with NaN
    edgeBreaker.recordLinkedCooldown('bwiki_api', 'bad_nan', Number.NaN);
    expect(Number.isFinite(edgeBreaker.getSnapshot('bwiki_api').retryAfterSeconds)).toBe(true);
    expect(edgeBreaker.getSnapshot('bwiki_api').retryAfterSeconds).toBe(180);
  });

  it('enforces runtime-config safety bounds and strict positive-integer parsing', () => {
    // Low/high clamping across all bounded env vars
    const low = loadRuntimeConfig({
      IMAGINARY_CODEX_FANDOM_COOLDOWN_MS: '1',
      IMAGINARY_CODEX_FANDOM_TIMEOUT_MS: '50',
      IMAGINARY_CODEX_BWIKI_API_INTERVAL_MS: '100',
      IMAGINARY_CODEX_SEARCH_TTL_SECONDS: '300',
    });
    expect(low.fandomCooldownMs).toBe(MIN_FANDOM_COOLDOWN_MS);
    expect(low.fandomTimeoutMs).toBe(MIN_FANDOM_TIMEOUT_MS);
    expect(low.bwikiApiIntervalMs).toBe(5_000);
    expect(low.searchTtlSeconds).toBe(300);

    // Upper caps including 32-bit setTimeout overflow guard (2^31 ms)
    const high = loadRuntimeConfig({
      IMAGINARY_CODEX_BWIKI_API_INTERVAL_MS: '2147483648',
      IMAGINARY_CODEX_FANDOM_COOLDOWN_MS: String(Number.MAX_SAFE_INTEGER),
      IMAGINARY_CODEX_FANDOM_TIMEOUT_MS: '999999',
      IMAGINARY_CODEX_SEARCH_TTL_SECONDS: '9999999',
      IMAGINARY_CODEX_PAGE_TTL_SECONDS: '9999999',
    });
    expect(high.bwikiApiIntervalMs).toBe(MAX_BWIKI_API_INTERVAL_MS);
    expect(high.fandomCooldownMs).toBe(MAX_FANDOM_COOLDOWN_MS);
    expect(high.fandomTimeoutMs).toBe(MAX_FANDOM_TIMEOUT_MS);
    expect(high.searchTtlSeconds).toBe(604_800);
    expect(high.pageTtlSeconds).toBe(604_800);

    // Strict /^\d+$/ validation rejects trailing chars, signs, decimals, zero, and unsafe ints
    const invalid = loadRuntimeConfig({
      IMAGINARY_CODEX_FANDOM_COOLDOWN_MS: '120000ms',
      IMAGINARY_CODEX_FANDOM_TIMEOUT_MS: '+5000',
      IMAGINARY_CODEX_BWIKI_API_INTERVAL_MS: '12.5',
      IMAGINARY_CODEX_SEARCH_TTL_SECONDS: '0',
      IMAGINARY_CODEX_PAGE_TTL_SECONDS: '999999999999999999999999',
    });
    expect(invalid.fandomCooldownMs).toBe(DEFAULT_CIRCUIT_COOLDOWNS_MS.fandom);
    expect(invalid.fandomTimeoutMs).toBe(6_500);
    expect(invalid.bwikiApiIntervalMs).toBe(6_000);
    expect(invalid.searchTtlSeconds).toBe(28_800);
    expect(invalid.pageTtlSeconds).toBe(86_400);

    // Whitespace-padded valid digits still parse cleanly
    const padded = loadRuntimeConfig({
      IMAGINARY_CODEX_FANDOM_COOLDOWN_MS: ' 90000 ',
      IMAGINARY_CODEX_FANDOM_TIMEOUT_MS: ' 12000 ',
    });
    expect(padded.fandomCooldownMs).toBe(90_000);
    expect(padded.fandomTimeoutMs).toBe(12_000);
  });

  it('parses Retry-After (delta-seconds and HTTP-date) with 30m cap and preserves backoff ladder via minCooldownMs', () => {
    const now = Date.UTC(2026, 11, 30, 12, 0, 0);

    // Delta-seconds, huge overflow clamp & fractional maxMs guard
    expect(parseRetryAfterMs('90', now)).toBe(90_000);
    expect(parseRetryAfterMs(' 3600 ', now)).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfterMs('9'.repeat(307), now)).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfterMs('10', now, 0.5)).toBeUndefined();

    // HTTP-date (IMF-fixdate & RFC 9110 asctime GMT) relative to clock.now() & cap
    const plus120s = new Date(now + 120_000).toUTCString();
    expect(parseRetryAfterMs(plus120s, now)).toBe(120_000);
    expect(parseRetryAfterMs('Wed Dec 30 12:02:00 2026', now)).toBe(120_000);
    const plus2h = new Date(now + 7_200_000).toUTCString();
    expect(parseRetryAfterMs(plus2h, now)).toBe(MAX_RETRY_AFTER_MS);

    // Duplicate comma-joined headers (from origin + CDN) take the longest valid delay
    expect(parseRetryAfterMs('120, 60', now)).toBe(120_000);
    expect(parseRetryAfterMs(`${plus120s}, 60`, now)).toBe(120_000);
    expect(parseRetryAfterMs(`60, ${plus120s}`, now)).toBe(120_000);

    // Past date, zero, negative, malformed, garbage year-like strings, and decimals return undefined
    const minus10s = new Date(now - 10_000).toUTCString();
    expect(parseRetryAfterMs(minus10s, now)).toBeUndefined();
    expect(parseRetryAfterMs('error 2027', now)).toBeUndefined();
    expect(parseRetryAfterMs('code 3000', now)).toBeUndefined();
    expect(parseRetryAfterMs('0', now)).toBeUndefined();
    expect(parseRetryAfterMs('-30', now)).toBeUndefined();
    expect(parseRetryAfterMs('12.5', now)).toBeUndefined();
    expect(parseRetryAfterMs('120sec', now)).toBeUndefined();
    expect(parseRetryAfterMs('', now)).toBeUndefined();
    expect(parseRetryAfterMs(undefined, now)).toBeUndefined();

    // Case-insensitive header extraction
    expect(parseRetryAfterFromHeaders({ 'Retry-After': '45' }, now)).toBe(45_000);
    expect(parseRetryAfterFromHeaders({ 'retry-after': '45' }, now)).toBe(45_000);

    // minCooldownMs extends step 0 (30s -> 90s) without breaking step 1 (60s) or shortening step 2 (120s)
    const clock = new VirtualClock(now);
    const breaker = new SessionCircuitBreaker({ clock });

    breaker.recordFailure('bwiki_page', 'http_429', { minCooldownMs: 90_000 });
    expect(breaker.getSnapshot('bwiki_page').retryAfterSeconds).toBe(90);

    clock.advance(90_000);
    expect(breaker.tryAcquire('bwiki_page').state).toBe('HALF_OPEN');
    breaker.recordFailure('bwiki_page', 'http_567');
    expect(breaker.getSnapshot('bwiki_page').retryAfterSeconds).toBe(60);

    clock.advance(60_000);
    expect(breaker.tryAcquire('bwiki_page').state).toBe('HALF_OPEN');
    breaker.recordFailure('bwiki_page', 'http_429', { minCooldownMs: 10_000 });
    expect(breaker.getSnapshot('bwiki_page').retryAfterSeconds).toBe(120);

    // Non-finite / non-positive minCooldownMs is safely ignored
    clock.advance(120_000);
    expect(breaker.tryAcquire('bwiki_page').state).toBe('HALF_OPEN');
    breaker.recordFailure('bwiki_page', 'http_567', { minCooldownMs: Number.NaN });
    expect(breaker.getSnapshot('bwiki_page').retryAfterSeconds).toBe(180);
  });

  it('honors Retry-After across Fandom and BWIKI 429/503/567 responses without amplifying bwiki_api 15s linkage', async () => {
    const baseNow = Date.UTC(2026, 11, 30, 13, 0, 0);
    let nextResponse: HttpResponse = { status: 200, headers: {}, body: '{}' };
    const transport: HttpTransport = {
      async request() {
        return nextResponse;
      },
    };
    const httpClient = new CompliantHttpClient({ transport });

    // 1. Fandom 429 with Retry-After: 900 extends default 600s -> 900s
    const fandomClock = new VirtualClock(baseNow);
    const fandomBreaker = new SessionCircuitBreaker({ clock: fandomClock });
    const fandom = new FandomProvider({
      httpClient,
      circuitBreaker: fandomBreaker,
      clock: fandomClock,
    });
    nextResponse = {
      status: 429,
      headers: { 'retry-after': '900' },
      body: 'Too Many Requests',
    };
    await expect(fandom.search('Archon', 5)).rejects.toMatchObject({
      code: 'RATE_LIMITED_COOLDOWN',
      retryAfterSeconds: 900,
    });
    expect(fandomBreaker.getSnapshot('fandom').retryAfterSeconds).toBe(900);

    // 2. Fandom 503 with HTTP-date beyond 30m cap -> SOURCE_TIMEOUT capped at 1800s
    fandomClock.advance(900_000);
    nextResponse = {
      status: 503,
      headers: {
        'Retry-After': new Date(fandomClock.now() + 7_200_000).toUTCString(),
      },
      body: 'Service Unavailable',
    };
    await expect(fandom.search('Archon', 5)).rejects.toMatchObject({
      code: 'SOURCE_TIMEOUT',
      retryAfterSeconds: MAX_RETRY_AFTER_MS / 1000,
    });

    // 3. BWIKI page 567 with Retry-After: 90 extends bwiki_page to 90s while keeping linked bwiki_api at 15s
    const bwikiClock = new VirtualClock(baseNow);
    const bwikiBreaker = new SessionCircuitBreaker({ clock: bwikiClock });
    const bwiki = new BwikiProvider({
      httpClient,
      circuitBreaker: bwikiBreaker,
      clock: bwikiClock,
    });
    nextResponse = {
      status: 567,
      headers: { 'retry-after': '90' },
      body: 'Blocked',
    };
    await expect(bwiki.fetchPage('原神')).rejects.toMatchObject({
      code: 'WAF_BLOCKED',
      retryAfterSeconds: 90,
    });
    expect(bwikiBreaker.getSnapshot('bwiki_page').retryAfterSeconds).toBe(90);
    expect(bwikiBreaker.getSnapshot('bwiki_api').retryAfterSeconds).toBe(
      DEFAULT_BWIKI_LINKED_API_COOLDOWN_MS / 1000,
    );

    // Next BWIKI page 429 after 90s with Retry-After: 3600 caps at 1800s; bwiki_api still linked for 15s only
    bwikiClock.advance(90_000);
    nextResponse = {
      status: 429,
      headers: { 'retry-after': '3600' },
      body: 'Too Many Requests',
    };
    await expect(bwiki.fetchPage('原神')).rejects.toMatchObject({
      code: 'RATE_LIMITED_COOLDOWN',
      retryAfterSeconds: MAX_RETRY_AFTER_MS / 1000,
    });
    expect(bwikiBreaker.getSnapshot('bwiki_api').retryAfterSeconds).toBe(15);

    // 4. BWIKI API 503 with Retry-After: 300 extends bwiki_api 180s -> 300s and keeps SOURCE_TIMEOUT
    bwikiClock.advance(15_000);
    nextResponse = {
      status: 503,
      headers: { 'retry-after': '300' },
      body: 'Unavailable',
    };
    await expect(bwiki.search('原神', 5)).rejects.toMatchObject({
      code: 'SOURCE_TIMEOUT',
      retryAfterSeconds: 300,
    });
    expect(bwikiBreaker.getSnapshot('bwiki_api').retryAfterSeconds).toBe(300);

    // 4b. BWIKI API 429 & 567 + maxlag JSON error with Retry-After
    bwikiClock.advance(300_000);
    nextResponse = {
      status: 429,
      headers: { 'retry-after': '240' },
      body: 'Too Many Requests',
    };
    await expect(bwiki.search('原神', 5)).rejects.toMatchObject({
      code: 'RATE_LIMITED_COOLDOWN',
      retryAfterSeconds: 240,
    });

    bwikiClock.advance(240_000);
    nextResponse = {
      status: 567,
      headers: { 'retry-after': '210' },
      body: 'Blocked',
    };
    await expect(bwiki.search('原神', 5)).rejects.toMatchObject({
      code: 'WAF_BLOCKED',
      retryAfterSeconds: 210,
    });

    bwikiClock.advance(210_000);
    nextResponse = {
      status: 200,
      headers: { 'retry-after': '260' },
      body: JSON.stringify({ error: { code: 'maxlag', info: 'Waiting for lag' } }),
    };
    await expect(bwiki.search('原神', 5)).rejects.toMatchObject({
      code: 'RATE_LIMITED_COOLDOWN',
      retryAfterSeconds: 260,
    });

    // 4c. Fandom maxlag JSON error with Retry-After & 403 ignoring Retry-After
    fandomClock.advance(MAX_RETRY_AFTER_MS);
    nextResponse = {
      status: 200,
      headers: { 'retry-after': '750' },
      body: JSON.stringify({ error: { code: 'ratelimited', info: 'Rate limited' } }),
    };
    await expect(fandom.search('Archon', 5)).rejects.toMatchObject({
      code: 'RATE_LIMITED_COOLDOWN',
      retryAfterSeconds: 750,
    });

    fandomClock.advance(750_000);
    nextResponse = {
      status: 403,
      headers: { 'retry-after': '900' },
      body: 'Forbidden',
    };
    await expect(fandom.search('Archon', 5)).rejects.toMatchObject({
      code: 'WAF_BLOCKED',
      retryAfterSeconds: DEFAULT_CIRCUIT_COOLDOWNS_MS.fandom / 1000,
    });

    // 5. BWIKI page 503 with Retry-After: 45 keeps SOURCE_TIMEOUT and respects 45s floor
    const page503Clock = new VirtualClock(baseNow);
    const page503Breaker = new SessionCircuitBreaker({ clock: page503Clock });
    const bwiki503 = new BwikiProvider({
      httpClient,
      circuitBreaker: page503Breaker,
      clock: page503Clock,
    });
    nextResponse = {
      status: 503,
      headers: { 'retry-after': '45' },
      body: 'Unavailable',
    };
    await expect(bwiki503.fetchPage('原神')).rejects.toMatchObject({
      code: 'SOURCE_TIMEOUT',
      retryAfterSeconds: 45,
    });
    expect(page503Breaker.getSnapshot('bwiki_page').retryAfterSeconds).toBe(45);
  });
});

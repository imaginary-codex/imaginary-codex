import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/core/http/clock.js';
import {
  DEFAULT_BWIKI_LINKED_API_COOLDOWN_MS,
  DEFAULT_BWIKI_PAGE_BACKOFF_MS,
  DEFAULT_CIRCUIT_COOLDOWNS_MS,
  SessionCircuitBreaker,
} from '../src/core/http/circuit-breaker.js';
import { loadRuntimeConfig } from '../src/config/runtime-config.js';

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
});

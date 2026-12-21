import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/core/http/clock.js';
import {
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
});

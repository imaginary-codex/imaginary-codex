import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/core/http/clock.js';
import {
  BWIKI_API_MIN_REFILL_INTERVAL_MS,
  createBwikiApiRateLimiter,
  createBwikiPageRateLimiter,
} from '../src/core/http/token-bucket.js';
import { loadRuntimeConfig } from '../src/config/runtime-config.js';

describe('BWIKI API token-bucket rate limiter (G1 locked parameters)', () => {
  it('allows burst=2 with minSpacing=1000ms, then refills at 1 token / 6000ms', async () => {
    const clock = new VirtualClock(1_000_000);
    const limiter = createBwikiApiRateLimiter({ clock });

    expect(limiter.capacity).toBe(2);
    expect(limiter.refillIntervalMs).toBe(6_000);
    expect(limiter.minSpacingMs).toBe(1_000);
    expect(limiter.maxConcurrency).toBe(1);

    const timestamps: number[] = [];

    // 1st call: immediate (consumes token 1 of 2, starts refill clock at t=1_000_000)
    await limiter.schedule(async () => {
      timestamps.push(clock.now());
    });
    // 2nd call: burst allows it after minSpacing = 1000ms (t=1_001_000, consumes token 2 of 2)
    await limiter.schedule(async () => {
      timestamps.push(clock.now());
    });
    // 3rd call: bucket empty, waits until 6000ms after t=1_000_000 -> t=1_006_000
    await limiter.schedule(async () => {
      timestamps.push(clock.now());
    });
    // 4th call: steady state 1 token / 6000ms -> t=1_012_000
    await limiter.schedule(async () => {
      timestamps.push(clock.now());
    });

    expect(timestamps).toEqual([1_000_000, 1_001_000, 1_006_000, 1_012_000]);
  });

  it('enforces maxConcurrency=1 strictly in FIFO order', async () => {
    const clock = new VirtualClock(2_000_000);
    const limiter = createBwikiApiRateLimiter({ clock });

    let active = 0;
    let peakActive = 0;
    const order: string[] = [];

    const makeTask = (id: string) =>
      limiter.schedule(async () => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        order.push(`start:${id}`);
        await Promise.resolve();
        order.push(`end:${id}`);
        active -= 1;
      });

    await Promise.all([makeTask('A'), makeTask('B'), makeTask('C')]);

    expect(peakActive).toBe(1);
    expect(order).toEqual([
      'start:A',
      'end:A',
      'start:B',
      'end:B',
      'start:C',
      'end:C',
    ]);
  });

  it('clamps refillIntervalMs hard floor to >= 5000ms even if configured lower', () => {
    const clock = new VirtualClock();
    const clampedDirect = createBwikiApiRateLimiter({
      refillIntervalMs: 500,
      clock,
    });
    expect(clampedDirect.refillIntervalMs).toBe(BWIKI_API_MIN_REFILL_INTERVAL_MS);

    const slowerAllowed = createBwikiApiRateLimiter({
      refillIntervalMs: 10_000,
      clock,
    });
    expect(slowerAllowed.refillIntervalMs).toBe(10_000);

    const cfgLow = loadRuntimeConfig({
      IMAGINARY_CODEX_BWIKI_API_INTERVAL_MS: '1000',
    });
    expect(cfgLow.bwikiApiIntervalMs).toBe(5_000);

    const cfgSlow = loadRuntimeConfig({
      IMAGINARY_CODEX_BWIKI_API_INTERVAL_MS: '12000',
    });
    expect(cfgSlow.bwikiApiIntervalMs).toBe(12_000);
  });

  it('enforces Phase 3 tuned polite token bucket on BWIKI CDN page reads (burst=3, refill=2500ms, minSpacing=1000ms)', async () => {
    const clock = new VirtualClock(3_000_000);
    const pageLimiter = createBwikiPageRateLimiter({ clock });

    expect(pageLimiter.capacity).toBe(3);
    expect(pageLimiter.refillIntervalMs).toBe(2_500);
    expect(pageLimiter.minSpacingMs).toBe(1_000);
    expect(pageLimiter.maxConcurrency).toBe(1);

    const ts: number[] = [];
    for (let i = 0; i < 4; i++) {
      await pageLimiter.schedule(async () => {
        ts.push(clock.now());
      });
    }
    // 1st immediate, 2nd +1s, 3rd +2s (burst=3), 4th waits for token refill at +2.5s -> clamped by minSpacing 1s (+3s)
    expect(ts).toEqual([3_000_000, 3_001_000, 3_002_000, 3_003_000]);
  });
});

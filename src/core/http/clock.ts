export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now(): number {
    return Date.now();
  },
  sleep(ms: number): Promise<void> {
    if (ms <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  },
};

/**
 * Deterministic in-memory clock for unit tests.
 * Calling sleep(ms) records the requested wait and advances currentTime immediately.
 */
export class VirtualClock implements Clock {
  private currentTime: number;
  public readonly sleepLog: number[] = [];

  constructor(initialTimeMs = 1_700_000_000_000) {
    this.currentTime = initialTimeMs;
  }

  now(): number {
    return this.currentTime;
  }

  advance(ms: number): void {
    if (ms < 0) {
      throw new Error('Cannot advance VirtualClock backwards');
    }
    this.currentTime += ms;
  }

  async sleep(ms: number): Promise<void> {
    if (ms <= 0) {
      return;
    }
    this.sleepLog.push(ms);
    this.currentTime += ms;
  }
}

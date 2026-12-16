import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReconnectController, SlidingWindowCircuitBreaker } from "../ReconnectController";

describe("ReconnectController & SlidingWindowCircuitBreaker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("applies bounded exponential backoff and honors short overrideDelayMs", () => {
    const ctrl = new ReconnectController({
      baseDelayMs: 1000,
      maxDelayMs: 5000,
      maxAttempts: 3,
      jitterRatio: 0,
    });
    const fired: number[] = [];

    expect(ctrl.schedule(() => fired.push(1), 1500)?.delayMs).toBe(1500);
    vi.advanceTimersByTime(1500);
    expect(fired).toEqual([1]);

    expect(ctrl.schedule(() => fired.push(2))?.delayMs).toBe(2000);
    vi.advanceTimersByTime(2000);
    expect(fired).toEqual([1, 2]);

    expect(ctrl.schedule(() => fired.push(3))?.delayMs).toBe(4000);
    vi.advanceTimersByTime(4000);
    expect(fired).toEqual([1, 2, 3]);

    // Exhausted — never retries infinitely
    expect(ctrl.schedule(() => fired.push(4))).toBeNull();
  });

  it("cancels pending retry immediately on stop()", () => {
    const ctrl = new ReconnectController({ baseDelayMs: 1000, maxAttempts: 5, jitterRatio: 0 });
    const fn = vi.fn();
    ctrl.schedule(fn);
    ctrl.stop();
    vi.advanceTimersByTime(10_000);
    expect(fn).not.toHaveBeenCalled();
  });

  it("circuit breaker stops rapid watchdog rebuild loops and recovers after window expires", () => {
    let now = 10_000;
    const breaker = new SlidingWindowCircuitBreaker({
      maxTriggers: 3,
      windowMs: 60_000,
      nowFn: () => now,
    });

    expect(breaker.tryAcquire()).toBe(true);
    now += 10_000;
    expect(breaker.tryAcquire()).toBe(true);
    now += 10_000;
    expect(breaker.tryAcquire()).toBe(true);
    // 4th trigger inside 60s window MUST be blocked
    now += 5_000;
    expect(breaker.tryAcquire()).toBe(false);

    // After oldest trigger leaves 60s window, breaker allows again
    now += 40_000;
    expect(breaker.tryAcquire()).toBe(true);
  });
});

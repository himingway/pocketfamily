export interface ReconnectConfig {
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxAttempts?: number;
  jitterRatio?: number;
  randomFn?: () => number;
}

export interface ScheduledRetry {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
}

/**
 * Bounded exponential backoff controller with immediate cancellation.
 * Guarantees no infinite reconnect loops and instant stop on user hangup.
 */
export class ReconnectController {
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxAttempts: number;
  private readonly jitterRatio: number;
  private readonly randomFn: () => number;

  private attempts = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(config: ReconnectConfig = {}) {
    this.baseDelayMs = config.baseDelayMs ?? 1000;
    this.maxDelayMs = config.maxDelayMs ?? 15000;
    this.maxAttempts = config.maxAttempts ?? 6;
    this.jitterRatio = config.jitterRatio ?? 0.2;
    this.randomFn = config.randomFn ?? Math.random;
  }

  get attemptCount(): number {
    return this.attempts;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  get isPending(): boolean {
    return this.timer !== null;
  }

  arm(): void {
    this.clearTimer();
    this.stopped = false;
    this.attempts = 0;
  }

  resetBackoff(): void {
    this.clearTimer();
    this.attempts = 0;
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
  }

  /**
   * Schedule the next retry attempt unless stopped or maxAttempts is exceeded.
   * Optional overrideDelayMs supports fast short retries (e.g., MediaMTX publisher slot release).
   */
  schedule(callback: () => void, overrideDelayMs?: number): ScheduledRetry | null {
    if (this.stopped) {
      return null;
    }

    if (this.attempts >= this.maxAttempts) {
      return null;
    }

    this.clearTimer();
    const attempt = this.attempts + 1;
    this.attempts = attempt;

    let delayMs: number;
    if (overrideDelayMs !== undefined) {
      delayMs = Math.max(200, Math.round(overrideDelayMs));
    } else {
      const rawDelay = Math.min(
        this.maxDelayMs,
        this.baseDelayMs * Math.pow(2, attempt - 1),
      );
      const jitterSpan = rawDelay * this.jitterRatio;
      const jitter = (this.randomFn() * 2 - 1) * jitterSpan;
      delayMs = Math.max(200, Math.round(rawDelay + jitter));
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.stopped) {
        callback();
      }
    }, delayMs);

    return {
      attempt,
      maxAttempts: this.maxAttempts,
      delayMs,
    };
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

export interface CircuitBreakerConfig {
  maxTriggers: number;
  windowMs: number;
  nowFn?: () => number;
}

/**
 * Sliding-window circuit breaker to prevent Watchdog/network-triggered rebuilds
 * from entering an infinite reconnect loop when a connection connects briefly and stalls repeatedly.
 */
export class SlidingWindowCircuitBreaker {
  private readonly maxTriggers: number;
  private readonly windowMs: number;
  private readonly nowFn: () => number;
  private timestamps: number[] = [];

  constructor(config: CircuitBreakerConfig) {
    this.maxTriggers = config.maxTriggers;
    this.windowMs = config.windowMs;
    this.nowFn = config.nowFn ?? Date.now;
  }

  get recentCount(): number {
    this.prune();
    return this.timestamps.length;
  }

  /**
   * Attempt to record a rebuild trigger. Returns false when circuit is open (limit reached).
   */
  tryAcquire(): boolean {
    this.prune();
    if (this.timestamps.length >= this.maxTriggers) {
      return false;
    }
    this.timestamps.push(this.nowFn());
    return true;
  }

  reset(): void {
    this.timestamps = [];
  }

  private prune(): void {
    const cutoff = this.nowFn() - this.windowMs;
    this.timestamps = this.timestamps.filter((t) => t > cutoff);
  }
}

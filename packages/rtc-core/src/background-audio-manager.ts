import type {
  AudioInterruptionCause,
  AudioInterruptionRecord,
  BackgroundCallLifecycleState,
  CallMode,
  MemberRole,
} from "@pocketfamily/shared";

const STORAGE_KEY = "pf_active_call_breadcrumb_v1";

export interface PersistedCallBreadcrumb {
  callId: string;
  mode: CallMode;
  role: MemberRole;
  updatedAt: number;
}

export interface BackgroundLifecycleTargets {
  win?: {
    addEventListener(type: string, listener: (evt: Event) => void): void;
    removeEventListener(type: string, listener: (evt: Event) => void): void;
  } | null;
  doc?: {
    visibilityState: DocumentVisibilityState;
    addEventListener(type: string, listener: (evt: Event) => void): void;
    removeEventListener(type: string, listener: (evt: Event) => void): void;
  } | null;
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
}

export interface BackgroundAudioManagerOptions {
  targets?: BackgroundLifecycleTargets;
  onStateChange?: (
    state: BackgroundCallLifecycleState,
    prev: BackgroundCallLifecycleState,
  ) => void;
  /** Called when an active call transitions to BACKGROUND_ACTIVE (pause non-essential video ONLY). */
  onEnterBackground?: (reason: string) => void;
  /** Called when returning to foreground (visibility=visible / pageshow / resume) while call is active. */
  onForegroundRecover?: (trigger: string, lastInterruption: AudioInterruptionRecord | null) => void;
  onInterruptionRecorded?: (record: AudioInterruptionRecord) => void;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

/**
 * iOS Safari / PWA Background Call Lifecycle Manager.
 *
 * Strictly enforces:
 * - visibilitychange (hidden) is NOT a hangup event -> enters BACKGROUND_ACTIVE.
 * - pagehide is NOT a hangup event -> enters BACKGROUND_ACTIVE (never sends DELETE).
 * - Only explicit user hangup / unrecoverable session termination enters TERMINATED.
 * - Persists lightweight active call breadcrumb in sessionStorage for reload resync.
 */
export class BackgroundAudioManager {
  private readonly win: BackgroundLifecycleTargets["win"];
  private readonly doc: BackgroundLifecycleTargets["doc"];
  private readonly storage: BackgroundLifecycleTargets["storage"];
  private readonly options: BackgroundAudioManagerOptions;

  private state: BackgroundCallLifecycleState = "IDLE";
  private lastInterruption: AudioInterruptionRecord | null = null;
  private backgroundEnteredAt: number | null = null;
  private listening = false;
  private recoverDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly handleVisibilityChange = (): void => {
    const vis = this.doc?.visibilityState ?? "visible";
    if (vis === "hidden") {
      this.enterBackground("visibilitychange:hidden");
    } else {
      this.scheduleForegroundRecovery("visibilitychange:visible");
    }
  };

  private readonly handlePageHide = (evt: Event): void => {
    const persisted = "persisted" in evt ? Boolean((evt as PageTransitionEvent).persisted) : false;
    // CRITICAL: pagehide on iOS lock screen / app switch MUST NOT terminate call or DELETE RTC!
    this.enterBackground(`pagehide(persisted=${persisted})`);
  };

  private readonly handlePageShow = (evt: Event): void => {
    const persisted = "persisted" in evt ? Boolean((evt as PageTransitionEvent).persisted) : false;
    this.scheduleForegroundRecovery(`pageshow(persisted=${persisted})`);
  };

  private readonly handleFreeze = (): void => {
    if (this.isCallInProgress()) {
      this.recordInterruption("page_frozen", "Browser Page Lifecycle fired freeze event");
    }
  };

  private readonly handleResume = (): void => {
    this.scheduleForegroundRecovery("lifecycle:resume");
  };

  constructor(options: BackgroundAudioManagerOptions = {}) {
    this.options = options;
    this.win =
      options.targets?.win !== undefined
        ? options.targets.win
        : typeof window !== "undefined"
          ? window
          : null;
    this.doc =
      options.targets?.doc !== undefined
        ? options.targets.doc
        : typeof document !== "undefined"
          ? document
          : null;
    this.storage =
      options.targets?.storage !== undefined
        ? options.targets.storage
        : typeof sessionStorage !== "undefined"
          ? sessionStorage
          : null;
  }

  get lifecycleState(): BackgroundCallLifecycleState {
    return this.state;
  }

  get isBackgrounded(): boolean {
    return (
      this.state === "BACKGROUND_ACTIVE" ||
      (this.doc !== null && this.doc !== undefined && this.doc.visibilityState === "hidden")
    );
  }

  get latestInterruption(): AudioInterruptionRecord | null {
    return this.lastInterruption ? { ...this.lastInterruption } : null;
  }

  get lastBackgroundDurationMs(): number | null {
    if (this.backgroundEnteredAt === null) {
      return null;
    }
    return Math.max(0, Date.now() - this.backgroundEnteredAt);
  }

  start(): void {
    if (this.listening) return;
    this.listening = true;
    this.doc?.addEventListener("visibilitychange", this.handleVisibilityChange);
    this.win?.addEventListener("pagehide", this.handlePageHide);
    this.win?.addEventListener("pageshow", this.handlePageShow);
    this.doc?.addEventListener("freeze", this.handleFreeze);
    this.doc?.addEventListener("resume", this.handleResume);
  }

  stop(): void {
    if (!this.listening) return;
    this.listening = false;
    this.clearRecoverDebounce();
    this.doc?.removeEventListener("visibilitychange", this.handleVisibilityChange);
    this.win?.removeEventListener("pagehide", this.handlePageHide);
    this.win?.removeEventListener("pageshow", this.handlePageShow);
    this.doc?.removeEventListener("freeze", this.handleFreeze);
    this.doc?.removeEventListener("resume", this.handleResume);
  }

  markConnecting(breadcrumb?: { callId: string; mode: CallMode; role: MemberRole }): void {
    this.lastInterruption = null;
    this.backgroundEnteredAt = null;
    if (breadcrumb) {
      this.persistBreadcrumb(breadcrumb);
    }
    this.transitionTo("CONNECTING");
  }

  markActive(breadcrumb?: { callId: string; mode: CallMode; role: MemberRole }): void {
    if (breadcrumb) {
      this.persistBreadcrumb(breadcrumb);
    }
    if (this.doc?.visibilityState === "hidden") {
      this.backgroundEnteredAt = this.backgroundEnteredAt ?? Date.now();
      this.transitionTo("BACKGROUND_ACTIVE");
      return;
    }
    this.backgroundEnteredAt = null;
    this.transitionTo("ACTIVE");
  }

  recordInterruption(cause: AudioInterruptionCause, detail: string): AudioInterruptionRecord {
    const record: AudioInterruptionRecord = {
      cause,
      detail,
      timestamp: Date.now(),
    };
    this.lastInterruption = record;
    this.log("warn", `Audio interruption recorded [${cause}]: ${detail}`);
    this.options.onInterruptionRecorded?.(record);

    if (
      this.state === "ACTIVE" ||
      this.state === "BACKGROUND_ACTIVE" ||
      this.state === "RECOVERING"
    ) {
      this.transitionTo("INTERRUPTED");
    }
    return record;
  }

  markRecovered(): void {
    if (!this.isCallInProgress()) return;
    this.backgroundEnteredAt = null;
    this.transitionTo(this.doc?.visibilityState === "hidden" ? "BACKGROUND_ACTIVE" : "ACTIVE");
  }

  /**
   * Explicit call termination (user hangup, call ended by server, or unrecoverable failure).
   */
  markTerminated(): void {
    this.clearRecoverDebounce();
    this.backgroundEnteredAt = null;
    this.clearBreadcrumb();
    this.transitionTo("TERMINATED");
  }

  resetToIdle(): void {
    this.clearRecoverDebounce();
    this.backgroundEnteredAt = null;
    this.lastInterruption = null;
    this.clearBreadcrumb();
    this.transitionTo("IDLE");
  }

  readPersistedBreadcrumb(): PersistedCallBreadcrumb | null {
    try {
      const raw = this.storage?.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<PersistedCallBreadcrumb>;
      if (parsed.callId && parsed.mode && parsed.role && typeof parsed.updatedAt === "number") {
        // Ignore stale breadcrumbs older than 4 hours
        if (Date.now() - parsed.updatedAt > 4 * 60 * 60 * 1000) {
          this.clearBreadcrumb();
          return null;
        }
        return parsed as PersistedCallBreadcrumb;
      }
      return null;
    } catch {
      return null;
    }
  }

  private persistBreadcrumb(info: { callId: string; mode: CallMode; role: MemberRole }): void {
    try {
      this.storage?.setItem(
        STORAGE_KEY,
        JSON.stringify({ ...info, updatedAt: Date.now() } satisfies PersistedCallBreadcrumb),
      );
    } catch {
      // Ignore storage quota errors
    }
  }

  private clearBreadcrumb(): void {
    try {
      this.storage?.removeItem(STORAGE_KEY);
    } catch {
      // Ignore
    }
  }

  private isCallInProgress(): boolean {
    return (
      this.state === "CONNECTING" ||
      this.state === "ACTIVE" ||
      this.state === "BACKGROUND_ACTIVE" ||
      this.state === "INTERRUPTED" ||
      this.state === "RECOVERING"
    );
  }

  private enterBackground(reason: string): void {
    this.clearRecoverDebounce();
    if (!this.isCallInProgress()) {
      return;
    }
    if (this.state === "BACKGROUND_ACTIVE") {
      return;
    }
    this.backgroundEnteredAt = Date.now();
    this.log("info", `Entering BACKGROUND_ACTIVE (${reason}); preserving audio session & tracks`);
    this.transitionTo("BACKGROUND_ACTIVE");
    this.options.onEnterBackground?.(reason);
  }

  private scheduleForegroundRecovery(trigger: string): void {
    if (
      this.state !== "BACKGROUND_ACTIVE" &&
      this.state !== "INTERRUPTED" &&
      this.state !== "RECOVERING"
    ) {
      return;
    }
    // Coalesce back-to-back pageshow + visibilitychange + resume events fired on iOS unlock
    if (this.recoverDebounceTimer !== null) {
      return;
    }
    this.transitionTo("RECOVERING");
    this.recoverDebounceTimer = setTimeout(() => {
      this.recoverDebounceTimer = null;
      if (this.state !== "RECOVERING") {
        return;
      }
      this.log("info", `Triggering foreground recovery (${trigger})`);
      this.options.onForegroundRecover?.(trigger, this.lastInterruption);
    }, 250);
  }

  private clearRecoverDebounce(): void {
    if (this.recoverDebounceTimer !== null) {
      clearTimeout(this.recoverDebounceTimer);
      this.recoverDebounceTimer = null;
    }
  }

  private transitionTo(next: BackgroundCallLifecycleState): void {
    if (this.state === next) {
      return;
    }
    const prev = this.state;
    this.state = next;
    this.options.onStateChange?.(next, prev);
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    this.options.onLog?.(level, message);
  }
}

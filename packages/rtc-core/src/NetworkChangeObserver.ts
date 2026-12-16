export type NetworkEventKind =
  | "online"
  | "offline"
  | "interface_changed"
  | "foreground"
  | "background";

export interface NetworkEvent {
  kind: NetworkEventKind;
  detail: string;
  timestamp: number;
}

interface NetworkInformationLike {
  type?: string;
  effectiveType?: string;
  downlink?: number;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface NetworkObserverTargets {
  win?: Pick<Window, "addEventListener" | "removeEventListener">;
  doc?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  connection?: NetworkInformationLike | null;
}

export interface NetworkChangeObserverOptions {
  /** Debounce window for Android Wi-Fi <-> Cellular interface transitions (default 800ms). */
  interfaceDebounceMs?: number;
  targets?: NetworkObserverTargets;
}

/**
 * Unified network & foreground visibility observer fixing T12 (Android Chrome Wi-Fi <-> Cellular handover).
 * Android smooth route changes often do NOT fire window.online/offline; subscribing to
 * navigator.connection 'change' reliably detects interface transitions.
 */
export class NetworkChangeObserver {
  private readonly debounceMs: number;
  private readonly win: Pick<Window, "addEventListener" | "removeEventListener"> | null;
  private readonly doc: Pick<
    Document,
    "visibilityState" | "addEventListener" | "removeEventListener"
  > | null;
  private readonly conn: NetworkInformationLike | null;
  private readonly listeners = new Set<(event: NetworkEvent) => void>();

  private active = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastConnSignature = "";
  private pendingInterface = "";

  private readonly onOnline = (): void => {
    this.emit({ kind: "online", detail: "window online", timestamp: Date.now() });
  };

  private readonly onOffline = (): void => {
    this.emit({ kind: "offline", detail: "window offline", timestamp: Date.now() });
  };

  private readonly onVisibilityChange = (): void => {
    const state = this.doc?.visibilityState ?? "visible";
    this.emit({
      kind: state === "visible" ? "foreground" : "background",
      detail: `visibility=${state}`,
      timestamp: Date.now(),
    });
  };

  private readonly onConnectionChange = (): void => {
    const next = this.readInterfaceType();
    if (!next || (this.debounceTimer !== null && next === this.pendingInterface)) return;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (next === this.lastConnSignature) return; // A transient round trip is not a handover.
    this.pendingInterface = next;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.pendingInterface = "";
      const settled = this.readInterfaceType();
      if (!settled || settled === this.lastConnSignature) return;
      const previous = this.lastConnSignature;
      this.lastConnSignature = settled;
      if (!previous) return; // Initial interface discovery is not a change.
      this.emit({
        kind: "interface_changed",
        detail: `network interface ${previous} -> ${settled}`,
        timestamp: Date.now(),
      });
    }, this.debounceMs);
  };

  constructor(options: NetworkChangeObserverOptions = {}) {
    this.debounceMs = options.interfaceDebounceMs ?? 800;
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

    if (options.targets && "connection" in options.targets) {
      this.conn = options.targets.connection ?? null;
    } else if (typeof navigator !== "undefined") {
      const nav = navigator as Navigator & {
        connection?: NetworkInformationLike;
        mozConnection?: NetworkInformationLike;
        webkitConnection?: NetworkInformationLike;
      };
      this.conn = nav.connection ?? nav.mozConnection ?? nav.webkitConnection ?? null;
    } else {
      this.conn = null;
    }
  }

  subscribe(listener: (event: NetworkEvent) => void): () => void {
    this.listeners.add(listener);
    if (!this.active) {
      this.start();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.stop();
      }
    };
  }

  start(): void {
    if (this.active) {
      return;
    }
    this.active = true;
    this.lastConnSignature = this.readInterfaceType();

    this.win?.addEventListener("online", this.onOnline);
    this.win?.addEventListener("offline", this.onOffline);
    this.doc?.addEventListener("visibilitychange", this.onVisibilityChange);
    this.conn?.addEventListener?.("change", this.onConnectionChange);
  }

  stop(): void {
    if (!this.active) {
      return;
    }
    this.active = false;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    this.win?.removeEventListener("online", this.onOnline);
    this.win?.removeEventListener("offline", this.onOffline);
    this.doc?.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.conn?.removeEventListener?.("change", this.onConnectionChange);
  }

  private readInterfaceType(): string {
    if (!this.conn || !this.conn.type) {
      return "";
    }
    const type = this.conn.type.trim().toLowerCase();
    return type === "unknown" || type === "none" ? "" : type;
  }

  private emit(event: NetworkEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

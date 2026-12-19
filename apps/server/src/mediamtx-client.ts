import { encodeBasicAuth } from "./crypto.js";

export interface Pocket4Status {
  online: boolean;
  readySince: number | null;
}

export interface MediaMtxApiClientOptions {
  apiUrl: string | null;
  auth?: { user: string; pass: string };
  pollIntervalMs?: number;
  pocket4Path?: string;
  fetchImpl?: typeof fetch;
  onPocket4StatusChanged?: (status: Pocket4Status) => void;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

/**
 * Lightweight MediaMTX Control API v3 adapter.
 * Auto-compatible with both v1.22+ (`/v3/webrtc/sessions/*`) and <= v1.17 (`/v3/webrtcsessions/*`).
 */
export class MediaMtxApiClient {
  private readonly apiUrl: string | null;
  private readonly authHeader: Record<string, string>;
  private readonly pollIntervalMs: number;
  private readonly pocket4Path: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onPocket4StatusChanged?: (status: Pocket4Status) => void;
  private readonly onLog?: (level: "info" | "warn" | "error", message: string) => void;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight: Promise<Pocket4Status> | null = null;
  private status: Pocket4Status = { online: false, readySince: null };
  private webrtcSessionsBase: "/v3/webrtc/sessions" | "/v3/webrtcsessions" =
    "/v3/webrtc/sessions";

  constructor(options: MediaMtxApiClientOptions) {
    this.apiUrl = options.apiUrl ? options.apiUrl.replace(/\/+$/, "") : null;
    this.authHeader = options.auth
      ? { Authorization: encodeBasicAuth(options.auth.user, options.auth.pass) }
      : {};
    this.pollIntervalMs = options.pollIntervalMs ?? 3000;
    this.pocket4Path = options.pocket4Path ?? "live/pocket4";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.onPocket4StatusChanged = options.onPocket4StatusChanged;
    this.onLog = options.onLog;
  }

  get pocket4Status(): Pocket4Status {
    return { ...this.status };
  }

  startPolling(): void {
    if (!this.apiUrl || this.pollTimer !== null) {
      return;
    }
    void this.pollPocket4Once();
    this.pollTimer = setInterval(() => {
      void this.pollPocket4Once();
    }, this.pollIntervalMs);
  }

  stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async pollPocket4Once(): Promise<Pocket4Status> {
    if (!this.apiUrl) {
      return this.pocket4Status;
    }
    if (this.pollInFlight) {
      return this.pollInFlight;
    }

    const run = (async (): Promise<Pocket4Status> => {
      const encodedPath = this.pocket4Path
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");

      try {
        const res = await this.fetchWithTimeout(
          `${this.apiUrl}/v3/paths/get/${encodedPath}`,
          { method: "GET", headers: this.authHeader },
          3000,
        );

        if (res.status === 404) {
          await res.body?.cancel().catch(() => {});
          this.updateStatus(false, null);
          return this.pocket4Status;
        }

        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          this.onLog?.("warn", `MediaMTX API status check returned HTTP ${res.status}`);
          return this.pocket4Status;
        }

        const data = (await res.json()) as {
          ready?: boolean;
          readyTime?: string | null;
        };
        const online = Boolean(data.ready);
        const readySince =
          online && data.readyTime ? Date.parse(data.readyTime) || Date.now() : null;
        this.updateStatus(online, readySince);
      } catch (err) {
        this.onLog?.("warn", `MediaMTX API unreachable: ${String(err)}`);
      }

      return this.pocket4Status;
    })();

    this.pollInFlight = run;
    try {
      return await run;
    } finally {
      if (this.pollInFlight === run) {
        this.pollInFlight = null;
      }
    }
  }

  /**
   * Kick a WebRTC session by ID as fallback when WHIP/WHEP DELETE was unavailable.
   * Automatically handles v1.22+ (`/v3/webrtc/sessions/kick/:id`) and v1.17 (`/v3/webrtcsessions/kick/:id`).
   */
  async kickWebRtcSession(sessionId: string): Promise<boolean> {
    if (!this.apiUrl || !sessionId) {
      return false;
    }

    const tryKick = async (base: "/v3/webrtc/sessions" | "/v3/webrtcsessions"): Promise<number> => {
      const res = await this.fetchWithTimeout(
        `${this.apiUrl}${base}/kick/${encodeURIComponent(sessionId)}`,
        { method: "POST", headers: this.authHeader },
        3000,
      );
      await res.body?.cancel().catch(() => {});
      return res.status;
    };

    try {
      const status = await tryKick(this.webrtcSessionsBase);
      if (status >= 200 && status < 300) {
        return true;
      }
      if (status === 404) {
        const alt =
          this.webrtcSessionsBase === "/v3/webrtc/sessions"
            ? "/v3/webrtcsessions"
            : "/v3/webrtc/sessions";
        const altStatus = await tryKick(alt);
        if (altStatus >= 200 && altStatus < 300) {
          this.webrtcSessionsBase = alt;
          return true;
        }
      }
    } catch (err) {
      this.onLog?.("warn", `MediaMTX kick failed for ${sessionId}: ${String(err)}`);
    }

    return false;
  }

  /**
   * Independent Media Plane liveness check for active calls (`call/dad` and `call/home`).
   * Used when BOTH participants' WebSockets are suspended (e.g., both iPhones locked)
   * so healthy WebRTC SRTP audio is never falsely killed by a Control Plane WS timeout.
   *
   * Returns:
   * - `true`:  MediaMTX confirms at least one call path has a live publisher/source or active readers
   *            (remains true during silence/DTX as long as ICE/DTLS transport is alive).
   * - `false`: MediaMTX confirms BOTH `call/dad` and `call/home` are offline (404 or not ready & no readers).
   * - `null`:  MediaMTX Control API is disabled, unreachable, or returned non-404 error.
   */
  async hasActiveCallMedia(): Promise<boolean | null> {
    if (!this.apiUrl) {
      return null;
    }

    const checkPath = async (streamPath: string): Promise<boolean | null> => {
      const encodedPath = streamPath
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      try {
        const res = await this.fetchWithTimeout(
          `${this.apiUrl}/v3/paths/get/${encodedPath}`,
          { method: "GET", headers: this.authHeader },
          3000,
        );
        if (res.status === 404) {
          await res.body?.cancel().catch(() => {});
          return false;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return null;
        }
        const data = (await res.json()) as {
          ready?: boolean;
          source?: unknown;
          readers?: unknown[];
        };
        const hasSource = Boolean(data.ready || data.source);
        const hasReaders = Array.isArray(data.readers) && data.readers.length > 0;
        return hasSource || hasReaders;
      } catch {
        return null;
      }
    };

    const [dadLive, homeLive] = await Promise.all([
      checkPath("call/dad"),
      checkPath("call/home"),
    ]);

    if (dadLive === true || homeLive === true) {
      return true;
    }
    if (dadLive === false && homeLive === false) {
      return false;
    }
    return null;
  }

  private updateStatus(online: boolean, readySince: number | null): void {
    const changed = this.status.online !== online;
    this.status = {
      online,
      readySince: online ? (readySince ?? this.status.readySince ?? Date.now()) : null,
    };
    if (changed) {
      this.onPocket4StatusChanged?.({ ...this.status });
    }
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    // The deadline covers both headers and response-body consumption.
    return this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  }
}

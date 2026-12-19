import type { MediaStreamPath, MemberRole } from "@pocketfamily/shared";
import type { AuthorizedCallContext } from "./call-manager.js";
import type { MediaMtxCredentialSet } from "./config.js";
import { encodeBasicAuth, randomToken } from "./crypto.js";
import type { MediaMtxApiClient } from "./mediamtx-client.js";

export type RtcProtocol = "whip" | "whep";

export type TrackedRtcSessionState = "ACTIVE" | "TERMINATING";

export interface TrackedRtcSession {
  opaqueId: string;
  deviceId: string;
  role: MemberRole;
  streamPath: MediaStreamPath;
  protocol: RtcProtocol;
  callId: string | null;
  callGeneration: number | null;
  upstreamLocation: string;
  mediamtxSessionId: string | null;
  createdAt: number;
  state: TrackedRtcSessionState;
  terminationAttempts: number;
  nextGcAt: number;
}

export interface RtcProxyResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface RtcProxyOptions {
  mediamtxWebrtcUrl: string;
  credentials: MediaMtxCredentialSet;
  isDeviceActive?: (deviceId: string) => boolean;
  /** Transaction-safe call context provider (preferred). */
  getAuthorizedCallContext?: (role: MemberRole) => AuthorizedCallContext | null;
  /** Legacy boolean authorization provider (kept for backward compatibility in tests). */
  isCallMediaAuthorized?: (role: MemberRole) => boolean;
  mediamtxApi?: MediaMtxApiClient;
  fetchImpl?: typeof fetch;
  /** Max background GC retries when both DELETE and MediaMTX kick fail transiently (default 8). */
  maxGcAttempts?: number;
  /** Max session age before GC transitions stale entries to TERMINATING (default 6h). */
  maxSessionAgeMs?: number;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

const ALLOWED_PATHS = new Set<MediaStreamPath>([
  "live/pocket4", "call/dad", "call/home", "camera/dad", "camera/home",
]);

function isCameraPath(path: MediaStreamPath): path is "camera/dad" | "camera/home" {
  return path === "camera/dad" || path === "camera/home";
}

/**
 * Transaction-safe Authenticated WHIP/WHEP HTTP Signaling Proxy (zero media relay — SRTP goes directly to MediaMTX).
 *
 * Security & Reliability Guarantees (M6.1 / M6.3):
 * 1. Browser NEVER receives MediaMTX credentials; Basic Auth is injected only on proxy_network.
 * 2. Strict Publish/Read + Role + Call ID + Generation binding: post-await revalidation ensures
 *    an in-flight WHIP/WHEP POST that resolves after hangup or a new call is immediately DELETEd
 *    upstream and NEVER pollutes the next call or leaks after hangup.
 * 3. Per-streamPath WHIP (and per-device+path WHEP) mutex serialization eliminates concurrent
 *    POST races during reconnect bursts or duplicate login.
 * 4. TERMINATING state + confirmed upstream cleanup + background GC retry: never drops a tracked
 *    session from the Map until upstream DELETE (2xx/404) or MediaMTX kick confirms termination
 *    (or bounded GC retries exhaust).
 */
export class RtcSignalingProxy {
  private readonly baseUrl: string;
  private readonly creds: MediaMtxCredentialSet;
  private readonly isDeviceActive: (deviceId: string) => boolean;
  private readonly getCallContext: (role: MemberRole) => AuthorizedCallContext | null;
  private readonly mediamtxApi?: MediaMtxApiClient;
  private readonly fetchImpl: typeof fetch;
  private readonly maxGcAttempts: number;
  private readonly maxSessionAgeMs: number;
  private readonly onLog?: (level: "info" | "warn" | "error", message: string) => void;

  private readonly sessions = new Map<string, TrackedRtcSession>();
  private readonly pathLocks = new Map<string, Promise<void>>();
  private readonly pathGenerations = new Map<string, number>();
  private readonly terminatingInFlight = new Map<string, Promise<boolean>>();
  private gcTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: RtcProxyOptions) {
    this.baseUrl = options.mediamtxWebrtcUrl.replace(/\/+$/, "");
    this.creds = options.credentials;
    this.isDeviceActive = options.isDeviceActive ?? (() => true);
    this.getCallContext = options.getAuthorizedCallContext
      ? options.getAuthorizedCallContext
      : (role) =>
          options.isCallMediaAuthorized?.(role)
            ? { callId: "legacy-active", generation: 1 }
            : null;
    this.mediamtxApi = options.mediamtxApi;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.maxGcAttempts = options.maxGcAttempts ?? 8;
    this.maxSessionAgeMs = options.maxSessionAgeMs ?? 6 * 60 * 60 * 1000;
    this.onLog = options.onLog;
  }

  get activeSessionCount(): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.state === "ACTIVE") count += 1;
    }
    return count;
  }

  get terminatingSessionCount(): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.state === "TERMINATING") count += 1;
    }
    return count;
  }

  startGc(intervalMs = 15_000): void {
    if (this.gcTimer !== null) return;
    this.gcTimer = setInterval(() => {
      void this.runGcPass();
    }, intervalMs);
  }

  stopGc(): void {
    if (this.gcTimer !== null) {
      clearInterval(this.gcTimer);
      this.gcTimer = null;
    }
  }

  /**
   * Least-privilege RBAC + active CallSession (callId + generation) check.
   */
  authorize(
    role: MemberRole,
    protocol: RtcProtocol,
    rawStreamPath: string,
    cameraCallId?: string,
  ):
    | { ok: true; streamPath: MediaStreamPath; callCtx: AuthorizedCallContext | null }
    | { ok: false; status: number; message: string } {
    const clean = rawStreamPath.trim().replace(/^\/+|\/+$/g, "") as MediaStreamPath;
    if (!ALLOWED_PATHS.has(clean)) {
      return { ok: false, status: 404, message: "Unknown media stream path" };
    }

    // Nobody can publish to live/pocket4 via web client (reserved strictly for DJI Pocket 4 RTMPS)
    if (clean === "live/pocket4") {
      if (protocol !== "whep") {
        return { ok: false, status: 403, message: "Publishing to live/pocket4 is forbidden" };
      }
      return { ok: true, streamPath: clean, callCtx: null };
    }

    // Each camera path is off until its dedicated read and publish accounts are configured.
    // Never fall back to the audio path credentials.
    const camera = isCameraPath(clean);
    if (camera) {
      const pair = clean === "camera/dad" ? this.creds.dadCamera : this.creds.homeCamera;
      if (!pair?.read?.user || !pair.read.pass || !pair.publish?.user || !pair.publish.pass) {
        return { ok: false, status: 404, message: "Camera stream is not configured" };
      }
    }

    // Both call voice and camera paths require an active CallSession.
    const callCtx = this.getCallContext(role);
    if (!callCtx) {
      return {
        ok: false,
        status: 403,
        message: "No active call session authorizes call media signaling",
      };
    }

    if (camera && cameraCallId !== callCtx.callId) {
      return { ok: false, status: 409, message: "Camera stream requires the current call ID" };
    }
    if (protocol === "whip") {
      const expectedPath: MediaStreamPath = camera
        ? (role === "dad" ? "camera/dad" : "camera/home")
        : (role === "dad" ? "call/dad" : "call/home");
      if (clean !== expectedPath) {
        return {
          ok: false,
          status: 403,
          message: `Role '${role}' is not allowed to publish to '${clean}'`,
        };
      }
      return { ok: true, streamPath: clean, callCtx };
    }

    // WHEP read for call/*
    const allowedRead: MediaStreamPath = camera
      ? (role === "dad" ? "camera/home" : "camera/dad")
      : (role === "dad" ? "call/home" : "call/dad");
    if (clean !== allowedRead) {
      return {
        ok: false,
        status: 403,
        message: `Role '${role}' is not allowed to read '${clean}'`,
      };
    }
    return { ok: true, streamPath: clean, callCtx };
  }

  async handleOptions(
    role: MemberRole,
    protocol: RtcProtocol,
    rawStreamPath: string,
    cameraCallId?: string,
  ): Promise<RtcProxyResult> {
    const authz = this.authorize(role, protocol, rawStreamPath, cameraCallId);
    if (!authz.ok) {
      return {
        status: authz.status,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: authz.message }),
      };
    }

    const upstreamUrl = `${this.baseUrl}/${authz.streamPath}/${protocol}`;
    const upstreamRes = await this.fetchWithTimeout(
      upstreamUrl,
      {
        method: "OPTIONS",
        headers: this.buildUpstreamAuthHeader(authz.streamPath, protocol),
      },
      6000,
    );

    await upstreamRes.body?.cancel().catch(() => {});

    if (upstreamRes.status === 401) {
      return {
        status: 502,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: "Media server internal credential mismatch" }),
      };
    }

    const headers: Record<string, string> = {};
    const link = upstreamRes.headers.get("link");
    const acceptPost = upstreamRes.headers.get("accept-post");
    if (link) headers["Link"] = link;
    if (acceptPost) headers["Accept-Post"] = acceptPost;

    return {
      status: upstreamRes.status,
      headers,
      body: "",
    };
  }

  async handlePost(
    deviceId: string,
    role: MemberRole,
    protocol: RtcProtocol,
    rawStreamPath: string,
    sdpOffer: string,
    cameraCallId?: string,
  ): Promise<RtcProxyResult> {
    const revoked = (): RtcProxyResult => ({
      status: 401,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Device is no longer paired" }),
    });
    if (!this.isDeviceActive(deviceId)) return revoked();
    const authz = this.authorize(role, protocol, rawStreamPath, cameraCallId);
    if (!authz.ok) {
      return {
        status: authz.status,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: authz.message }),
      };
    }

    if (!sdpOffer || !sdpOffer.includes("v=0")) {
      return {
        status: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: "Invalid SDP offer payload" }),
      };
    }

    if (isCameraPath(authz.streamPath)) {
      const media = sdpOffer.split(/\r\n|\n|\r/).filter((line) => line.startsWith("m="));
      if (media.length !== 1 || !/^m=video\s/.test(media[0])) {
        return {
          status: 400,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ error: "The camera path negotiates one video track and no audio" }),
        };
      }
    }

    // Serialize concurrent WHIP posts per streamPath (and WHEP posts per device+streamPath)
    const lockKey =
      protocol === "whip"
        ? `whip:${authz.streamPath}`
        : `whep:${deviceId}:${authz.streamPath}`;

    // Admission binds this offer to its call, even while it waits for the path lock.
    const startCallCtx = authz.callCtx;
    const callHasChanged = (): boolean => {
      if (!startCallCtx) return false; // The independent Pocket 4 stream has no call.
      const current = this.getCallContext(role);
      return current?.callId !== startCallCtx.callId || current?.generation !== startCallCtx.generation;
    };
    const conflict = (): RtcProxyResult => ({
      status: 409,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Call session ended or changed while media signaling was in flight" }),
    });

    return this.withLock(lockKey, async () => {
      if (!this.isDeviceActive(deviceId)) return revoked();
      if (callHasChanged()) return conflict();
      const myPathGen = (this.pathGenerations.get(lockKey) ?? 0) + 1;
      this.pathGenerations.set(lockKey, myPathGen);

      // Proactively evict any previous ACTIVE session on the same path BEFORE posting new offer
      if (protocol === "whip") {
        await this.evictSessionsMatching(
          (s) =>
            s.state === "ACTIVE" &&
            s.protocol === "whip" &&
            s.streamPath === authz.streamPath,
        );
      } else {
        await this.evictSessionsMatching(
          (s) =>
            s.state === "ACTIVE" &&
            s.protocol === "whep" &&
            s.deviceId === deviceId &&
            s.streamPath === authz.streamPath,
        );
      }

      if (!this.isDeviceActive(deviceId)) return revoked();
      if (callHasChanged()) return conflict();

      const upstreamUrl = `${this.baseUrl}/${authz.streamPath}/${protocol}`;
      const upstreamRes = await this.fetchWithTimeout(
        upstreamUrl,
        {
          method: "POST",
          headers: {
            ...this.buildUpstreamAuthHeader(authz.streamPath, protocol),
            "Content-Type": "application/sdp",
          },
          body: sdpOffer,
        },
        8000,
      );

      if (upstreamRes.status !== 201) {
        const bodyText = await upstreamRes.text().catch(() => "");
        return {
          status: upstreamRes.status === 401 ? 502 : upstreamRes.status,
          headers: {
            "Content-Type": upstreamRes.headers.get("content-type") ?? "application/json",
          },
          body:
            upstreamRes.status === 401
              ? JSON.stringify({ error: "Media server internal credential mismatch" })
              : bodyText,
        };
      }

      const rawLocation = upstreamRes.headers.get("location");
      if (!rawLocation) {
        await upstreamRes.body?.cancel().catch(() => {});
        return {
          status: 502,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ error: "Media server omitted Location header" }),
        };
      }

      let resolvedLocation: URL;
      try {
        resolvedLocation = new URL(rawLocation, upstreamUrl);
      } catch {
        await upstreamRes.body?.cancel().catch(() => {});
        return {
          status: 502,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ error: "Media server returned invalid Location header" }),
        };
      }
      if (resolvedLocation.origin !== new URL(this.baseUrl).origin) {
        await upstreamRes.body?.cancel().catch(() => {});
        return {
          status: 502,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ error: "Media server returned cross-origin Location header" }),
        };
      }

      const upstreamLocation = resolvedLocation.toString();
      const mediamtxSessionId = upstreamRes.headers.get("id");
      const opaqueId = randomToken(18);

      const candidateSession: TrackedRtcSession = {
        opaqueId,
        deviceId,
        role,
        streamPath: authz.streamPath,
        protocol,
        callId: startCallCtx?.callId ?? null,
        callGeneration: startCallCtx?.generation ?? null,
        upstreamLocation,
        mediamtxSessionId,
        createdAt: Date.now(),
        state: "ACTIVE",
        terminationAttempts: 0,
        nextGcAt: 0,
      };

      // A successful header can already reserve a MediaMTX slot. Keep enough
      // context to retire it if the SDP body fails or authorization changes.
      let bodyText: string;
      try {
        bodyText = await upstreamRes.text();
      } catch {
        this.sessions.set(opaqueId, candidateSession);
        await this.terminateSession(candidateSession);
        return {
          status: 504,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ error: "Media server did not finish sending the session answer" }),
        };
      }

      // CRITICAL TRANSACTION CHECK (M6.1):
      // Revalidate authorization & Call ID + Generation AFTER async upstream POST completed!
      // If hangup occurred or a brand-new call started while POST was in flight, immediately
      // DELETE the freshly created MediaMTX session and return 409 Conflict!
      const callChanged = callHasChanged();
      const pathSuperseded = this.pathGenerations.get(lockKey) !== myPathGen;
      const deviceRevoked = !this.isDeviceActive(deviceId);

      if (callChanged || pathSuperseded || deviceRevoked) {
        this.onLog?.(
          "warn",
          `Aborting stale ${protocol.toUpperCase()} session on ${authz.streamPath} (callChanged=${callChanged}, superseded=${pathSuperseded}); terminating upstream`,
        );
        this.sessions.set(opaqueId, candidateSession);
        await this.terminateSession(candidateSession);
        return deviceRevoked ? revoked() : conflict();
      }

      this.sessions.set(opaqueId, candidateSession);

      const headers: Record<string, string> = {
        "Content-Type": "application/sdp",
        Location: `/api/rtc/sessions/${opaqueId}`,
        ID: opaqueId,
        ETag: upstreamRes.headers.get("etag") ?? "*",
        "Accept-Patch": "application/trickle-ice-sdpfrag",
      };
      const link = upstreamRes.headers.get("link");
      if (link) headers["Link"] = link;

      return {
        status: 201,
        headers,
        body: bodyText,
      };
    });
  }

  async handlePatch(
    deviceId: string,
    opaqueId: string,
    sdpFragment: string,
    ifMatch = "*",
  ): Promise<RtcProxyResult> {
    const tracked = this.sessions.get(opaqueId);
    if (!tracked || tracked.state !== "ACTIVE") {
      return {
        status: 404,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: "RTC session not found" }),
      };
    }
    if (tracked.deviceId !== deviceId) {
      return {
        status: 403,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: "Session belongs to another device" }),
      };
    }

    const upstreamRes = await this.fetchWithTimeout(
      tracked.upstreamLocation,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/trickle-ice-sdpfrag",
          "If-Match": ifMatch,
        },
        body: sdpFragment,
      },
      6000,
    );

    if (upstreamRes.status === 404) {
      this.sessions.delete(opaqueId);
    }

    const body = upstreamRes.status === 204 ? "" : await upstreamRes.text();
    const headers: Record<string, string> = {};
    const ct = upstreamRes.headers.get("content-type");
    const etag = upstreamRes.headers.get("etag");
    if (ct && body) headers["Content-Type"] = ct;
    if (etag) headers["ETag"] = etag;

    return { status: upstreamRes.status, headers, body };
  }

  async handleDelete(
    deviceId: string | null,
    opaqueId: string,
  ): Promise<RtcProxyResult> {
    const tracked = this.sessions.get(opaqueId);
    if (!tracked) {
      return {
        status: 404,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: "RTC session not found" }),
      };
    }
    if (deviceId !== null && tracked.deviceId !== deviceId) {
      return {
        status: 403,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: "Session belongs to another device" }),
      };
    }

    const confirmed = await this.terminateSession(tracked);
    if (confirmed) {
      return {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "ok" }),
      };
    }
    return {
      status: 202,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "terminating" }),
    };
  }

  /**
   * Deterministically tear down all call/* sessions on call hangup/timeout/end
   * while preserving independent live/pocket4 viewing sessions.
   */
  async cleanupAllCallSessions(onlyCallId?: string): Promise<number> {
    return this.evictSessionsMatching(
      (s) =>
        s.streamPath !== "live/pocket4" &&
        (onlyCallId === undefined || s.callId === onlyCallId),
    );
  }

  /**
   * Clean up all sessions owned by a revoked or preempted device.
   */
  async cleanupDeviceSessions(deviceId: string): Promise<number> {
    const count = await this.evictSessionsMatching((s) => s.deviceId === deviceId);
    const prefix = `whep:${deviceId}:`;
    for (const key of this.pathGenerations.keys()) {
      if (key.startsWith(prefix) && !this.pathLocks.has(key)) {
        this.pathGenerations.delete(key);
      }
    }
    return count;
  }

  /**
   * Clean up all tracked sessions on graceful server shutdown.
   */
  async cleanupAllSessions(): Promise<number> {
    this.stopGc();
    return this.evictSessionsMatching(() => true);
  }

  /**
   * Background GC pass:
   * 1. Retries upstream DELETE/kick for any TERMINATING sessions until confirmed dead (or max retries).
   * 2. Transitions aged ACTIVE sessions (> maxSessionAgeMs) to TERMINATING and cleans upstream cleanly.
   */
  async runGcPass(nowMs = Date.now()): Promise<{ cleaned: number; remainingTerminating: number }> {
    const targets: TrackedRtcSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.state === "TERMINATING" && session.nextGcAt <= nowMs) {
        targets.push(session);
      } else if (
        session.state === "ACTIVE" &&
        nowMs - session.createdAt >= this.maxSessionAgeMs
      ) {
        targets.push(session);
      }
    }

    let cleaned = 0;
    await Promise.all(
      targets.map(async (session) => {
        const ok = await this.terminateSession(session, nowMs);
        if (ok) {
          cleaned += 1;
        }
      }),
    );

    return { cleaned, remainingTerminating: this.terminatingSessionCount };
  }

  private async evictSessionsMatching(
    predicate: (s: TrackedRtcSession) => boolean,
  ): Promise<number> {
    const targets: TrackedRtcSession[] = [];
    for (const session of this.sessions.values()) {
      if (predicate(session)) {
        targets.push(session);
      }
    }

    await Promise.all(targets.map((s) => this.terminateSession(s)));
    return targets.length;
  }

  /**
   * Transition session to TERMINATING, confirm upstream removal (DELETE 2xx/404 or MediaMTX kick),
   * and ONLY remove from tracking map once confirmed (or after bounded GC retries exhaust).
   */
  private async terminateSession(session: TrackedRtcSession, nowMs = Date.now()): Promise<boolean> {
    const existing = this.terminatingInFlight.get(session.opaqueId);
    if (existing) {
      return existing;
    }

    const run = (async (): Promise<boolean> => {
      session.state = "TERMINATING";
      const confirmed = await this.terminateUpstreamSession(session);
      if (confirmed) {
        this.sessions.delete(session.opaqueId);
        return true;
      }

      session.terminationAttempts += 1;
      if (session.terminationAttempts >= this.maxGcAttempts) {
        this.onLog?.(
          "error",
          `Dropping RTC session ${session.opaqueId} (${session.streamPath}) after ${session.terminationAttempts} failed upstream teardown attempts`,
        );
        this.sessions.delete(session.opaqueId);
        return false;
      }

      const backoffMs = Math.min(30_000, 1000 * 2 ** (session.terminationAttempts - 1));
      session.nextGcAt = nowMs + backoffMs;
      this.onLog?.(
        "warn",
        `Upstream teardown failed for ${session.streamPath} (attempt ${session.terminationAttempts}/${this.maxGcAttempts}); keeping in TERMINATING for GC retry in ${backoffMs}ms`,
      );
      return false;
    })();

    this.terminatingInFlight.set(session.opaqueId, run);
    try {
      return await run;
    } finally {
      if (this.terminatingInFlight.get(session.opaqueId) === run) {
        this.terminatingInFlight.delete(session.opaqueId);
      }
    }
  }

  private async terminateUpstreamSession(session: TrackedRtcSession): Promise<boolean> {
    try {
      const res = await this.fetchWithTimeout(
        session.upstreamLocation,
        { method: "DELETE" },
        4000,
      );
      if (res.ok || res.status === 404) {
        return true;
      }
    } catch (err) {
      this.onLog?.("warn", `Upstream DELETE failed for ${session.streamPath}: ${String(err)}`);
    }

    if (session.mediamtxSessionId && this.mediamtxApi) {
      const kicked = await this.mediamtxApi.kickWebRtcSession(session.mediamtxSessionId);
      if (kicked) {
        return true;
      }
    }
    return false;
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.pathLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextChain = prev.then(() => gate, () => gate);
    this.pathLocks.set(key, nextChain);

    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.pathLocks.get(key) === nextChain) {
        this.pathLocks.delete(key);
      }
    }
  }

  private buildUpstreamAuthHeader(
    streamPath: MediaStreamPath,
    protocol: RtcProtocol,
  ): Record<string, string> {
    let cred: { user: string; pass: string } | undefined;
    if (streamPath === "live/pocket4") {
      cred = this.creds.pocket4Read;
    } else if (streamPath === "call/dad") {
      cred = protocol === "whip" ? this.creds.dadPublish : this.creds.dadRead;
    } else if (streamPath === "call/home") {
      cred = protocol === "whip" ? this.creds.homePublish : this.creds.homeRead;
    } else if (isCameraPath(streamPath)) {
      const pair = streamPath === "camera/dad" ? this.creds.dadCamera : this.creds.homeCamera;
      cred = protocol === "whip" ? pair?.publish : pair?.read;
    }
    return cred ? { Authorization: encodeBasicAuth(cred.user, cred.pass) } : {};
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

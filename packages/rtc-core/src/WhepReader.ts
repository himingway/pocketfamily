import type {
  AuthCredentials,
  FaultCategory,
  OfferSdpMeta,
  SessionLifecycleState,
} from "@pocketfamily/shared";
import {
  buildAuthHeaders,
  classifyHttpFailure,
  generateTrickleIceFragment,
  parseLinkIceServers,
  parseOfferSdp,
  preferTransceiverCodec,
  redactSensitiveText,
  resolveSessionUrl,
} from "./protocol-utils";
import { ReconnectController } from "./ReconnectController";

export interface WhepReaderOptions {
  endpointUrl: string;
  auth?: AuthCredentials;
  includeAudioTransceiver?: boolean;
  includeVideoTransceiver?: boolean;
  preferredVideoCodec?: string;
  httpTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  /** Grace window before rebuilding when iceConnectionState enters "disconnected" (T12 fix, default 3000ms). */
  disconnectedGraceMs?: number;
  /** Trickle ICE candidate batch interval in ms (default 50ms). */
  trickleBatchMs?: number;
  /**
   * Whether window `pagehide` should eagerly send DELETE to terminate MediaMTX session.
   * MUST be false for iOS background audio reliability because locking iPhone fires `pagehide`.
   * Defaults to true for legacy standalone test bench compatibility.
   */
  deleteOnPageHide?: boolean;
  /**
   * When true, transient ICE "disconnected" while document.visibilityState === "hidden"
   * will NOT tear down the PeerConnection or burn reconnect attempts in the background.
   */
  deferRebuildWhileHidden?: boolean;
  autoReconnect?: boolean;
  maxReconnectAttempts?: number;
  fetchImpl?: typeof fetch;
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  onStateChange?: (state: SessionLifecycleState) => void;
  onIceServers?: (servers: RTCIceServer[]) => void;
  onStreamReady?: (stream: MediaStream) => void;
  onConnected?: (info: { sessionId: string | null; connectDurationMs: number; isRecovery: boolean }) => void;
  onError?: (info: { category: FaultCategory; message: string; willRetry: boolean }) => void;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

export class WhepReader {
  private readonly options: WhepReaderOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly reconnect: ReconnectController;

  private state: SessionLifecycleState = "idle";
  private pc: RTCPeerConnection | null = null;
  private remoteStream: MediaStream | null = null;
  private offerMeta: OfferSdpMeta | null = null;
  private sessionUrl: string | null = null;
  private sessionId: string | null = null;
  private iceServers: RTCIceServer[] = [];

  private readyForTrickle = false;
  private queuedCandidates: RTCIceCandidate[] = [];
  private trickleTimer: ReturnType<typeof setTimeout> | null = null;
  private patchChain: Promise<void> = Promise.resolve();
  private streamNotifyTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly activeAborts = new Set<AbortController>();
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectedTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;

  private attemptId = 0;
  private connectStartedAt = 0;
  private reconnectCount = 0;
  private iceEverSucceeded = false;
  private pageHideBound: (() => void) | null = null;

  constructor(options: WhepReaderOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.reconnect = new ReconnectController({
      baseDelayMs: 1000,
      maxDelayMs: 15000,
      maxAttempts: options.maxReconnectAttempts ?? 6,
    });
  }

  get lifecycleState(): SessionLifecycleState {
    return this.state;
  }

  get peerConnection(): RTCPeerConnection | null {
    return this.pc;
  }

  get currentStream(): MediaStream | null {
    return this.remoteStream;
  }

  get currentSessionId(): string | null {
    return this.sessionId;
  }

  get currentIceServers(): RTCIceServer[] {
    return this.iceServers;
  }

  get totalReconnects(): number {
    return this.reconnectCount;
  }

  get hasIceSucceeded(): boolean {
    return this.iceEverSucceeded;
  }

  start(): void {
    this.teardownAttempt(true);
    this.reconnect.arm();
    if (this.options.deleteOnPageHide ?? true) {
      this.installPageHideCleanup();
    }
    void this.connectOnce(false);
  }

  /**
   * MediaMTX WHEP does not renegotiate full SDP offers over PATCH; return false so
   * AudioRecoveryController performs bounded WHEP session rebuild instead of a no-op delay.
   */
  attemptIceRestart(): boolean {
    return false;
  }

  rebuild(reason = "manual rebuild"): void {
    if (this.state === "closed") {
      return;
    }
    this.log("warn", `Rebuilding WHEP session (${reason})`);
    this.reconnectCount += 1;
    this.reconnect.resetBackoff();
    this.teardownAttempt(true);
    void this.connectOnce(true);
  }

  close(): void {
    this.attemptId += 1;
    this.reconnect.stop();
    this.removePageHideCleanup();
    this.teardownAttempt(true);
    this.setState("closed");
  }

  private async connectOnce(isRetry: boolean): Promise<void> {
    const myAttempt = ++this.attemptId;
    this.connectStartedAt = Date.now();
    this.iceEverSucceeded = false;
    this.setState(isRetry ? "reconnecting" : "connecting");

    try {
      const iceServers = await this.fetchIceServers(myAttempt);
      if (this.isStale(myAttempt)) {
        return;
      }

      this.iceServers = iceServers;
      this.options.onIceServers?.(iceServers);

      const offerSdp = await this.createPeerAndOffer(iceServers, myAttempt, isRetry);
      if (this.isStale(myAttempt)) {
        return;
      }

      const answerSdp = await this.postOffer(offerSdp, myAttempt);
      if (this.isStale(myAttempt)) {
        return;
      }

      await this.applyAnswer(answerSdp, myAttempt);
    } catch (err) {
      if (this.isStale(myAttempt)) {
        return;
      }
      const normalized = this.normalizeError(err);
      this.handleFailure(normalized.category, normalized.message, normalized.retryable);
    }
  }

  private async fetchIceServers(myAttempt: number): Promise<RTCIceServer[]> {
    const res = await this.fetchWithTimeout(
      this.options.endpointUrl,
      {
        method: "OPTIONS",
        headers: buildAuthHeaders(this.options.auth),
      },
      myAttempt,
    );

    if (res.status === 401 || res.status === 403) {
      const text = await res.text().catch(() => "");
      throw Object.assign(new Error(text || `HTTP ${res.status}`), {
        httpStatus: res.status,
      });
    }

    const link = res.headers.get("Link");
    const parsed = parseLinkIceServers(link);
    this.log(
      "info",
      `WHEP OPTIONS -> ${res.status}, ICE servers: ${
        parsed.length > 0 ? parsed.map((s) => s.urls).join(", ") : "none advertised"
      }`,
    );
    return parsed;
  }

  private async createPeerAndOffer(
    iceServers: RTCIceServer[],
    myAttempt: number,
    isRetry: boolean,
  ): Promise<string> {
    const config: RTCConfiguration = {
      iceServers,
      bundlePolicy: "max-bundle",
    };
    const pc = this.options.createPeerConnection
      ? this.options.createPeerConnection(config)
      : new RTCPeerConnection(config);

    this.pc = pc;
    this.remoteStream = typeof MediaStream !== "undefined" ? new MediaStream() : null;
    this.readyForTrickle = false;
    this.queuedCandidates = [];
    this.patchChain = Promise.resolve();

    const wantVideo = this.options.includeVideoTransceiver ?? true;
    const wantAudio = this.options.includeAudioTransceiver ?? true;

    if (wantVideo) {
      const videoTransceiver = pc.addTransceiver("video", { direction: "recvonly" });
      if (this.options.preferredVideoCodec) {
        const applied = preferTransceiverCodec(
          videoTransceiver,
          "video",
          "receive",
          this.options.preferredVideoCodec,
        );
        this.log(
          "info",
          `WHEP video codec preference (${this.options.preferredVideoCodec}): ${
            applied ? "applied" : "skipped/unsupported"
          }`,
        );
      }
    }

    if (wantAudio) {
      pc.addTransceiver("audio", { direction: "recvonly" });
    }

    pc.ontrack = (evt) => {
      if (this.isStale(myAttempt)) {
        return;
      }
      if (!this.remoteStream) {
        this.remoteStream = evt.streams[0] ?? new MediaStream();
      }
      if (!this.remoteStream.getTracks().some((t) => t.id === evt.track.id)) {
        this.remoteStream.addTrack(evt.track);
      }
      this.log("info", `WHEP track received: kind=${evt.track.kind} id=${evt.track.id}`);

      // Coalesce back-to-back video+audio ontrack events into a single UI/AudioController attach
      if (this.streamNotifyTimer !== null) {
        clearTimeout(this.streamNotifyTimer);
      }
      this.streamNotifyTimer = setTimeout(() => {
        this.streamNotifyTimer = null;
        if (!this.isStale(myAttempt) && this.remoteStream) {
          this.options.onStreamReady?.(this.remoteStream);
        }
      }, 25);
    };

    pc.onicecandidate = (evt) => {
      if (this.isStale(myAttempt)) {
        return;
      }
      if (evt.candidate && evt.candidate.candidate) {
        this.queuedCandidates.push(evt.candidate);
        if (this.readyForTrickle) {
          this.scheduleTrickleFlush(myAttempt);
        }
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (this.isStale(myAttempt) || !this.pc) {
        return;
      }
      const iceState = this.pc.iceConnectionState;
      this.log("info", `WHEP iceConnectionState -> ${iceState}`);
      if (iceState === "connected" || iceState === "completed") {
        this.iceEverSucceeded = true;
        this.clearDisconnectedTimer();
      } else if (iceState === "disconnected") {
        this.startDisconnectedGraceTimer(myAttempt);
      } else if (iceState === "failed") {
        this.clearDisconnectedTimer();
        this.handleFailure("ICE_CONNECTIVITY_FAILURE", "WHEP ICE connection failed", true);
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.isStale(myAttempt) || !this.pc) {
        return;
      }
      const connState = this.pc.connectionState;
      this.log("info", `WHEP connectionState -> ${connState}`);
      if (connState === "connected") {
        this.clearHandshakeTimer();
        this.clearDisconnectedTimer();
        const duration = Date.now() - this.connectStartedAt;
        this.setState("connected");
        this.scheduleStableBackoffReset();
        this.options.onConnected?.({
          sessionId: this.sessionId,
          connectDurationMs: duration,
          isRecovery: isRetry,
        });
      } else if (connState === "disconnected") {
        this.startDisconnectedGraceTimer(myAttempt);
      } else if (connState === "failed" || connState === "closed") {
        this.clearDisconnectedTimer();
        const category: FaultCategory = this.iceEverSucceeded
          ? "DTLS_FAILURE"
          : "ICE_CONNECTIVITY_FAILURE";
        this.handleFailure(category, `WHEP peer connection ${connState}`, true);
      }
    };

    const offer = await pc.createOffer();
    if (this.isStale(myAttempt)) {
      return "";
    }
    if (!offer.sdp) {
      throw new Error("Empty local SDP offer");
    }

    this.offerMeta = parseOfferSdp(offer.sdp);
    await pc.setLocalDescription(offer);
    return offer.sdp;
  }

  private async postOffer(offerSdp: string, myAttempt: number): Promise<string> {
    const res = await this.fetchWithTimeout(
      this.options.endpointUrl,
      {
        method: "POST",
        headers: {
          ...buildAuthHeaders(this.options.auth),
          "Content-Type": "application/sdp",
        },
        body: offerSdp,
      },
      myAttempt,
    );

    if (res.status !== 201) {
      const body = await res.text().catch(() => "");
      throw Object.assign(new Error(body || `HTTP ${res.status}`), {
        httpStatus: res.status,
      });
    }

    const location = res.headers.get("Location");
    const sessionUrl = resolveSessionUrl(location, this.options.endpointUrl);
    const sessionId = res.headers.get("ID");
    const answerSdp = await res.text();

    if (this.isStale(myAttempt)) {
      this.sendDeleteBestEffort(sessionUrl, true);
      return "";
    }

    this.sessionUrl = sessionUrl;
    this.sessionId = sessionId;
    this.log("info", `WHEP POST -> 201 Created (sessionId=${sessionId ?? "N/A"})`);
    return answerSdp;
  }

  private async applyAnswer(answerSdp: string, myAttempt: number): Promise<void> {
    if (!this.pc || this.isStale(myAttempt)) {
      return;
    }

    await this.pc.setRemoteDescription({ type: "answer", sdp: answerSdp });

    if (this.isStale(myAttempt)) {
      return;
    }

    this.readyForTrickle = true;
    this.startHandshakeTimer(myAttempt);

    if (this.queuedCandidates.length > 0) {
      this.flushTrickleQueue(myAttempt);
    }
  }

  private scheduleTrickleFlush(myAttempt: number): void {
    const batchMs = this.options.trickleBatchMs ?? 50;
    if (batchMs <= 0) {
      this.flushTrickleQueue(myAttempt);
      return;
    }
    if (this.trickleTimer !== null) {
      return;
    }
    this.trickleTimer = setTimeout(() => {
      this.trickleTimer = null;
      this.flushTrickleQueue(myAttempt);
    }, batchMs);
  }

  private flushTrickleQueue(myAttempt: number): void {
    if (!this.readyForTrickle || this.queuedCandidates.length === 0 || this.isStale(myAttempt)) {
      return;
    }
    const batch = this.queuedCandidates;
    this.queuedCandidates = [];
    this.patchChain = this.patchChain.then(() => this.patchCandidates(batch, myAttempt));
  }

  private async patchCandidates(
    candidates: RTCIceCandidate[],
    myAttempt: number,
  ): Promise<void> {
    if (!this.sessionUrl || !this.offerMeta || this.isStale(myAttempt)) {
      return;
    }

    const body = generateTrickleIceFragment(this.offerMeta, candidates);
    if (!body) {
      return;
    }

    try {
      const res = await this.fetchWithTimeout(
        this.sessionUrl,
        {
          method: "PATCH",
          headers: {
            ...buildAuthHeaders(this.options.auth),
            "Content-Type": "application/trickle-ice-sdpfrag",
            "If-Match": "*",
          },
          body,
        },
        myAttempt,
      );

      if (res.status !== 204 && res.status !== 200) {
        const text = await res.text().catch(() => "");
        if (!this.isStale(myAttempt)) {
          const classified = classifyHttpFailure(res.status, text);
          this.log("warn", `WHEP PATCH failed (${res.status}): ${classified.message}`);
          if (res.status === 404) {
            this.handleFailure("SOURCE_OFFLINE", "WHEP session/source gone (404)", true);
          }
        }
      }
    } catch (err) {
      if (!this.isStale(myAttempt)) {
        this.log("warn", `WHEP PATCH error: ${redactSensitiveText(String(err))}`);
      }
    }
  }

  private handleFailure(
    category: FaultCategory,
    message: string,
    retryable: boolean,
  ): void {
    if (this.state === "closed") {
      return;
    }

    const cleanMessage = redactSensitiveText(message);
    this.teardownAttempt(true);

    const canRetry = retryable && (this.options.autoReconnect ?? true);
    const scheduled = canRetry
      ? this.reconnect.schedule(() => {
          this.reconnectCount += 1;
          void this.connectOnce(true);
        })
      : null;

    if (scheduled) {
      this.setState("reconnecting");
      this.log(
        "warn",
        `WHEP error [${category}]: ${cleanMessage} — retry ${scheduled.attempt}/${scheduled.maxAttempts} in ${scheduled.delayMs}ms`,
      );
      this.options.onError?.({
        category,
        message: cleanMessage,
        willRetry: true,
      });
    } else {
      this.setState("failed");
      this.log("error", `WHEP stopped [${category}]: ${cleanMessage}`);
      this.options.onError?.({
        category,
        message: cleanMessage,
        willRetry: false,
      });
    }
  }

  private teardownAttempt(sendDelete: boolean): void {
    this.clearHandshakeTimer();
    this.clearDisconnectedTimer();
    this.clearStableTimer();
    if (this.trickleTimer !== null) {
      clearTimeout(this.trickleTimer);
      this.trickleTimer = null;
    }
    if (this.streamNotifyTimer !== null) {
      clearTimeout(this.streamNotifyTimer);
      this.streamNotifyTimer = null;
    }

    for (const controller of this.activeAborts) {
      controller.abort();
    }
    this.activeAborts.clear();

    if (this.pc) {
      this.pc.ontrack = null;
      this.pc.onicecandidate = null;
      this.pc.oniceconnectionstatechange = null;
      this.pc.onconnectionstatechange = null;
      try {
        this.pc.close();
      } catch {
        // Ignore close errors
      }
      this.pc = null;
    }

    this.remoteStream = null;
    this.offerMeta = null;
    this.readyForTrickle = false;
    this.queuedCandidates = [];

    if (sendDelete && this.sessionUrl) {
      const url = this.sessionUrl;
      this.sessionUrl = null;
      this.sessionId = null;
      this.sendDeleteBestEffort(url, true);
    } else {
      this.sessionUrl = null;
      this.sessionId = null;
    }
  }

  private sendDeleteBestEffort(url: string, keepalive: boolean): void {
    this.log("info", "WHEP DELETE session sent");
    try {
      void this.fetchImpl(url, {
        method: "DELETE",
        headers: buildAuthHeaders(this.options.auth),
        keepalive,
      }).catch(() => {});
    } catch {
      // Best-effort teardown
    }
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    _myAttempt: number,
  ): Promise<Response> {
    const controller = new AbortController();
    this.activeAborts.add(controller);
    const timeoutMs = this.options.httpTimeoutMs ?? 8000;
    const timer = setTimeout(() => controller.abort(new Error("HTTP timeout")), timeoutMs);

    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
      this.activeAborts.delete(controller);
    }
  }

  private startHandshakeTimer(myAttempt: number): void {
    this.clearHandshakeTimer();
    const ms = this.options.handshakeTimeoutMs ?? 12000;
    this.handshakeTimer = setTimeout(() => {
      if (this.isStale(myAttempt) || !this.pc) {
        return;
      }
      if (this.pc.connectionState !== "connected") {
        this.handleFailure(
          "ICE_CONNECTIVITY_FAILURE",
          `WHEP ICE/DTLS handshake timed out after ${ms}ms (ice=${this.pc.iceConnectionState}, pc=${this.pc.connectionState})`,
          true,
        );
      }
    }, ms);
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private startDisconnectedGraceTimer(myAttempt: number): void {
    if (this.disconnectedTimer !== null) {
      return;
    }
    const ms = this.options.disconnectedGraceMs ?? 3000;
    this.log("warn", `WHEP ICE disconnected; rebuilding if not recovered within ${ms}ms`);
    this.disconnectedTimer = setTimeout(() => {
      this.disconnectedTimer = null;
      if (this.isStale(myAttempt) || !this.pc) {
        return;
      }
      if (
        this.pc.iceConnectionState === "disconnected" ||
        this.pc.connectionState === "disconnected"
      ) {
        if (
          this.options.deferRebuildWhileHidden &&
          typeof document !== "undefined" &&
          document.visibilityState === "hidden"
        ) {
          this.log(
            "warn",
            "WHEP ICE disconnected while backgrounded; preserving PeerConnection until foreground recovery",
          );
          return;
        }
        this.handleFailure(
          "ICE_CONNECTIVITY_FAILURE",
          `WHEP ICE remained disconnected for ${ms}ms`,
          true,
        );
      }
    }, ms);
  }

  private clearDisconnectedTimer(): void {
    if (this.disconnectedTimer !== null) {
      clearTimeout(this.disconnectedTimer);
      this.disconnectedTimer = null;
    }
  }

  private scheduleStableBackoffReset(): void {
    this.clearStableTimer();
    this.stableTimer = setTimeout(() => {
      if (this.state === "connected") {
        this.reconnect.resetBackoff();
      }
    }, 5000);
  }

  private clearStableTimer(): void {
    if (this.stableTimer !== null) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private installPageHideCleanup(): void {
    if (typeof window === "undefined" || this.pageHideBound) {
      return;
    }
    this.pageHideBound = () => {
      if (this.sessionUrl) {
        const url = this.sessionUrl;
        this.sessionUrl = null;
        this.sendDeleteBestEffort(url, true);
      }
    };
    window.addEventListener("pagehide", this.pageHideBound);
  }

  private removePageHideCleanup(): void {
    if (typeof window !== "undefined" && this.pageHideBound) {
      window.removeEventListener("pagehide", this.pageHideBound);
      this.pageHideBound = null;
    }
  }

  private normalizeError(err: unknown): {
    category: FaultCategory;
    message: string;
    retryable: boolean;
  } {
    if (err && typeof err === "object" && "httpStatus" in err) {
      const status = Number((err as { httpStatus: number }).httpStatus);
      const message = err instanceof Error ? err.message : String(err);
      return classifyHttpFailure(status, message);
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      category: "SIGNALING_FAILURE",
      message,
      retryable: true,
    };
  }

  private isStale(myAttempt: number): boolean {
    return this.state === "closed" || myAttempt !== this.attemptId;
  }

  private setState(next: SessionLifecycleState): void {
    if (this.state === next) {
      return;
    }
    this.state = next;
    this.options.onStateChange?.(next);
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    this.options.onLog?.(level, redactSensitiveText(message));
  }
}

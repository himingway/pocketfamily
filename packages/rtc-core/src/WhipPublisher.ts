import type {
  AuthCredentials,
  FaultCategory,
  OfferSdpMeta,
  SessionLifecycleState,
} from "@pocketfamily/shared";
import {
  applyOpusVoiceSdpParams,
  applyVideoBitrateToAnswer,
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

export interface WhipPublisherOptions {
  endpointUrl: string;
  getStream: () => MediaStream | null;
  /** Phone-camera sidecar: negotiate exactly one send-only video section, never audio. */
  videoOnly?: boolean;
  /** Stay idle when the caller intentionally has no media, e.g. detached microphone only. */
  allowEmptyStream?: () => boolean;
  auth?: AuthCredentials;
  preferredVideoCodec?: string;
  maxVideoBitrateKbps?: number;
  audioBitrateKbps?: number;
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
   * will NOT tear down the PeerConnection or burn reconnect attempts in the background;
   * recovery is deferred to foreground unlock unless ICE transitions to "failed"/"closed".
   */
  deferRebuildWhileHidden?: boolean;
  autoReconnect?: boolean;
  maxReconnectAttempts?: number;
  fetchImpl?: typeof fetch;
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  onStateChange?: (state: SessionLifecycleState) => void;
  onIceServers?: (servers: RTCIceServer[]) => void;
  onConnected?: (info: { sessionId: string | null; connectDurationMs: number; isRecovery: boolean }) => void;
  onError?: (info: { category: FaultCategory; message: string; willRetry: boolean }) => void;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

export class WhipPublisher {
  private readonly options: WhipPublisherOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly reconnect: ReconnectController;
  private videoBitrateCapKbps: number | undefined;

  private state: SessionLifecycleState = "idle";
  private pc: RTCPeerConnection | null = null;
  private videoSender: RTCRtpSender | null = null;
  private audioSender: RTCRtpSender | null = null;
  private offerMeta: OfferSdpMeta | null = null;
  private sessionUrl: string | null = null;
  private sessionId: string | null = null;
  private iceServers: RTCIceServer[] = [];

  private readyForTrickle = false;
  private queuedCandidates: RTCIceCandidate[] = [];
  private trickleTimer: ReturnType<typeof setTimeout> | null = null;
  private patchChain: Promise<void> = Promise.resolve();

  private readonly activeAborts = new Set<AbortController>();
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectedTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;

  private attemptId = 0;
  private connectStartedAt = 0;
  private reconnectCount = 0;
  private iceEverSucceeded = false;
  private pageHideBound: (() => void) | null = null;

  constructor(options: WhipPublisherOptions) {
    this.options = options;
    this.videoBitrateCapKbps = options.maxVideoBitrateKbps;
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
   * MediaMTX WHIP does not renegotiate full SDP offers over PATCH (PATCH carries trickle
   * candidates only), so calling pc.restartIce() without a new POST would be a silent no-op.
   * Return false to signal AudioRecoveryController to perform bounded WHIP session rebuild.
   */
  attemptIceRestart(): boolean {
    return false;
  }

  rebuild(reason = "manual rebuild"): void {
    if (this.state === "closed") {
      return;
    }
    this.log("warn", `Rebuilding WHIP session (${reason})`);
    this.reconnectCount += 1;
    this.reconnect.resetBackoff();
    this.teardownAttempt(true);
    void this.connectOnce(true);
  }

  /**
   * Uses persistent videoSender reference so replaceVideoTrack(null) followed by
   * replaceVideoTrack(newTrack) works reliably (T03 fix).
   */
  async replaceVideoTrack(newTrack: MediaStreamTrack | null): Promise<boolean> {
    if (!this.pc) {
      return false;
    }
    const sender =
      this.videoSender ??
      this.pc.getTransceivers().find((t) => t.receiver.track?.kind === "video")?.sender ??
      this.pc.getSenders().find((s) => s.track?.kind === "video") ??
      null;

    if (!sender) {
      return false;
    }
    this.videoSender = sender;
    await sender.replaceTrack(newTrack);
    this.log(
      "info",
      `Replaced WHIP video track (${newTrack ? "attached" : "detached"})`,
    );
    return true;
  }

  async replaceAudioTrack(newTrack: MediaStreamTrack | null): Promise<boolean> {
    if (!this.pc) {
      return false;
    }
    const sender =
      this.audioSender ??
      this.pc.getTransceivers().find((t) => t.receiver.track?.kind === "audio")?.sender ??
      this.pc.getSenders().find((s) => s.track?.kind === "audio") ??
      null;

    if (!sender) {
      return false;
    }
    this.audioSender = sender;
    await sender.replaceTrack(newTrack);
    this.log(
      "info",
      `Replaced WHIP audio track (${newTrack ? "attached" : "detached"})`,
    );
    return true;
  }

  async setMaxVideoBitrate(kbps: number): Promise<void> {
    if (!Number.isFinite(kbps) || kbps <= 0) return;
    this.videoBitrateCapKbps = kbps;
    const sender = this.videoSender;
    if (!sender) {
      return;
    }
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) {
      params.encodings = [{}];
    }
    params.encodings[0].maxBitrate = Math.round(kbps * 1000);
    await sender.setParameters(params);
    this.log("info", `Updated WHIP sender maxVideoBitrate=${kbps} kbps`);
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
      if (!this.currentLiveStream()) return;

      const iceServers = await this.fetchIceServers(myAttempt);
      if (this.isStale(myAttempt)) {
        return;
      }

      this.iceServers = iceServers;
      this.options.onIceServers?.(iceServers);

      // Capture can change while OPTIONS is pending (mute, unmute, or camera changes).
      const stream = this.currentLiveStream();
      if (!stream) return;
      const offerSdp = await this.createPeerAndOffer(stream, iceServers, myAttempt, isRetry);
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
      this.handleFailure(
        normalized.category,
        normalized.message,
        normalized.retryable,
        normalized.publisherConflict,
      );
    }
  }

  private currentLiveStream(): MediaStream | null {
    const stream = this.options.getStream();
    const tracks = this.options.videoOnly ? stream?.getVideoTracks() : stream?.getTracks();
    if (tracks?.some((track) => track.readyState !== "ended")) return stream;
    if (this.options.allowEmptyStream?.()) {
      this.setState("idle");
      return null;
    }
    throw new Error("No active local media tracks to publish");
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
      `WHIP OPTIONS -> ${res.status}, ICE servers: ${
        parsed.length > 0 ? parsed.map((s) => s.urls).join(", ") : "none advertised"
      }`,
    );
    return parsed;
  }

  private async createPeerAndOffer(
    stream: MediaStream,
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
    this.videoSender = null;
    this.audioSender = null;
    this.readyForTrickle = false;
    this.queuedCandidates = [];
    this.patchChain = Promise.resolve();

    if (this.options.videoOnly) {
      const video = stream.getVideoTracks().find((track) => track.readyState === "live");
      if (!video) throw new Error("No active camera track to publish");
      this.videoSender = pc.addTransceiver(video, { direction: "sendonly", streams: [stream] }).sender;
    } else {
      for (const track of stream.getTracks()) {
        if (track.readyState === "ended") continue;
        const sender = pc.addTrack(track, stream);
        if (track.kind === "video") {
          this.videoSender = sender;
        } else if (track.kind === "audio") {
          this.audioSender = sender;
        }
      }
    }

    if (this.options.preferredVideoCodec) {
      const videoTransceiver = pc
        .getTransceivers()
        .find((t) => t.sender === this.videoSender || t.sender.track?.kind === "video");
      if (videoTransceiver) {
        const applied = preferTransceiverCodec(
          videoTransceiver,
          "video",
          "send",
          this.options.preferredVideoCodec,
        );
        this.log(
          "info",
          `WHIP video codec preference (${this.options.preferredVideoCodec}): ${
            applied ? "applied" : "skipped/unsupported"
          }`,
        );
      }
    }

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
      this.log("info", `WHIP iceConnectionState -> ${iceState}`);
      if (iceState === "connected" || iceState === "completed") {
        this.iceEverSucceeded = true;
        this.clearDisconnectedTimer();
      } else if (iceState === "disconnected") {
        this.startDisconnectedGraceTimer(myAttempt);
      } else if (iceState === "failed") {
        this.clearDisconnectedTimer();
        this.handleFailure("ICE_CONNECTIVITY_FAILURE", "WHIP ICE connection failed", true, false);
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.isStale(myAttempt) || !this.pc) {
        return;
      }
      const connState = this.pc.connectionState;
      this.log("info", `WHIP connectionState -> ${connState}`);
      if (connState === "connected") {
        this.clearHandshakeTimer();
        this.clearDisconnectedTimer();
        const duration = Date.now() - this.connectStartedAt;
        this.setState("connected");
        this.scheduleStableBackoffReset();
        void this.applySenderPrioritiesAndBitrate();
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
        this.handleFailure(category, `WHIP peer connection ${connState}`, true, false);
      }
    };

    const offer = await pc.createOffer();
    if (this.isStale(myAttempt)) {
      return "";
    }
    if (!offer.sdp) {
      throw new Error("Empty local SDP offer");
    }

    const tunedOfferSdp = applyOpusVoiceSdpParams(
      offer.sdp,
      this.options.audioBitrateKbps ?? 32,
    );
    this.offerMeta = parseOfferSdp(tunedOfferSdp);
    await pc.setLocalDescription({ type: "offer", sdp: tunedOfferSdp });
    return tunedOfferSdp;
  }

  /**
   * Prioritize Opus voice over mobile video (Voice > Interactive Video > External HD Video).
   */
  private async applySenderPrioritiesAndBitrate(): Promise<void> {
    if (this.audioSender && typeof this.audioSender.getParameters === "function") {
      try {
        const params = this.audioSender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        const enc = params.encodings[0] as RTCRtpEncodingParameters & {
          networkPriority?: RTCPriorityType;
        };
        enc.priority = "high";
        enc.networkPriority = "high";
        await this.audioSender.setParameters(params);
      } catch {
        // Optional browser feature; ignore unsupported browsers
      }
    }

    if (this.videoSender && typeof this.videoSender.getParameters === "function") {
      try {
        const params = this.videoSender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        const enc = params.encodings[0] as RTCRtpEncodingParameters & {
          networkPriority?: RTCPriorityType;
        };
        enc.priority = "low";
        enc.networkPriority = "low";
        if (this.videoBitrateCapKbps) {
          enc.maxBitrate = Math.round(this.videoBitrateCapKbps * 1000);
        }
        await this.videoSender.setParameters(params);
      } catch {
        // Optional browser feature
      }
    }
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
    this.log("info", `WHIP POST -> 201 Created (sessionId=${sessionId ?? "N/A"})`);
    return answerSdp;
  }

  private async applyAnswer(rawAnswerSdp: string, myAttempt: number): Promise<void> {
    if (!this.pc || this.isStale(myAttempt)) {
      return;
    }

    const capKbps = this.videoBitrateCapKbps ?? this.options.maxVideoBitrateKbps;
    const answerSdp = capKbps
      ? applyVideoBitrateToAnswer(rawAnswerSdp, capKbps)
      : rawAnswerSdp;

    await this.pc.setRemoteDescription({ type: "answer", sdp: answerSdp });

    if (this.isStale(myAttempt)) {
      return;
    }

    // Enable Trickle ICE strictly AFTER setRemoteDescription completes (prevents out-of-order PATCH)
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
          this.log("warn", `WHIP PATCH failed (${res.status}): ${classified.message}`);
          if (res.status === 404) {
            this.handleFailure(
              "SIGNALING_FAILURE",
              "WHIP session expired on server (404)",
              true,
              false,
            );
          }
        }
      }
    } catch (err) {
      if (!this.isStale(myAttempt)) {
        this.log("warn", `WHIP PATCH error: ${redactSensitiveText(String(err))}`);
      }
    }
  }

  private handleFailure(
    category: FaultCategory,
    message: string,
    retryable: boolean,
    publisherConflict: boolean,
  ): void {
    if (this.state === "closed") {
      return;
    }

    const cleanMessage = redactSensitiveText(message);
    this.teardownAttempt(true);

    const canRetry = retryable && (this.options.autoReconnect ?? true);
    // When overridePublisher:false causes temporary 10s readTimeout slot lock, retry promptly (~1.5s)
    const overrideDelayMs = publisherConflict ? 1500 : undefined;
    const scheduled = canRetry
      ? this.reconnect.schedule(() => {
          this.reconnectCount += 1;
          void this.connectOnce(true);
        }, overrideDelayMs)
      : null;

    if (scheduled) {
      this.setState("reconnecting");
      this.log(
        "warn",
        `WHIP error [${category}]: ${cleanMessage} — retry ${scheduled.attempt}/${scheduled.maxAttempts} in ${scheduled.delayMs}ms`,
      );
      this.options.onError?.({
        category,
        message: cleanMessage,
        willRetry: true,
      });
    } else {
      this.setState("failed");
      this.log("error", `WHIP stopped [${category}]: ${cleanMessage}`);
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

    // Abort EVERY in-flight fetch (fixes single-slot activeAbort leak)
    for (const controller of this.activeAborts) {
      controller.abort();
    }
    this.activeAborts.clear();

    if (this.pc) {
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

    this.videoSender = null;
    this.audioSender = null;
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
    this.log("info", "WHIP DELETE session sent");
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
          `WHIP ICE/DTLS handshake timed out after ${ms}ms (ice=${this.pc.iceConnectionState}, pc=${this.pc.connectionState})`,
          true,
          false,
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
    this.log("warn", `WHIP ICE disconnected; rebuilding if not recovered within ${ms}ms`);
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
            "WHIP ICE disconnected while backgrounded; preserving PeerConnection until foreground recovery",
          );
          return;
        }
        this.handleFailure(
          "ICE_CONNECTIVITY_FAILURE",
          `WHIP ICE remained disconnected for ${ms}ms`,
          true,
          false,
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
    publisherConflict: boolean;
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
      publisherConflict: false,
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

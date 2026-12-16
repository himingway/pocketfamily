import type {
  AuthCredentials,
  DiagnosticSnapshot,
  FaultCategory,
  SessionHealthSummary,
  SessionLifecycleState,
  StreamRole,
} from "@pocketfamily/shared";
import { ConnectionMonitor } from "./ConnectionMonitor";
import { mediaSurvivedHandover, readHandoverEvidence, type HandoverEvidence } from "./handover-media";
import type { MediaDeviceManager } from "./MediaDeviceManager";
import type { NetworkChangeObserver, NetworkEvent } from "./NetworkChangeObserver";
import { SlidingWindowCircuitBreaker } from "./ReconnectController";
import { WhepReader, type WhepReaderOptions } from "./WhepReader";
import { WhipPublisher, type WhipPublisherOptions } from "./WhipPublisher";

export interface BaseMediaSessionOptions {
  streamKey: StreamRole;
  endpointUrl: string;
  auth?: AuthCredentials;
  autoRecoverOnStall?: boolean;
  autoRecoverOnNetworkChange?: boolean;
  /**
   * Whether MediaSession itself rebuilds on `visibilitychange -> visible`.
   * Set to false when BackgroundAudioManager + AudioRecoveryController coordinates staged recovery.
   */
  autoRecoverOnForeground?: boolean;
  /** Passed through to WhipPublisher / WhepReader (must be false for iOS lock-screen calls). */
  deleteOnPageHide?: boolean;
  /** Passed through to WhipPublisher / WhepReader to avoid background teardown on transient ICE disconnect. */
  deferRebuildWhileHidden?: boolean;
  /**
   * Whether handleLocalTrackEnded may call getUserMedia while document is hidden.
   * Defaults to false so iOS background interruptions defer recovery until foreground.
   */
  reacquireTrackInBackground?: boolean;
  stallThresholdTicks?: number;
  maxAutoRebuildsPerWindow?: number;
  rebuildWindowMs?: number;
  disconnectedGraceMs?: number;
  networkObserver?: NetworkChangeObserver;
  fetchImpl?: typeof fetch;
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  onStateChange?: (state: SessionLifecycleState) => void;
  onDiagnostics?: (snapshot: DiagnosticSnapshot, summary: SessionHealthSummary) => void;
  onError?: (info: { category: FaultCategory; message: string; willRetry: boolean }) => void;
  onCircuitBreakerOpen?: (reason: string) => void;
  onBackgroundTrackInterrupted?: (kind: "audio" | "video") => void;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface PublishMediaSessionOptions extends BaseMediaSessionOptions {
  direction: "publish";
  deviceManager: MediaDeviceManager;
  allowEmptyStream?: () => boolean;
  preferredVideoCodec?: string;
  maxVideoBitrateKbps?: number;
  audioBitrateKbps?: number;
  onStreamReacquired?: (freshStream: MediaStream) => void;
}

export interface SubscribeMediaSessionOptions extends BaseMediaSessionOptions {
  direction: "subscribe";
  includeVideoTransceiver?: boolean;
  includeAudioTransceiver?: boolean;
  preferredVideoCodec?: string;
  /** Optional override for whether active video frames are currently expected (e.g. peer camera may be off). */
  expectVideo?: () => boolean;
  getVideoElement?: () => HTMLVideoElement | null;
  onStreamReady?: (stream: MediaStream) => void;
}

export type MediaSessionOptions =
  | PublishMediaSessionOptions
  | SubscribeMediaSessionOptions;

/**
 * Serialized, self-healing single-stream MediaSession wrapping WhipPublisher or WhepReader,
 * ConnectionMonitor (Watchdog + Objective Health Summary), NetworkChangeObserver (T12 fix),
 * MediaDeviceManager track.onended recovery, and SlidingWindowCircuitBreaker (prevents infinite loops).
 */
export class MediaSession {
  private readonly options: MediaSessionOptions;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;

  private whip: WhipPublisher | null = null;
  private whep: WhepReader | null = null;
  private monitor: ConnectionMonitor;
  private unsubscribeNetwork: (() => void) | null = null;
  private handoverEpoch = 0;
  private handoverProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private handoverDeadline: ReturnType<typeof setTimeout> | null = null;
  private wasOffline = false;

  private state: SessionLifecycleState = "idle";
  private lastConnectDurationMs: number | null = null;
  private operationChain: Promise<void> = Promise.resolve();
  private started = false;
  private disposed = false;

  constructor(options: MediaSessionOptions) {
    this.options = options;
    this.circuitBreaker = new SlidingWindowCircuitBreaker({
      maxTriggers: options.maxAutoRebuildsPerWindow ?? 4,
      windowMs: options.rebuildWindowMs ?? 120_000,
    });

    this.monitor = new ConnectionMonitor(
      {
        streamKey: options.streamKey,
        direction: options.direction,
        expectVideo: () => {
          if (options.direction === "publish") {
            return Boolean(options.deviceManager.currentStream?.getVideoTracks().length);
          }
          if (options.expectVideo) {
            return options.expectVideo();
          }
          return options.includeVideoTransceiver ?? true;
        },
        getPeerConnection: () =>
          this.whip?.peerConnection ?? this.whep?.peerConnection ?? null,
        getLifecycleState: () => this.state,
        getIceServers: () =>
          this.whip?.currentIceServers ?? this.whep?.currentIceServers ?? [],
        getSessionId: () =>
          this.whip?.currentSessionId ?? this.whep?.currentSessionId ?? null,
        getReconnectCount: () =>
          this.whip?.totalReconnects ?? this.whep?.totalReconnects ?? 0,
        getIceEverSucceeded: () =>
          this.whip?.hasIceSucceeded ?? this.whep?.hasIceSucceeded ?? false,
        getConnectDurationMs: () => this.lastConnectDurationMs,
        getVideoElement:
          options.direction === "subscribe" ? options.getVideoElement : undefined,
      },
      (snapshot, summary) => {
        this.options.onDiagnostics?.(snapshot, summary);
      },
      {
        stallThresholdTicks: options.stallThresholdTicks ?? 4,
        onStallDetected: (fault, scope) => {
          this.log("warn", `Watchdog detected ${fault} (${scope})`);
          if (options.streamKey === "peer" && scope === "video") {
            this.log("info", "Keeping call receive connection open while audio RTP advances");
            return;
          }
          if (this.options.autoRecoverOnStall ?? true) {
            void this.requestGuardedRebuild(`watchdog:${fault}`);
          }
        },
      },
    );
  }

  get lifecycleState(): SessionLifecycleState {
    return this.state;
  }

  get snapshot(): DiagnosticSnapshot {
    return this.monitor.snapshot;
  }

  get healthSummary(): SessionHealthSummary {
    return this.monitor.healthSummary;
  }

  get publisher(): WhipPublisher | null {
    return this.whip;
  }

  get reader(): WhepReader | null {
    return this.whep;
  }

  /**
   * Serialized start (prevents double-start races when buttons are tapped rapidly).
   */
  start(): Promise<void> {
    return this.enqueue(async () => {
      if (this.started && !this.disposed) {
        this.log("warn", "Ignoring duplicate start() while session is active");
        return;
      }
      this.disposed = false;
      this.started = true;
      this.wasOffline = false;
      this.lastConnectDurationMs = null;
      this.circuitBreaker.reset();
      this.monitor.resetSessionTracking();

      if (this.options.direction === "publish") {
        await this.ensureLocalTracksAlive();
        const whipOpts: WhipPublisherOptions = {
          endpointUrl: this.options.endpointUrl,
          getStream: () =>
            this.options.direction === "publish"
              ? this.options.deviceManager.currentStream
              : null,
          allowEmptyStream: this.options.allowEmptyStream,
          auth: this.options.auth,
          preferredVideoCodec: this.options.preferredVideoCodec,
          maxVideoBitrateKbps: this.options.maxVideoBitrateKbps,
          audioBitrateKbps: this.options.audioBitrateKbps,
          disconnectedGraceMs: this.options.disconnectedGraceMs,
          deleteOnPageHide: this.options.deleteOnPageHide,
          deferRebuildWhileHidden: this.options.deferRebuildWhileHidden,
          fetchImpl: this.options.fetchImpl,
          createPeerConnection: this.options.createPeerConnection,
          onStateChange: (s) => this.handleTransportState(s),
          onConnected: ({ sessionId, connectDurationMs, isRecovery }) => {
            this.lastConnectDurationMs = connectDurationMs;
            this.monitor.recordConnected(connectDurationMs, isRecovery);
            this.log(
              "info",
              `${isRecovery ? "Recovered" : "Connected"} in ${connectDurationMs}ms (sessionId=${sessionId ?? "N/A"})`,
            );
          },
          onError: (info) => {
            this.monitor.recordExplicitError(info.category, info.message);
            this.options.onError?.(info);
          },
          onLog: (level, msg) => this.log(level, msg),
        };
        this.whip = new WhipPublisher(whipOpts);
        this.monitor.start();
        this.whip.start();
      } else {
        const subOpts = this.options;
        const whepOpts: WhepReaderOptions = {
          endpointUrl: subOpts.endpointUrl,
          auth: subOpts.auth,
          includeVideoTransceiver: subOpts.includeVideoTransceiver,
          includeAudioTransceiver: subOpts.includeAudioTransceiver,
          preferredVideoCodec: subOpts.preferredVideoCodec,
          disconnectedGraceMs: subOpts.disconnectedGraceMs,
          deleteOnPageHide: subOpts.deleteOnPageHide,
          deferRebuildWhileHidden: subOpts.deferRebuildWhileHidden,
          fetchImpl: subOpts.fetchImpl,
          createPeerConnection: subOpts.createPeerConnection,
          onStateChange: (s) => this.handleTransportState(s),
          onStreamReady: (stream) => subOpts.onStreamReady?.(stream),
          onConnected: ({ sessionId, connectDurationMs, isRecovery }) => {
            this.lastConnectDurationMs = connectDurationMs;
            this.monitor.recordConnected(connectDurationMs, isRecovery);
            this.log(
              "info",
              `${isRecovery ? "Recovered" : "Connected"} in ${connectDurationMs}ms (sessionId=${sessionId ?? "N/A"})`,
            );
          },
          onError: (info) => {
            this.monitor.recordExplicitError(info.category, info.message);
            subOpts.onError?.(info);
          },
          onLog: (level, msg) => this.log(level, msg),
        };
        this.whep = new WhepReader(whepOpts);
        this.monitor.start();
        this.whep.start();
      }

      if (this.options.networkObserver) {
        this.unsubscribeNetwork = this.options.networkObserver.subscribe((evt) => {
          this.handleNetworkEvent(evt);
        });
      }
    });
  }

  /**
   * Manual rebuild (bypasses automatic circuit breaker and resets window).
   */
  rebuild(reason = "manual rebuild"): Promise<void> {
    return this.enqueue(async () => {
      if (!this.started || this.disposed) {
        return;
      }
      this.circuitBreaker.reset();
      await this.performRebuild(reason);
    });
  }

  /**
   * Notify session that an OS/hardware interruption ended a local track (e.g. iOS phone call / BT drop).
   */
  handleLocalTrackEnded(kind: "audio" | "video"): Promise<void> {
    return this.enqueue(async () => {
      if (!this.started || this.disposed || this.options.direction !== "publish") {
        return;
      }
      this.monitor.recordTrackEnded();
      const isHidden =
        typeof document !== "undefined" && document.visibilityState === "hidden";
      if (isHidden && !(this.options.reacquireTrackInBackground ?? false)) {
        this.log(
          "warn",
          `Local ${kind} track ended while backgrounded; deferring re-acquisition until foreground`,
        );
        this.options.onBackgroundTrackInterrupted?.(kind);
        return;
      }
      this.log("warn", `Attempting automatic recovery after local ${kind} track ended`);
      try {
        const result = await this.options.deviceManager.reacquireIfEnded();
        if (result.reacquired && result.stream) {
          this.options.onStreamReacquired?.(result.stream);
          await this.performRebuild(`local ${kind} track ended`);
        }
      } catch (err) {
        const msg = `Failed to re-acquire ${kind} track: ${String(err)}`;
        this.log("error", msg);
        this.monitor.recordExplicitError("UNKNOWN", msg);
      }
    });
  }

  /**
   * Cleanly stop transport, send MediaMTX DELETE, stop monitor, unsubscribe network observer.
   */
  stop(): Promise<void> {
    this.cancelHandoverCheck();
    return this.enqueue(async () => {
      this.disposed = true;
      this.started = false;
      this.cancelHandoverCheck();

      if (this.unsubscribeNetwork) {
        this.unsubscribeNetwork();
        this.unsubscribeNetwork = null;
      }

      this.monitor.stop();

      if (this.whip) {
        this.whip.close();
        this.whip = null;
      }
      if (this.whep) {
        this.whep.close();
        this.whep = null;
      }
      this.setState("closed");
    });
  }

  private requestGuardedRebuild(
    reason: string, guard: () => boolean = () => true, transportOnly = false,
  ): Promise<void> {
    return this.enqueue(async () => {
      if (!this.started || this.disposed || !guard()) {
        return;
      }
      if (!this.circuitBreaker.tryAcquire()) {
        const msg = `Auto-recovery circuit breaker opened after repeated rebuilds (${reason}); manual retry required`;
        this.log("error", msg);
        this.setState("degraded");
        this.options.onCircuitBreakerOpen?.(msg);
        return;
      }
      await this.performRebuild(reason, transportOnly);
    });
  }

  private async performRebuild(reason: string, transportOnly = false): Promise<void> {
    this.cancelHandoverCheck();
    if (this.options.direction === "publish") {
      if (!transportOnly) await this.ensureLocalTracksAlive();
      this.whip?.rebuild(reason);
    } else {
      this.whep?.rebuild(reason);
    }
  }

  private async ensureLocalTracksAlive(): Promise<void> {
    if (this.options.direction !== "publish") {
      return;
    }
    if (this.options.deviceManager.hasEndedTrack()) {
      const result = await this.options.deviceManager.reacquireIfEnded();
      if (result.reacquired && result.stream) {
        this.options.onStreamReacquired?.(result.stream);
      }
    }
  }

  private handleNetworkEvent(event: NetworkEvent): void {
    if (!this.started || this.disposed) {
      return;
    }
    if (!(this.options.autoRecoverOnNetworkChange ?? true)) {
      return;
    }

    if (event.kind === "interface_changed") {
      this.checkHandover(event.detail);
      return;
    }

    if (event.kind === "offline") {
      this.wasOffline = true;
      this.cancelHandoverCheck();
      return;
    }

    if (event.kind === "online") {
      if (this.wasOffline) {
        this.wasOffline = false;
        this.checkHandover("network back online");
      } else if (this.state === "failed" || this.state === "degraded") {
        void this.requestGuardedRebuild("network:online");
      }
      return;
    }

    if (event.kind === "foreground") {
      if (!(this.options.autoRecoverOnForeground ?? true)) {
        return;
      }
      const pc = this.whip?.peerConnection ?? this.whep?.peerConnection ?? null;
      const pcUnhealthy =
        !pc ||
        pc.connectionState !== "connected" ||
        pc.iceConnectionState === "disconnected" ||
        pc.iceConnectionState === "failed";
      const localTrackEnded =
        this.options.direction === "publish" &&
        this.options.deviceManager.hasEndedTrack();

      if (
        this.state === "failed" ||
        this.state === "reconnecting" ||
        this.state === "degraded" ||
        pcUnhealthy ||
        localTrackEnded
      ) {
        this.log("warn", "Returned to foreground with unhealthy session; rebuilding");
        void this.requestGuardedRebuild("visibility:foreground");
      }
    }
  }

  private cancelHandoverCheck(): void {
    this.handoverEpoch += 1;
    if (this.handoverProbeTimer !== null) clearTimeout(this.handoverProbeTimer);
    if (this.handoverDeadline !== null) clearTimeout(this.handoverDeadline);
    this.handoverProbeTimer = null;
    this.handoverDeadline = null;
  }

  private checkHandover(detail: string): void {
    const hidden = () => this.options.deferRebuildWhileHidden &&
      typeof document !== "undefined" && document.visibilityState === "hidden";
    const inFlight = () => this.state === "connecting" || this.state === "reconnecting";
    this.cancelHandoverCheck();
    if (hidden() || inFlight()) return;
    if (this.state === "idle" && this.options.direction === "publish" &&
        this.options.allowEmptyStream?.() && !this.options.deviceManager.currentStream?.getTracks().length) return;

    const pc = this.whip?.peerConnection ?? this.whep?.peerConnection ?? null;
    if (!pc) {
      void this.requestGuardedRebuild(`network:${detail}`);
      return;
    }
    const epoch = this.handoverEpoch;
    const current = () => this.started && !this.disposed && epoch === this.handoverEpoch &&
      !this.wasOffline && !hidden() && !inFlight() &&
      pc === (this.whip?.peerConnection ?? this.whep?.peerConnection);
    let before: HandoverEvidence | null = null;
    const read = async () => readHandoverEvidence(await pc.getStats(), this.options.direction);
    void read().then((sample) => { if (current()) before = sample; }).catch(() => {});
    const finish = (survived: boolean) => {
      if (epoch !== this.handoverEpoch) return;
      const stillCurrent = current();
      this.cancelHandoverCheck();
      if (!stillCurrent) return;
      if (survived) {
        this.log("info", "Media still flows after network handover; retaining connection");
      } else {
        this.log("warn", "No media progress after network handover; rebuilding affected connection");
        const settledEpoch = this.handoverEpoch;
        void this.requestGuardedRebuild(`network:${detail}`, () =>
          settledEpoch === this.handoverEpoch && !hidden() && !inFlight() && !this.wasOffline &&
          pc === (this.whip?.peerConnection ?? this.whep?.peerConnection),
          true,
        );
      }
    };
    this.handoverProbeTimer = setTimeout(() => {
      if (!current()) return;
      if (!before) return; // Hard deadline still fires if getStats never returns.
      void read().then((after) => {
        finish(pc.connectionState === "connected" &&
          (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") &&
          before !== null && mediaSurvivedHandover(before, after, this.options.direction));
      }).catch(() => finish(false));
    }, 1_500);
    this.handoverDeadline = setTimeout(() => finish(false), 2_000);
  }

  private handleTransportState(next: SessionLifecycleState): void {
    if (this.disposed && next !== "closed") {
      return;
    }
    this.setState(next);
  }

  private setState(next: SessionLifecycleState): void {
    if (this.state === next) {
      return;
    }
    this.state = next;
    this.options.onStateChange?.(next);
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.operationChain.then(task, task);
    this.operationChain = run.catch(() => {});
    return run;
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    this.options.onLog?.(level, message);
  }
}

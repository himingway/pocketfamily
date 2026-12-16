import type {
  AudioInterruptionRecord,
  AudioMuteStrategy,
  BackgroundCallLifecycleState,
  IosAudioDiagnosticsSnapshot,
  RtcIceConnectionState,
  RtcPeerConnectionState,
} from "@pocketfamily/shared";
import type { AudioSessionManager } from "./ios-audio-session";
import type { AudioTrackManager } from "./audio-track-manager";

export interface RtcBackgroundMonitorSources {
  getLifecycleState: () => BackgroundCallLifecycleState;
  getPublishPeerConnection: () => RTCPeerConnection | null;
  getPeerPeerConnection: () => RTCPeerConnection | null;
  getRemoteAudioTrack: () => MediaStreamTrack | null;
  getAudioSession: () => AudioSessionManager;
  getAudioTrackManager: () => AudioTrackManager;
  getLastInterruption: () => AudioInterruptionRecord | null;
  getReconnectCount: () => number;
  getLastError: () => string | null;
  getVisibilityState?: () => DocumentVisibilityState;
  userAgent?: string;
  isStandalonePwa?: () => boolean;
}

export function parseBrowserAndIosInfo(ua: string): {
  browserType: string;
  iosVersion: string | null;
} {
  let iosVersion: string | null = null;
  const iosMatch = ua.match(/OS (\d+)[._](\d+)(?:[._](\d+))?/i);
  if (iosMatch && /iPhone|iPad|iPod/i.test(ua)) {
    iosVersion = [iosMatch[1], iosMatch[2], iosMatch[3]].filter(Boolean).join(".");
  }

  let browserType = "Unknown";
  if (/CriOS\//i.test(ua)) {
    browserType = "iOS Chrome (WebKit)";
  } else if (/Edg\//i.test(ua)) {
    browserType = "Edge";
  } else if (/Chrome\//i.test(ua)) {
    browserType = /Android/i.test(ua) ? "Android Chrome" : "Chrome";
  } else if (/Safari\//i.test(ua) && /iPhone|iPad|iPod/i.test(ua)) {
    browserType = "iOS Safari";
  } else if (/Safari\//i.test(ua)) {
    browserType = "Safari";
  } else if (/Firefox\//i.test(ua)) {
    browserType = "Firefox";
  }

  return { browserType, iosVersion };
}

/**
 * Section 7 & Section 12 iOS Audio & Background RTC Diagnostics Monitor.
 *
 * Honesty guarantee:
 * - Never estimates or interpolates stats while backgrounded/locked.
 * - Explicitly reports "Unavailable while backgrounded" when document is hidden or state is BACKGROUND_ACTIVE.
 * - Does not rely on JS timers continuing to run while iOS is locked.
 */
export class RTCBackgroundMonitor {
  private readonly sources: RtcBackgroundMonitorSources;
  private readonly onSnapshot?: (snap: IosAudioDiagnosticsSnapshot) => void;

  private timer: ReturnType<typeof setInterval> | null = null;
  private micPermission: "granted" | "denied" | "prompt" | "unknown" = "unknown";
  private lastSnapshot: IosAudioDiagnosticsSnapshot;

  constructor(
    sources: RtcBackgroundMonitorSources,
    onSnapshot?: (snap: IosAudioDiagnosticsSnapshot) => void,
  ) {
    this.sources = sources;
    this.onSnapshot = onSnapshot;
    this.lastSnapshot = this.buildBaselineSnapshot(false);
  }

  get snapshot(): IosAudioDiagnosticsSnapshot {
    return this.lastSnapshot;
  }

  start(intervalMs = 2000): void {
    this.stop();
    void this.refreshPermissionState();
    void this.sampleOnce();
    this.timer = setInterval(() => {
      void this.sampleOnce();
    }, intervalMs);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async refreshPermissionState(): Promise<void> {
    if (typeof navigator === "undefined" || !navigator.permissions?.query) {
      return;
    }
    try {
      const status = await navigator.permissions.query({
        name: "microphone" as PermissionName,
      });
      if (
        status.state === "granted" ||
        status.state === "denied" ||
        status.state === "prompt"
      ) {
        this.micPermission = status.state;
      }
    } catch {
      // Safari/older WebKit may not support microphone in Permissions API
    }
  }

  async sampleOnce(): Promise<IosAudioDiagnosticsSnapshot> {
    const lifecycle = this.sources.getLifecycleState();
    const vis =
      this.sources.getVisibilityState?.() ??
      (typeof document !== "undefined" ? document.visibilityState : "visible");
    const isBackgrounded = vis !== "visible" || lifecycle === "BACKGROUND_ACTIVE";

    if (isBackgrounded) {
      const snap = this.buildBaselineSnapshot(true);
      this.lastSnapshot = snap;
      this.onSnapshot?.(snap);
      return snap;
    }

    const snap = this.buildBaselineSnapshot(false);

    const pubPc = this.sources.getPublishPeerConnection();
    const peerPc = this.sources.getPeerPeerConnection();

    let outboundPacketsSent: number | null = null;
    let outboundBytesSent: number | null = null;
    let outboundTotalSamplesSent: number | null = null;
    let outboundAudioLevel: number | null = null;
    let inboundPacketsReceived: number | null = null;
    let inboundBytesReceived: number | null = null;
    let inboundJitterMs: number | null = null;
    let inboundPacketsLost: number | null = null;
    let inboundConcealedSamples: number | null = null;
    let inboundTotalAudioEnergy: number | null = null;
    let candidatePairState: string | null = null;
    let currentRoundTripTimeMs: number | null = null;
    let availableOutgoingBitrateKbps: number | null = null;
    let responsesReceived: number | null = null;

    if (pubPc) {
      try {
        const report = await pubPc.getStats();
        report.forEach((raw) => {
          const stat = raw as Record<string, unknown>;
          const type = String(stat.type ?? "");
          const kind = String(stat.kind ?? stat.mediaType ?? "");
          if (type === "outbound-rtp" && kind === "audio") {
            if (typeof stat.packetsSent === "number") outboundPacketsSent = stat.packetsSent;
            if (typeof stat.bytesSent === "number") outboundBytesSent = stat.bytesSent;
          } else if (type === "media-source" && kind === "audio") {
            if (typeof stat.audioLevel === "number") {
              outboundAudioLevel = Math.round(stat.audioLevel * 1000) / 1000;
            }
            if (typeof stat.totalSamplesDuration === "number") {
              outboundTotalSamplesSent = Math.round(stat.totalSamplesDuration * 48000);
            }
            if (typeof stat.totalSamplesSent === "number") {
              outboundTotalSamplesSent = stat.totalSamplesSent;
            }
          } else if (type === "candidate-pair" && stat.nominated === true) {
            if (typeof stat.state === "string") candidatePairState = stat.state;
            if (typeof stat.currentRoundTripTime === "number") {
              currentRoundTripTimeMs = Math.round(stat.currentRoundTripTime * 1000 * 10) / 10;
            }
            if (typeof stat.availableOutgoingBitrate === "number") {
              availableOutgoingBitrateKbps =
                Math.round((stat.availableOutgoingBitrate / 1000) * 10) / 10;
            }
            if (typeof stat.responsesReceived === "number") {
              responsesReceived = stat.responsesReceived;
            }
          }
        });
      } catch {
        // PeerConnection may have closed mid-sample
      }
    }

    if (peerPc) {
      try {
        const report = await peerPc.getStats();
        report.forEach((raw) => {
          const stat = raw as Record<string, unknown>;
          const type = String(stat.type ?? "");
          const kind = String(stat.kind ?? stat.mediaType ?? "");
          if (type === "inbound-rtp" && kind === "audio") {
            if (typeof stat.packetsReceived === "number") {
              inboundPacketsReceived = stat.packetsReceived;
            }
            if (typeof stat.bytesReceived === "number") {
              inboundBytesReceived = stat.bytesReceived;
            }
            if (typeof stat.jitter === "number") {
              inboundJitterMs = Math.round(stat.jitter * 1000 * 10) / 10;
            }
            if (typeof stat.packetsLost === "number") {
              inboundPacketsLost = stat.packetsLost;
            }
            if (typeof stat.concealedSamples === "number") {
              inboundConcealedSamples = stat.concealedSamples;
            }
            if (typeof stat.totalAudioEnergy === "number") {
              inboundTotalAudioEnergy = Math.round(stat.totalAudioEnergy * 10000) / 10000;
            }
          } else if (!candidatePairState && type === "candidate-pair" && stat.nominated === true) {
            if (typeof stat.state === "string") candidatePairState = stat.state;
            if (typeof stat.currentRoundTripTime === "number") {
              currentRoundTripTimeMs = Math.round(stat.currentRoundTripTime * 1000 * 10) / 10;
            }
            if (typeof stat.responsesReceived === "number") {
              responsesReceived = stat.responsesReceived;
            }
          }
        });
      } catch {
        // Ignore mid-teardown stats error
      }
    }

    snap.rtpStats = {
      outboundPacketsSent,
      outboundBytesSent,
      outboundTotalSamplesSent,
      outboundAudioLevel,
      inboundPacketsReceived,
      inboundBytesReceived,
      inboundJitterMs,
      inboundPacketsLost,
      inboundConcealedSamples,
      inboundTotalAudioEnergy,
      candidatePairState,
      currentRoundTripTimeMs,
      availableOutgoingBitrateKbps,
      responsesReceived,
    };

    this.lastSnapshot = snap;
    this.onSnapshot?.(snap);
    return snap;
  }

  private buildBaselineSnapshot(backgrounded: boolean): IosAudioDiagnosticsSnapshot {
    const ua =
      this.sources.userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
    const { browserType, iosVersion } = parseBrowserAndIosInfo(ua);

    let pwaMode: "standalone-pwa" | "browser-tab" | "unknown" = "unknown";
    if (this.sources.isStandalonePwa) {
      pwaMode = this.sources.isStandalonePwa() ? "standalone-pwa" : "browser-tab";
    } else if (typeof window !== "undefined") {
      const standalone =
        window.matchMedia?.("(display-mode: standalone)").matches ||
        Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
      pwaMode = standalone ? "standalone-pwa" : "browser-tab";
    }

    const sessionSnap = this.sources.getAudioSession().snapshot;
    const trackMgr = this.sources.getAudioTrackManager();
    const trackSnap = trackMgr.snapshot;
    const remoteAudio = this.sources.getRemoteAudioTrack();
    const pubPc = this.sources.getPublishPeerConnection();
    const peerPc = this.sources.getPeerPeerConnection();

    const inferredPermission: "granted" | "denied" | "prompt" | "unknown" =
      this.micPermission !== "unknown"
        ? this.micPermission
        : trackSnap.hasTrack
          ? "granted"
          : "unknown";

    let playbackStatus: IosAudioDiagnosticsSnapshot["audioPlaybackStatus"] = "idle";
    if (backgrounded) {
      playbackStatus = "Unavailable while backgrounded";
    } else if (sessionSnap.autoplayBlocked) {
      playbackStatus = "blocked";
    } else if (sessionSnap.audioElementState) {
      playbackStatus = sessionSnap.audioElementState.paused ? "paused" : "playing";
    }

    const muteStrategy: AudioMuteStrategy = trackSnap.muteStrategy;

    return {
      timestamp: Date.now(),
      backgroundedUnavailable: backgrounded,
      lifecycleState: this.sources.getLifecycleState(),
      browserType,
      iosVersion,
      pwaMode,
      audioSessionSupported: sessionSnap.supported,
      audioSessionType: sessionSnap.type,
      microphonePermission: inferredPermission,
      muteStrategy,
      localAudioTrackState: trackSnap.hasTrack
        ? {
            readyState: trackSnap.readyState ?? "unknown",
            muted: trackSnap.muted,
            enabled: trackSnap.enabled,
            userMuted: trackSnap.userMuted,
            systemMuted: trackSnap.systemMuted,
            label: null, // Exported diagnostics must not identify the device.
          }
        : null,
      remoteAudioTrackState: remoteAudio
        ? {
            readyState: remoteAudio.readyState,
            muted: Boolean(remoteAudio.muted),
            enabled: Boolean(remoteAudio.enabled),
            label: null,
          }
        : null,
      audioElementState: sessionSnap.audioElementState,
      audioPlaybackStatus: playbackStatus,
      peerConnectionState: {
        publish: (pubPc?.connectionState as RtcPeerConnectionState | undefined) ?? null,
        peer: (peerPc?.connectionState as RtcPeerConnectionState | undefined) ?? null,
      },
      iceState: {
        publish: (pubPc?.iceConnectionState as RtcIceConnectionState | undefined) ?? null,
        peer: (peerPc?.iceConnectionState as RtcIceConnectionState | undefined) ?? null,
      },
      rtpStats: backgrounded
        ? "Unavailable while backgrounded"
        : {
            outboundPacketsSent: null,
            outboundBytesSent: null,
            outboundTotalSamplesSent: null,
            outboundAudioLevel: null,
            inboundPacketsReceived: null,
            inboundBytesReceived: null,
            inboundJitterMs: null,
            inboundPacketsLost: null,
            inboundConcealedSamples: null,
            inboundTotalAudioEnergy: null,
            candidatePairState: null,
            currentRoundTripTimeMs: null,
            availableOutgoingBitrateKbps: null,
            responsesReceived: null,
          },
      lastInterruption: this.sources.getLastInterruption(),
      reconnectCount: this.sources.getReconnectCount(),
      lastError: this.sources.getLastError() ?? sessionSnap.lastError,
    };
  }
}

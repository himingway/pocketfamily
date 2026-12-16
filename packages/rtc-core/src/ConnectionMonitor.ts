import { VoiceQualitySampler } from "./voice-quality";
import {
  PERF_TARGETS,
  type DiagnosticSnapshot,
  type FaultCategory,
  type QualityGrade,
  type SessionHealthSummary,
  type SessionLifecycleState,
  type StreamRole,
} from "@pocketfamily/shared";

export interface WatchdogInput {
  direction: "publish" | "subscribe";
  lifecycleState: SessionLifecycleState;
  peerConnectionState: RTCPeerConnectionState | null;
  iceConnectionState: RTCIceConnectionState | null;
  iceEverSucceeded: boolean;
  explicitFault: FaultCategory;
  pageVisibility: DocumentVisibilityState | null;
  expectVideo: boolean;
  consecutiveTransportStallTicks: number;
  consecutiveDecoderStallTicks: number;
  consecutiveRenderStallTicks: number;
  consecutiveFreezeTicks: number;
  stallThresholdTicks: number;
}

/**
 * Pure watchdog classifier covering all 8 required fault categories plus UNKNOWN.
 * Covers BOTH subscribe (WHEP) AND publish (WHIP outbound transport stall) and freeze degradation.
 */
export function evaluateWatchdogFault(input: WatchdogInput): FaultCategory {
  if (input.explicitFault !== "NONE") {
    return input.explicitFault;
  }

  if (input.lifecycleState === "idle" || input.lifecycleState === "closed") {
    return "NONE";
  }

  if (input.iceConnectionState === "failed") {
    return "ICE_CONNECTIVITY_FAILURE";
  }

  if (input.peerConnectionState === "failed") {
    return input.iceEverSucceeded ? "DTLS_FAILURE" : "ICE_CONNECTIVITY_FAILURE";
  }

  if (input.peerConnectionState !== "connected") {
    return "NONE";
  }

  if (input.pageVisibility && input.pageVisibility !== "visible") {
    return "UNKNOWN";
  }

  // Both publish (WHIP bytesSent=0) and subscribe (WHEP bytesReceived=0) detect transport stall
  if (input.consecutiveTransportStallTicks >= input.stallThresholdTicks) {
    return "MEDIA_TRANSPORT_STALL";
  }

  if (input.direction === "subscribe") {
    if (
      input.expectVideo &&
      input.consecutiveDecoderStallTicks >= input.stallThresholdTicks
    ) {
      return "DECODER_STALL";
    }
    if (
      input.expectVideo &&
      input.consecutiveRenderStallTicks >= input.stallThresholdTicks
    ) {
      return "RENDERING_STALL";
    }
    if (
      input.expectVideo &&
      input.consecutiveFreezeTicks >= input.stallThresholdTicks
    ) {
      return "MEDIA_TRANSPORT_STALL";
    }
  }

  return "NONE";
}

export function gradeSessionHealth(summary: Omit<SessionHealthSummary, "grade" | "warnings">): {
  grade: QualityGrade;
  warnings: string[];
} {
  if (summary.startedAt === null || summary.durationSec === 0) {
    return { grade: "unknown", warnings: [] };
  }

  const warnings: string[] = [];
  let bad = false;
  let warn = false;

  if (summary.firstConnectMs !== null && summary.firstConnectMs > PERF_TARGETS.maxConnectDurationMs) {
    warn = true;
    warnings.push(`首次建连 ${summary.firstConnectMs}ms (> ${PERF_TARGETS.maxConnectDurationMs}ms)`);
  }
  if (summary.lastRecoveryMs !== null && summary.lastRecoveryMs > PERF_TARGETS.maxRecoveryDurationMs) {
    warn = true;
    warnings.push(`切网恢复 ${summary.lastRecoveryMs}ms (> ${PERF_TARGETS.maxRecoveryDurationMs}ms)`);
  }
  if (summary.maxPacketLossPct !== null) {
    if (summary.maxPacketLossPct >= PERF_TARGETS.badPacketLossPct) {
      bad = true;
      warnings.push(`峰值丢包 ${summary.maxPacketLossPct}% (>= ${PERF_TARGETS.badPacketLossPct}%)`);
    } else if (summary.maxPacketLossPct >= PERF_TARGETS.warnPacketLossPct) {
      warn = true;
      warnings.push(`峰值丢包 ${summary.maxPacketLossPct}% (>= ${PERF_TARGETS.warnPacketLossPct}%)`);
    }
  }
  if (summary.maxRttMs !== null) {
    if (summary.maxRttMs >= PERF_TARGETS.badRttMs) {
      bad = true;
      warnings.push(`峰值 RTT ${summary.maxRttMs}ms (>= ${PERF_TARGETS.badRttMs}ms)`);
    } else if (summary.maxRttMs >= PERF_TARGETS.warnRttMs) {
      warn = true;
      warnings.push(`峰值 RTT ${summary.maxRttMs}ms (>= ${PERF_TARGETS.warnRttMs}ms)`);
    }
  }
  if (summary.maxJitterMs !== null && summary.maxJitterMs > PERF_TARGETS.warnJitterMs) {
    warn = true;
    warnings.push(`峰值抖动 ${summary.maxJitterMs}ms (> ${PERF_TARGETS.warnJitterMs}ms)`);
  }
  if (summary.minFps !== null && summary.minFps < PERF_TARGETS.minAcceptableVideoFps) {
    if (summary.minFps < 5) {
      bad = true;
    } else {
      warn = true;
    }
    warnings.push(`最低帧率 ${summary.minFps} FPS (< ${PERF_TARGETS.minAcceptableVideoFps})`);
  }
  if (summary.totalFreezeDelta > 0) {
    if (summary.totalFreezeDelta >= 3) {
      bad = true;
    } else {
      warn = true;
    }
    warnings.push(`累计冻帧 ${summary.totalFreezeDelta} 次`);
  }
  if (summary.totalStallEvents > 0) {
    warn = true;
    warnings.push(`Watchdog 卡顿告警 ${summary.totalStallEvents} 次`);
  }
  if (summary.trackEndedCount > 0) {
    warn = true;
    warnings.push(`本地音视频轨意外中断 ${summary.trackEndedCount} 次`);
  }

  return {
    grade: bad ? "bad" : warn ? "warn" : "good",
    warnings,
  };
}

interface PreviousSample {
  ts: number;
  totalBytes: number;
  audioBytes: number;
  videoBytes: number;
  packetsReceived: number;
  packetsLost: number;
  framesReceived: number | null;
  framesDecoded: number | null;
  renderedFrames: number | null;
  freezeCount: number | null;
}

export interface MonitorSource {
  streamKey: StreamRole;
  direction: "publish" | "subscribe";
  expectVideo: () => boolean;
  getPeerConnection: () => RTCPeerConnection | null;
  getLifecycleState: () => SessionLifecycleState;
  getIceServers: () => RTCIceServer[];
  getSessionId: () => string | null;
  getReconnectCount: () => number;
  getIceEverSucceeded: () => boolean;
  getConnectDurationMs: () => number | null;
  getVideoElement?: () => HTMLVideoElement | null;
}

export class ConnectionMonitor {
  private readonly source: MonitorSource;
  private readonly onSnapshot: (snapshot: DiagnosticSnapshot, summary: SessionHealthSummary) => void;
  private readonly onStallDetected?: (fault: FaultCategory, scope: "video" | "transport") => void;
  private readonly stallThresholdTicks: number;

  private timer: ReturnType<typeof setInterval> | null = null;
  private prev: PreviousSample | null = null;
  private explicitFault: FaultCategory = "NONE";
  private lastError: string | null = null;

  private transportStallTicks = 0;
  private decoderStallTicks = 0;
  private renderStallTicks = 0;
  private freezeTicks = 0;

  private renderedFrameCount = 0;
  private lastRenderedFrameTs: number | null = null;
  private rvfcHandle: number | null = null;
  private rvfcVideoEl: HTMLVideoElement | null = null;

  // Cumulative objective health counters
  private sessionStartedAt: number | null = null;
  private firstConnectMs: number | null = null;
  private lastRecoveryMs: number | null = null;
  private minFps: number | null = null;
  private fpsSum = 0;
  private fpsSamples = 0;
  private maxRttMs: number | null = null;
  private maxJitterMs: number | null = null;
  private maxPacketLossPct: number | null = null;
  private totalFreezeDelta = 0;
  private totalStallEvents = 0;
  private trackEndedCount = 0;

  private readonly voiceQuality = new VoiceQualitySampler();
  private voiceQualityPc: RTCPeerConnection | null = null;
  private sampleEpoch = 0;
  private sampleSequence = 0;
  private lastAcceptedSample = 0;
  private lastSnapshot: DiagnosticSnapshot;
  private lastSummary: SessionHealthSummary;

  constructor(
    source: MonitorSource,
    onSnapshot: (snapshot: DiagnosticSnapshot, summary: SessionHealthSummary) => void,
    options?: {
      stallThresholdTicks?: number;
      onStallDetected?: (fault: FaultCategory, scope: "video" | "transport") => void;
    },
  ) {
    this.source = source;
    this.onSnapshot = onSnapshot;
    this.stallThresholdTicks = options?.stallThresholdTicks ?? 4;
    this.onStallDetected = options?.onStallDetected;
    this.lastSnapshot = this.createEmptySnapshot();
    this.lastSummary = this.buildHealthSummary();
  }

  get snapshot(): DiagnosticSnapshot {
    return this.lastSnapshot;
  }

  get healthSummary(): SessionHealthSummary {
    return this.lastSummary;
  }

  start(): void {
    this.stop();
    if (this.sessionStartedAt === null) {
      this.sessionStartedAt = Date.now();
    }
    this.attachVideoFrameObserver();
    this.timer = setInterval(() => {
      void this.sample();
    }, 1000);
    void this.sample();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.detachVideoFrameObserver();
    this.prev = null;
    this.voiceQuality.reset();
    this.voiceQualityPc = null;
    this.sampleEpoch += 1;
    this.resetStallCounters();
  }

  recordConnected(connectDurationMs: number, isRecovery: boolean): void {
    if (!isRecovery && this.firstConnectMs === null) {
      this.firstConnectMs = connectDurationMs;
    } else if (isRecovery) {
      this.lastRecoveryMs = connectDurationMs;
    }
    this.clearExplicitError();
    this.lastSummary = this.buildHealthSummary();
  }

  recordTrackEnded(): void {
    this.trackEndedCount += 1;
    this.lastSummary = this.buildHealthSummary();
  }

  recordExplicitError(category: FaultCategory, message: string): void {
    this.explicitFault = category;
    this.lastError = message;
    void this.sample();
  }

  clearExplicitError(): void {
    this.explicitFault = "NONE";
    this.resetStallCounters();
    this.prev = null;
    this.voiceQuality.reset();
    this.voiceQualityPc = null;
    this.sampleEpoch += 1;
  }

  resetSessionTracking(): void {
    this.explicitFault = "NONE";
    this.lastError = null;
    this.resetStallCounters();
    this.prev = null;
    this.voiceQuality.reset();
    this.voiceQualityPc = null;
    this.sampleEpoch += 1;
    this.renderedFrameCount = 0;
    this.lastRenderedFrameTs = null;
    this.sessionStartedAt = Date.now();
    this.firstConnectMs = null;
    this.lastRecoveryMs = null;
    this.minFps = null;
    this.fpsSum = 0;
    this.fpsSamples = 0;
    this.maxRttMs = null;
    this.maxJitterMs = null;
    this.maxPacketLossPct = null;
    this.totalFreezeDelta = 0;
    this.totalStallEvents = 0;
    this.trackEndedCount = 0;
    this.lastSnapshot = this.createEmptySnapshot();
    this.lastSummary = this.buildHealthSummary();
  }

  /** Exposed for deterministic unit/simulation testing of a single 1s poll tick. */
  async sampleOnce(): Promise<DiagnosticSnapshot> {
    await this.sample();
    return this.lastSnapshot;
  }

  private resetStallCounters(): void {
    this.transportStallTicks = 0;
    this.decoderStallTicks = 0;
    this.renderStallTicks = 0;
    this.freezeTicks = 0;
  }

  private attachVideoFrameObserver(): void {
    const videoEl = this.source.getVideoElement?.() ?? null;
    if (!videoEl || typeof videoEl.requestVideoFrameCallback !== "function") {
      return;
    }
    this.rvfcVideoEl = videoEl;
    const onFrame: VideoFrameRequestCallback = () => {
      this.renderedFrameCount += 1;
      this.lastRenderedFrameTs = Date.now();
      if (this.rvfcVideoEl === videoEl) {
        this.rvfcHandle = videoEl.requestVideoFrameCallback(onFrame);
      }
    };
    this.rvfcHandle = videoEl.requestVideoFrameCallback(onFrame);
  }

  private detachVideoFrameObserver(): void {
    if (
      this.rvfcVideoEl &&
      this.rvfcHandle !== null &&
      typeof this.rvfcVideoEl.cancelVideoFrameCallback === "function"
    ) {
      try {
        this.rvfcVideoEl.cancelVideoFrameCallback(this.rvfcHandle);
      } catch {
        // Ignore
      }
    }
    this.rvfcHandle = null;
    this.rvfcVideoEl = null;
  }

  private createEmptySnapshot(): DiagnosticSnapshot {
    const iceServers = this.source.getIceServers();
    const iceServerText =
      iceServers.length > 0
        ? iceServers
            .flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]))
            .join(", ")
        : null;

    return {
      streamKey: this.source.streamKey,
      direction: this.source.direction,
      timestamp: Date.now(),
      lifecycleState: this.source.getLifecycleState(),
      peerConnectionState: null,
      iceGatheringState: null,
      iceConnectionState: null,
      signalingState: null,
      selectedCandidatePair: null,
      localCandidateType: null,
      remoteCandidateType: null,
      transportProtocol: null,
      iceServer: iceServerText,
      negotiatedVideoCodec: null,
      negotiatedAudioCodec: null,
      rttMs: null,
      jitterMs: null,
      packetLossPct: null,
      bitrateKbps: null,
      audioBitrateKbps: null,
      videoBitrateKbps: null,
      framesReceived: null,
      framesDecoded: null,
      framesPerSecond: null,
      freezeCount: null,
      lastFrameTimestamp: this.lastRenderedFrameTs,
      reconnectCount: this.source.getReconnectCount(),
      faultCategory: this.explicitFault,
      watchdogStallScope: null,
      lastError: this.lastError,
      pageVisibility: typeof document !== "undefined" ? document.visibilityState : null,
      sessionId: this.source.getSessionId(),
      connectDurationMs: this.source.getConnectDurationMs(),
    };
  }

  private buildHealthSummary(): SessionHealthSummary {
    const durationSec =
      this.sessionStartedAt !== null
        ? Math.max(0, Math.floor((Date.now() - this.sessionStartedAt) / 1000))
        : 0;

    const base = {
      streamKey: this.source.streamKey,
      startedAt: this.sessionStartedAt,
      durationSec,
      firstConnectMs: this.firstConnectMs,
      lastRecoveryMs: this.lastRecoveryMs,
      minFps: this.minFps,
      avgFps:
        this.fpsSamples > 0
          ? Math.round((this.fpsSum / this.fpsSamples) * 10) / 10
          : null,
      maxRttMs: this.maxRttMs,
      maxJitterMs: this.maxJitterMs,
      maxPacketLossPct: this.maxPacketLossPct,
      totalFreezeDelta: this.totalFreezeDelta,
      totalStallEvents: this.totalStallEvents,
      totalReconnects: this.source.getReconnectCount(),
      trackEndedCount: this.trackEndedCount,
    };

    const { grade, warnings } = gradeSessionHealth(base);
    return { ...base, grade, warnings };
  }

  private async sample(): Promise<void> {
    const snapshot = this.createEmptySnapshot();
    const pc = this.source.getPeerConnection();
    const epoch = this.sampleEpoch;
    const sequence = ++this.sampleSequence;
    const acceptSample = () => {
      if (epoch !== this.sampleEpoch || sequence < this.lastAcceptedSample ||
          pc !== this.source.getPeerConnection()) return false;
      this.lastAcceptedSample = sequence;
      return true;
    };

    if (!pc) {
      if (!acceptSample()) return;
      snapshot.faultCategory = evaluateWatchdogFault({
        direction: this.source.direction,
        lifecycleState: snapshot.lifecycleState,
        peerConnectionState: null,
        iceConnectionState: null,
        iceEverSucceeded: this.source.getIceEverSucceeded(),
        explicitFault: this.explicitFault,
        pageVisibility: snapshot.pageVisibility,
        expectVideo: this.source.expectVideo(),
        consecutiveTransportStallTicks: 0,
        consecutiveDecoderStallTicks: 0,
        consecutiveRenderStallTicks: 0,
        consecutiveFreezeTicks: 0,
        stallThresholdTicks: this.stallThresholdTicks,
      });
      this.lastSnapshot = snapshot;
      this.lastSummary = this.buildHealthSummary();
      this.onSnapshot(snapshot, this.lastSummary);
      return;
    }

    snapshot.peerConnectionState = pc.connectionState ?? null;
    snapshot.iceGatheringState = pc.iceGatheringState ?? null;
    snapshot.iceConnectionState = pc.iceConnectionState ?? null;
    snapshot.signalingState = pc.signalingState ?? null;

    let report: RTCStatsReport;
    try {
      report = await pc.getStats();
    } catch {
      if (!acceptSample()) return;
      this.lastSnapshot = snapshot;
      this.lastSummary = this.buildHealthSummary();
      this.onSnapshot(snapshot, this.lastSummary);
      return;
    }

    if (!acceptSample()) return;

    const codecs = new Map<string, { mimeType?: string; sdpFmtpLine?: string }>();
    const localCandidates = new Map<string, Record<string, unknown>>();
    const remoteCandidates = new Map<string, Record<string, unknown>>();
    const candidatePairs = new Map<string, Record<string, unknown>>();
    let selectedPairId: string | null = null;

    let audioBytes = 0;
    let videoBytes = 0;
    let hasBytesMetric = false;
    let packetsReceived = 0;
    let packetsLost = 0;
    let hasPacketMetric = false;
    let rttMs: number | null = null;
    let jitterMs: number | null = null;
    let videoCodecId: string | null = null;
    let audioCodecId: string | null = null;
    let framesReceived: number | null = null;
    let framesDecoded: number | null = null;
    let framesPerSecond: number | null = null;
    let freezeCount: number | null = null;

    if (this.voiceQualityPc !== pc) {
      this.voiceQuality.reset();
      this.voiceQualityPc = pc;
    }
    Object.assign(snapshot, this.voiceQuality.sample(report, this.source.direction));

    report.forEach((rawStat) => {
      const stat = rawStat as Record<string, unknown>;
      const type = String(stat.type ?? "");

      if (type === "codec") {
        codecs.set(String(stat.id), {
          mimeType: typeof stat.mimeType === "string" ? stat.mimeType : undefined,
          sdpFmtpLine:
            typeof stat.sdpFmtpLine === "string" ? stat.sdpFmtpLine : undefined,
        });
      } else if (type === "local-candidate") {
        localCandidates.set(String(stat.id), stat);
      } else if (type === "remote-candidate") {
        remoteCandidates.set(String(stat.id), stat);
      } else if (type === "candidate-pair") {
        candidatePairs.set(String(stat.id), stat);
      } else if (type === "transport") {
        if (typeof stat.selectedCandidatePairId === "string") {
          selectedPairId = stat.selectedCandidatePairId;
        }
      } else if (this.source.direction === "subscribe" && type === "inbound-rtp") {
        const kind = String(stat.kind ?? stat.mediaType ?? "");
        const bytes = typeof stat.bytesReceived === "number" ? stat.bytesReceived : null;
        if (bytes !== null) {
          hasBytesMetric = true;
          if (kind === "video") videoBytes += bytes;
          if (kind === "audio") audioBytes += bytes;
        }
        if (typeof stat.packetsReceived === "number") {
          hasPacketMetric = true;
          packetsReceived += stat.packetsReceived;
        }
        if (typeof stat.packetsLost === "number") {
          hasPacketMetric = true;
          packetsLost += stat.packetsLost;
        }
        if (typeof stat.jitter === "number") {
          jitterMs = Math.round(stat.jitter * 1000 * 10) / 10;
        }
        if (typeof stat.codecId === "string") {
          if (kind === "video") videoCodecId = stat.codecId;
          if (kind === "audio") audioCodecId = stat.codecId;
        }
        if (kind === "video") {
          if (typeof stat.framesReceived === "number") framesReceived = stat.framesReceived;
          if (typeof stat.framesDecoded === "number") framesDecoded = stat.framesDecoded;
          if (typeof stat.framesPerSecond === "number") {
            framesPerSecond = Math.round(stat.framesPerSecond * 10) / 10;
          }
          if (typeof stat.freezeCount === "number") freezeCount = stat.freezeCount;
        }
      } else if (this.source.direction === "publish" && type === "outbound-rtp") {
        const kind = String(stat.kind ?? stat.mediaType ?? "");
        const bytes = typeof stat.bytesSent === "number" ? stat.bytesSent : null;
        if (bytes !== null) {
          hasBytesMetric = true;
          if (kind === "video") videoBytes += bytes;
          if (kind === "audio") audioBytes += bytes;
        }
        if (typeof stat.codecId === "string") {
          if (kind === "video") videoCodecId = stat.codecId;
          if (kind === "audio") audioCodecId = stat.codecId;
        }
        if (kind === "video") {
          if (typeof stat.framesEncoded === "number") framesReceived = stat.framesEncoded;
          if (typeof stat.framesPerSecond === "number") {
            framesPerSecond = Math.round(stat.framesPerSecond * 10) / 10;
          }
        }
      } else if (this.source.direction === "publish" && type === "remote-inbound-rtp") {
        if (typeof stat.roundTripTime === "number") {
          rttMs = Math.round(stat.roundTripTime * 1000 * 10) / 10;
        }
        if (typeof stat.jitter === "number") {
          jitterMs = Math.round(stat.jitter * 1000 * 10) / 10;
        }
        if (typeof stat.fractionLost === "number") {
          snapshot.packetLossPct = Math.round(stat.fractionLost * 1000) / 10;
        }
      }
    });

    let activePair = selectedPairId ? candidatePairs.get(selectedPairId) : undefined;
    if (!activePair) {
      for (const pair of candidatePairs.values()) {
        if (pair.nominated === true && pair.state === "succeeded") {
          activePair = pair;
          break;
        }
      }
    }

    if (activePair) {
      if (typeof activePair.currentRoundTripTime === "number") {
        rttMs = Math.round(activePair.currentRoundTripTime * 1000 * 10) / 10;
      }
      const local =
        typeof activePair.localCandidateId === "string"
          ? localCandidates.get(activePair.localCandidateId)
          : undefined;
      const remote =
        typeof activePair.remoteCandidateId === "string"
          ? remoteCandidates.get(activePair.remoteCandidateId)
          : undefined;

      const lType = typeof local?.candidateType === "string" ? local.candidateType : null;
      const rType = typeof remote?.candidateType === "string" ? remote.candidateType : null;
      const proto =
        typeof local?.protocol === "string"
          ? local.protocol.toUpperCase()
          : typeof remote?.protocol === "string"
            ? remote.protocol.toUpperCase()
            : null;

      snapshot.localCandidateType = lType;
      snapshot.remoteCandidateType = rType;
      snapshot.transportProtocol = proto;

      const lAddr =
        typeof local?.address === "string"
          ? `${local.address}:${String(local.port ?? "?")}`
          : typeof local?.ip === "string"
            ? `${local.ip}:${String(local.port ?? "?")}`
            : "?";
      const rAddr =
        typeof remote?.address === "string"
          ? `${remote.address}:${String(remote.port ?? "?")}`
          : typeof remote?.ip === "string"
            ? `${remote.ip}:${String(remote.port ?? "?")}`
            : "?";
      snapshot.selectedCandidatePair = `${lType ?? "?"}(${lAddr}) <-> ${rType ?? "?"}(${rAddr})`;
    }

    if (videoCodecId && codecs.has(videoCodecId)) {
      const c = codecs.get(videoCodecId)!;
      snapshot.negotiatedVideoCodec = c.mimeType
        ? c.sdpFmtpLine
          ? `${c.mimeType} (${c.sdpFmtpLine})`
          : c.mimeType
        : null;
    }
    if (audioCodecId && codecs.has(audioCodecId)) {
      const c = codecs.get(audioCodecId)!;
      snapshot.negotiatedAudioCodec = c.mimeType ?? null;
    }

    snapshot.rttMs = rttMs;
    snapshot.jitterMs = jitterMs;
    snapshot.framesReceived = framesReceived;
    snapshot.framesDecoded = framesDecoded;
    snapshot.framesPerSecond = framesPerSecond;
    snapshot.freezeCount = freezeCount;

    const now = Date.now();
    const totalBytes = audioBytes + videoBytes;
    const hasRvfc = this.rvfcVideoEl !== null;
    const currentRendered: number | null = hasRvfc ? this.renderedFrameCount : null;

    let bytesDelta: number | null = null;
    let audioBytesDelta: number | null = null;
    let videoBytesDelta: number | null = null;
    let framesReceivedDelta: number | null = null;
    let framesDecodedDelta: number | null = null;
    let renderedFramesDelta: number | null = null;
    let freezeDelta = 0;

    if (this.prev && now > this.prev.ts) {
      const dtSec = (now - this.prev.ts) / 1000;
      if (hasBytesMetric) {
        bytesDelta = Math.max(0, totalBytes - this.prev.totalBytes);
        const audioDelta = Math.max(0, audioBytes - this.prev.audioBytes);
        audioBytesDelta = audioDelta;
        const videoDelta = Math.max(0, videoBytes - this.prev.videoBytes);
        videoBytesDelta = videoDelta;
        snapshot.bitrateKbps = Math.round(((bytesDelta * 8) / dtSec / 1000) * 10) / 10;
        snapshot.audioBitrateKbps =
          audioBytes > 0 || this.prev.audioBytes > 0
            ? Math.round(((audioDelta * 8) / dtSec / 1000) * 10) / 10
            : null;
        snapshot.videoBitrateKbps =
          videoBytes > 0 || this.prev.videoBytes > 0
            ? Math.round(((videoDelta * 8) / dtSec / 1000) * 10) / 10
            : null;
      }

      if (this.source.direction === "subscribe" && hasPacketMetric) {
        const dRecv = Math.max(0, packetsReceived - this.prev.packetsReceived);
        const dLost = Math.max(0, packetsLost - this.prev.packetsLost);
        const dTotal = dRecv + dLost;
        snapshot.packetLossPct =
          dTotal > 0 ? Math.round((dLost / dTotal) * 1000) / 10 : 0;
      }

      if (framesReceived !== null && this.prev.framesReceived !== null) {
        framesReceivedDelta = Math.max(0, framesReceived - this.prev.framesReceived);
      }
      if (framesDecoded !== null && this.prev.framesDecoded !== null) {
        framesDecodedDelta = Math.max(0, framesDecoded - this.prev.framesDecoded);
      }
      if (currentRendered !== null && this.prev.renderedFrames !== null) {
        renderedFramesDelta = Math.max(0, currentRendered - this.prev.renderedFrames);
      }
      if (freezeCount !== null && this.prev.freezeCount !== null && freezeCount > this.prev.freezeCount) {
        freezeDelta = freezeCount - this.prev.freezeCount;
        this.totalFreezeDelta += freezeDelta;
      }

      // Accumulate objective health metrics while connected & foregrounded
      const isForegroundConnected =
        snapshot.peerConnectionState === "connected" &&
        (!snapshot.pageVisibility || snapshot.pageVisibility === "visible");

      if (isForegroundConnected) {
        if (rttMs !== null) {
          this.maxRttMs = this.maxRttMs === null ? rttMs : Math.max(this.maxRttMs, rttMs);
        }
        if (jitterMs !== null) {
          this.maxJitterMs =
            this.maxJitterMs === null ? jitterMs : Math.max(this.maxJitterMs, jitterMs);
        }
        if (snapshot.packetLossPct !== null) {
          this.maxPacketLossPct =
            this.maxPacketLossPct === null
              ? snapshot.packetLossPct
              : Math.max(this.maxPacketLossPct, snapshot.packetLossPct);
        }
        if (this.source.expectVideo() && framesPerSecond !== null) {
          this.minFps =
            this.minFps === null ? framesPerSecond : Math.min(this.minFps, framesPerSecond);
          this.fpsSum += framesPerSecond;
          this.fpsSamples += 1;
        }

        // Transport stall for BOTH WHIP publish (bytesSent=0) AND WHEP subscribe (bytesReceived=0)
        if (bytesDelta !== null && bytesDelta === 0) {
          this.transportStallTicks += 1;
        } else {
          this.transportStallTicks = 0;
        }

        if (this.source.direction === "subscribe" && this.source.expectVideo()) {
          if (
            framesReceivedDelta !== null &&
            framesDecodedDelta !== null &&
            framesReceivedDelta > 0 &&
            framesDecodedDelta === 0
          ) {
            this.decoderStallTicks += 1;
          } else {
            this.decoderStallTicks = 0;
          }

          // Only check rendering stall when the bound <video> is visibly laid out and playing.
          // Hidden PiPs (`display: none` / `sr-only`) legitimately pause requestVideoFrameCallback.
          const isVideoVisiblyPlaying = (() => {
            const el = this.rvfcVideoEl;
            if (!el) return false;
            if (el.paused) return false;
            if (typeof el.getBoundingClientRect === "function") {
              const rect = el.getBoundingClientRect();
              if (rect.width <= 1 && rect.height <= 1) return false;
            }
            return true;
          })();

          if (
            isVideoVisiblyPlaying &&
            framesDecodedDelta !== null &&
            renderedFramesDelta !== null &&
            framesDecodedDelta > 0 &&
            renderedFramesDelta === 0
          ) {
            this.renderStallTicks += 1;
          } else {
            this.renderStallTicks = 0;
          }

          // Detect severe persistent stutter ("画面变卡"): repeated freezes or <3 FPS while real video payload arrives.
          // Uses videoBytesDelta (> 1500 B/s ≈ 12 kbps) instead of total bytesDelta so audio-only or paused-camera black frames never false-trigger!
          if (
            freezeDelta > 0 ||
            (framesPerSecond !== null &&
              framesPerSecond < 3 &&
              (videoBytesDelta ?? 0) > 1500)
          ) {
            this.freezeTicks += 1;
          } else {
            this.freezeTicks = 0;
          }
        } else {
          this.decoderStallTicks = 0;
          this.renderStallTicks = 0;
          this.freezeTicks = 0;
        }
      } else {
        this.resetStallCounters();
      }
    }

    this.prev = {
      ts: now,
      totalBytes,
      audioBytes,
      videoBytes,
      packetsReceived,
      packetsLost,
      framesReceived,
      framesDecoded,
      renderedFrames: currentRendered,
      freezeCount,
    };

    const previousFault = this.lastSnapshot.faultCategory;
    snapshot.faultCategory = evaluateWatchdogFault({
      direction: this.source.direction,
      lifecycleState: snapshot.lifecycleState,
      peerConnectionState: snapshot.peerConnectionState,
      iceConnectionState: snapshot.iceConnectionState,
      iceEverSucceeded: this.source.getIceEverSucceeded(),
      explicitFault: this.explicitFault,
      pageVisibility: snapshot.pageVisibility,
      expectVideo: this.source.expectVideo(),
      consecutiveTransportStallTicks: this.transportStallTicks,
      consecutiveDecoderStallTicks: this.decoderStallTicks,
      consecutiveRenderStallTicks: this.renderStallTicks,
      consecutiveFreezeTicks: this.freezeTicks,
      stallThresholdTicks: this.stallThresholdTicks,
    });

    const isStallFault =
      snapshot.faultCategory === "MEDIA_TRANSPORT_STALL" ||
      snapshot.faultCategory === "DECODER_STALL" ||
      snapshot.faultCategory === "RENDERING_STALL";

    const scope = isStallFault
      ? this.source.direction === "subscribe" &&
        (audioBytesDelta ?? 0) > 0 &&
        this.explicitFault === "NONE" &&
        this.transportStallTicks < this.stallThresholdTicks
        ? "video" : "transport"
      : null;
    snapshot.watchdogStallScope = scope;
    const isNewStall = scope !== null && (snapshot.faultCategory !== previousFault ||
      this.lastSnapshot.watchdogStallScope !== scope);
    if (isNewStall) this.totalStallEvents += 1;

    this.lastSnapshot = snapshot;
    this.lastSummary = this.buildHealthSummary();
    this.onSnapshot(snapshot, this.lastSummary);

    if (isNewStall) this.onStallDetected?.(snapshot.faultCategory, scope);
  }
}

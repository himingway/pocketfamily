export type StreamRole = "publish" | "peer" | "pocket4";

export type MemberRole = "dad" | "home";

export type CallMode = "external" | "video" | "voice";

export type CallStatus =
  | "idle"
  | "outgoing_ringing"
  | "incoming_ringing"
  | "connecting"
  | "active"
  | "reconnecting"
  | "ended";

export type CallEndReason =
  | "hangup"
  | "rejected"
  | "cancelled"
  | "busy"
  | "timeout"
  | "peer_disconnected"
  | "replaced"
  | "error";

export type MediaStreamPath = "live/pocket4" | "call/dad" | "call/home" | "camera/dad" | "camera/home";

export type SessionLifecycleState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "degraded"
  | "failed"
  | "closed";

export type FaultCategory =
  | "NONE"
  | "SIGNALING_FAILURE"
  | "ICE_CONNECTIVITY_FAILURE"
  | "DTLS_FAILURE"
  | "MEDIA_TRANSPORT_STALL"
  | "DECODER_STALL"
  | "RENDERING_STALL"
  | "SOURCE_OFFLINE"
  | "AUTH_FAILURE"
  | "UNSUPPORTED_CODEC"
  | "UNKNOWN";

export type QualityGrade = "good" | "warn" | "bad" | "unknown";

export type AudioPlaybackMode = "element" | "webaudio";

export type PublishVideoPreset = "audio-only" | "480p" | "720p";

export type CameraFacingMode = "user" | "environment";

export interface AuthCredentials {
  user?: string;
  pass?: string;
  token?: string;
}

export interface OfferSdpMeta {
  iceUfrag: string;
  icePwd: string;
  medias: Array<{
    mLine: string;
    mid: string;
  }>;
}

export type RtcPeerConnectionState =
  | "closed"
  | "connected"
  | "connecting"
  | "disconnected"
  | "failed"
  | "new";

export type RtcIceGatheringState = "complete" | "gathering" | "new";

export type RtcIceConnectionState =
  | "checking"
  | "closed"
  | "completed"
  | "connected"
  | "disconnected"
  | "failed"
  | "new";

export type RtcSignalingState =
  | "closed"
  | "have-local-offer"
  | "have-local-pranswer"
  | "have-remote-offer"
  | "have-remote-pranswer"
  | "stable";

export type PageVisibilityState = "hidden" | "visible";

export interface DiagnosticSnapshot {
  streamKey: StreamRole;
  direction: "publish" | "subscribe";
  timestamp: number;
  lifecycleState: SessionLifecycleState;
  peerConnectionState: RtcPeerConnectionState | null;
  iceGatheringState: RtcIceGatheringState | null;
  iceConnectionState: RtcIceConnectionState | null;
  signalingState: RtcSignalingState | null;
  selectedCandidatePair: string | null;
  localCandidateType: string | null;
  remoteCandidateType: string | null;
  transportProtocol: string | null;
  iceServer: string | null;
  negotiatedVideoCodec: string | null;
  negotiatedAudioCodec: string | null;
  rttMs: number | null;
  jitterMs: number | null;
  packetLossPct: number | null;
  /** Audio RTP only; transport RTT remains separate. Unsupported fields are null/absent. */
  audioPacketLossPct?: number | null;
  audioJitterMs?: number | null;
  audioRttMs?: number | null;
  audioConcealedPct?: number | null;
  audioJitterBufferDelayMs?: number | null;
  bitrateKbps: number | null;
  audioBitrateKbps: number | null;
  videoBitrateKbps: number | null;
  framesReceived: number | null;
  framesDecoded: number | null;
  framesPerSecond: number | null;
  freezeCount: number | null;
  lastFrameTimestamp: number | null;
  reconnectCount: number;
  faultCategory: FaultCategory;
  watchdogStallScope?: "video" | "transport" | null;
  lastError: string | null;
  pageVisibility: PageVisibilityState | null;
  sessionId: string | null;
  connectDurationMs: number | null;
}

export interface SessionHealthSummary {
  streamKey: StreamRole;
  startedAt: number | null;
  durationSec: number;
  firstConnectMs: number | null;
  lastRecoveryMs: number | null;
  minFps: number | null;
  avgFps: number | null;
  maxRttMs: number | null;
  maxJitterMs: number | null;
  maxPacketLossPct: number | null;
  totalFreezeDelta: number;
  totalStallEvents: number;
  totalReconnects: number;
  trackEndedCount: number;
  grade: QualityGrade;
  warnings: string[];
}

export interface LogEntry {
  ts: string;
  stream: StreamRole | "system";
  level: "info" | "warn" | "error";
  message: string;
}

export interface CodecCapabilitySummary {
  secureContext: boolean;
  hasGetUserMedia: boolean;
  hasRTCPeerConnection: boolean;
  hasWakeLock: boolean;
  hasRequestVideoFrameCallback: boolean;
  receiveVideoCodecs: string[];
  sendVideoCodecs: string[];
  receiveAudioCodecs: string[];
  sendAudioCodecs: string[];
  webrtcH265ReceiveAdvertised: boolean;
  webrtcH264SendAdvertised: boolean;
  webrtcOpusAdvertised: boolean;
  mediaCapabilitiesH265: {
    supported: boolean;
    smooth: boolean;
    powerEfficient: boolean;
  } | null;
}

// --- Control Plane & Family Call Domain Contracts ---

export interface DeviceInfo {
  id: string;
  role: MemberRole;
  displayName: string;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
}

export interface PairResponse {
  device: DeviceInfo;
  accessToken: string;
  refreshToken: string;
  accessExpiresInSec: number;
}

export interface CallMediaFlags {
  dadAudioMuted: boolean;
  dadVideoEnabled: boolean;
  homeAudioMuted: boolean;
  homeVideoEnabled: boolean;
  pocket4Preferred: boolean;
}

export interface CallSessionSnapshot {
  id: string;
  /** Echoed only to the device that initiated this call. */
  attemptId?: string;
  mode: CallMode;
  status: Exclude<CallStatus, "idle" | "outgoing_ringing" | "incoming_ringing"> | "ringing";
  callerRole: MemberRole;
  calleeRole: MemberRole;
  createdAt: number;
  answeredAt: number | null;
  endedAt: number | null;
  endReason: CallEndReason | null;
  media: CallMediaFlags;
}

export interface PresenceSnapshot {
  dadOnline: boolean;
  homeOnline: boolean;
  pocket4Online: boolean;
  pocket4ReadySince: number | null;
  dadVoiceOnly?: boolean;
  homeVoiceOnly?: boolean;
  capabilities?: { callAttemptId: true };
  activeCall: CallSessionSnapshot | null;
  serverTime: number;
}

export interface CallHistoryEntry {
  id: string;
  mode: CallMode;
  callerRole: MemberRole;
  calleeRole: MemberRole;
  startedAt: number;
  answeredAt: number | null;
  endedAt: number;
  endReason: CallEndReason;
  missed: boolean;
}

export interface PushSubscriptionPayload {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export type PushEventType =
  | "pocket4_live"
  | "incoming_video_call"
  | "incoming_voice_call"
  | "incoming_external_call"
  | "missed_call";

export type ClientWsMessage =
  | { type: "ping"; ts: number }
  | { type: "call:initiate"; mode: CallMode; attemptId?: string }
  | { type: "call:accept"; callId: string }
  | { type: "call:reject"; callId: string }
  | { type: "call:cancel"; callId: string }
  | { type: "call:cancel_attempt"; attemptId: string }
  | { type: "call:hangup"; callId: string }
  | { type: "call:switch_mode"; callId: string; mode: CallMode }
  | { type: "call:media_state"; callId: string; audioMuted?: boolean; videoEnabled?: boolean };

export type ServerWsMessage =
  | { type: "pong"; ts: number; serverTime: number }
  | { type: "presence:sync"; presence: PresenceSnapshot }
  | { type: "call:state"; call: CallSessionSnapshot | null }
  | { type: "call:ended"; call: CallSessionSnapshot }
  | { type: "call:attempt_cancelled"; attemptId: string }
  | { type: "session:replaced"; reason: string }
  | { type: "error"; code: string; message: string };

export const PERF_TARGETS = {
  maxConnectDurationMs: 3000,
  maxRecoveryDurationMs: 5000,
  warnRttMs: 150,
  badRttMs: 300,
  warnJitterMs: 30,
  warnPacketLossPct: 1,
  badPacketLossPct: 5,
  minAcceptableVideoFps: 12,
} as const;

// --- iOS Background Audio Lifecycle & Diagnostics Contracts ---

export type BackgroundCallLifecycleState =
  | "IDLE"
  | "CONNECTING"
  | "ACTIVE"
  | "BACKGROUND_ACTIVE"
  | "INTERRUPTED"
  | "RECOVERING"
  | "TERMINATED";

export type AudioMuteStrategy = "track-enabled" | "replace-track-null" | "track-stop";

export type AudioInterruptionCause =
  | "system_track_muted"
  | "track_ended"
  | "audio_playback_paused"
  | "audio_playback_stalled"
  | "device_change"
  | "ice_disconnected"
  | "ice_failed"
  | "peer_connection_closed"
  | "page_frozen"
  | "ws_disconnected"
  | "unknown";

export interface AudioInterruptionRecord {
  cause: AudioInterruptionCause;
  detail: string;
  timestamp: number;
}

export interface IosAudioDiagnosticsSnapshot {
  timestamp: number;
  backgroundedUnavailable: boolean;
  lifecycleState: BackgroundCallLifecycleState;
  browserType: string;
  iosVersion: string | null;
  pwaMode: "standalone-pwa" | "browser-tab" | "unknown";
  audioSessionSupported: boolean;
  audioSessionType: string | null;
  microphonePermission: "granted" | "denied" | "prompt" | "unknown";
  muteStrategy: AudioMuteStrategy;
  localAudioTrackState: {
    readyState: string;
    muted: boolean;
    enabled: boolean;
    userMuted: boolean;
    systemMuted: boolean;
    label: string | null;
  } | null;
  remoteAudioTrackState: {
    readyState: string;
    muted: boolean;
    enabled: boolean;
    label: string | null;
  } | null;
  audioElementState: {
    readyState: number;
    paused: boolean;
    muted: boolean;
    ended: boolean;
    autoplayBlocked: boolean;
  } | null;
  audioPlaybackStatus: "playing" | "paused" | "blocked" | "idle" | "Unavailable while backgrounded";
  peerConnectionState: {
    publish: RtcPeerConnectionState | null;
    peer: RtcPeerConnectionState | null;
  };
  iceState: {
    publish: RtcIceConnectionState | null;
    peer: RtcIceConnectionState | null;
  };
  rtpStats:
    | "Unavailable while backgrounded"
    | {
        outboundPacketsSent: number | null;
        outboundBytesSent: number | null;
        outboundTotalSamplesSent: number | null;
        outboundAudioLevel: number | null;
        inboundPacketsReceived: number | null;
        inboundBytesReceived: number | null;
        inboundJitterMs: number | null;
        inboundPacketsLost: number | null;
        inboundConcealedSamples: number | null;
        inboundTotalAudioEnergy: number | null;
        candidatePairState: string | null;
        currentRoundTripTimeMs: number | null;
        availableOutgoingBitrateKbps: number | null;
        responsesReceived: number | null;
      };
  lastInterruption: AudioInterruptionRecord | null;
  reconnectCount: number;
  lastError: string | null;
}

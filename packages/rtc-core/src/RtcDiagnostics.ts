import type {
  CodecCapabilitySummary,
  DiagnosticSnapshot,
  LogEntry,
  SessionHealthSummary,
  StreamRole,
} from "@pocketfamily/shared";
import { redactSensitiveText } from "./protocol-utils";

export interface DiagnosticsExportInput {
  rolePreset: string;
  userAgent: string;
  online: boolean;
  visibility: string;
  capabilities: CodecCapabilitySummary | null;
  audioTrackSettings: MediaTrackSettings | null;
  videoTrackSettings: MediaTrackSettings | null;
  snapshots: Record<StreamRole, DiagnosticSnapshot | null>;
  summaries: Record<StreamRole, SessionHealthSummary | null>;
  recentLogs: LogEntry[];
}

function fmt(val: unknown, suffix = ""): string {
  if (val === null || val === undefined || val === "") {
    return "N/A";
  }
  return `${String(val)}${suffix}`;
}

/**
 * Format a compact, objective 5-line mobile summary suitable for a quick phone screenshot
 * or chat paste without copying large JSON payloads.
 */
export function formatCompactHealthSummary(
  snapshots: Record<StreamRole, DiagnosticSnapshot | null>,
  summaries: Record<StreamRole, SessionHealthSummary | null>,
): string {
  const keys: StreamRole[] = ["publish", "peer", "pocket4"];
  const lines: string[] = [];

  for (const key of keys) {
    const snap = snapshots[key];
    const sum = summaries[key];
    if (!snap || snap.lifecycleState === "idle") {
      lines.push(`[${key}] idle`);
      continue;
    }

    const grade = sum?.grade?.toUpperCase() ?? "UNKNOWN";
    const codec = snap.negotiatedVideoCodec?.split(" ")[0] ?? snap.negotiatedAudioCodec ?? "N/A";
    const base =
      `[${key}] ${grade} | ${snap.lifecycleState} | ${fmt(snap.transportProtocol)} ${fmt(snap.localCandidateType)}->${fmt(snap.remoteCandidateType)} | ` +
      `${codec} ${fmt(snap.bitrateKbps, "kbps")} | FPS:${fmt(snap.framesPerSecond)} (min:${fmt(sum?.minFps)}) | ` +
      `RTT:${fmt(snap.rttMs, "ms")}(max:${fmt(sum?.maxRttMs)}) Loss:${fmt(snap.packetLossPct, "%")}(max:${fmt(sum?.maxPacketLossPct)}) | ` +
      `Freeze:${fmt(sum?.totalFreezeDelta)} Reconn:${fmt(sum?.totalReconnects)} Conn:${fmt(sum?.firstConnectMs, "ms")} Rec:${fmt(sum?.lastRecoveryMs, "ms")}`;

    lines.push(
      sum && sum.warnings.length > 0 ? `${base} | WARN: ${sum.warnings.join("; ")}` : base,
    );
  }

  return redactSensitiveText(lines.join("\n"));
}

/**
 * Serialize full sanitized diagnostics payload (strips credentials, tokens, ice-pwd, fingerprint).
 */
export function buildSanitizedDiagnosticsJson(input: DiagnosticsExportInput): string {
  const audio = input.audioTrackSettings;
  const video = input.videoTrackSettings;
  const payload = {
    exportedAt: new Date().toISOString(),
    ...input,
    audioTrackSettings: audio && {
      echoCancellation: audio.echoCancellation,
      noiseSuppression: audio.noiseSuppression,
      autoGainControl: audio.autoGainControl,
      channelCount: audio.channelCount,
      sampleRate: audio.sampleRate,
      sampleSize: audio.sampleSize,
    },
    videoTrackSettings: video && {
      width: video.width,
      height: video.height,
      aspectRatio: video.aspectRatio,
      frameRate: video.frameRate,
      facingMode: video.facingMode,
    },
    recentLogs: input.recentLogs.slice(-100),
  };
  return redactSensitiveText(JSON.stringify(payload, null, 2));
}

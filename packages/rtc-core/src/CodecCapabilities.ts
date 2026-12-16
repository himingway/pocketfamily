import type { CodecCapabilitySummary } from "@pocketfamily/shared";

function formatCodecList(codecs: readonly RTCRtpCodec[] | undefined): string[] {
  if (!codecs) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];

  for (const codec of codecs) {
    const label = codec.sdpFmtpLine
      ? `${codec.mimeType} (${codec.sdpFmtpLine})`
      : codec.mimeType;
    if (!seen.has(label)) {
      seen.add(label);
      result.push(label);
    }
  }
  return result;
}

/**
 * Inspect browser WebRTC codec capabilities and MediaCapabilities HEVC decode readiness.
 * Final compatibility is always determined by real SDP negotiation and framesDecoded.
 */
export async function detectCodecCapabilities(): Promise<CodecCapabilitySummary> {
  const secureContext = typeof window !== "undefined" ? window.isSecureContext : false;
  const hasGetUserMedia =
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia);
  const hasRTCPeerConnection = typeof RTCPeerConnection !== "undefined";
  const hasWakeLock =
    typeof navigator !== "undefined" && "wakeLock" in navigator;
  const hasRequestVideoFrameCallback =
    typeof HTMLVideoElement !== "undefined" &&
    "requestVideoFrameCallback" in HTMLVideoElement.prototype;

  const recvVideo = hasRTCPeerConnection
    ? RTCRtpReceiver.getCapabilities?.("video")?.codecs
    : undefined;
  const sendVideo = hasRTCPeerConnection
    ? RTCRtpSender.getCapabilities?.("video")?.codecs
    : undefined;
  const recvAudio = hasRTCPeerConnection
    ? RTCRtpReceiver.getCapabilities?.("audio")?.codecs
    : undefined;
  const sendAudio = hasRTCPeerConnection
    ? RTCRtpSender.getCapabilities?.("audio")?.codecs
    : undefined;

  const receiveVideoCodecs = formatCodecList(recvVideo);
  const sendVideoCodecs = formatCodecList(sendVideo);
  const receiveAudioCodecs = formatCodecList(recvAudio);
  const sendAudioCodecs = formatCodecList(sendAudio);

  const webrtcH265ReceiveAdvertised = Boolean(
    recvVideo?.some((c) => {
      const mime = c.mimeType.toLowerCase();
      return mime === "video/h265" || mime === "video/hevc";
    }),
  );
  const webrtcH264SendAdvertised = Boolean(
    sendVideo?.some((c) => c.mimeType.toLowerCase() === "video/h264"),
  );
  const webrtcOpusAdvertised = Boolean(
    sendAudio?.some((c) => c.mimeType.toLowerCase() === "audio/opus") &&
      recvAudio?.some((c) => c.mimeType.toLowerCase() === "audio/opus"),
  );

  let mediaCapabilitiesH265: CodecCapabilitySummary["mediaCapabilitiesH265"] = null;
  if (
    typeof navigator !== "undefined" &&
    navigator.mediaCapabilities?.decodingInfo
  ) {
    try {
      const info = await navigator.mediaCapabilities.decodingInfo({
        type: "webrtc",
        video: {
          contentType: "video/H265",
          width: 1920,
          height: 1080,
          bitrate: 5_000_000,
          framerate: 30,
        },
      });
      mediaCapabilitiesH265 = {
        supported: info.supported,
        smooth: info.smooth,
        powerEfficient: info.powerEfficient,
      };
    } catch {
      mediaCapabilitiesH265 = null;
    }
  }

  return {
    secureContext,
    hasGetUserMedia,
    hasRTCPeerConnection,
    hasWakeLock,
    hasRequestVideoFrameCallback,
    receiveVideoCodecs,
    sendVideoCodecs,
    receiveAudioCodecs,
    sendAudioCodecs,
    webrtcH265ReceiveAdvertised,
    webrtcH264SendAdvertised,
    webrtcOpusAdvertised,
    mediaCapabilitiesH265,
  };
}

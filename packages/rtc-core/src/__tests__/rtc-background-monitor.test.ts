import { describe, expect, it } from "vitest";
import type { BackgroundCallLifecycleState } from "@pocketfamily/shared";
import { AudioSessionManager } from "../ios-audio-session";
import { AudioTrackManager } from "../audio-track-manager";
import { parseBrowserAndIosInfo, RTCBackgroundMonitor } from "../rtc-background-monitor";

function createFakeStatsPc(entries: Array<Record<string, unknown>>): RTCPeerConnection {
  return {
    connectionState: "connected",
    iceConnectionState: "connected",
    getStats: async () => new Map(entries.map((e, i) => [String(i), e])),
  } as unknown as RTCPeerConnection;
}

describe("RTCBackgroundMonitor (Section 7 & 12 Diagnostics + Background Honesty)", () => {
  it("parses iOS Safari / PWA UA and collects all outbound/inbound/candidate-pair audio stats in foreground", async () => {
    const info = parseBrowserAndIosInfo(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1",
    );
    expect(info).toEqual({ browserType: "iOS Safari", iosVersion: "18.3.1" });

    let lifecycle: BackgroundCallLifecycleState = "ACTIVE";
    let visibility: DocumentVisibilityState = "visible";

    const audioSession = new AudioSessionManager({
      navigatorLike: { audioSession: { type: "play-and-record" } } as unknown as Navigator,
    });
    const trackMgr = new AudioTrackManager({ mediaDevices: null });

    const pubPc = createFakeStatsPc([
      { type: "outbound-rtp", kind: "audio", packetsSent: 420, bytesSent: 38_400 },
      { type: "media-source", kind: "audio", audioLevel: 0.25, totalSamplesSent: 96_000 },
      {
        type: "candidate-pair",
        nominated: true,
        state: "succeeded",
        currentRoundTripTime: 0.032,
        availableOutgoingBitrate: 1_200_000,
        responsesReceived: 18,
      },
    ]);
    const peerPc = createFakeStatsPc([
      {
        type: "inbound-rtp",
        kind: "audio",
        packetsReceived: 418,
        bytesReceived: 38_100,
        jitter: 0.008,
        packetsLost: 2,
        concealedSamples: 120,
        totalAudioEnergy: 0.4567,
      },
    ]);

    const monitor = new RTCBackgroundMonitor({
      getLifecycleState: () => lifecycle,
      getPublishPeerConnection: () => pubPc,
      getPeerPeerConnection: () => peerPc,
      getRemoteAudioTrack: () =>
        ({ readyState: "live", muted: false, enabled: true, label: "remote-opus" }) as MediaStreamTrack,
      getAudioSession: () => audioSession,
      getAudioTrackManager: () => trackMgr,
      getLastInterruption: () => null,
      getReconnectCount: () => 1,
      getLastError: () => null,
      getVisibilityState: () => visibility,
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      isStandalonePwa: () => true,
    });

    const fg = await monitor.sampleOnce();
    expect(fg.backgroundedUnavailable).toBe(false);
    expect(fg.pwaMode).toBe("standalone-pwa");
    expect(fg.audioSessionSupported).toBe(true);
    expect(fg.audioSessionType).toBe("play-and-record");
    expect(fg.rtpStats).not.toBe("Unavailable while backgrounded");
    if (fg.rtpStats !== "Unavailable while backgrounded") {
      expect(fg.rtpStats.outboundPacketsSent).toBe(420);
      expect(fg.rtpStats.outboundTotalSamplesSent).toBe(96_000);
      expect(fg.rtpStats.outboundAudioLevel).toBe(0.25);
      expect(fg.rtpStats.inboundPacketsReceived).toBe(418);
      expect(fg.rtpStats.inboundPacketsLost).toBe(2);
      expect(fg.rtpStats.inboundConcealedSamples).toBe(120);
      expect(fg.rtpStats.inboundTotalAudioEnergy).toBe(0.4567);
      expect(fg.rtpStats.candidatePairState).toBe("succeeded");
      expect(fg.rtpStats.currentRoundTripTimeMs).toBe(32);
      expect(fg.rtpStats.availableOutgoingBitrateKbps).toBe(1200);
      expect(fg.rtpStats.responsesReceived).toBe(18);
    }

    // Strict honesty while backgrounded/locked: MUST report "Unavailable while backgrounded"
    lifecycle = "BACKGROUND_ACTIVE";
    visibility = "hidden";
    const bg = await monitor.sampleOnce();
    expect(bg.backgroundedUnavailable).toBe(true);
    expect(bg.audioPlaybackStatus).toBe("Unavailable while backgrounded");
    expect(bg.rtpStats).toBe("Unavailable while backgrounded");
  });
});

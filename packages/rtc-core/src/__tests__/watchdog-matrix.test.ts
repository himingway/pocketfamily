import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionMonitor, evaluateWatchdogFault } from "../ConnectionMonitor";
import { buildSanitizedDiagnosticsJson, formatCompactHealthSummary } from "../RtcDiagnostics";

describe("Watchdog Fault Matrix, Unsupported-Stats Honesty & Redaction Fuzz", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("distinguishes DECODER_STALL (H.265 hardware decoder hang) and RENDERING_STALL (rVFC frozen)", async () => {
    let framesReceived = 100;
    let framesDecoded = 100;
    let bytesReceived = 500_000;
    const rvfcHolder: { cb: VideoFrameRequestCallback | null } = { cb: null };
    const detectedFaults: string[] = [];

    const fakeVideo = {
      requestVideoFrameCallback: vi.fn((cb: VideoFrameRequestCallback) => {
        rvfcHolder.cb = cb;
        return 1;
      }),
      cancelVideoFrameCallback: vi.fn(),
    } as unknown as HTMLVideoElement;

    const fakePc = {
      connectionState: "connected",
      iceConnectionState: "connected",
      iceGatheringState: "complete",
      signalingState: "stable",
      getStats: vi.fn(async () => {
        const m = new Map<string, Record<string, unknown>>();
        m.set("in-v", {
          type: "inbound-rtp",
          kind: "video",
          bytesReceived,
          packetsReceived: 500,
          packetsLost: 0,
          framesReceived,
          framesDecoded,
          framesPerSecond: 30,
          freezeCount: 0,
        });
        return m as unknown as RTCStatsReport;
      }),
    } as unknown as RTCPeerConnection;

    const monitor = new ConnectionMonitor(
      {
        streamKey: "pocket4",
        direction: "subscribe",
        expectVideo: () => true,
        getPeerConnection: () => fakePc,
        getLifecycleState: () => "connected",
        getIceServers: () => [],
        getSessionId: () => "p4-1",
        getReconnectCount: () => 0,
        getIceEverSucceeded: () => true,
        getConnectDurationMs: () => 500,
        getVideoElement: () => fakeVideo,
      },
      () => {},
      {
        stallThresholdTicks: 3,
        onStallDetected: (f) => detectedFaults.push(f),
      },
    );

    monitor.start();
    // Baseline healthy frame
    rvfcHolder.cb?.(0, {} as VideoFrameCallbackMetadata);

    // 1) Simulate H.265 DECODER_STALL: bytes + framesReceived grow, framesDecoded stays frozen
    for (let i = 0; i < 4; i++) {
      bytesReceived += 200_000;
      framesReceived += 30;
      vi.advanceTimersByTime(1000);
      await monitor.sampleOnce();
    }
    expect(detectedFaults).toContain("DECODER_STALL");

    // 2) Recover decoder, but simulate RENDERING_STALL (rVFC stops ticking while framesDecoded grows)
    monitor.clearExplicitError();
    detectedFaults.length = 0;
    for (let i = 0; i < 5; i++) {
      bytesReceived += 200_000;
      framesReceived += 30;
      framesDecoded += 30;
      vi.advanceTimersByTime(1000);
      await monitor.sampleOnce();
    }
    expect(detectedFaults).toContain("RENDERING_STALL");
    monitor.stop();
  });

  it("does NOT false-trigger RENDERING_STALL on hidden PiP video or MEDIA_TRANSPORT_STALL when peer pauses camera", async () => {
    let audioBytes = 10_000;
    let framesDecoded = 100;
    const detectedFaults: string[] = [];

    const hiddenVideo = {
      paused: false,
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
      requestVideoFrameCallback: vi.fn(() => 1),
      cancelVideoFrameCallback: vi.fn(),
    } as unknown as HTMLVideoElement;

    const fakePc = {
      connectionState: "connected",
      iceConnectionState: "connected",
      iceGatheringState: "complete",
      signalingState: "stable",
      getStats: vi.fn(async () => {
        const m = new Map<string, Record<string, unknown>>();
        m.set("in-a", {
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: audioBytes,
          packetsReceived: 200,
          packetsLost: 0,
        });
        // Peer paused camera -> 0 FPS & 0 video bytes delta, while audio keeps flowing
        m.set("in-v", {
          type: "inbound-rtp",
          kind: "video",
          bytesReceived: 50_000,
          packetsReceived: 100,
          packetsLost: 0,
          framesReceived: framesDecoded,
          framesDecoded,
          framesPerSecond: 0,
          freezeCount: 0,
        });
        return m as unknown as RTCStatsReport;
      }),
    } as unknown as RTCPeerConnection;

    const monitor = new ConnectionMonitor(
      {
        streamKey: "peer",
        direction: "subscribe",
        expectVideo: () => true,
        getPeerConnection: () => fakePc,
        getLifecycleState: () => "connected",
        getIceServers: () => [],
        getSessionId: () => "peer-1",
        getReconnectCount: () => 0,
        getIceEverSucceeded: () => true,
        getConnectDurationMs: () => 300,
        getVideoElement: () => hiddenVideo,
      },
      () => {},
      {
        stallThresholdTicks: 3,
        onStallDetected: (f) => detectedFaults.push(f),
      },
    );

    monitor.start();
    for (let i = 0; i < 6; i++) {
      audioBytes += 4_000;
      framesDecoded += 5;
      vi.advanceTimersByTime(1000);
      await monitor.sampleOnce();
    }
    expect(detectedFaults).toEqual([]);
    monitor.stop();
  });

  it("reports null (N/A) for browser-unsupported stats instead of fabricating zero", async () => {
    // Minimal Safari-like stats report omitting freezeCount, framesPerSecond, jitter, rtt
    const fakePc = {
      connectionState: "connected",
      iceConnectionState: "connected",
      iceGatheringState: "complete",
      signalingState: "stable",
      getStats: vi.fn(async () => {
        const m = new Map<string, Record<string, unknown>>();
        m.set("in-v", {
          type: "inbound-rtp",
          kind: "video",
          bytesReceived: 12345,
        });
        return m as unknown as RTCStatsReport;
      }),
    } as unknown as RTCPeerConnection;

    const monitor = new ConnectionMonitor(
      {
        streamKey: "pocket4",
        direction: "subscribe",
        expectVideo: () => true,
        getPeerConnection: () => fakePc,
        getLifecycleState: () => "connected",
        getIceServers: () => [],
        getSessionId: () => null,
        getReconnectCount: () => 0,
        getIceEverSucceeded: () => true,
        getConnectDurationMs: () => null,
      },
      () => {},
    );

    const snap = await monitor.sampleOnce();
    expect(snap.rttMs).toBeNull();
    expect(snap.jitterMs).toBeNull();
    expect(snap.framesReceived).toBeNull();
    expect(snap.framesDecoded).toBeNull();
    expect(snap.framesPerSecond).toBeNull();
    expect(snap.freezeCount).toBeNull();
    expect(snap.selectedCandidatePair).toBeNull();

    const summaryText = formatCompactHealthSummary(
      { publish: null, peer: null, pocket4: snap },
      { publish: null, peer: null, pocket4: monitor.healthSummary },
    );
    expect(summaryText).toContain("FPS:N/A");
    expect(summaryText).toContain("RTT:N/A");
  });

  it("redacts all credential, token, and sensitive SDP vectors in exported diagnostics JSON", () => {
    const json = buildSanitizedDiagnosticsJson({
      rolePreset: "dad",
      userAgent: "TestUA",
      online: true,
      visibility: "visible",
      capabilities: null,
      audioTrackSettings: null,
      videoTrackSettings: null,
      snapshots: { publish: null, peer: null, pocket4: null },
      summaries: { publish: null, peer: null, pocket4: null },
      recentLogs: [
        {
          ts: "00:00:01.000",
          stream: "publish",
          level: "error",
          message:
            "Failed https://m0_dad:SuperSecret99@pf-m0.pocketfamily.example:9443/test/dad/whip?token=mySecretJwt123 Authorization: Basic bTBfZGFkOlN1cGVyU2VjcmV0OTk= a=ice-pwd:RawIcePwd999 a=fingerprint:sha-256 DE:AD:BE:EF:00",
        },
      ],
    });

    expect(json).not.toContain("SuperSecret99");
    expect(json).not.toContain("mySecretJwt123");
    expect(json).not.toContain("bTBfZGFkOlN1cGVyU2VjcmV0OTk=");
    expect(json).not.toContain("RawIcePwd999");
    expect(json).not.toContain("DE:AD:BE:EF:00");
    expect(json).toContain("[REDACTED]");
  });

  it("covers every remaining fault category cleanly in evaluateWatchdogFault", () => {
    const base = {
      direction: "subscribe" as const,
      lifecycleState: "connected" as const,
      peerConnectionState: "connected" as const,
      iceConnectionState: "connected" as const,
      iceEverSucceeded: true,
      explicitFault: "NONE" as const,
      pageVisibility: "visible" as const,
      expectVideo: true,
      consecutiveTransportStallTicks: 0,
      consecutiveDecoderStallTicks: 0,
      consecutiveRenderStallTicks: 0,
      consecutiveFreezeTicks: 0,
      stallThresholdTicks: 4,
    };

    expect(evaluateWatchdogFault({ ...base, explicitFault: "SIGNALING_FAILURE" })).toBe("SIGNALING_FAILURE");
    expect(evaluateWatchdogFault({ ...base, explicitFault: "UNSUPPORTED_CODEC" })).toBe("UNSUPPORTED_CODEC");
    expect(evaluateWatchdogFault({ ...base, lifecycleState: "idle" })).toBe("NONE");
    expect(evaluateWatchdogFault({ ...base, iceConnectionState: "failed" })).toBe("ICE_CONNECTIVITY_FAILURE");
  });
});

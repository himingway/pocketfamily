import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionMonitor, evaluateWatchdogFault, gradeSessionHealth } from "../ConnectionMonitor";
import { MediaSession } from "../MediaSession";
import { MediaDeviceManager } from "../MediaDeviceManager";
import { NetworkChangeObserver } from "../NetworkChangeObserver";
import { buildSanitizedDiagnosticsJson, formatCompactHealthSummary } from "../RtcDiagnostics";

const SAMPLE_SDP = [
  "v=0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 0.0.0.0",
  "a=ice-ufrag:u1",
  "a=ice-pwd:p1",
  "a=mid:0",
  "a=rtpmap:111 opus/48000/2",
].join("\r\n");

describe("ConnectionMonitor, Watchdog & MediaSession simulation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("detects WHIP outbound transport stall and WHEP freeze stutter, while returning UNKNOWN in background", () => {
    // WHIP outbound stall
    expect(
      evaluateWatchdogFault({
        direction: "publish",
        lifecycleState: "connected",
        peerConnectionState: "connected",
        iceConnectionState: "connected",
        iceEverSucceeded: true,
        explicitFault: "NONE",
        pageVisibility: "visible",
        expectVideo: true,
        consecutiveTransportStallTicks: 4,
        consecutiveDecoderStallTicks: 0,
        consecutiveRenderStallTicks: 0,
        consecutiveFreezeTicks: 0,
        stallThresholdTicks: 4,
      }),
    ).toBe("MEDIA_TRANSPORT_STALL");

    // WHEP severe freeze degradation ("小米画面变卡")
    expect(
      evaluateWatchdogFault({
        direction: "subscribe",
        lifecycleState: "connected",
        peerConnectionState: "connected",
        iceConnectionState: "connected",
        iceEverSucceeded: true,
        explicitFault: "NONE",
        pageVisibility: "visible",
        expectVideo: true,
        consecutiveTransportStallTicks: 0,
        consecutiveDecoderStallTicks: 0,
        consecutiveRenderStallTicks: 0,
        consecutiveFreezeTicks: 4,
        stallThresholdTicks: 4,
      }),
    ).toBe("MEDIA_TRANSPORT_STALL");

    // Background tab -> UNKNOWN
    expect(
      evaluateWatchdogFault({
        direction: "subscribe",
        lifecycleState: "connected",
        peerConnectionState: "connected",
        iceConnectionState: "connected",
        iceEverSucceeded: true,
        explicitFault: "NONE",
        pageVisibility: "hidden",
        expectVideo: true,
        consecutiveTransportStallTicks: 10,
        consecutiveDecoderStallTicks: 10,
        consecutiveRenderStallTicks: 10,
        consecutiveFreezeTicks: 10,
        stallThresholdTicks: 4,
      }),
    ).toBe("UNKNOWN");
  });

  it("grades objective session health accurately and formats 5-line compact summary", () => {
    const good = gradeSessionHealth({
      streamKey: "pocket4",
      startedAt: Date.now() - 60_000,
      durationSec: 60,
      firstConnectMs: 600,
      lastRecoveryMs: null,
      minFps: 29,
      avgFps: 30,
      maxRttMs: 42,
      maxJitterMs: 5,
      maxPacketLossPct: 0.1,
      totalFreezeDelta: 0,
      totalStallEvents: 0,
      totalReconnects: 0,
      trackEndedCount: 0,
    });
    expect(good.grade).toBe("good");
    expect(good.warnings).toHaveLength(0);

    const bad = gradeSessionHealth({
      streamKey: "pocket4",
      startedAt: Date.now() - 60_000,
      durationSec: 60,
      firstConnectMs: 4200,
      lastRecoveryMs: 7500,
      minFps: 4,
      avgFps: 18,
      maxRttMs: 360,
      maxJitterMs: 45,
      maxPacketLossPct: 8.5,
      totalFreezeDelta: 5,
      totalStallEvents: 2,
      totalReconnects: 2,
      trackEndedCount: 0,
    });
    expect(bad.grade).toBe("bad");
    expect(bad.warnings.length).toBeGreaterThanOrEqual(5);

    const compact = formatCompactHealthSummary(
      { publish: null, peer: null, pocket4: null },
      { publish: null, peer: null, pocket4: null },
    );
    expect(compact).toContain("[publish] idle");
    expect(compact).toContain("[pocket4] idle");
  });

  it("simulates MediaSession: double-start mutex, Android handover auto-rebuild, and circuit breaker halting loops", async () => {
    const connHandlers = new Map<string, () => void>();
    const conn = {
      type: "cellular",
      effectiveType: "4g",
      addEventListener: (t: string, cb: () => void) => connHandlers.set(t, cb),
      removeEventListener: (t: string) => connHandlers.delete(t),
    };
    const networkObserver = new NetworkChangeObserver({
      interfaceDebounceMs: 800,
      targets: {
        win: { addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as Window,
        doc: {
          visibilityState: "visible",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        } as unknown as Document,
        connection: conn,
      },
    });

    let bytesSent = 1000;
    let deliveredPackets = 100;
    let deliveryAdvancing = false;
    let postCount = 0;
    let deleteCount = 0;

    const createFakePc = () =>
      ({
        connectionState: "connected",
        iceConnectionState: "connected",
        iceGatheringState: "complete",
        signalingState: "stable",
        onicecandidate: null,
        oniceconnectionstatechange: null,
        onconnectionstatechange: null,
        addTrack: vi.fn(() => ({
          getParameters: () => ({ encodings: [{}] }),
          setParameters: vi.fn(async () => {}),
          replaceTrack: vi.fn(async () => {}),
        })),
        getTransceivers: vi.fn(() => []),
        getSenders: vi.fn(() => []),
        createOffer: vi.fn(async () => ({ type: "offer", sdp: SAMPLE_SDP })),
        setLocalDescription: vi.fn(async () => {}),
        setRemoteDescription: vi.fn(async function (this: { onconnectionstatechange?: () => void }) {
          this.onconnectionstatechange?.();
        }),
        getStats: vi.fn(async () => {
          bytesSent += 120; // Local sender can advance even if the route stops delivering.
          if (deliveryAdvancing) deliveredPackets += 10;
          const m = new Map<string, Record<string, unknown>>();
          m.set("out1", { type: "outbound-rtp", kind: "audio", bytesSent, remoteId: "confirmed" });
          m.set("confirmed", { type: "remote-inbound-rtp", kind: "audio", packetsReceived: deliveredPackets });
          return m as unknown as RTCStatsReport;
        }),
        close: vi.fn(),
      }) as unknown as RTCPeerConnection;

    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "OPTIONS") return new Response(null, { status: 204 });
      if (init?.method === "POST") {
        postCount += 1;
        return new Response(SAMPLE_SDP, {
          status: 201,
          headers: { Location: `/test/home/whip/s-${postCount}` },
        });
      }
      if (init?.method === "DELETE") {
        deleteCount += 1;
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 204 });
    });

    const fakeTrack = {
      kind: "audio",
      id: "a1",
      label: "mic",
      enabled: true,
      readyState: "live",
      stop: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaStreamTrack;
    const fakeStream = {
      getTracks: () => [fakeTrack],
      getAudioTracks: () => [fakeTrack],
      getVideoTracks: () => [],
    } as unknown as MediaStream;

    const deviceManager = new MediaDeviceManager({
      mediaDevices: { getUserMedia: vi.fn(async () => fakeStream) },
    });
    await deviceManager.acquire({ preset: "audio-only" });

    const breakerOpened = vi.fn();
    const session = new MediaSession({
      streamKey: "publish",
      direction: "publish",
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/home/whip",
      deviceManager,
      networkObserver,
      maxAutoRebuildsPerWindow: 2,
      rebuildWindowMs: 120_000,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createPeerConnection: createFakePc,
      onCircuitBreakerOpen: breakerOpened,
    });

    // 1. Rapid double-start -> only ONE POST created (mutex lock)
    await Promise.all([session.start(), session.start()]);
    await vi.advanceTimersByTimeAsync(50);
    expect(postCount).toBe(1);

    // Handover hint alone does not tear down a connection that is still delivering audio.
    deliveryAdvancing = true;
    conn.type = "wifi";
    connHandlers.get("change")?.();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(postCount).toBe(1);
    expect(deleteCount).toBe(0);

    // Local bytes still increase, but remote reception no longer does.
    deliveryAdvancing = false;
    conn.type = "cellular";
    connHandlers.get("change")?.();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(deleteCount).toBe(1);
    expect(postCount).toBe(2);

    conn.type = "wifi";
    connHandlers.get("change")?.();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(postCount).toBe(3);

    // A third failed handover opens the bounded rebuild circuit breaker.
    conn.type = "cellular";
    connHandlers.get("change")?.();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(breakerOpened).toHaveBeenCalledTimes(1);
    expect(session.lifecycleState).toBe("degraded");
    expect(postCount).toBe(3); // Did NOT create 4th session!

    conn.type = "wifi";
    connHandlers.get("change")?.();
    await vi.advanceTimersByTimeAsync(900);
    await session.stop();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(postCount).toBe(3);
    deviceManager.release();
  });

  it("ConnectionMonitor fires onStallDetected for WHIP bytesSent=0 stall", async () => {
    const onStall = vi.fn();
    const fakePc = {
      connectionState: "connected",
      iceConnectionState: "connected",
      iceGatheringState: "complete",
      signalingState: "stable",
      getStats: vi.fn(async () => {
        const m = new Map<string, Record<string, unknown>>();
        m.set("out", { type: "outbound-rtp", kind: "video", bytesSent: 5000 });
        return m as unknown as RTCStatsReport;
      }),
    } as unknown as RTCPeerConnection;

    const monitor = new ConnectionMonitor(
      {
        streamKey: "publish",
        direction: "publish",
        expectVideo: () => true,
        getPeerConnection: () => fakePc,
        getLifecycleState: () => "connected",
        getIceServers: () => [],
        getSessionId: () => "s1",
        getReconnectCount: () => 0,
        getIceEverSucceeded: () => true,
        getConnectDurationMs: () => 400,
      },
      () => {},
      { stallThresholdTicks: 3, onStallDetected: onStall },
    );

    monitor.resetSessionTracking();
    // Tick 0 establishes baseline; ticks 1, 2, 3 see 0 bytesSent delta -> triggers stall
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(1000);
      await monitor.sampleOnce();
    }
    expect(onStall).toHaveBeenCalledWith("MEDIA_TRANSPORT_STALL", "transport");
    expect(monitor.healthSummary.totalStallEvents).toBe(1);
  });

  it("distinguishes a video-only decoder stall from a later full transport stall", async () => {
    const onStall = vi.fn();
    let sample = 0;
    let flowing = true;
    const fakePc = {
      connectionState: "connected", iceConnectionState: "connected", signalingState: "stable",
      getStats: async () => {
        if (flowing) sample++;
        return new Map([
          ["audio", { type: "inbound-rtp", kind: "audio", bytesReceived: sample * 120 }],
          ["video", { type: "inbound-rtp", kind: "video", bytesReceived: sample * 2000,
            framesReceived: sample * 10, framesDecoded: 0 }],
        ]) as unknown as RTCStatsReport;
      },
    } as unknown as RTCPeerConnection;
    const monitor = new ConnectionMonitor(
      {
        streamKey: "peer", direction: "subscribe", expectVideo: () => true,
        getPeerConnection: () => fakePc, getLifecycleState: () => "connected",
        getIceServers: () => [], getSessionId: () => "peer", getReconnectCount: () => 0,
        getIceEverSucceeded: () => true, getConnectDurationMs: () => null,
      }, () => {}, { stallThresholdTicks: 2, onStallDetected: onStall },
    );
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(1000);
      await monitor.sampleOnce();
    }
    expect(onStall).toHaveBeenLastCalledWith("DECODER_STALL", "video");
    flowing = false;
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(1000);
      await monitor.sampleOnce();
    }
    expect(onStall).toHaveBeenLastCalledWith("MEDIA_TRANSPORT_STALL", "transport");
  });


  it("exports actual capture settings without device or group identifiers", () => {
    const json = buildSanitizedDiagnosticsJson({
      rolePreset: "dad", userAgent: "test", online: true, visibility: "visible",
      capabilities: null,
      audioTrackSettings: { echoCancellation: false, channelCount: 1, deviceId: "mic-private", groupId: "group-private" },
      videoTrackSettings: { width: 480, deviceId: "camera-private" },
      snapshots: { publish: null, peer: null, pocket4: null },
      summaries: { publish: null, peer: null, pocket4: null },
      recentLogs: [],
    });
    expect(JSON.parse(json).audioTrackSettings).toEqual({ echoCancellation: false, channelCount: 1 });
    expect(JSON.parse(json).videoTrackSettings).toEqual({ width: 480 });
    expect(json).not.toMatch(/private|deviceId|groupId/);
  });

});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaDeviceManager } from "../MediaDeviceManager";
import { MediaSession } from "../MediaSession";
import { NetworkChangeObserver } from "../NetworkChangeObserver";
import { WhepReader } from "../WhepReader";
import { WhipPublisher } from "../WhipPublisher";

const SAMPLE_SDP = [
  "v=0",
  "o=- 1 2 IN IP4 127.0.0.1",
  "s=-",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 0.0.0.0",
  "a=ice-ufrag:u1",
  "a=ice-pwd:p1",
  "a=mid:0",
  "a=rtpmap:111 opus/48000/2",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "c=IN IP4 0.0.0.0",
  "a=mid:1",
  "a=rtpmap:96 H264/90000",
].join("\r\n");

function createFakePc() {
  const fake = {
    connectionState: "new" as RTCPeerConnectionState,
    iceConnectionState: "new" as RTCIceConnectionState,
    iceGatheringState: "new" as RTCIceGatheringState,
    signalingState: "stable" as RTCSignalingState,
    onicecandidate: null as ((ev: RTCPeerConnectionIceEvent) => void) | null,
    oniceconnectionstatechange: null as (() => void) | null,
    onconnectionstatechange: null as (() => void) | null,
    ontrack: null as ((ev: RTCTrackEvent) => void) | null,
    addTrack: vi.fn(() => ({
      replaceTrack: vi.fn(async () => {}),
      getParameters: () => ({ encodings: [{}] }),
      setParameters: vi.fn(async () => {}),
    })),
    addTransceiver: vi.fn(() => ({ sender: { track: null }, receiver: {} })),
    getTransceivers: vi.fn(() => []),
    getSenders: vi.fn(() => []),
    createOffer: vi.fn(async () => ({ type: "offer" as const, sdp: SAMPLE_SDP })),
    setLocalDescription: vi.fn(async () => {}),
    setRemoteDescription: vi.fn(async () => {}),
    getStats: vi.fn(async () => new Map() as unknown as RTCStatsReport),
    close: vi.fn(() => {
      fake.connectionState = "closed";
    }),
  };
  return fake;
}

describe("Chaos & Failure-Mode Simulation Suite", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ignores rapid interface flapping back to the original route and rebuilds once on a settled stale route", async () => {
    const connHandlers = new Map<string, () => void>();
    const conn = {
      type: "cellular",
      effectiveType: "4g",
      addEventListener: (t: string, cb: () => void) => connHandlers.set(t, cb),
      removeEventListener: (t: string) => connHandlers.delete(t),
    };
    const observer = new NetworkChangeObserver({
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

    let posts = 0;
    const fetchMock = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "OPTIONS") return new Response(null, { status: 204 });
      if (init?.method === "POST") {
        posts += 1;
        return new Response(SAMPLE_SDP, {
          status: 201,
          headers: { Location: `/test/home/whep/s-${posts}` },
        });
      }
      return new Response(null, { status: 200 });
    });

    const session = new MediaSession({
      streamKey: "peer",
      direction: "subscribe",
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/home/whep",
      networkObserver: observer,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createPeerConnection: () => {
        const pc = createFakePc();
        pc.setRemoteDescription.mockImplementation(async () => {
          pc.connectionState = "connected";
          pc.iceConnectionState = "connected";
          pc.onconnectionstatechange?.();
        });
        return pc as unknown as RTCPeerConnection;
      },
    });

    await session.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(posts).toBe(1);

    // 10 rapid interface flaps inside 500ms
    for (let i = 0; i < 10; i++) {
      conn.type = i % 2 === 0 ? "wifi" : "cellular";
      connHandlers.get("change")?.();
      await vi.advanceTimersByTimeAsync(50);
    }

    // Still waiting for debounce — zero extra POSTs yet
    expect(posts).toBe(1);

    // The interface settled back to cellular; no redundant rebuild.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(posts).toBe(1);
    conn.type = "wifi";
    connHandlers.get("change")?.();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(posts).toBe(2);

    await session.stop();
  });

  it("detects ICE handshake stuck forever in checking state (classic iOS Safari bug) and retries cleanly", async () => {
    const errors: Array<{ category: string; willRetry: boolean }> = [];
    let posts = 0;

    const fetchMock = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "OPTIONS") return new Response(null, { status: 204 });
      if (init?.method === "POST") {
        posts += 1;
        return new Response(SAMPLE_SDP, {
          status: 201,
          headers: { Location: `/test/dad/whep/stuck-${posts}` },
        });
      }
      return new Response(null, { status: 200 });
    });

    const reader = new WhepReader({
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/dad/whep",
      handshakeTimeoutMs: 5000,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createPeerConnection: () => {
        const pc = createFakePc();
        pc.iceConnectionState = "checking";
        pc.connectionState = "connecting";
        return pc as unknown as RTCPeerConnection;
      },
      onError: (e) => errors.push({ category: e.category, willRetry: e.willRetry }),
    });

    reader.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(posts).toBe(1);

    // Advance 5000ms -> handshake deadline fires -> classified as ICE_CONNECTIVITY_FAILURE + schedules retry
    await vi.advanceTimersByTimeAsync(5050);
    expect(errors[0]).toEqual({ category: "ICE_CONNECTIVITY_FAILURE", willRetry: true });

    await vi.advanceTimersByTimeAsync(1500);
    expect(posts).toBe(2);
    reader.close();
  });

  it("classifies DTLS failure accurately when connection fails AFTER ICE succeeded", async () => {
    const pc = createFakePc();
    const errors: string[] = [];

    const reader = new WhepReader({
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/dad/whep",
      autoReconnect: false,
      fetchImpl: vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "OPTIONS") return new Response(null, { status: 204 });
        if (init?.method === "POST") {
          return new Response(SAMPLE_SDP, {
            status: 201,
            headers: { Location: "/test/dad/whep/dtls-1" },
          });
        }
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
      createPeerConnection: () => pc as unknown as RTCPeerConnection,
      onError: (e) => errors.push(e.category),
    });

    reader.start();
    await vi.advanceTimersByTimeAsync(20);

    // ICE succeeds first, then DTLS handshake fails
    pc.iceConnectionState = "connected";
    pc.oniceconnectionstatechange?.();
    pc.connectionState = "failed";
    pc.onconnectionstatechange?.();

    expect(errors).toEqual(["DTLS_FAILURE"]);
    reader.close();
  });

  it("triggers recovery when Trickle ICE PATCH gets 404 (server restarted or evicted session)", async () => {
    const pc = createFakePc();
    const errors: string[] = [];

    const fetchMock = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "OPTIONS") return new Response(null, { status: 204 });
      if (init?.method === "POST") {
        return new Response(SAMPLE_SDP, {
          status: 201,
          headers: { Location: "/test/dad/whip/evicted-1" },
        });
      }
      if (init?.method === "PATCH") {
        return new Response("session not found", { status: 404 });
      }
      return new Response(null, { status: 200 });
    });

    const pub = new WhipPublisher({
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/dad/whip",
      getStream: () =>
        ({ getTracks: () => [{ kind: "audio", id: "a1" }] }) as unknown as MediaStream,
      trickleBatchMs: 10,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createPeerConnection: () => pc as unknown as RTCPeerConnection,
      onError: (e) => errors.push(e.category),
    });

    pub.start();
    await vi.advanceTimersByTimeAsync(20);

    pc.onicecandidate?.({
      candidate: { candidate: "candidate:1 1 udp 100 1.2.3.4 9000 typ srflx", sdpMLineIndex: 0, sdpMid: "0" },
    } as unknown as RTCPeerConnectionIceEvent);

    await vi.advanceTimersByTimeAsync(50);
    expect(errors).toContain("SIGNALING_FAILURE");
    expect(pub.lifecycleState).toBe("reconnecting");
    pub.close();
  });

  it("guarantees fault isolation across 3 concurrent sessions: Pocket 4 offline/failure never impacts voice call", async () => {
    const pcs: Record<string, ReturnType<typeof createFakePc>> = {};

    const makeFetch = (streamName: string) =>
      vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "OPTIONS") return new Response(null, { status: 204 });
        if (init?.method === "POST") {
          if (streamName === "pocket4") {
            return new Response("stream not found", { status: 404 });
          }
          return new Response(SAMPLE_SDP, {
            status: 201,
            headers: { Location: `/test/${streamName}/sec-1` },
          });
        }
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch;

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
    const dm = new MediaDeviceManager({
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [fakeTrack],
          getAudioTracks: () => [fakeTrack],
          getVideoTracks: () => [],
        }) as unknown as MediaStream),
      },
    });
    await dm.acquire({ preset: "audio-only" });

    const publishSession = new MediaSession({
      streamKey: "publish",
      direction: "publish",
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/home/whip",
      deviceManager: dm,
      fetchImpl: makeFetch("home"),
      createPeerConnection: () => {
        pcs.publish = createFakePc();
        return pcs.publish as unknown as RTCPeerConnection;
      },
    });

    const peerSession = new MediaSession({
      streamKey: "peer",
      direction: "subscribe",
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/dad/whep",
      fetchImpl: makeFetch("dad"),
      createPeerConnection: () => {
        pcs.peer = createFakePc();
        return pcs.peer as unknown as RTCPeerConnection;
      },
    });

    const pocket4Session = new MediaSession({
      streamKey: "pocket4",
      direction: "subscribe",
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/live/pocket4/whep",
      includeAudioTransceiver: false,
      fetchImpl: makeFetch("pocket4"),
      createPeerConnection: () => {
        pcs.pocket4 = createFakePc();
        return pcs.pocket4 as unknown as RTCPeerConnection;
      },
    });

    await Promise.all([publishSession.start(), peerSession.start(), pocket4Session.start()]);
    await vi.advanceTimersByTimeAsync(50);

    // Connect voice publish + peer
    for (const key of ["publish", "peer"] as const) {
      pcs[key].iceConnectionState = "connected";
      pcs[key].oniceconnectionstatechange?.();
      pcs[key].connectionState = "connected";
      pcs[key].onconnectionstatechange?.();
    }

    // Let Pocket 4 exhaust all 6 retries and reach failed state
    await vi.advanceTimersByTimeAsync(120_000);
    expect(pocket4Session.lifecycleState).toBe("failed");

    // Voice publish and peer call MUST remain completely unaffected with 0 reconnects!
    expect(publishSession.lifecycleState).toBe("connected");
    expect(peerSession.lifecycleState).toBe("connected");
    expect(publishSession.publisher?.totalReconnects).toBe(0);
    expect(peerSession.reader?.totalReconnects).toBe(0);

    await Promise.all([publishSession.stop(), peerSession.stop(), pocket4Session.stop()]);
    dm.release();
  });

  it("handles elevator blackout -> offline -> online -> 400 already publishing -> clean recovery with lastRecoveryMs", async () => {
    const winHandlers = new Map<string, () => void>();
    const observer = new NetworkChangeObserver({
      targets: {
        win: {
          addEventListener: (t: string, cb: () => void) => winHandlers.set(t, cb),
          removeEventListener: (t: string) => winHandlers.delete(t),
        } as unknown as Window,
        doc: {
          visibilityState: "visible",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        } as unknown as Document,
        connection: null,
      },
    });

    let postAttempt = 0;
    const pcs: Array<ReturnType<typeof createFakePc>> = [];
    const fetchMock = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "OPTIONS") return new Response(null, { status: 204 });
      if (init?.method === "POST") {
        postAttempt += 1;
        // Attempt 2 simulates elevator exit while MediaMTX still holds old slot (overridePublisher:false)
        if (postAttempt === 2) {
          return new Response('{"error":"someone is already publishing"}', { status: 400 });
        }
        return new Response(SAMPLE_SDP, {
          status: 201,
          headers: { Location: `/test/dad/whip/e-${postAttempt}` },
        });
      }
      return new Response(null, { status: 200 });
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
    const dm = new MediaDeviceManager({
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [fakeTrack],
          getAudioTracks: () => [fakeTrack],
          getVideoTracks: () => [],
        }) as unknown as MediaStream),
      },
    });
    await dm.acquire({ preset: "audio-only" });

    const session = new MediaSession({
      streamKey: "publish",
      direction: "publish",
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/dad/whip",
      deviceManager: dm,
      networkObserver: observer,
      disconnectedGraceMs: 2000,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createPeerConnection: () => {
        const pc = createFakePc();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await session.start();
    await vi.advanceTimersByTimeAsync(20);
    pcs[0].iceConnectionState = "connected";
    pcs[0].oniceconnectionstatechange?.();
    pcs[0].connectionState = "connected";
    pcs[0].onconnectionstatechange?.();
    expect(session.healthSummary.firstConnectMs).not.toBeNull();

    // Enter elevator: ICE disconnects for > 2s -> triggers retry attempt #2 (hits 400 already publishing)
    pcs[0].iceConnectionState = "disconnected";
    pcs[0].oniceconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(3500);
    expect(postAttempt).toBe(2);

    // 1.5s fast retry -> attempt #3 succeeds!
    await vi.advanceTimersByTimeAsync(1600);
    expect(postAttempt).toBe(3);

    const latestPc = pcs.at(-1)!;
    latestPc.iceConnectionState = "connected";
    latestPc.oniceconnectionstatechange?.();
    latestPc.connectionState = "connected";
    latestPc.onconnectionstatechange?.();

    expect(session.lifecycleState).toBe("connected");
    expect(session.healthSummary.lastRecoveryMs).not.toBeNull();

    await session.stop();
    dm.release();
  });
});

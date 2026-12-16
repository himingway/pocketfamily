import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

function createFakePC() {
  const senders: Array<{
    kind: string;
    track: MediaStreamTrack | null;
    params: RTCRtpSendParameters;
    replaceTrack: ReturnType<typeof vi.fn>;
    getParameters: ReturnType<typeof vi.fn>;
    setParameters: ReturnType<typeof vi.fn>;
  }> = [];

  const fake = {
    connectionState: "new" as RTCPeerConnectionState,
    iceConnectionState: "new" as RTCIceConnectionState,
    iceGatheringState: "new" as RTCIceGatheringState,
    signalingState: "stable" as RTCSignalingState,
    onicecandidate: null as ((ev: RTCPeerConnectionIceEvent) => void) | null,
    oniceconnectionstatechange: null as (() => void) | null,
    onconnectionstatechange: null as (() => void) | null,
    ontrack: null as ((ev: RTCTrackEvent) => void) | null,
    addTrack: vi.fn((track: MediaStreamTrack) => {
      const sender = {
        kind: track.kind,
        track: track as MediaStreamTrack | null,
        params: { encodings: [{}] } as unknown as RTCRtpSendParameters,
        replaceTrack: vi.fn(async (next: MediaStreamTrack | null) => {
          sender.track = next;
        }),
        getParameters: vi.fn(() => sender.params),
        setParameters: vi.fn(async (p: RTCRtpSendParameters) => {
          sender.params = p;
        }),
      };
      senders.push(sender);
      return sender as unknown as RTCRtpSender;
    }),
    addTransceiver: vi.fn(() => ({ sender: { track: null }, receiver: {} }) as unknown as RTCRtpTransceiver),
    getTransceivers: vi.fn(() => []),
    getSenders: vi.fn(() => senders as unknown as RTCRtpSender[]),
    createOffer: vi.fn(async () => ({ type: "offer" as const, sdp: SAMPLE_SDP })),
    setLocalDescription: vi.fn(async () => {}),
    setRemoteDescription: vi.fn(async () => {}),
    close: vi.fn(() => {
      fake.connectionState = "closed";
    }),
    _senders: senders,
  };
  return fake;
}

describe("WhipPublisher & WhepReader hardened lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("batches Trickle ICE strictly after setRemoteDescription, prioritizes audio, and keeps videoSender across replaceTrack(null)", async () => {
    const patchBodies: string[] = [];
    const methods: string[] = [];
    const fakePc = createFakePC();

    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const m = init?.method ?? "GET";
      methods.push(m);
      if (m === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { Link: '<stun:192.0.2.123:3478>; rel="ice-server"' },
        });
      }
      if (m === "POST") {
        // Two candidates arrive BEFORE setRemoteDescription completes
        fakePc.onicecandidate?.({
          candidate: { candidate: "candidate:1 1 udp 100 1.1.1.1 5000 typ srflx", sdpMLineIndex: 0, sdpMid: "0" },
        } as unknown as RTCPeerConnectionIceEvent);
        fakePc.onicecandidate?.({
          candidate: { candidate: "candidate:2 1 udp 90 192.168.1.2 5001 typ host", sdpMLineIndex: 0, sdpMid: "0" },
        } as unknown as RTCPeerConnectionIceEvent);
        return new Response(SAMPLE_SDP, {
          status: 201,
          headers: { Location: "/test/dad/whip/sec-1", ID: "id-1" },
        });
      }
      if (m === "PATCH") {
        patchBodies.push(String(init?.body ?? ""));
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 200 });
    });

    const audioTrack = { kind: "audio", id: "a1", label: "mic" } as MediaStreamTrack;
    const videoTrack = { kind: "video", id: "v1", label: "front" } as MediaStreamTrack;
    const fakeStream = { getTracks: () => [audioTrack, videoTrack] } as unknown as MediaStream;

    const pub = new WhipPublisher({
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/dad/whip",
      getStream: () => fakeStream,
      trickleBatchMs: 50,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createPeerConnection: () => fakePc as unknown as RTCPeerConnection,
    });

    pub.start();
    await vi.advanceTimersByTimeAsync(100);

    // Both candidates were coalesced into ONE single PATCH after setRemoteDescription
    expect(methods).toEqual(["OPTIONS", "POST", "PATCH"]);
    expect(patchBodies).toHaveLength(1);
    expect(patchBodies[0]).toContain("candidate:1");
    expect(patchBodies[0]).toContain("candidate:2");

    // Simulate connected -> audio priority high, video priority low
    fakePc.iceConnectionState = "connected";
    fakePc.oniceconnectionstatechange?.();
    fakePc.connectionState = "connected";
    fakePc.onconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(10);

    expect(fakePc._senders[0].params.encodings[0].priority).toBe("high");
    expect(fakePc._senders[1].params.encodings[0].priority).toBe("low");

    // Persistent videoSender survives replaceVideoTrack(null) -> replaceVideoTrack(newTrack)
    const rearTrack = { kind: "video", id: "v2", label: "rear" } as MediaStreamTrack;
    expect(await pub.replaceVideoTrack(null)).toBe(true);
    expect(await pub.replaceVideoTrack(rearTrack)).toBe(true);
    expect(fakePc._senders[1].track).toBe(rearTrack);

    pub.close();
    expect(methods.at(-1)).toBe("DELETE");
  });

  it("auto-rebuilds when ICE remains disconnected past 3s grace timer (T12 fix), but ignores brief 1s blip", async () => {
    const pcs: Array<ReturnType<typeof createFakePC>> = [];
    let postCount = 0;

    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "OPTIONS") return new Response(null, { status: 204 });
      if (init?.method === "POST") {
        postCount += 1;
        return new Response(SAMPLE_SDP, {
          status: 201,
          headers: { Location: `/test/home/whep/s-${postCount}` },
        });
      }
      return new Response(null, { status: 200 });
    });

    const reader = new WhepReader({
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/home/whep",
      disconnectedGraceMs: 3000,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createPeerConnection: () => {
        const pc = createFakePC();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    reader.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(postCount).toBe(1);

    // Connect first
    pcs[0].iceConnectionState = "connected";
    pcs[0].oniceconnectionstatechange?.();
    pcs[0].connectionState = "connected";
    pcs[0].onconnectionstatechange?.();

    // Brief 1s disconnected blip recovers -> MUST NOT rebuild
    pcs[0].iceConnectionState = "disconnected";
    pcs[0].oniceconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(1000);
    pcs[0].iceConnectionState = "connected";
    pcs[0].oniceconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(3000);
    expect(postCount).toBe(1);

    // Sustained 3s disconnected -> MUST teardown + schedule rebuild
    pcs[0].iceConnectionState = "disconnected";
    pcs[0].oniceconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(3000);
    expect(reader.lifecycleState).toBe("reconnecting");

    // Advance past retry backoff -> fresh session #2 created
    await vi.advanceTimersByTimeAsync(2000);
    expect(postCount).toBe(2);

    reader.close();
  });

  it("retries promptly (1.5s) on MediaMTX overridePublisher:false 400 already publishing", async () => {
    let attempts = 0;
    const fakePc = createFakePC();
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "OPTIONS") return new Response(null, { status: 204 });
      if (init?.method === "POST") {
        attempts += 1;
        if (attempts === 1) {
          return new Response('{"error":"someone is already publishing to path test/dad"}', {
            status: 400,
          });
        }
        return new Response(SAMPLE_SDP, {
          status: 201,
          headers: { Location: "/test/dad/whip/sec-ok" },
        });
      }
      return new Response(null, { status: 200 });
    });

    const audioTrack = { kind: "audio", id: "a1", label: "mic" } as MediaStreamTrack;
    const pub = new WhipPublisher({
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/dad/whip",
      getStream: () => ({ getTracks: () => [audioTrack] }) as unknown as MediaStream,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createPeerConnection: () => fakePc as unknown as RTCPeerConnection,
    });

    pub.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(attempts).toBe(1);
    expect(pub.lifecycleState).toBe("reconnecting");

    await vi.advanceTimersByTimeAsync(1600);
    expect(attempts).toBe(2);

    pub.close();
  });

  it("aborts all in-flight fetches on close(), cleans up zombie POST session, and coalesces back-to-back WHEP ontrack events", async () => {
    const signals: AbortSignal[] = [];
    const calls: string[] = [];
    let resolvePost!: (r: Response) => void;
    const fakePc = createFakePC();

    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const m = init?.method ?? "GET";
      calls.push(m);
      if (init?.signal) signals.push(init.signal);
      if (m === "OPTIONS") return Promise.resolve(new Response(null, { status: 204 }));
      if (m === "POST") {
        return new Promise<Response>((res) => {
          resolvePost = res;
        });
      }
      return Promise.resolve(new Response(null, { status: 200 }));
    });

    const pub = new WhipPublisher({
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/dad/whip",
      getStream: () =>
        ({ getTracks: () => [{ kind: "audio", id: "a1" }] }) as unknown as MediaStream,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createPeerConnection: () => fakePc as unknown as RTCPeerConnection,
    });

    pub.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(calls).toEqual(["OPTIONS", "POST"]);

    // Close mid-POST -> signal aborted AND late 201 immediately sends zombie DELETE
    pub.close();
    expect(signals.at(-1)?.aborted).toBe(true);

    resolvePost(
      new Response(SAMPLE_SDP, {
        status: 201,
        headers: { Location: "/test/dad/whip/zombie-1" },
      }),
    );
    await vi.advanceTimersByTimeAsync(20);
    expect(calls).toEqual(["OPTIONS", "POST", "DELETE"]);

    // Verify 401 stops immediately without retry + WHEP ontrack coalescing
    const onError = vi.fn();
    const unauthorizedReader = new WhepReader({
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/live/pocket4/whep",
      fetchImpl: vi.fn(async () => new Response("denied", { status: 401 })) as unknown as typeof fetch,
      onError,
    });
    unauthorizedReader.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ category: "AUTH_FAILURE", willRetry: false }),
    );
    expect(unauthorizedReader.lifecycleState).toBe("failed");

    // Verify back-to-back video + audio ontrack coalesce into single onStreamReady callback
    const readerPc = createFakePC();
    const onStreamReady = vi.fn();
    const okReader = new WhepReader({
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/home/whep",
      fetchImpl: vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "OPTIONS") return new Response(null, { status: 204 });
        if (init?.method === "POST") {
          return new Response(SAMPLE_SDP, {
            status: 201,
            headers: { Location: "/test/home/whep/ok-1" },
          });
        }
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
      createPeerConnection: () => readerPc as unknown as RTCPeerConnection,
      onStreamReady,
    });
    okReader.start();
    await vi.advanceTimersByTimeAsync(10);

    const tracks: MediaStreamTrack[] = [];
    const sharedStream = {
      getTracks: () => tracks,
      addTrack: (t: MediaStreamTrack) => {
        tracks.push(t);
      },
    } as unknown as MediaStream;

    readerPc.ontrack?.({
      track: { kind: "video", id: "v1" },
      streams: [sharedStream],
    } as unknown as RTCTrackEvent);
    readerPc.ontrack?.({
      track: { kind: "audio", id: "a1" },
      streams: [sharedStream],
    } as unknown as RTCTrackEvent);

    await vi.advanceTimersByTimeAsync(40);
    expect(onStreamReady).toHaveBeenCalledTimes(1);
    okReader.close();
  });

  it("preserves WHIP PeerConnection when ICE is disconnected while backgrounded (deferRebuildWhileHidden)", async () => {
    const originalDoc = (globalThis as { document?: unknown }).document;
    Object.defineProperty(globalThis, "document", {
      value: { visibilityState: "hidden" },
      configurable: true,
    });

    try {
      const fakePc = createFakePC();
      let postCount = 0;
      let deleteCount = 0;
      const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "OPTIONS") return new Response(null, { status: 204 });
        if (init?.method === "POST") {
          postCount += 1;
          return new Response(SAMPLE_SDP, {
            status: 201,
            headers: { Location: "/call/dad/whip/sec-bg-1" },
          });
        }
        if (init?.method === "DELETE") {
          deleteCount += 1;
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 204 });
      });

      const audioTrack = { kind: "audio", id: "a-bg", label: "mic" } as MediaStreamTrack;
      const pub = new WhipPublisher({
        endpointUrl: "/api/rtc/whip/call/dad",
        getStream: () => ({ getTracks: () => [audioTrack] }) as unknown as MediaStream,
        disconnectedGraceMs: 2000,
        deleteOnPageHide: false,
        deferRebuildWhileHidden: true,
        fetchImpl: fetchMock as unknown as typeof fetch,
        createPeerConnection: () => fakePc as unknown as RTCPeerConnection,
      });

      pub.start();
      await vi.advanceTimersByTimeAsync(50);
      fakePc.iceConnectionState = "connected";
      fakePc.oniceconnectionstatechange?.();
      fakePc.connectionState = "connected";
      fakePc.onconnectionstatechange?.();
      expect(pub.lifecycleState).toBe("connected");

      // Transient ICE disconnected while iPhone is locked/hidden -> MUST NOT teardown or DELETE!
      fakePc.iceConnectionState = "disconnected";
      fakePc.oniceconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(5000);
      expect(postCount).toBe(1);
      expect(deleteCount).toBe(0);
      expect(pub.lifecycleState).toBe("connected");

      pub.close();
      expect(deleteCount).toBe(1);
    } finally {
      if (originalDoc === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        Object.defineProperty(globalThis, "document", {
          value: originalDoc,
          configurable: true,
        });
      }
    }
  });

  it("drops a stale microphone stream when intentional mute lands during WHIP OPTIONS", async () => {
    const fakePc = createFakePC();
    const mic = { kind: "audio", readyState: "live" } as MediaStreamTrack;
    let stream = { getTracks: () => [mic] } as unknown as MediaStream | null;
    let releaseOptions!: (response: Response) => void;
    const options = new Promise<Response>((resolve) => { releaseOptions = resolve; });
    const fetchMock = vi.fn(() => options);
    const pub = new WhipPublisher({
      endpointUrl: "https://example.invalid/call/dad/whip",
      getStream: () => stream,
      allowEmptyStream: () => stream === null,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createPeerConnection: () => fakePc as unknown as RTCPeerConnection,
    });

    pub.start();
    stream = null;
    releaseOptions(new Response(null, { status: 204 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(fakePc.addTrack).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(pub.lifecycleState).toBe("idle");
    pub.close();
  });

});

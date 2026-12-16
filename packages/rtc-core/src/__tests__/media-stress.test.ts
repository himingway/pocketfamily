import { describe, expect, it, vi } from "vitest";
import { MediaDeviceManager } from "../MediaDeviceManager";
import { MediaSession } from "../MediaSession";

const SAMPLE_SDP = [
  "v=0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 0.0.0.0",
  "a=ice-ufrag:u1",
  "a=ice-pwd:p1",
  "a=mid:0",
  "a=rtpmap:111 opus/48000/2",
].join("\r\n");

function makeTrack(kind: "audio" | "video", id: string, deviceId: string) {
  let state: MediaStreamTrackState = "live";
  const listeners = new Map<string, Set<() => void>>();
  return {
    kind,
    id,
    label: `${kind}-${id}`,
    enabled: true,
    muted: false,
    get readyState() {
      return state;
    },
    stop: vi.fn(() => {
      state = "ended";
    }),
    getSettings: () => ({ deviceId }),
    addEventListener: (t: string, fn: () => void) => {
      const s = listeners.get(t) ?? new Set();
      s.add(fn);
      listeners.set(t, s);
    },
    removeEventListener: (t: string, fn: () => void) => {
      listeners.get(t)?.delete(fn);
    },
    triggerEnded: () => {
      state = "ended";
      listeners.get("ended")?.forEach((fn) => fn());
    },
  };
}

function makeStream(tracks: ReturnType<typeof makeTrack>[]) {
  const list = [...tracks];
  return {
    getTracks: () => [...list],
    getAudioTracks: () => list.filter((t) => t.kind === "audio"),
    getVideoTracks: () => list.filter((t) => t.kind === "video"),
    addTrack: (t: ReturnType<typeof makeTrack>) => list.push(t),
    removeTrack: (t: ReturnType<typeof makeTrack>) => {
      const i = list.indexOf(t);
      if (i >= 0) list.splice(i, 1);
    },
  } as unknown as MediaStream;
}

describe("MediaDeviceManager & Track Recovery Stress Suite", () => {
  it("falls back cleanly from exact facingMode -> enumerateDevices deviceId -> ideal", async () => {
    const attempts: string[] = [];
    const getUserMedia = vi.fn(async (c: MediaStreamConstraints) => {
      if (c.audio) {
        return makeStream([
          makeTrack("audio", "a1", "mic-1"),
          makeTrack("video", "v1", "cam-front"),
        ]);
      }
      const v = c.video as MediaTrackConstraints;
      if (v.facingMode && typeof v.facingMode === "object" && "exact" in v.facingMode) {
        attempts.push("exact");
        throw new Error("OverconstrainedError");
      }
      if (v.deviceId && typeof v.deviceId === "object" && "exact" in v.deviceId) {
        attempts.push(`deviceId:${String(v.deviceId.exact)}`);
        return makeStream([makeTrack("video", "v2", String(v.deviceId.exact))]);
      }
      attempts.push("ideal");
      return makeStream([makeTrack("video", "v3", "cam-fallback")]);
    });

    const enumerateDevices = vi.fn(async () => [
      { kind: "videoinput", deviceId: "cam-front", label: "Front Camera" } as MediaDeviceInfo,
      { kind: "videoinput", deviceId: "cam-rear", label: "Back Camera" } as MediaDeviceInfo,
    ]);

    const mgr = new MediaDeviceManager({
      mediaDevices: { getUserMedia, enumerateDevices },
      cameraReleaseDelayMs: 0,
    });
    await mgr.acquire({ preset: "480p", facingMode: "user" });

    const next = await mgr.switchCamera({
      onDetachVideoTrack: async () => {},
      onAttachVideoTrack: async () => {},
    });

    expect(next).toBe("environment");
    expect(attempts).toEqual(["exact", "deviceId:cam-rear"]);
    mgr.release();
  });

  it("blocks concurrent double switchCamera calls and refuses camera switch in audio-only mode", async () => {
    const getUserMedia = vi.fn(async (c: MediaStreamConstraints) => {
      if (c.audio && !c.video) {
        return makeStream([makeTrack("audio", "a1", "mic-1")]);
      }
      return makeStream([
        makeTrack("audio", "a1", "mic-1"),
        makeTrack("video", "v1", "cam-1"),
      ]);
    });

    const mgr = new MediaDeviceManager({
      mediaDevices: { getUserMedia },
      cameraReleaseDelayMs: 25,
    });

    await mgr.acquire({ preset: "audio-only" });
    await expect(
      mgr.switchCamera({
        onDetachVideoTrack: async () => {},
        onAttachVideoTrack: async () => {},
      }),
    ).rejects.toThrow("audio-only");

    await mgr.acquire({ preset: "480p" });
    const first = mgr.switchCamera({
      onDetachVideoTrack: async () => {},
      onAttachVideoTrack: async () => {},
    });
    await expect(
      mgr.switchCamera({
        onDetachVideoTrack: async () => {},
        onAttachVideoTrack: async () => {},
      }),
    ).rejects.toThrow("already in progress");
    await first;
    mgr.release();
  });

  it("stops 100% of tracks across 10 consecutive acquire/release cycles with zero leaks", async () => {
    const createdTracks: Array<ReturnType<typeof makeTrack>> = [];
    const mgr = new MediaDeviceManager({
      mediaDevices: {
        getUserMedia: vi.fn(async () => {
          const a = makeTrack("audio", `a-${createdTracks.length}`, "mic");
          const v = makeTrack("video", `v-${createdTracks.length}`, "cam");
          createdTracks.push(a, v);
          return makeStream([a, v]);
        }),
      },
    });

    for (let i = 0; i < 10; i++) {
      await mgr.acquire({ preset: "480p" });
      mgr.release();
    }

    expect(createdTracks).toHaveLength(20);
    expect(createdTracks.every((t) => t.readyState === "ended")).toBe(true);
    expect(createdTracks.every((t) => t.stop.mock.calls.length === 1)).toBe(true);
  });

  it("MediaSession automatically re-acquires ended iOS audio track and rebuilds WHIP with LIVE track", async () => {
    let call = 0;
    const tracks: Array<ReturnType<typeof makeTrack>> = [];
    const reacquiredStreams: MediaStream[] = [];
    let postCount = 0;

    const dm = new MediaDeviceManager({
      mediaDevices: {
        getUserMedia: vi.fn(async () => {
          call += 1;
          const t = makeTrack("audio", `mic-${call}`, "bt-headset");
          tracks.push(t);
          return makeStream([t]);
        }),
      },
    });
    await dm.acquire({ preset: "audio-only" });

    const addedTrackIds: string[] = [];
    const session = new MediaSession({
      streamKey: "publish",
      direction: "publish",
      endpointUrl: "https://pf-m0.pocketfamily.example:9443/test/dad/whip",
      deviceManager: dm,
      onStreamReacquired: (s) => reacquiredStreams.push(s),
      fetchImpl: vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "OPTIONS") return new Response(null, { status: 204 });
        if (init?.method === "POST") {
          postCount += 1;
          return new Response(SAMPLE_SDP, {
            status: 201,
            headers: { Location: `/test/dad/whip/t-${postCount}` },
          });
        }
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
      createPeerConnection: () =>
        ({
          connectionState: "connected",
          iceConnectionState: "connected",
          iceGatheringState: "complete",
          signalingState: "stable",
          onicecandidate: null,
          oniceconnectionstatechange: null,
          onconnectionstatechange: null,
          addTrack: vi.fn((track: MediaStreamTrack) => {
            addedTrackIds.push(`${track.id}:${track.readyState}`);
            return {
              replaceTrack: vi.fn(),
              getParameters: () => ({ encodings: [{}] }),
              setParameters: vi.fn(async () => {}),
            };
          }),
          getTransceivers: vi.fn(() => []),
          getSenders: vi.fn(() => []),
          createOffer: vi.fn(async () => ({ type: "offer", sdp: SAMPLE_SDP })),
          setLocalDescription: vi.fn(async () => {}),
          setRemoteDescription: vi.fn(async () => {}),
          getStats: vi.fn(async () => new Map() as unknown as RTCStatsReport),
          close: vi.fn(),
        }) as unknown as RTCPeerConnection,
    });

    await session.start();
    await vi.waitFor(() => expect(addedTrackIds).toEqual(["mic-1:live"]));

    // Simulate Bluetooth headset disconnect / iOS phone call ending mic-1
    tracks[0].triggerEnded();
    await session.handleLocalTrackEnded("audio");

    await vi.waitFor(() => {
      expect(addedTrackIds.at(-1)).toBe("mic-2:live");
      expect(postCount).toBe(2);
    });
    expect(reacquiredStreams).toHaveLength(1);
    expect(session.healthSummary.trackEndedCount).toBe(1);

    await session.stop();
    dm.release();
  });
});

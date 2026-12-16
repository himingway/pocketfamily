import { describe, expect, it, vi } from "vitest";
import { MediaDeviceManager } from "../MediaDeviceManager";

interface FakeTrack extends MediaStreamTrack {
  _triggerEnded: () => void;
}

function makeFakeTrack(kind: "audio" | "video", id: string, label: string): FakeTrack {
  const listeners = new Map<string, Set<() => void>>();
  let state: MediaStreamTrackState = "live";
  const track = {
    kind,
    id,
    label,
    enabled: true,
    muted: false,
    get readyState() {
      return state;
    },
    stop: vi.fn(() => {
      state = "ended";
    }),
    getSettings: () => ({ deviceId: `dev-${id}` }),
    addEventListener: (type: string, fn: () => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, fn: () => void) => {
      listeners.get(type)?.delete(fn);
    },
    _triggerEnded: () => {
      state = "ended";
      for (const fn of listeners.get("ended") ?? []) {
        fn();
      }
    },
  };
  return track as unknown as FakeTrack;
}

function makeFakeStream(tracks: MediaStreamTrack[]): MediaStream {
  const list = [...tracks];
  return {
    getTracks: () => [...list],
    getAudioTracks: () => list.filter((t) => t.kind === "audio"),
    getVideoTracks: () => list.filter((t) => t.kind === "video"),
    addTrack: (t: MediaStreamTrack) => list.push(t),
    removeTrack: (t: MediaStreamTrack) => {
      const idx = list.indexOf(t);
      if (idx >= 0) list.splice(idx, 1);
    },
  } as unknown as MediaStream;
}

describe("MediaDeviceManager (T03 camera switch & iOS track.onended recovery)", () => {
  it("executes strict serial detach -> stop -> open -> attach across 5 consecutive camera flips", async () => {
    const order: string[] = [];
    let nextId = 1;
    let activeVideoTrack: FakeTrack | null = null;

    const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
      const tracks: MediaStreamTrack[] = [];
      if (constraints.audio) {
        tracks.push(makeFakeTrack("audio", `a${nextId++}`, "mic"));
      }
      if (constraints.video) {
        // Assert previous camera was ALREADY stopped before opening opposite lens (Android Camera2 HAL)
        if (activeVideoTrack) {
          expect(activeVideoTrack.readyState).toBe("ended");
        }
        const facing =
          typeof constraints.video === "object"
            ? JSON.stringify(constraints.video.facingMode)
            : "default";
        order.push(`open:${facing}`);
        activeVideoTrack = makeFakeTrack("video", `v${nextId++}`, `cam-${facing}`);
        const origStop = activeVideoTrack.stop;
        activeVideoTrack.stop = vi.fn(() => {
          order.push(`stop:${activeVideoTrack?.id}`);
          origStop();
        });
        tracks.push(activeVideoTrack);
      }
      return makeFakeStream(tracks);
    });

    const mgr = new MediaDeviceManager({
      mediaDevices: { getUserMedia },
      cameraReleaseDelayMs: 0,
    });

    await mgr.acquire({ preset: "480p", facingMode: "user" });
    order.length = 0;

    // 5 consecutive flips: user -> environment -> user -> environment -> user -> environment
    for (let i = 0; i < 5; i++) {
      await mgr.switchCamera({
        onDetachVideoTrack: async () => {
          order.push("detach:null");
        },
        onAttachVideoTrack: async (track) => {
          order.push(`attach:${track.id}`);
        },
      });
    }

    expect(mgr.currentFacingMode).toBe("environment");
    // Verify very first flip order: detach -> stop -> open(exact environment) -> attach
    expect(order.slice(0, 4)).toEqual([
      "detach:null",
      "stop:v2",
      'open:{"exact":"environment"}',
      "attach:v3",
    ]);
    // Verify second flip back to front (T03 regression!) followed exact same safe order
    expect(order.slice(4, 8)).toEqual([
      "detach:null",
      "stop:v3",
      'open:{"exact":"user"}',
      "attach:v4",
    ]);

    mgr.release();
    expect(mgr.currentStream).toBeNull();
  });

  it("re-acquires media when iOS ends an audio track and preserves mute state", async () => {
    let call = 0;
    const onTrackEnded = vi.fn();
    let firstAudio!: FakeTrack;

    const mgr = new MediaDeviceManager({
      mediaDevices: {
        getUserMedia: vi.fn(async () => {
          call += 1;
          const audio = makeFakeTrack("audio", `a${call}`, `mic-${call}`);
          if (call === 1) firstAudio = audio;
          return makeFakeStream([audio]);
        }),
      },
      onTrackEnded,
    });

    await mgr.acquire({ preset: "audio-only" });
    mgr.setAudioMuted(true);

    // Simulate iOS cellular phone call ending Safari mic track
    firstAudio._triggerEnded();
    expect(onTrackEnded).toHaveBeenCalledWith("audio", firstAudio);
    expect(mgr.hasEndedTrack()).toBe(true);

    const res = await mgr.reacquireIfEnded();
    expect(res.reacquired).toBe(true);
    expect(mgr.hasEndedTrack()).toBe(false);
    expect(res.stream?.getAudioTracks()[0].enabled).toBe(false); // Preserved muted state
  });

  it("rolls back to previous camera cleanly when target lens throws NotReadableError", async () => {
    let id = 1;
    const attachedIds: string[] = [];

    const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
      if (constraints.audio) {
        return makeFakeStream([
          makeFakeTrack("audio", `a${id++}`, "mic"),
          makeFakeTrack("video", `v${id++}`, "front-initial"),
        ]);
      }
      const v = constraints.video as MediaTrackConstraints;
      const facing = JSON.stringify(v.facingMode);
      if (facing.includes("environment")) {
        throw new Error("NotReadableError: camera busy");
      }
      return makeFakeStream([makeFakeTrack("video", `v${id++}`, "front-restored")]);
    });

    const mgr = new MediaDeviceManager({
      mediaDevices: { getUserMedia },
      cameraReleaseDelayMs: 0,
    });
    await mgr.acquire({ preset: "480p", facingMode: "user" });

    await expect(
      mgr.switchCamera({
        onDetachVideoTrack: async () => {},
        onAttachVideoTrack: async (track) => {
          attachedIds.push(track.id);
        },
      }),
    ).rejects.toThrow("NotReadableError");

    // Facing mode stays "user" and restored track was re-attached (never stuck black)
    expect(mgr.currentFacingMode).toBe("user");
    expect(attachedIds).toHaveLength(1);
    expect(mgr.currentStream?.getVideoTracks()).toHaveLength(1);
  });

  it("does not recapture an absent external mic, and recovers ended camera video only", async () => {
    const old = makeFakeTrack("video", "old", "old camera");
    const fresh = makeFakeTrack("video", "new", "new camera");
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(makeFakeStream([old]))
      .mockResolvedValueOnce(makeFakeStream([fresh]));
    const mgr = new MediaDeviceManager({ mediaDevices: { getUserMedia } });
    mgr.bindExternalAudioTrack(null);
    expect(await mgr.reacquireIfEnded()).toEqual({ reacquired: false, stream: null });
    expect(getUserMedia).not.toHaveBeenCalled();
    await mgr.acquireVideoOnly("480p");
    old._triggerEnded();
    const result = await mgr.reacquireIfEnded();
    expect(result.reacquired).toBe(true);
    expect(result.stream?.getVideoTracks()).toEqual([fresh]);
    expect(result.stream?.getAudioTracks()).toEqual([]);
    expect(getUserMedia.mock.calls.map(([constraints]) => constraints.audio)).toEqual([false, false]);
  });


  it("stops a camera result that arrives after the call released capture", async () => {
    const mic = makeFakeTrack("audio", "mic", "mic");
    const original = makeFakeTrack("video", "front", "front");
    const late = makeFakeTrack("video", "rear", "rear");
    let resolve!: (stream: MediaStream) => void;
    let requested!: () => void;
    const started = new Promise<void>((r) => { requested = r; });
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(makeFakeStream([mic, original]))
      .mockImplementationOnce(() => {
        requested();
        return new Promise<MediaStream>((r) => { resolve = r; });
      });
    const mgr = new MediaDeviceManager({ mediaDevices: { getUserMedia }, cameraReleaseDelayMs: 0 });
    await mgr.acquire({ preset: "480p" });
    const attach = vi.fn(async () => {});
    const flip = mgr.switchCamera({ onDetachVideoTrack: async () => {}, onAttachVideoTrack: attach });
    await started;
    mgr.release();
    resolve(makeFakeStream([late]));
    await expect(flip).rejects.toThrow("Camera switch cancelled");
    expect(late.readyState).toBe("ended");
    expect(attach).not.toHaveBeenCalled();
    expect(mgr.currentStream).toBeNull();
    expect(mgr.isSwitchingCamera).toBe(false);
  });

});

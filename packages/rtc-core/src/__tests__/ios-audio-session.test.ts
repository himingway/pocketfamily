import { describe, expect, it, vi } from "vitest";
import { AudioSessionManager, type AudioElementLike } from "../ios-audio-session";

function createFakeAudioElement(playImpl?: () => Promise<void>): {
  el: AudioElementLike;
  emit: (event: string) => void;
  playSpy: ReturnType<typeof vi.fn>;
  pauseSpy: ReturnType<typeof vi.fn>;
} {
  const listeners = new Map<string, Set<() => void>>();
  const playSpy = vi.fn(async () => {
    if (playImpl) {
      await playImpl();
    }
    el.paused = false;
    emit("playing");
  });
  const pauseSpy = vi.fn(() => {
    el.paused = true;
  });

  const emit = (event: string) => {
    for (const fn of listeners.get(event) ?? []) {
      fn();
    }
  };

  const el: AudioElementLike = {
    autoplay: false,
    playsInline: false,
    muted: false,
    paused: true,
    ended: false,
    readyState: 4,
    srcObject: null,
    play: playSpy,
    pause: pauseSpy,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };

  return { el, emit, playSpy, pauseSpy };
}

function createFakeMediaStream(audioTrackIds: string[]): MediaStream {
  const tracks = audioTrackIds.map(
    (id) =>
      ({
        id,
        kind: "audio",
        readyState: "live",
        enabled: true,
        muted: false,
        label: `remote-${id}`,
      }) as unknown as MediaStreamTrack,
  );
  return {
    getAudioTracks: () => tracks,
    getVideoTracks: () => [],
    getTracks: () => tracks,
  } as unknown as MediaStream;
}

describe("AudioSessionManager (iOS AudioSession + Persistent HTMLAudioElement)", () => {
  it("detects navigator.audioSession, sets play-and-record during call, and restores auto on hangup", async () => {
    const deviceListeners = new Set<() => void>();
    const sessionListeners = new Set<() => void>();
    const fakeAudioSession = {
      type: "auto",
      state: "active",
      addEventListener: (_t: string, fn: () => void) => sessionListeners.add(fn),
      removeEventListener: (_t: string, fn: () => void) => sessionListeners.delete(fn),
    };
    const fakeNav = {
      audioSession: fakeAudioSession,
      mediaDevices: {
        addEventListener: (_t: string, fn: () => void) => deviceListeners.add(fn),
        removeEventListener: (_t: string, fn: () => void) => deviceListeners.delete(fn),
      },
    } as unknown as Navigator & { audioSession: typeof fakeAudioSession };

    let createdCount = 0;
    const fakeAudio = createFakeAudioElement();
    const interruptions: string[] = [];
    const onDeviceChange = vi.fn();

    const mgr = new AudioSessionManager({
      navigatorLike: fakeNav,
      createAudioElement: () => {
        createdCount += 1;
        return fakeAudio.el;
      },
      onPlaybackInterrupted: (cause) => interruptions.push(cause),
      onDeviceChange,
    });

    expect(mgr.audioSessionSupported).toBe(true);
    const act = mgr.activateForCall();
    expect(act.appliedPlayAndRecord).toBe(true);
    expect(fakeAudioSession.type).toBe("play-and-record");
    expect(createdCount).toBe(1);

    // Attaching same remote track twice reuses singleton HTMLAudioElement (no duplicate audio)
    const stream = createFakeMediaStream(["aud-1"]);
    await mgr.attachRemoteStream(stream);
    await mgr.attachRemoteStream(stream);
    expect(createdCount).toBe(1);
    expect(fakeAudio.el.muted).toBe(false);
    expect(fakeAudio.el.paused).toBe(false);

    // Unexpected pause while stream attached fires interruption
    fakeAudio.el.paused = true;
    fakeAudio.emit("pause");
    expect(interruptions).toContain("audio_playback_paused");

    // Device change (e.g. AirPods connect/disconnect) notifies caller
    for (const fn of deviceListeners) fn();
    expect(onDeviceChange).toHaveBeenCalledTimes(1);

    // Intentional detach does NOT fire false interruption
    interruptions.length = 0;
    mgr.deactivateCallSession();
    fakeAudio.emit("pause");
    expect(interruptions).toEqual([]);
    expect(fakeAudioSession.type).toBe("auto");
    expect(deviceListeners.size).toBe(0);
  });

  it("handles browsers without navigator.audioSession and surfaces autoplay NotAllowedError cleanly", async () => {
    let blockNext = true;
    const fakeAudio = createFakeAudioElement(async () => {
      if (blockNext) {
        const err = new Error("user gesture required");
        err.name = "NotAllowedError";
        throw err;
      }
    });

    const mgr = new AudioSessionManager({
      navigatorLike: {} as Navigator,
      createAudioElement: () => fakeAudio.el,
    });

    expect(mgr.audioSessionSupported).toBe(false);
    mgr.activateForCall();
    const snap1 = await mgr.attachRemoteStream(createFakeMediaStream(["aud-2"]));
    expect(snap1.autoplayBlocked).toBe(true);

    // User gesture unlocks playback
    blockNext = false;
    const resumed = await mgr.resumePlayback();
    expect(resumed).toBe(true);
    expect(mgr.snapshot.autoplayBlocked).toBe(false);
  });

  it("replaces a remote audio track object even when the sender reuses its ID", async () => {
    const fakeAudio = createFakeAudioElement();
    const mgr = new AudioSessionManager({ createAudioElement: () => fakeAudio.el });
    const first = createFakeMediaStream(["same-id"]);
    const rebuilt = createFakeMediaStream(["same-id"]);
    await mgr.attachRemoteStream(first);
    await mgr.attachRemoteStream(rebuilt);
    expect((fakeAudio.el.srcObject as MediaStream).getAudioTracks()[0])
      .toBe(rebuilt.getAudioTracks()[0]);
  });

  it("reports playback trouble without recursively notifying on a failed resume", async () => {
    const fakeAudio = createFakeAudioElement(async () => { throw new Error("output unavailable"); });
    const onPlaybackInterrupted = vi.fn();
    const mgr = new AudioSessionManager({
      createAudioElement: () => fakeAudio.el,
      onPlaybackInterrupted,
    });
    await mgr.attachRemoteStream(createFakeMediaStream(["remote"]));
    expect(onPlaybackInterrupted).toHaveBeenCalledTimes(1);
    expect(await mgr.resumePlayback()).toBe(false);
    expect(onPlaybackInterrupted).toHaveBeenCalledTimes(1);
  });

  it("ignores a late autoplay rejection after replacing the audio stream", async () => {
    let rejectFirst!: (reason: unknown) => void;
    const first = new Promise<void>((_, reject) => { rejectFirst = reject; });
    let count = 0;
    const fake = createFakeAudioElement(() => ++count === 1 ? first : Promise.resolve());
    const onPlaybackInterrupted = vi.fn();
    const mgr = new AudioSessionManager({ createAudioElement: () => fake.el, onPlaybackInterrupted });
    const old = mgr.attachRemoteStream(createFakeMediaStream(["old"]));
    await mgr.attachRemoteStream(createFakeMediaStream(["current"]));
    rejectFirst(new DOMException("ignored old request", "NotAllowedError"));
    await old;
    expect(mgr.snapshot.autoplayBlocked).toBe(false);
    expect(mgr.snapshot.lastError).toBeNull();
    expect(onPlaybackInterrupted).not.toHaveBeenCalled();
  });

  it("does not mistake an unpaused but stalled audio element for successful playback", async () => {
    const fake = createFakeAudioElement();
    const mgr = new AudioSessionManager({ createAudioElement: () => fake.el });
    await mgr.attachRemoteStream(createFakeMediaStream(["remote"]));
    Object.defineProperty(fake.el, "readyState", { value: 1, configurable: true });
    fake.emit("stalled");
    expect(await mgr.resumePlayback()).toBe(false);
    expect(fake.playSpy).toHaveBeenCalledTimes(2);
    Object.defineProperty(fake.el, "readyState", { value: 4, configurable: true });
    fake.emit("playing");
    expect(mgr.needsPlaybackRecovery).toBe(false);
  });


  it("retries the attached call audio when the system session becomes active again", async () => {
    let onStateChange!: () => void;
    const session = {
      type: "auto", state: "active",
      addEventListener: (_name: string, listener: () => void) => { onStateChange = listener; },
    };
    const fake = createFakeAudioElement();
    const mgr = new AudioSessionManager({
      navigatorLike: { audioSession: session } as unknown as Navigator,
      createAudioElement: () => fake.el,
    });
    mgr.activateForCall();
    await mgr.attachRemoteStream(createFakeMediaStream(["remote"]));
    fake.el.paused = true;
    session.state = "interrupted";
    onStateChange();
    expect(fake.playSpy).toHaveBeenCalledTimes(1);
    session.state = "active";
    onStateChange();
    expect(fake.playSpy).toHaveBeenCalledTimes(2);
  });

});

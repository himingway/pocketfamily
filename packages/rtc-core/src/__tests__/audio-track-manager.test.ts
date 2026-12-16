import { describe, expect, it, vi } from "vitest";
import { AudioTrackManager } from "../audio-track-manager";

function createMockMicTrack(id: string) {
  const listeners = new Map<string, Set<() => void>>();
  const track = {
    id,
    kind: "audio",
    label: `iPhone Mic ${id}`,
    readyState: "live" as MediaStreamTrackState,
    enabled: true,
    muted: false,
    stop: vi.fn(() => {
      track.readyState = "ended";
    }),
    addEventListener(type: string, fn: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
  };
  const emit = (type: string) => {
    if (type === "mute") track.muted = true;
    if (type === "unmute") track.muted = false;
    if (type === "ended") track.readyState = "ended";
    for (const fn of listeners.get(type) ?? []) fn();
  };
  return { track: track as unknown as MediaStreamTrack, raw: track, emit };
}

describe("AudioTrackManager (Decoupled Mic Capture & Mute Strategies)", () => {
  it("acquires audio-only mic with AEC/NS/AGC, distinguishes user mute vs system mute, and stops hardware on hangup", async () => {
    let seq = 0;
    const tracks: Array<ReturnType<typeof createMockMicTrack>> = [];
    const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
      expect(constraints.video).toBe(false);
      expect(constraints.audio).toEqual({
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: { ideal: 1 },
      });
      const m = createMockMicTrack(`mic-${++seq}`);
      tracks.push(m);
      return { getAudioTracks: () => [m.track] } as unknown as MediaStream;
    });

    const interruptions: string[] = [];
    const onResumed = vi.fn();

    const mgr = new AudioTrackManager({
      mediaDevices: { getUserMedia },
      onTrackInterrupted: (cause) => interruptions.push(cause),
      onTrackResumed: onResumed,
    });

    const t1 = await mgr.acquire();
    expect(t1.id).toBe("mic-1");
    expect(mgr.snapshot.userMuted).toBe(false);
    expect(mgr.snapshot.systemMuted).toBe(false);

    // OS / Siri interruption mutes track -> recorded as system interruption
    tracks[0].emit("mute");
    expect(mgr.isSystemMuted).toBe(true);
    expect(interruptions).toEqual(["system_track_muted"]);

    tracks[0].emit("unmute");
    expect(mgr.isSystemMuted).toBe(false);
    expect(onResumed).toHaveBeenCalledTimes(1);

    // Explicit user mute via default track.enabled=false immediately silences track without false interruption
    await mgr.setUserMuted(true);
    expect(t1.enabled).toBe(false);
    expect(mgr.isUserMuted).toBe(true);
    tracks[0].emit("mute");
    expect(interruptions).toEqual(["system_track_muted"]); // NOT duplicated while userMuted

    // Track ended fires track_ended interruption
    tracks[0].emit("ended");
    expect(interruptions).toEqual(["system_track_muted", "track_ended"]);

    // Foreground reacquire gets a fresh track and preserves userMuted state
    const t2 = await mgr.reacquire();
    expect(t2.id).toBe("mic-2");
    expect(t2.enabled).toBe(false);

    // Explicit hangup stops hardware capture immediately
    mgr.stop();
    expect(tracks[1].raw.stop).toHaveBeenCalledTimes(1);
    expect(mgr.currentTrack).toBeNull();
  });

  it("supports comparing replace-track-null and track-stop mute strategies cleanly", async () => {
    let seq = 0;
    const getUserMedia = vi.fn(async () => {
      const m = createMockMicTrack(`mic-${++seq}`);
      return { getAudioTracks: () => [m.track] } as unknown as MediaStream;
    });
    const replaceSender = vi.fn(async () => true);

    const mgr = new AudioTrackManager({
      mediaDevices: { getUserMedia },
      muteStrategy: "replace-track-null",
    });

    const t1 = await mgr.acquire();
    await mgr.setUserMuted(true, { replaceSenderAudioTrack: replaceSender });
    expect(replaceSender).toHaveBeenLastCalledWith(null);
    await mgr.setUserMuted(false, { replaceSenderAudioTrack: replaceSender });
    expect(replaceSender).toHaveBeenLastCalledWith(t1);

    // Switch to track-stop strategy -> stops capture on mute, re-acquires fresh track on unmute
    mgr.setMuteStrategy("track-stop");
    await mgr.setUserMuted(true, { replaceSenderAudioTrack: replaceSender });
    expect(mgr.currentTrack).toBeNull();
    const t2 = await mgr.setUserMuted(false, { replaceSenderAudioTrack: replaceSender });
    expect(t2?.id).toBe("mic-2");
    expect(replaceSender).toHaveBeenLastCalledWith(t2);
  });

  it.each(["track-stop", "replace-track-null"] as const)(
    "does not recapture during intentional %s mute",
    async (muteStrategy) => {
      const mic = createMockMicTrack("first");
      const next = createMockMicTrack("next");
      const getUserMedia = vi.fn()
        .mockResolvedValueOnce({ getAudioTracks: () => [mic.track] })
        .mockResolvedValueOnce({ getAudioTracks: () => [next.track] });
      const mgr = new AudioTrackManager({ mediaDevices: { getUserMedia }, muteStrategy });
      await mgr.acquire();
      await mgr.setUserMuted(true);
      mic.emit("ended");

      await expect(mgr.reacquire()).rejects.toThrow();
      await expect(mgr.acquire()).rejects.toThrow();
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      expect(await mgr.setUserMuted(false)).toBe(next.track);
      expect(next.track.enabled).toBe(true);
    },
  );

  it("honors the latest user mute before exposing a pending capture", async () => {
    const mic = createMockMicTrack("pending");
    let deliver!: (stream: MediaStream) => void;
    const stream = new Promise<MediaStream>((resolve) => { deliver = resolve; });
    const onTrackChanged = vi.fn((track: MediaStreamTrack | null) => {
      if (track) expect(track.enabled).toBe(false);
    });
    const mgr = new AudioTrackManager({
      mediaDevices: { getUserMedia: () => stream },
      onTrackChanged,
    });
    const capture = mgr.acquire();
    await mgr.setUserMuted(true);
    deliver({ getAudioTracks: () => [mic.track] } as unknown as MediaStream);
    expect((await capture).enabled).toBe(false);
    expect(onTrackChanged).toHaveBeenCalledWith(mic.track);
  });

  it("stops a pending capture superseded by track-stop mute or hangup", async () => {
    const old = createMockMicTrack("old");
    const fresh = createMockMicTrack("fresh");
    let deliver!: (stream: MediaStream) => void;
    const stream = new Promise<MediaStream>((resolve) => { deliver = resolve; });
    const getUserMedia = vi.fn().mockReturnValueOnce(stream)
      .mockResolvedValueOnce({ getAudioTracks: () => [fresh.track] });
    const mgr = new AudioTrackManager({ mediaDevices: { getUserMedia }, muteStrategy: "track-stop" });

    const pending = mgr.acquire();
    await mgr.setUserMuted(true);
    mgr.stop();
    expect(await mgr.acquire()).toBe(fresh.track);
    deliver({ getAudioTracks: () => [old.track] } as unknown as MediaStream);
    await expect(pending).rejects.toThrow();
    expect(old.raw.stop).toHaveBeenCalledOnce();
    expect(mgr.currentTrack).toBe(fresh.track);
    expect(fresh.track.readyState).toBe("live");
  });

});

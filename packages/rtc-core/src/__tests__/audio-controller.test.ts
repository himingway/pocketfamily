import { describe, expect, it, vi } from "vitest";
import { AudioController } from "../AudioController";

describe("AudioController", () => {
  it("surfaces autoplayBlocked on NotAllowedError and clears after user gesture resume", async () => {
    let allowPlay = false;
    const stateChanges: boolean[] = [];

    const fakeVideo = {
      srcObject: null as MediaStream | null,
      playsInline: false,
      muted: true,
      play: vi.fn(async () => {
        if (!allowPlay) {
          const err = new Error("play() failed because user didn't interact");
          err.name = "NotAllowedError";
          throw err;
        }
      }),
    } as unknown as HTMLVideoElement;

    const fakeStream = {
      getAudioTracks: () => [{ kind: "audio", id: "a1" }],
      getVideoTracks: () => [{ kind: "video", id: "v1" }],
    } as unknown as MediaStream;

    const ctrl = new AudioController({
      onPlaybackStateChange: (s) => stateChanges.push(s.autoplayBlocked),
    });

    const first = await ctrl.attachOutput(fakeVideo, fakeStream, {
      muted: false,
      mode: "element",
    });
    expect(first.autoplayBlocked).toBe(true);
    expect(first.audioSuspended).toBe(true);

    // User taps "Unlock Audio"
    allowPlay = true;
    const resumed = await ctrl.resumeFromUserGesture();
    expect(resumed.autoplayBlocked).toBe(false);
    expect(resumed.audioSuspended).toBe(false);
    expect(stateChanges).toContain(true);
    expect(stateChanges.at(-1)).toBe(false);
  });

  it("does not re-assign srcObject when called twice with same stream reference", async () => {
    let srcSetCount = 0;
    let currentSrc: MediaStream | null = null;
    const fakeVideo = {
      get srcObject() {
        return currentSrc;
      },
      set srcObject(v: MediaStream | null) {
        srcSetCount += 1;
        currentSrc = v;
      },
      playsInline: false,
      muted: true,
      play: vi.fn(async () => {}),
    } as unknown as HTMLVideoElement;

    const fakeStream = {
      getAudioTracks: () => [{ kind: "audio", id: "a1" }],
      getVideoTracks: () => [],
    } as unknown as MediaStream;

    const ctrl = new AudioController();
    await ctrl.attachOutput(fakeVideo, fakeStream, { muted: false, mode: "element" });
    await ctrl.attachOutput(fakeVideo, fakeStream, { muted: false, mode: "element" });

    expect(srcSetCount).toBe(1);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AudioRecoveryController,
  type RecoveryInspectSnapshot,
} from "../audio-recovery-controller";

describe("AudioRecoveryController (Section 11 Staged Recovery Matrix)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("handles staged foreground recovery without tearing down healthy PCs and isolates video recovery from audio", async () => {
    const state: RecoveryInspectSnapshot = {
      isForeground: true,
      audioPlaybackPaused: true,
      localAudioTrackEnded: false,
      localAudioTrackSystemMuted: false,
      publishPcState: "connected",
      publishIceState: "connected",
      peerPcState: "connected",
      peerIceState: "connected",
      wsConnected: false,
      videoRecoveryNeeded: true,
    };

    const resumeAudioElement = vi.fn(async () => true);
    const reacquireMic = vi.fn(async () => true);
    const attemptIceRestart = vi.fn(() => true);
    const rebuildAudioSession = vi.fn(async () => {});
    const reconnectWs = vi.fn(async () => {});
    const recoverVideo = vi.fn(async () => {
      throw new Error("video stream offline");
    });

    const ctrl = new AudioRecoveryController({
      inspect: () => ({ ...state }),
      resumeAudioElement,
      reacquireMicrophoneAndAttach: reacquireMic,
      attemptIceRestart,
      rebuildAudioSession,
      reconnectSignalingAndSync: reconnectWs,
      recoverVideoIndependently: recoverVideo,
    });
    ctrl.arm();

    await ctrl.runForegroundRecovery("pageshow");
    expect(reconnectWs).toHaveBeenCalledTimes(1);
    expect(resumeAudioElement).toHaveBeenCalledTimes(1);
    expect(reacquireMic).not.toHaveBeenCalled();
    // Healthy connected PeerConnections MUST NOT be restarted or rebuilt
    expect(attemptIceRestart).not.toHaveBeenCalled();
    expect(rebuildAudioSession).not.toHaveBeenCalled();
    // Video recovery failure MUST NOT trigger audio rebuild
    expect(recoverVideo).toHaveBeenCalledTimes(1);
  });

  it("waits ICE disconnected grace, tries restartIce before bounded rebuild, defers background mic reacquire, and cancels all timers on hangup", async () => {
    const state: RecoveryInspectSnapshot = {
      isForeground: false,
      audioPlaybackPaused: false,
      localAudioTrackEnded: true,
      localAudioTrackSystemMuted: false,
      publishPcState: "disconnected",
      publishIceState: "disconnected",
      peerPcState: "connected",
      peerIceState: "connected",
      wsConnected: true,
      videoRecoveryNeeded: false,
    };

    const reacquireMic = vi.fn(async () => true);
    const attemptIceRestart = vi.fn(() => true);
    const rebuildAudioSession = vi.fn(async () => {});
    const onExhausted = vi.fn();

    const ctrl = new AudioRecoveryController(
      {
        inspect: () => ({ ...state }),
        resumeAudioElement: async () => true,
        reacquireMicrophoneAndAttach: reacquireMic,
        attemptIceRestart,
        rebuildAudioSession,
        reconnectSignalingAndSync: async () => {},
        recoverVideoIndependently: async () => {},
        onRecoveryExhausted: onExhausted,
      },
      { iceDisconnectedGraceMs: 2000, iceRestartVerifyMs: 1500, maxAttempts: 2, baseDelayMs: 500 },
    );
    ctrl.arm();

    // Background track ended MUST NOT call getUserMedia while backgrounded
    expect(await ctrl.handleFailure("audio_track_ended", "publish")).toBe(false);
    expect(reacquireMic).not.toHaveBeenCalled();

    // ICE disconnected waits 2000ms grace -> escalates to restartIce -> after 1500ms still not connected -> bounded rebuild
    await ctrl.handleFailure("ice_disconnected", "publish");
    vi.advanceTimersByTime(1999);
    expect(attemptIceRestart).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10);
    expect(attemptIceRestart).toHaveBeenCalledWith("publish");

    vi.advanceTimersByTime(1500); // verify window expires -> schedules bounded rebuild
    vi.advanceTimersByTime(1000);
    expect(rebuildAudioSession).toHaveBeenCalledTimes(1);

    // Exhaust finite retry budget -> fires onRecoveryExhausted without infinite loop
    await ctrl.handleFailure("peer_connection_closed", "publish");
    vi.advanceTimersByTime(3000);
    expect(rebuildAudioSession).toHaveBeenCalledTimes(2);
    await ctrl.handleFailure("peer_connection_closed", "publish");
    expect(onExhausted).toHaveBeenCalledTimes(1);

    // User hangup cancels all scheduled recovery immediately
    ctrl.arm();
    await ctrl.handleFailure("ice_disconnected", "peer");
    ctrl.cancelAll();
    vi.advanceTimersByTime(10_000);
    expect(attemptIceRestart).toHaveBeenCalledTimes(1); // peer never escalated after cancelAll!
  });

  it("aborts in-flight foreground recovery immediately when hangup (cancelAll) occurs mid-await and skips duplicate rebuild when session is already reconnecting", async () => {
    let resolveSync!: () => void;
    const syncBlocked = new Promise<void>((r) => {
      resolveSync = r;
    });

    const resumeAudioElement = vi.fn(async () => true);
    const reacquireMic = vi.fn(async () => true);
    const rebuildAudioSession = vi.fn(async () => {});
    const recoverVideo = vi.fn(async () => {});

    const state: RecoveryInspectSnapshot = {
      isForeground: true,
      audioPlaybackPaused: true,
      localAudioTrackEnded: true,
      localAudioTrackSystemMuted: false,
      publishPcState: "closed",
      publishIceState: "closed",
      publishLifecycleState: "reconnecting",
      peerPcState: "closed",
      peerIceState: "closed",
      peerLifecycleState: "connected",
      wsConnected: false,
      videoRecoveryNeeded: true,
    };

    const ctrl = new AudioRecoveryController({
      inspect: () => ({ ...state }),
      resumeAudioElement,
      reacquireMicrophoneAndAttach: reacquireMic,
      attemptIceRestart: () => false,
      rebuildAudioSession,
      reconnectSignalingAndSync: () => syncBlocked,
      recoverVideoIndependently: recoverVideo,
    });
    ctrl.arm();

    // Start foreground recovery (pauses at reconnectSignalingAndSync)
    const runPromise = ctrl.runForegroundRecovery("pageshow");
    // Hangup happens CONCURRENTLY while recovery is in flight!
    ctrl.cancelAll();
    resolveSync();
    await runPromise;

    // ZERO post-hangup recovery actions may run!
    expect(resumeAudioElement).not.toHaveBeenCalled();
    expect(reacquireMic).not.toHaveBeenCalled();
    expect(rebuildAudioSession).not.toHaveBeenCalled();
    expect(recoverVideo).not.toHaveBeenCalled();

    // Single Recovery Owner check: when publishLifecycleState is already "reconnecting",
    // foreground recovery MUST NOT double-rebuild publish, only peer!
    state.wsConnected = true;
    state.audioPlaybackPaused = false;
    state.localAudioTrackEnded = false;
    state.videoRecoveryNeeded = false;
    ctrl.arm();
    await ctrl.runForegroundRecovery("visibility");
    vi.advanceTimersByTime(3000);
    expect(rebuildAudioSession).toHaveBeenCalledTimes(1);
    expect(rebuildAudioSession).toHaveBeenCalledWith("peer", "peer_connection_closed");
  });

  it("rebuilds both disconnected call legs independently and cancels both on hangup", async () => {
    const state: RecoveryInspectSnapshot = {
      isForeground: true,
      audioPlaybackPaused: false,
      localAudioTrackEnded: false,
      localAudioTrackSystemMuted: false,
      publishPcState: "closed",
      publishIceState: "closed",
      peerPcState: "closed",
      peerIceState: "closed",
      wsConnected: true,
      videoRecoveryNeeded: false,
    };
    const rebuildAudioSession = vi.fn(async () => {});
    const ctrl = new AudioRecoveryController({
      inspect: () => state,
      resumeAudioElement: async () => true,
      reacquireMicrophoneAndAttach: async () => true,
      attemptIceRestart: () => false,
      rebuildAudioSession,
      reconnectSignalingAndSync: async () => {},
      recoverVideoIndependently: async () => {},
    }, { baseDelayMs: 500 });
    ctrl.arm();
    await ctrl.runForegroundRecovery("unlock");
    await ctrl.runForegroundRecovery("pageshow");
    vi.advanceTimersByTime(2000);
    expect(rebuildAudioSession).toHaveBeenCalledTimes(2);
    expect(rebuildAudioSession).toHaveBeenCalledWith("publish", "peer_connection_closed");
    expect(rebuildAudioSession).toHaveBeenCalledWith("peer", "peer_connection_closed");

    rebuildAudioSession.mockClear();
    ctrl.arm();
    await ctrl.runForegroundRecovery("unlock");
    ctrl.cancelAll();
    vi.advanceTimersByTime(2000);
    expect(rebuildAudioSession).not.toHaveBeenCalled();
  });

  it("skips rebuilding a call leg if it recovers during backoff", async () => {
    const state: RecoveryInspectSnapshot = {
      isForeground: true,
      audioPlaybackPaused: false,
      localAudioTrackEnded: false,
      localAudioTrackSystemMuted: false,
      publishPcState: "failed",
      publishIceState: "failed",
      peerPcState: "connected",
      peerIceState: "connected",
      wsConnected: true,
      videoRecoveryNeeded: false,
    };
    const rebuildAudioSession = vi.fn(async () => {});
    const ctrl = new AudioRecoveryController({
      inspect: () => state,
      resumeAudioElement: async () => true,
      reacquireMicrophoneAndAttach: async () => true,
      attemptIceRestart: () => false,
      rebuildAudioSession,
      reconnectSignalingAndSync: async () => {},
      recoverVideoIndependently: async () => {},
    }, { baseDelayMs: 500 });
    ctrl.arm();
    await ctrl.runForegroundRecovery("unlock");
    state.publishPcState = "connected";
    state.publishIceState = "connected";
    vi.advanceTimersByTime(2000);
    expect(rebuildAudioSession).not.toHaveBeenCalled();
  });

  it("keeps intentional mute idle on the publish leg without blocking receive recovery", async () => {
    const state: RecoveryInspectSnapshot = {
      isForeground: true,
      audioPlaybackPaused: false,
      localAudioTrackEnded: false,
      localAudioTrackSystemMuted: false,
      publishPcState: null,
      publishIceState: null,
      publishIntentionallyIdle: true,
      peerPcState: "closed",
      peerIceState: "closed",
      wsConnected: true,
      videoRecoveryNeeded: false,
    };
    const rebuildAudioSession = vi.fn(async () => {});
    const ctrl = new AudioRecoveryController({
      inspect: () => state,
      resumeAudioElement: async () => true,
      reacquireMicrophoneAndAttach: async () => true,
      attemptIceRestart: () => false,
      rebuildAudioSession,
      reconnectSignalingAndSync: async () => {},
      recoverVideoIndependently: async () => {},
    }, { baseDelayMs: 500 });
    ctrl.arm();
    await ctrl.runForegroundRecovery("unlock");
    vi.advanceTimersByTime(2000);
    expect(rebuildAudioSession.mock.calls).toEqual([["peer", "peer_connection_closed"]]);
  });


  it("does not block peer recovery while audio play is waiting for media", async () => {
    const state: RecoveryInspectSnapshot = {
      isForeground: true, audioPlaybackPaused: true, localAudioTrackEnded: false,
      localAudioTrackSystemMuted: false, publishPcState: "connected", publishIceState: "connected",
      peerPcState: "closed", peerIceState: "closed", wsConnected: true, videoRecoveryNeeded: false,
    };
    let release!: (ok: boolean) => void;
    const play = new Promise<boolean>((resolve) => { release = resolve; });
    const rebuildAudioSession = vi.fn(async () => {});
    const ctrl = new AudioRecoveryController({
      inspect: () => state, resumeAudioElement: () => play,
      reacquireMicrophoneAndAttach: async () => true, attemptIceRestart: () => false,
      rebuildAudioSession, reconnectSignalingAndSync: async () => {},
      recoverVideoIndependently: async () => {},
    }, { baseDelayMs: 250 });
    ctrl.arm();
    const recovery = ctrl.runForegroundRecovery("unlock");
    await vi.advanceTimersByTimeAsync(2000);
    expect(rebuildAudioSession).toHaveBeenCalledWith("peer", "peer_connection_closed");
    release(true);
    await recovery;
  });

});

import type { SessionLifecycleState } from "@pocketfamily/shared";
import { ReconnectController } from "./ReconnectController";

export type RecoveryFailureKind =
  | "audio_playback_interrupted"
  | "audio_track_muted"
  | "audio_track_ended"
  | "ice_disconnected"
  | "ice_failed"
  | "peer_connection_closed"
  | "ws_disconnected"
  | "video_track_failed";

export interface RecoveryInspectSnapshot {
  isForeground: boolean;
  audioPlaybackPaused: boolean;
  localAudioTrackEnded: boolean;
  localAudioTrackSystemMuted: boolean;
  publishPcState: RTCPeerConnectionState | null;
  publishIceState: RTCIceConnectionState | null;
  publishLifecycleState?: SessionLifecycleState;
  publishIntentionallyIdle?: boolean;
  peerPcState: RTCPeerConnectionState | null;
  peerIceState: RTCIceConnectionState | null;
  peerLifecycleState?: SessionLifecycleState;
  wsConnected: boolean;
  videoRecoveryNeeded: boolean;
}

export interface AudioRecoveryActions {
  inspect: () => RecoveryInspectSnapshot;
  resumeAudioElement: () => Promise<boolean>;
  reacquireMicrophoneAndAttach: () => Promise<boolean>;
  attemptIceRestart: (target: "publish" | "peer") => boolean;
  rebuildAudioSession: (target: "publish" | "peer", reason: string) => Promise<void>;
  reconnectSignalingAndSync: () => Promise<void>;
  recoverVideoIndependently: () => Promise<void>;
  onRecoveryExhausted?: (reason: string) => void;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface AudioRecoveryControllerOptions {
  /** Grace period for ICE disconnected before escalating to restart/rebuild (default 4000ms). */
  iceDisconnectedGraceMs?: number;
  /** Window to check if lightweight restartIce() resolved ICE failed before rebuilding (default 2500ms). */
  iceRestartVerifyMs?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

/**
 * Section 11 Failure-Aware Staged Audio Recovery Controller.
 *
 * Strictly enforces:
 * - Finite backoff attempts (never loops forever).
 * - Video recovery is isolated and NEVER closes healthy audio.
 * - User hangup (`cancelAll()`) immediately cancels all pending timers and retries.
 * - Foreground recovery checks lightweight remedies (AudioElement.play, track check, ICE grace)
 *   before resorting to full PeerConnection rebuilds.
 */
export class AudioRecoveryController {
  private readonly actions: AudioRecoveryActions;
  private readonly iceGraceMs: number;
  private readonly iceRestartVerifyMs: number;
  private readonly backoff: Record<"publish" | "peer", ReconnectController>;

  private active = false;
  private recovering = false;
  private recoveryEpoch = 0;
  private pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(actions: AudioRecoveryActions, options: AudioRecoveryControllerOptions = {}) {
    this.actions = actions;
    this.iceGraceMs = options.iceDisconnectedGraceMs ?? 4000;
    this.iceRestartVerifyMs = options.iceRestartVerifyMs ?? 2500;
    const createBackoff = () => new ReconnectController({
      maxAttempts: options.maxAttempts ?? 5,
      baseDelayMs: options.baseDelayMs ?? 1000,
      maxDelayMs: options.maxDelayMs ?? 12000,
    });
    this.backoff = { publish: createBackoff(), peer: createBackoff() };
  }

  arm(): void {
    this.recoveryEpoch += 1;
    this.active = true;
    for (const retry of Object.values(this.backoff)) retry.arm();
  }

  /**
   * Cancel all scheduled recovery retries immediately (MUST be called on user hangup / TERMINATED).
   * Increments recoveryEpoch so any in-flight async step aborts cleanly on resolution.
   */
  cancelAll(): void {
    this.recoveryEpoch += 1;
    this.active = false;
    this.recovering = false;
    for (const retry of Object.values(this.backoff)) retry.stop();
    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
  }

  private isEpochActive(epoch: number): boolean {
    return this.active && this.recoveryEpoch === epoch;
  }

  /**
   * Execute a specific targeted recovery action per Section 11 failure classification table.
   */
  async handleFailure(
    kind: RecoveryFailureKind,
    target: "publish" | "peer" = "publish",
  ): Promise<boolean> {
    if (!this.active) {
      return false;
    }
    const snap = this.actions.inspect();
    if (target === "publish" && snap.publishIntentionallyIdle &&
        (kind === "ice_disconnected" || kind === "ice_failed" || kind === "peer_connection_closed")) {
      return false;
    }

    switch (kind) {
      case "audio_playback_interrupted": {
        this.log("info", "Recovery[audio_playback_interrupted]: resuming HTMLAudioElement");
        return this.actions.resumeAudioElement();
      }

      case "audio_track_muted": {
        this.log(
          "info",
          `Recovery[audio_track_muted]: capture check (ended=${snap.localAudioTrackEnded}, systemMuted=${snap.localAudioTrackSystemMuted})`,
        );
        if (snap.localAudioTrackEnded && snap.isForeground) {
          return this.actions.reacquireMicrophoneAndAttach();
        }
        return !snap.localAudioTrackSystemMuted;
      }

      case "audio_track_ended": {
        if (!snap.isForeground) {
          this.log(
            "warn",
            "Recovery[audio_track_ended]: page backgrounded; deferring getUserMedia until foreground",
          );
          return false;
        }
        this.log("warn", "Recovery[audio_track_ended]: re-acquiring microphone in foreground");
        return this.actions.reacquireMicrophoneAndAttach();
      }

      case "ice_disconnected": {
        const epoch = this.recoveryEpoch;
        this.log(
          "warn",
          `Recovery[ice_disconnected]: waiting ${this.iceGraceMs}ms grace before escalating (${target})`,
        );
        this.scheduleTimer(this.iceGraceMs, () => {
          if (!this.isEpochActive(epoch)) return;
          const after = this.actions.inspect();
          const iceState = target === "publish" ? after.publishIceState : after.peerIceState;
          if (iceState === "disconnected" || iceState === "failed") {
            void this.handleFailure("ice_failed", target);
          }
        });
        return true;
      }

      case "ice_failed": {
        const epoch = this.recoveryEpoch;
        const restarted = this.actions.attemptIceRestart(target);
        if (restarted) {
          this.log("warn", `Recovery[ice_failed]: attempted restartIce() on ${target}`);
          this.scheduleTimer(this.iceRestartVerifyMs, () => {
            if (!this.isEpochActive(epoch)) return;
            const after = this.actions.inspect();
            const pcState = target === "publish" ? after.publishPcState : after.peerPcState;
            if (pcState !== "connected") {
              this.scheduleBoundedRebuild(target, "ice_restart_unrecovered", epoch);
            }
          });
          return true;
        }
        this.scheduleBoundedRebuild(target, "ice_failed", epoch);
        return false;
      }

      case "peer_connection_closed": {
        this.scheduleBoundedRebuild(target, "peer_connection_closed", this.recoveryEpoch);
        return true;
      }

      case "ws_disconnected": {
        this.log("info", "Recovery[ws_disconnected]: reconnecting signaling WS without touching audio");
        await this.actions.reconnectSignalingAndSync();
        return true;
      }

      case "video_track_failed": {
        // Strictly isolated: video recovery MUST NEVER close healthy voice PeerConnections
        this.log("info", "Recovery[video_track_failed]: recovering video independently");
        try {
          await this.actions.recoverVideoIndependently();
          return true;
        } catch (err) {
          this.log("warn", `Independent video recovery failed (voice preserved): ${String(err)}`);
          return false;
        }
      }
    }
  }

  /**
   * Staged foreground check executed on unlock / pageshow / resume (RECOVERING state).
   * Inspects every layer in priority order: Signaling -> Audio Playback -> Mic Track -> ICE/PC -> Video.
   */
  async runForegroundRecovery(trigger: string): Promise<void> {
    if (!this.active || this.recovering) {
      return;
    }
    const epoch = this.recoveryEpoch;
    this.recovering = true;
    try {
      const snap = this.actions.inspect();
      this.log("info", `Running staged foreground recovery (${trigger})`);

      // 1. Always resync WebSocket & server call state first (Control Plane only)
      if (!snap.wsConnected) {
        await this.actions.reconnectSignalingAndSync();
      }
      if (!this.isEpochActive(epoch)) return;

      // 2. Check remote HTMLAudioElement playback (non-destructive)
      if (snap.audioPlaybackPaused) {
        // play() may wait for media; a pending element must not block ICE recovery.
        void this.actions.resumeAudioElement().catch((err) => {
          if (this.isEpochActive(epoch)) this.log("warn", `Audio resume failed: ${String(err)}`);
        });
      }
      if (!this.isEpochActive(epoch)) return;

      // 3. Check local microphone track (re-acquire only if actually ended)
      if (snap.localAudioTrackEnded) {
        await this.actions.reacquireMicrophoneAndAttach();
      }
      if (!this.isEpochActive(epoch)) return;

      // 4. Inspect WHIP & WHEP PeerConnections without tearing down healthy or already-reconnecting sessions
      const freshSnap = this.actions.inspect();
      for (const target of ["publish", "peer"] as const) {
        if (target === "publish" && freshSnap.publishIntentionallyIdle) continue;
        const lifecycle =
          target === "publish"
            ? freshSnap.publishLifecycleState
            : freshSnap.peerLifecycleState;
        // Single Recovery Owner invariant: never kick a duplicate rebuild if MediaSession is already connecting/reconnecting
        if (lifecycle === "connecting" || lifecycle === "reconnecting") {
          continue;
        }
        const pcState = target === "publish" ? freshSnap.publishPcState : freshSnap.peerPcState;
        const iceState = target === "publish" ? freshSnap.publishIceState : freshSnap.peerIceState;

        if (!pcState || pcState === "closed") {
          await this.handleFailure("peer_connection_closed", target);
        } else if (pcState === "failed" || iceState === "failed") {
          await this.handleFailure("ice_failed", target);
        } else if (pcState === "disconnected" || iceState === "disconnected") {
          await this.handleFailure("ice_disconnected", target);
        }
        if (!this.isEpochActive(epoch)) return;
      }

      // 5. Independently restore video / Pocket 4 stream (lowest priority; never harms voice)
      if (freshSnap.videoRecoveryNeeded && this.isEpochActive(epoch)) {
        await this.handleFailure("video_track_failed");
      }
    } finally {
      if (this.recoveryEpoch === epoch) {
        this.recovering = false;
      }
    }
  }

  private scheduleBoundedRebuild(
    target: "publish" | "peer",
    reason: string,
    epoch: number,
  ): void {
    // Recovering the receive leg must not replace the publish leg's pending retry.
    const retry = this.backoff[target];
    if (retry.isPending) return;
    const res = retry.schedule(() => {
      if (!this.isEpochActive(epoch)) return;
      const snap = this.actions.inspect();
      if (target === "publish" && snap.publishIntentionallyIdle) {
        retry.resetBackoff();
        return;
      }
      const pc = target === "publish" ? snap.publishPcState : snap.peerPcState;
      const ice = target === "publish" ? snap.publishIceState : snap.peerIceState;
      const lifecycle = target === "publish" ? snap.publishLifecycleState : snap.peerLifecycleState;
      if (lifecycle === "connecting" || lifecycle === "reconnecting") return;
      if (pc === "connected" && ice !== "failed" && ice !== "disconnected" && ice !== "closed") {
        retry.resetBackoff();
        return;
      }
      void this.actions.rebuildAudioSession(target, reason);
    });
    if (!res) {
      const msg = `Bounded audio recovery exhausted for ${target} (${reason})`;
      this.log("error", msg);
      this.actions.onRecoveryExhausted?.(msg);
    } else {
      this.log(
        "warn",
        `Scheduled bounded audio rebuild for ${target} (${reason}) attempt ${res.attempt} in ${res.delayMs}ms`,
      );
    }
  }

  private scheduleTimer(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      fn();
    }, ms);
    this.pendingTimers.add(timer);
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    this.actions.onLog?.(level, message);
  }
}

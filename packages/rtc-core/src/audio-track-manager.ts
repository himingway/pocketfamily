import type { AudioInterruptionCause, AudioMuteStrategy } from "@pocketfamily/shared";
import type { MediaDevicesLike } from "./MediaDeviceManager";

export interface AudioTrackStateSnapshot {
  hasTrack: boolean;
  readyState: string | null;
  muted: boolean;
  enabled: boolean;
  userMuted: boolean;
  systemMuted: boolean;
  label: string | null;
  muteStrategy: AudioMuteStrategy;
}

export interface AudioTrackManagerOptions {
  mediaDevices?: MediaDevicesLike | null;
  muteStrategy?: AudioMuteStrategy;
  onTrackInterrupted?: (cause: AudioInterruptionCause, detail: string) => void;
  onTrackResumed?: () => void;
  onTrackChanged?: (track: MediaStreamTrack | null) => void;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface ApplyMuteHooks {
  replaceSenderAudioTrack?: (track: MediaStreamTrack | null) => Promise<boolean>;
}

/**
 * Dedicated Microphone Audio Track Manager (completely decoupled from camera/video tracks).
 *
 * Guarantees:
 * 1. Acquires real microphone ONLY when user starts or accepts a call:
 *    getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false }).
 * 2. Distinguishes explicit user mute vs OS/Siri/Bluetooth system track.onmute.
 * 3. Respects user privacy: default mute sets `track.enabled = false` immediately (never secretly keeps mic active),
 *    and supports comparing `replace-track-null` / `track-stop` strategies during Phase 5 real-device tests.
 * 4. Never stops audio track on background/lock or video pause; ALWAYS stops track on explicit user hangup.
 */
export class AudioTrackManager {
  private readonly devices: MediaDevicesLike | null;
  private readonly options: AudioTrackManagerOptions;

  private captureEpoch = 0;
  private pendingCapture: Promise<MediaStreamTrack> | null = null;
  private track: MediaStreamTrack | null = null;
  private userMuted = false;
  private systemMuted = false;
  private muteStrategy: AudioMuteStrategy;
  private cleanups: Array<() => void> = [];

  constructor(options: AudioTrackManagerOptions = {}) {
    this.options = options;
    this.muteStrategy = options.muteStrategy ?? "track-enabled";
    this.devices =
      options.mediaDevices !== undefined
        ? options.mediaDevices
        : typeof navigator !== "undefined"
          ? (navigator.mediaDevices ?? null)
          : null;
  }

  get currentTrack(): MediaStreamTrack | null {
    return this.track;
  }

  /** Detached mute strategies deliberately leave no audio sender track. */
  get intentionallyDetached(): boolean {
    return this.userMuted && this.muteStrategy !== "track-enabled";
  }

  get publishTrack(): MediaStreamTrack | null {
    return !this.intentionallyDetached && this.track?.readyState === "live" ? this.track : null;
  }

  get isUserMuted(): boolean {
    return this.userMuted;
  }

  get isSystemMuted(): boolean {
    return this.systemMuted;
  }

  get currentMuteStrategy(): AudioMuteStrategy {
    return this.muteStrategy;
  }

  get snapshot(): AudioTrackStateSnapshot {
    return {
      hasTrack: Boolean(this.track),
      readyState: this.track?.readyState ?? null,
      muted: this.track?.muted ?? false,
      enabled: this.track?.enabled ?? false,
      userMuted: this.userMuted,
      systemMuted: this.systemMuted,
      label: this.track?.label || null,
      muteStrategy: this.muteStrategy,
    };
  }

  setMuteStrategy(strategy: AudioMuteStrategy): void {
    this.muteStrategy = strategy;
    this.log("info", `Audio mute strategy set -> ${strategy}`);
  }

  /**
   * Acquire a fresh real microphone track (audio-only, decoupled from video).
   */
  async acquire(): Promise<MediaStreamTrack> {
    this.assertCaptureAllowed();
    if (this.track?.readyState === "live") return this.track;
    return this.capture();
  }

  /** Re-acquire after an OS interruption, without overriding an intentional mute. */
  async reacquire(): Promise<MediaStreamTrack> {
    this.assertCaptureAllowed();
    this.log("warn", "Re-acquiring microphone track after interruption");
    return this.capture();
  }

  /** Apply the user choice synchronously before awaiting signaling or device operations. */
  async setUserMuted(muted: boolean, hooks: ApplyMuteHooks = {}): Promise<MediaStreamTrack | null> {
    this.userMuted = muted;
    const strategy = this.muteStrategy;

    if (muted) {
      if (this.track) this.track.enabled = false;
      if (strategy === "track-stop" || (strategy === "replace-track-null" && !this.track)) {
        this.stopTrackInternal(false);
      }
      if (strategy !== "track-enabled") await hooks.replaceSenderAudioTrack?.(null);
      return this.track;
    }

    const previous = this.track?.readyState === "live" ? this.track : null;
    const track = previous ?? await this.acquire();
    if (this.userMuted || this.track !== track) return this.track;
    track.enabled = true;
    if (strategy !== "track-enabled" || !previous) await hooks.replaceSenderAudioTrack?.(track);
    return this.track;
  }

  hasEndedTrack(): boolean {
    return !this.track || this.track.readyState === "ended";
  }

  /**
   * Unconditionally stop microphone capture (MUST be called on explicit user hangup / TERMINATED).
   */
  stop(): void {
    this.stopTrackInternal(true);
  }

  private assertCaptureAllowed(): void {
    if (this.intentionallyDetached) throw new Error("Microphone capture intentionally muted");
  }

  private capture(): Promise<MediaStreamTrack> {
    if (this.pendingCapture) return this.pendingCapture;
    const pending = this.acquireFresh();
    this.pendingCapture = pending;
    const clear = () => {
      if (this.pendingCapture === pending) this.pendingCapture = null;
    };
    void pending.then(clear, clear);
    return pending;
  }

  private async acquireFresh(): Promise<MediaStreamTrack> {
    this.stopTrackInternal(false);
    const epoch = this.captureEpoch;
    if (!this.devices) {
      throw new Error("navigator.mediaDevices is unavailable (HTTPS required)");
    }

    const stream = await this.devices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: { ideal: 1 },
      },
      video: false,
    });
    const audioTrack = stream.getAudioTracks()[0];
    if (!audioTrack) {
      throw new Error("getUserMedia returned no audio track");
    }

    if (epoch !== this.captureEpoch || this.intentionallyDetached) {
      audioTrack.stop();
      throw new Error("Microphone capture cancelled");
    }

    // Apply the latest user intent before publishing or notifying a consumer.
    audioTrack.enabled = !this.userMuted;
    this.track = audioTrack;
    this.systemMuted = Boolean(audioTrack.muted);
    this.attachWatchers(audioTrack);
    this.options.onTrackChanged?.(audioTrack);
    this.log("info", "Acquired microphone track");
    return audioTrack;
  }

  private attachWatchers(track: MediaStreamTrack): void {
    this.clearWatchers();

    const onMute = () => {
      if (this.track !== track) return;
      this.systemMuted = true;
      if (this.userMuted) {
        this.log("info", "Audio track muted event received while userMuted=true");
        return;
      }
      this.log("warn", "Microphone track muted by OS/hardware");
      this.options.onTrackInterrupted?.(
        "system_track_muted",
        "Microphone track muted by system",
      );
    };

    const onUnmute = () => {
      if (this.track !== track) return;
      this.systemMuted = false;
      this.log("info", "Microphone track unmuted by OS/hardware");
      this.options.onTrackResumed?.();
    };

    const onEnded = () => {
      if (this.track !== track) return;
      this.log("warn", "Microphone track ended unexpectedly");
      this.options.onTrackInterrupted?.(
        "track_ended",
        "Microphone track ended",
      );
    };

    track.addEventListener?.("mute", onMute);
    track.addEventListener?.("unmute", onUnmute);
    track.addEventListener?.("ended", onEnded);

    this.cleanups = [
      () => track.removeEventListener?.("mute", onMute),
      () => track.removeEventListener?.("unmute", onUnmute),
      () => track.removeEventListener?.("ended", onEnded),
    ];
  }

  private clearWatchers(): void {
    for (const fn of this.cleanups) {
      fn();
    }
    this.cleanups = [];
  }

  private stopTrackInternal(resetUserMute: boolean): void {
    this.captureEpoch += 1;
    this.pendingCapture = null;
    this.clearWatchers();
    if (this.track) {
      try {
        this.track.stop();
      } catch {
        // Ignore stop errors
      }
      this.track = null;
      this.options.onTrackChanged?.(null);
    }
    this.systemMuted = false;
    if (resetUserMute) {
      this.userMuted = false;
    }
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    this.options.onLog?.(level, message);
  }
}

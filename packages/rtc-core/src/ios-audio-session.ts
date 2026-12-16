import type { AudioInterruptionCause } from "@pocketfamily/shared";

export interface NavigatorAudioSessionLike {
  type: string;
  state?: string;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface AudioElementLike {
  autoplay: boolean;
  playsInline?: boolean;
  muted: boolean;
  paused: boolean;
  ended: boolean;
  readyState: number;
  srcObject: MediaProvider | null;
  play(): Promise<void>;
  pause(): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface AudioSessionSnapshot {
  supported: boolean;
  type: string | null;
  appliedPlayAndRecord: boolean;
  lastError: string | null;
  autoplayBlocked: boolean;
  audioElementState: {
    readyState: number;
    paused: boolean;
    muted: boolean;
    ended: boolean;
    autoplayBlocked: boolean;
  } | null;
}

export interface AudioSessionManagerOptions {
  navigatorLike?: Navigator & { audioSession?: NavigatorAudioSessionLike };
  createAudioElement?: () => AudioElementLike;
  onPlaybackInterrupted?: (cause: AudioInterruptionCause, detail: string) => void;
  onDeviceChange?: () => void;
  onStateChange?: (snapshot: AudioSessionSnapshot) => void;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

/**
 * iOS Safari / Installed PWA Audio Session & Dedicated Remote Audio Playback Manager.
 *
 * Design guarantees:
 * 1. Feature-detects navigator.audioSession and configures type="play-and-record" during active calls
 *    (restores "auto" on call end). Never assumes Audio Session API guarantees permanent background execution.
 * 2. Owns ONE persistent, DOM-independent HTMLAudioElement exclusively for remote voice (audio tracks only),
 *    so video component unmounts, video hiding, or lock-screen video pausing NEVER stop remote voice and
 *    NEVER create double audio output.
 * 3. Uses zero keepalive hacks (no silent audio loops, no hidden videos, no fake timers).
 */
export class AudioSessionManager {
  private readonly nav: (Navigator & { audioSession?: NavigatorAudioSessionLike }) | null;
  private readonly createAudioEl: () => AudioElementLike;
  private readonly options: AudioSessionManagerOptions;

  private audioEl: AudioElementLike | null = null;
  private domOwnedEl: HTMLAudioElement | null = null;
  private attachedAudioStream: MediaStream | null = null;
  private appliedPlayAndRecord = false;
  private intentionalDetach = false;
  private autoplayBlocked = false;
  private playbackInterrupted = false;
  private playEpoch = 0;
  private lastError: string | null = null;
  private deviceChangeBound: (() => void) | null = null;
  private audioSessionStateBound: (() => void) | null = null;
  private elementCleanups: Array<() => void> = [];

  constructor(options: AudioSessionManagerOptions = {}) {
    this.options = options;
    this.nav =
      options.navigatorLike ??
      (typeof navigator !== "undefined"
        ? (navigator as Navigator & { audioSession?: NavigatorAudioSessionLike })
        : null);
    this.createAudioEl =
      options.createAudioElement ??
      (() => {
        // Attach the persistent <audio> node to document.body (visually 0x0, NOT display:none)
        // so Chrome Android / HyperOS & Safari register remote playback into the hardware AEC
        // reference loop while staying completely independent of Vue video component mounts.
        const el =
          typeof document !== "undefined" && typeof document.createElement === "function"
            ? (document.createElement("audio") as HTMLAudioElement & { playsInline?: boolean })
            : (new Audio() as HTMLAudioElement & { playsInline?: boolean });
        el.autoplay = true;
        el.playsInline = true;
        el.setAttribute("playsinline", "true");
        el.setAttribute("data-pocketfamily-remote-audio", "true");
        if (typeof document !== "undefined" && document.body && el instanceof HTMLElement) {
          el.style.position = "fixed";
          el.style.width = "0";
          el.style.height = "0";
          el.style.opacity = "0";
          el.style.pointerEvents = "none";
          document.body.appendChild(el);
          this.domOwnedEl = el;
        }
        return el;
      });
  }

  get audioSessionSupported(): boolean {
    return Boolean(this.nav?.audioSession && typeof this.nav.audioSession.type === "string");
  }

  get currentAudioSessionType(): string | null {
    return this.audioSessionSupported ? (this.nav?.audioSession?.type ?? null) : null;
  }

  get remoteAudioElement(): AudioElementLike | null {
    return this.audioEl;
  }

  get needsPlaybackRecovery(): boolean {
    return Boolean(this.audioEl && this.attachedAudioStream &&
      (this.audioEl.paused || this.audioEl.ended || this.audioEl.muted || this.audioEl.readyState < 2 ||
       this.autoplayBlocked || this.playbackInterrupted));
  }

  get snapshot(): AudioSessionSnapshot {
    return {
      supported: this.audioSessionSupported,
      type: this.currentAudioSessionType,
      appliedPlayAndRecord: this.appliedPlayAndRecord,
      lastError: this.lastError,
      autoplayBlocked: this.autoplayBlocked,
      audioElementState: this.audioEl
        ? {
            readyState: this.audioEl.readyState,
            paused: this.audioEl.paused,
            muted: this.audioEl.muted,
            ended: this.audioEl.ended,
            autoplayBlocked: this.autoplayBlocked,
          }
        : null,
    };
  }

  /**
   * Call during user gesture (initiateCall / acceptCall) to configure iOS AudioSession
   * and initialize the singleton remote HTMLAudioElement cleanly.
   */
  activateForCall(): AudioSessionSnapshot {
    this.intentionalDetach = false;
    this.lastError = null;
    this.ensureAudioElement();
    this.installDeviceChangeMonitor();

    if (this.audioSessionSupported && this.nav?.audioSession) {
      try {
        this.nav.audioSession.type = "play-and-record";
        this.appliedPlayAndRecord = this.nav.audioSession.type === "play-and-record";
        this.log(
          "info",
          `navigator.audioSession.type set -> "${this.nav.audioSession.type}" (applied=${this.appliedPlayAndRecord})`,
        );
        this.installAudioSessionStateListener();
      } catch (err) {
        this.appliedPlayAndRecord = false;
        this.lastError = `audioSession.type="play-and-record" failed: ${String(err)}`;
        this.log("warn", this.lastError);
      }
    } else {
      this.appliedPlayAndRecord = false;
      this.log("info", "navigator.audioSession unavailable; using browser default audio session");
    }

    this.emitState();
    return this.snapshot;
  }

  /**
   * Attach ONLY audio tracks from a remote MediaStream to the persistent HTMLAudioElement.
   * Video tracks remain untouched so <video> stays muted and never causes double audio.
   */
  async attachRemoteStream(remoteStream: MediaStream): Promise<AudioSessionSnapshot> {
    this.intentionalDetach = false;
    const el = this.ensureAudioElement();
    const audioTracks = remoteStream.getAudioTracks();

    if (audioTracks.length === 0) {
      this.log("warn", "Remote stream contains no audio tracks yet");
      this.emitState();
      return this.snapshot;
    }

    // A replacement peer connection can supply new track objects with the same IDs.
    // Reuse an audio-only stream when possible; this does not establish physical AEC performance.
    const current = this.attachedAudioStream?.getAudioTracks() ?? [];
    if (audioTracks.length !== current.length || audioTracks.some((track, i) => current[i] !== track)) {
      const hasVideoTracks =
        typeof remoteStream.getVideoTracks === "function" &&
        remoteStream.getVideoTracks().length > 0;
      const targetStream =
        !hasVideoTracks
          ? remoteStream
          : typeof MediaStream !== "undefined"
            ? new MediaStream(audioTracks)
            : remoteStream;
      this.playEpoch += 1;
      this.playbackInterrupted = false;
      this.autoplayBlocked = false;
      this.attachedAudioStream = targetStream;
      el.srcObject = targetStream;
    }

    el.autoplay = true;
    el.playsInline = true;
    el.muted = false;

    await this.playElement(el);
    return this.snapshot;
  }

  /**
   * Check and resume remote audio playback (e.g., on foreground unlock or user gesture tap).
   */
  async resumePlayback(force = false): Promise<boolean> {
    if (!this.audioEl || !this.attachedAudioStream) {
      return false;
    }
    this.intentionalDetach = false;
    if (!force && !this.needsPlaybackRecovery) {
      this.emitState();
      return true;
    }
    // The caller is already handling recovery; another notification would recurse.
    await this.playElement(this.audioEl, false);
    return Boolean(this.attachedAudioStream) && !this.needsPlaybackRecovery;
  }

  /**
   * Detach remote audio stream without destroying the audio session (e.g. during WHEP rebuild).
   */
  detachRemoteStream(): void {
    this.playEpoch += 1;
    this.playbackInterrupted = false;
    this.intentionalDetach = true;
    this.attachedAudioStream = null;
    if (this.audioEl) {
      try {
        this.audioEl.pause();
      } catch {
        // Ignore pause error
      }
      this.audioEl.srcObject = null;
    }
    this.autoplayBlocked = false;
    this.emitState();
  }

  /**
   * Full teardown on explicit user hangup (TERMINATED).
   * Restores navigator.audioSession.type="auto" and releases listeners.
   */
  deactivateCallSession(): void {
    this.detachRemoteStream();
    this.removeDeviceChangeMonitor();
    this.removeAudioSessionStateListener();

    if (this.audioSessionSupported && this.nav?.audioSession && this.appliedPlayAndRecord) {
      try {
        this.nav.audioSession.type = "auto";
        this.log("info", 'Restored navigator.audioSession.type -> "auto"');
      } catch {
        // Ignore restore failure
      }
    }
    this.appliedPlayAndRecord = false;
    this.lastError = null;
    this.emitState();
  }

  dispose(): void {
    this.deactivateCallSession();
    for (const cleanup of this.elementCleanups) {
      cleanup();
    }
    this.elementCleanups = [];
    if (this.domOwnedEl) {
      this.domOwnedEl.remove();
      this.domOwnedEl = null;
    }
    this.audioEl = null;
  }

  private ensureAudioElement(): AudioElementLike {
    if (this.audioEl) {
      return this.audioEl;
    }
    const el = this.createAudioEl();
    el.autoplay = true;
    el.playsInline = true;
    this.audioEl = el;

    const onPlaying = () => {
      if (this.intentionalDetach || !this.attachedAudioStream || el.paused || el.ended || el.muted || el.readyState < 2) return;
      this.playbackInterrupted = false;
      this.autoplayBlocked = false;
      this.lastError = null;
      this.emitState();
    };
    const onPause = () => {
      if (!this.intentionalDetach && this.attachedAudioStream) this.playbackInterrupted = true;
      this.emitState();
      if (!this.intentionalDetach && this.attachedAudioStream) {
        this.log("warn", "Remote HTMLAudioElement paused unexpectedly (possible iOS interruption)");
        this.options.onPlaybackInterrupted?.(
          "audio_playback_paused",
          "Remote HTMLAudioElement paused while stream attached",
        );
      }
    };
    const onStalled = () => {
      if (!this.intentionalDetach && this.attachedAudioStream) this.playbackInterrupted = true;
      this.emitState();
      if (!this.intentionalDetach && this.attachedAudioStream) {
        this.log("warn", "Remote HTMLAudioElement stalled");
        this.options.onPlaybackInterrupted?.(
          "audio_playback_stalled",
          "Remote HTMLAudioElement stalled",
        );
      }
    };

    el.addEventListener("playing", onPlaying);
    el.addEventListener("pause", onPause);
    el.addEventListener("stalled", onStalled);
    this.elementCleanups = [
      () => el.removeEventListener("playing", onPlaying),
      () => el.removeEventListener("pause", onPause),
      () => el.removeEventListener("stalled", onStalled),
    ];

    return el;
  }

  private async playElement(el: AudioElementLike, notifyOnFailure = true): Promise<void> {
    const epoch = ++this.playEpoch;
    const stream = this.attachedAudioStream;
    const current = () => epoch === this.playEpoch && this.attachedAudioStream === stream &&
      stream !== null && this.audioEl === el && !this.intentionalDetach;
    try {
      await el.play();
      if (!current()) return;
      this.playbackInterrupted = el.paused || el.ended || el.muted || el.readyState < 2;
      this.autoplayBlocked = false;
      this.lastError = null;
      this.emitState();
    } catch (err) {
      if (!current()) return;
      this.playbackInterrupted = true;
      const name = err instanceof Error ? err.name : "";
      if (name === "AbortError") {
        this.log("warn", "HTMLAudioElement.play() aborted during track update");
        return;
      }
      this.autoplayBlocked = name === "NotAllowedError";
      this.lastError = String(err);
      this.log(
        "warn",
        `Remote HTMLAudioElement.play() failed (autoplayBlocked=${this.autoplayBlocked}): ${this.lastError}`,
      );
      this.emitState();
      if (notifyOnFailure && !this.autoplayBlocked && !this.intentionalDetach) {
        this.options.onPlaybackInterrupted?.("audio_playback_paused", this.lastError);
      }
    }
  }

  private installDeviceChangeMonitor(): void {
    const devices = this.nav?.mediaDevices;
    if (!devices?.addEventListener || this.deviceChangeBound) {
      return;
    }
    this.deviceChangeBound = () => {
      this.log("info", "Audio device change detected (e.g. AirPods / Bluetooth connect or disconnect)");
      this.options.onDeviceChange?.();
    };
    devices.addEventListener("devicechange", this.deviceChangeBound);
  }

  private removeDeviceChangeMonitor(): void {
    const devices = this.nav?.mediaDevices;
    if (devices?.removeEventListener && this.deviceChangeBound) {
      devices.removeEventListener("devicechange", this.deviceChangeBound);
      this.deviceChangeBound = null;
    }
  }

  private installAudioSessionStateListener(): void {
    const session = this.nav?.audioSession;
    if (!session?.addEventListener || this.audioSessionStateBound) {
      return;
    }
    let previousState = session.state;
    this.audioSessionStateBound = () => {
      const state = session.state;
      const recovered = previousState === "interrupted" && state === "active";
      previousState = state;
      this.log("info", `navigator.audioSession statechange -> state=${state ?? "unknown"}`);
      if (state === "interrupted") {
        if (this.attachedAudioStream && !this.intentionalDetach) this.playbackInterrupted = true;
        this.options.onPlaybackInterrupted?.(
          "audio_playback_paused",
          "iOS AudioSession entered interrupted state",
        );
      } else if (recovered && this.needsPlaybackRecovery &&
          (typeof document === "undefined" || document.visibilityState === "visible")) {
        // Retry after the audio session is active, not just when it first loses focus.
        void this.resumePlayback();
      }
      this.emitState();
    };
    session.addEventListener("statechange", this.audioSessionStateBound);
  }

  private removeAudioSessionStateListener(): void {
    const session = this.nav?.audioSession;
    if (session?.removeEventListener && this.audioSessionStateBound) {
      session.removeEventListener("statechange", this.audioSessionStateBound);
      this.audioSessionStateBound = null;
    }
  }

  private emitState(): void {
    this.options.onStateChange?.(this.snapshot);
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    this.options.onLog?.(level, message);
  }
}

import type { AudioPlaybackMode } from "@pocketfamily/shared";

export interface AudioPlaybackState {
  mode: AudioPlaybackMode;
  muted: boolean;
  autoplayBlocked: boolean;
  audioSuspended: boolean;
  lastError: string | null;
}

export interface AudioControllerOptions {
  onPlaybackStateChange?: (state: AudioPlaybackState) => void;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

/**
 * Controls remote audio output & autoplay/AudioContext unlock visibility.
 * Fixes two M0 bugs:
 * 1) Avoids resetting videoEl.srcObject twice when video+audio ontrack fire back-to-back.
 * 2) Never silently swallows NotAllowedError; surfaces autoplayBlocked so UI can prompt user.
 */
export class AudioController {
  private readonly options: AudioControllerOptions;
  private audioCtx: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private attachedEl: HTMLVideoElement | null = null;
  private attachedStream: MediaStream | null = null;
  private state: AudioPlaybackState = {
    mode: "element",
    muted: true,
    autoplayBlocked: false,
    audioSuspended: false,
    lastError: null,
  };

  private attachEpoch = 0;

  constructor(options: AudioControllerOptions = {}) {
    this.options = options;
  }

  get playbackState(): AudioPlaybackState {
    return { ...this.state };
  }

  async attachOutput(
    videoEl: HTMLVideoElement,
    stream: MediaStream,
    opts: { muted: boolean; mode: AudioPlaybackMode },
  ): Promise<AudioPlaybackState> {
    const epoch = ++this.attachEpoch;
    const streamChanged = this.attachedEl !== videoEl || this.attachedStream !== stream;
    const modeChanged = this.state.mode !== opts.mode || this.state.muted !== opts.muted;

    this.attachedEl = videoEl;
    this.attachedStream = stream;

    // Only assign srcObject when the element or stream reference actually changed
    if (streamChanged || videoEl.srcObject !== stream) {
      videoEl.srcObject = stream;
    }
    videoEl.playsInline = true;

    const hasAudio = stream.getAudioTracks().length > 0;
    if (opts.muted || !hasAudio) {
      this.disposeAudioGraph();
      videoEl.muted = true;
      await this.tryPlay(videoEl, opts.mode, true, epoch);
      return this.playbackState;
    }

    if (opts.mode === "element") {
      this.disposeAudioGraph();
      videoEl.muted = false;
      await this.tryPlay(videoEl, "element", false, epoch);
      return this.playbackState;
    }

    // Web Audio API routing mode (optional AEC A/B diagnostic path)
    videoEl.muted = true;
    await this.tryPlay(videoEl, "webaudio", false, epoch);
    if (epoch !== this.attachEpoch) {
      return this.playbackState;
    }

    if (streamChanged || modeChanged || !this.audioCtx) {
      this.disposeAudioGraph();
      const AudioCtxCtor =
        typeof window !== "undefined"
          ? window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext })
              .webkitAudioContext
          : undefined;

      if (!AudioCtxCtor) {
        videoEl.muted = false;
        await this.tryPlay(videoEl, "element", false, epoch);
        return this.playbackState;
      }

      this.audioCtx = new AudioCtxCtor();
      const audioOnlyStream = new MediaStream(stream.getAudioTracks());
      this.sourceNode = this.audioCtx.createMediaStreamSource(audioOnlyStream);
      this.sourceNode.connect(this.audioCtx.destination);
    }

    if (this.audioCtx && this.audioCtx.state === "suspended") {
      try {
        await this.audioCtx.resume();
      } catch (err) {
        if (epoch !== this.attachEpoch) {
          return this.playbackState;
        }
        this.updateState({
          mode: "webaudio",
          muted: false,
          autoplayBlocked: true,
          audioSuspended: true,
          lastError: `AudioContext resume blocked: ${String(err)}`,
        });
        return this.playbackState;
      }
    }

    if (epoch !== this.attachEpoch) {
      return this.playbackState;
    }

    const suspended = this.audioCtx?.state === "suspended";
    this.updateState({
      mode: "webaudio",
      muted: false,
      autoplayBlocked: suspended,
      audioSuspended: suspended,
      lastError: suspended ? "AudioContext suspended; user tap required" : null,
    });
    return this.playbackState;
  }

  /**
   * Called from a user gesture (e.g. "Tap to unmute/resume") when autoplay was blocked.
   */
  async resumeFromUserGesture(): Promise<AudioPlaybackState> {
    if (this.audioCtx && this.audioCtx.state === "suspended") {
      await this.audioCtx.resume().catch(() => {});
    }
    if (this.attachedEl && this.attachedStream) {
      return this.attachOutput(this.attachedEl, this.attachedStream, {
        muted: this.state.muted,
        mode: this.state.mode,
      });
    }
    return this.playbackState;
  }

  detach(): void {
    this.attachEpoch += 1;
    this.disposeAudioGraph();
    if (this.attachedEl) {
      this.attachedEl.srcObject = null;
    }
    this.attachedEl = null;
    this.attachedStream = null;
    this.updateState({
      mode: this.state.mode,
      muted: true,
      autoplayBlocked: false,
      audioSuspended: false,
      lastError: null,
    });
  }

  private async tryPlay(
    videoEl: HTMLVideoElement,
    mode: AudioPlaybackMode,
    muted: boolean,
    epoch: number,
  ): Promise<void> {
    try {
      await videoEl.play();
      if (epoch !== this.attachEpoch) {
        return;
      }
      this.updateState({
        mode,
        muted,
        autoplayBlocked: false,
        audioSuspended: false,
        lastError: null,
      });
    } catch (err) {
      if (epoch !== this.attachEpoch) {
        return;
      }
      const name = err instanceof Error ? err.name : "";
      // AbortError happens transiently during stream handoff and is not an autoplay block
      if (name === "AbortError") {
        this.options.onLog?.("warn", "HTMLMediaElement.play() aborted during track update");
        return;
      }
      const blocked = name === "NotAllowedError";
      this.options.onLog?.(
        "warn",
        `Playback ${blocked ? "blocked by browser autoplay policy" : "failed"}: ${String(err)}`,
      );
      this.updateState({
        mode,
        muted,
        autoplayBlocked: blocked,
        audioSuspended: true,
        lastError: String(err),
      });
    }
  }

  private disposeAudioGraph(): void {
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // Ignore disconnect error
      }
      this.sourceNode = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }

  private updateState(next: AudioPlaybackState): void {
    this.state = next;
    this.options.onPlaybackStateChange?.({ ...next });
  }
}

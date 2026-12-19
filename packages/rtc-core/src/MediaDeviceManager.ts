import type { CameraFacingMode, PublishVideoPreset } from "@pocketfamily/shared";

export interface CaptureOptions {
  preset: PublishVideoPreset;
  facingMode?: CameraFacingMode;
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
}

export interface MediaDevicesLike {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  enumerateDevices?: () => Promise<MediaDeviceInfo[]>;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface MediaDeviceManagerOptions {
  mediaDevices?: MediaDevicesLike | null;
  /** Delay between stopping old camera track and opening opposite camera (Android Camera2 HAL release). */
  cameraReleaseDelayMs?: number;
  onTrackEnded?: (kind: "audio" | "video", track: MediaStreamTrack) => void;
  onTrackMuteChanged?: (kind: "audio" | "video", muted: boolean) => void;
  onDeviceChange?: () => void;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface SwitchCameraHooks {
  /** Called BEFORE stopping the active video track so RTCRtpSender detaches cleanly. */
  onDetachVideoTrack: () => Promise<void>;
  /** Called AFTER acquiring the new camera track to attach it to RTCRtpSender. */
  onAttachVideoTrack: (track: MediaStreamTrack) => Promise<void>;
  /** Optional hook to rebind local preview with a FRESH MediaStream reference (avoids Chromium black screen). */
  onPreviewStreamUpdated?: (freshPreviewStream: MediaStream) => void;
}

export function buildVideoConstraints(
  preset: PublishVideoPreset,
  facingMode: CameraFacingMode,
  exactFacing = false,
): MediaTrackConstraints | false {
  if (preset === "audio-only") {
    return false;
  }
  const facingConstraint: ConstrainDOMString = exactFacing
    ? { exact: facingMode }
    : { ideal: facingMode };

  if (preset === "720p") {
    return {
      facingMode: facingConstraint,
      width: { ideal: 1280, max: 1280 },
      height: { ideal: 720, max: 720 },
      frameRate: { ideal: 24, max: 30 },
    };
  }
  return {
    facingMode: facingConstraint,
    width: { ideal: 640, max: 854 },
    height: { ideal: 480, max: 480 },
    frameRate: { ideal: 20, max: 24 },
  };
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Manages local camera & microphone lifecycle with strict hardware release guarantees.
 * Fixes T03 (Android rear-to-front black screen) by releasing Camera2 HAL before opening the
 * opposite lens and emitting a fresh MediaStream reference for local <video> preview.
 */
export class MediaDeviceManager {
  private readonly devices: MediaDevicesLike | null;
  private readonly cameraReleaseDelayMs: number;
  private readonly options: MediaDeviceManagerOptions;

  private stream: MediaStream | null = null;
  private externalAudioManaged = false;
  private videoCaptureEpoch = 0;
  private externalAudioTrack: MediaStreamTrack | null = null;
  private lastCaptureOptions: CaptureOptions | null = null;
  private facingMode: CameraFacingMode = "user";
  private audioMuted = false;
  private videoPaused = false;
  private switchingCamera = false;
  private deviceChangeBound: (() => void) | null = null;
  private trackCleanupFns: Array<() => void> = [];

  constructor(options: MediaDeviceManagerOptions = {}) {
    this.options = options;
    this.cameraReleaseDelayMs = options.cameraReleaseDelayMs ?? 150;
    this.devices =
      options.mediaDevices !== undefined
        ? options.mediaDevices
        : typeof navigator !== "undefined"
          ? (navigator.mediaDevices ?? null)
          : null;
  }

  get currentStream(): MediaStream | null {
    return this.stream;
  }

  get currentFacingMode(): CameraFacingMode {
    return this.facingMode;
  }

  get isAudioMuted(): boolean {
    return this.audioMuted;
  }

  get isVideoPaused(): boolean {
    return this.videoPaused;
  }

  get isSwitchingCamera(): boolean {
    return this.switchingCamera;
  }

  get currentCaptureOptions(): CaptureOptions | null {
    return this.lastCaptureOptions;
  }

  async acquire(capture: CaptureOptions): Promise<MediaStream> {
    this.release();
    const epoch = this.videoCaptureEpoch;
    if (!this.devices) {
      throw new Error("navigator.mediaDevices is unavailable (HTTPS required)");
    }

    const facing = capture.facingMode ?? this.facingMode;
    this.facingMode = facing;
    this.lastCaptureOptions = { ...capture, facingMode: facing };

    const stream = await this.devices.getUserMedia({
      audio: {
        echoCancellation: capture.echoCancellation ?? true,
        noiseSuppression: capture.noiseSuppression ?? true,
        autoGainControl: capture.autoGainControl ?? true,
      },
      video: buildVideoConstraints(capture.preset, facing, false),
    });

    if (epoch !== this.videoCaptureEpoch) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      }
      throw new Error("Media capture cancelled");
    }

    this.stream = stream;
    this.audioMuted = false;
    this.videoPaused = false;
    this.attachTrackWatchers(stream);
    this.installDeviceChangeListener();
    return stream;
  }

  /**
   * Check whether any expected local track has ended (e.g., after iOS cellular call or BT disconnect).
   */
  hasEndedTrack(): boolean {
    if (this.externalAudioManaged) {
      return this.stream?.getVideoTracks().some((track) => track.readyState === "ended") ?? false;
    }
    if (!this.stream) {
      return true;
    }
    const tracks = this.stream.getTracks();
    if (tracks.length === 0) {
      return true;
    }
    return tracks.some((t) => t.readyState === "ended");
  }

  /**
   * Re-acquire local media using last capture options when iOS/Android ended a track.
   */
  async reacquireIfEnded(): Promise<{ reacquired: boolean; stream: MediaStream | null }> {
    if (this.externalAudioManaged) {
      // An absent external mic can be intentional, and only its owner may reacquire it.
      const capture = this.lastCaptureOptions;
      if (!this.hasEndedTrack() || !capture || capture.preset === "audio-only" || this.switchingCamera) {
        return { reacquired: false, stream: this.stream };
      }
      const paused = this.videoPaused;
      const fresh = await this.acquireVideoOnly(capture.preset, this.facingMode);
      if (paused) this.setVideoPaused(true);
      return { reacquired: true, stream: fresh };
    }
    if (this.stream && !this.hasEndedTrack()) {
      return { reacquired: false, stream: this.stream };
    }
    if (!this.lastCaptureOptions) {
      throw new Error("Cannot reacquire media: no previous capture configuration");
    }
    const wasMuted = this.audioMuted;
    const wasVideoPaused = this.videoPaused;
    this.log("warn", "Local media track ended; re-acquiring getUserMedia");
    const fresh = await this.acquire({
      ...this.lastCaptureOptions,
      facingMode: this.facingMode,
    });
    if (wasMuted) {
      this.setAudioMuted(true);
    }
    if (wasVideoPaused) {
      this.setVideoPaused(true);
    }
    return { reacquired: true, stream: fresh };
  }

  setAudioMuted(muted: boolean): void {
    this.audioMuted = muted;
    if (!this.stream) {
      return;
    }
    for (const track of this.stream.getAudioTracks()) {
      track.enabled = !muted;
    }
  }

  setVideoPaused(paused: boolean): void {
    this.videoPaused = paused;
    if (!this.stream) {
      return;
    }
    for (const track of this.stream.getVideoTracks()) {
      track.enabled = !paused;
    }
  }

  /**
   * Serial, Android Camera2-safe camera switch:
   * 1. Detach sender (`replaceTrack(null)`)
   * 2. Stop and remove old video track(s)
   * 3. Allow HAL release settle delay
   * 4. Acquire target lens (`exact` -> `ideal` -> `deviceId` fallback)
   * 5. Attach new track (`replaceTrack(newTrack)`)
   * 6. Build a FRESH MediaStream so Chromium <video> never freezes on same-reference srcObject.
   */
  async switchCamera(hooks: SwitchCameraHooks): Promise<CameraFacingMode> {
    if (this.switchingCamera) {
      throw new Error("Camera switch already in progress");
    }
    if (!this.stream || !this.devices || !this.lastCaptureOptions) {
      throw new Error("No active media stream for camera switch");
    }
    if (this.lastCaptureOptions.preset === "audio-only") {
      throw new Error("Cannot switch camera in audio-only mode");
    }

    this.switchingCamera = true;
    const epoch = ++this.videoCaptureEpoch;
    const current = () => epoch === this.videoCaptureEpoch;
    const requireCurrent = (track?: MediaStreamTrack) => {
      if (current()) return;
      track?.stop();
      throw new Error("Camera switch cancelled");
    };
    const previousFacing = this.facingMode;
    const nextFacing: CameraFacingMode = previousFacing === "user" ? "environment" : "user";
    const previousVideoDeviceId =
      this.stream.getVideoTracks()[0]?.getSettings?.()?.deviceId;

    try {
      // Step 1: Detach RTCRtpSender first while keeping WHIP session alive
      await hooks.onDetachVideoTrack();
      requireCurrent();

      // Step 2: Stop old camera track completely to free Android Camera2 HAL
      const oldVideoTracks = this.stream.getVideoTracks();
      for (const oldTrack of oldVideoTracks) {
        oldTrack.onended = null;
        oldTrack.onmute = null;
        oldTrack.onunmute = null;
        this.stream.removeTrack(oldTrack);
        oldTrack.stop();
      }

      // Step 3: Brief release window for mobile Camera2 HAL
      await delay(this.cameraReleaseDelayMs);
      requireCurrent();

      // Step 4: Open opposite camera with robust fallback chain
      let newTrack: MediaStreamTrack;
      try {
        newTrack = await this.acquireVideoTrackForFacing(
          this.lastCaptureOptions.preset,
          nextFacing,
          previousVideoDeviceId,
          requireCurrent,
        );
      } catch (openErr) {
        requireCurrent();
        this.log(
          "warn",
          `Opening ${nextFacing} camera failed (${String(openErr)}); rolling back to ${previousFacing}`,
        );
        newTrack = await this.acquireVideoTrackForFacing(
          this.lastCaptureOptions.preset,
          previousFacing,
          undefined,
          requireCurrent,
        );
        requireCurrent(newTrack);
        newTrack.enabled = !this.videoPaused;
        this.rebuildManagedStreamWithVideo(newTrack, hooks.onPreviewStreamUpdated);
        await hooks.onAttachVideoTrack(newTrack);
        throw openErr;
      }

      // Step 5 & 6: Attach to WHIP sender and emit fresh MediaStream for local <video>
      requireCurrent(newTrack);
      newTrack.enabled = !this.videoPaused;
      this.facingMode = nextFacing;
      this.lastCaptureOptions = { ...this.lastCaptureOptions, facingMode: nextFacing };
      this.rebuildManagedStreamWithVideo(newTrack, hooks.onPreviewStreamUpdated);
      await hooks.onAttachVideoTrack(newTrack);

      this.log(
        "info",
        `Camera switched cleanly: ${previousFacing} -> ${nextFacing}`,
      );
      return nextFacing;
    } finally {
      if (current()) this.switchingCamera = false;
    }
  }

  /**
   * Bind a persistent microphone track owned externally (e.g. by AudioTrackManager)
   * so camera acquisition, toggling, and video-only release NEVER stop or recreate the mic track.
   */
  bindExternalAudioTrack(track: MediaStreamTrack | null): MediaStream | null {
    this.externalAudioManaged = true;
    this.externalAudioTrack = track;
    const videoTracks = this.stream
      ? this.stream.getVideoTracks().filter((t) => t.readyState !== "ended")
      : [];
    const tracks: MediaStreamTrack[] = [];
    if (track && track.readyState !== "ended") {
      tracks.push(track);
    }
    tracks.push(...videoTracks);

    if (tracks.length === 0) {
      this.stream = null;
      this.clearTrackWatchers();
      return null;
    }

    this.stream = typeof MediaStream !== "undefined" ? new MediaStream(tracks) : this.stream;
    if (!this.lastCaptureOptions) {
      this.lastCaptureOptions = {
        preset: videoTracks.length > 0 ? "480p" : "audio-only",
        facingMode: this.facingMode,
      };
    }
    if (this.stream) {
      this.attachTrackWatchers(this.stream);
      this.installDeviceChangeListener();
    }
    return this.stream;
  }

  /**
   * Acquire camera video ONLY without touching or restarting the live microphone track.
   */
  async acquireVideoOnly(
    preset: Exclude<PublishVideoPreset, "audio-only">,
    facingMode?: CameraFacingMode,
  ): Promise<MediaStream> {
    if (!this.devices) {
      throw new Error("navigator.mediaDevices is unavailable (HTTPS required)");
    }
    this.releaseVideoOnly();
    const epoch = this.videoCaptureEpoch;

    const facing = facingMode ?? this.facingMode;
    this.facingMode = facing;
    this.lastCaptureOptions = {
      ...(this.lastCaptureOptions ?? { preset }),
      preset,
      facingMode: facing,
    };

    const camStream = await this.devices.getUserMedia({
      audio: false,
      video: buildVideoConstraints(preset, facing, false),
    });
    const newVideoTrack = camStream.getVideoTracks()[0];
    if (!newVideoTrack) {
      throw new Error("getUserMedia returned no video track");
    }

    if (epoch !== this.videoCaptureEpoch) {
      newVideoTrack.stop();
      throw new Error("Camera capture cancelled");
    }

    const audioTracks = this.externalAudioManaged
      ? this.externalAudioTrack?.readyState === "live" ? [this.externalAudioTrack] : []
      : (this.stream?.getAudioTracks().filter((t) => t.readyState !== "ended") ?? []);

    this.videoPaused = false;
    this.stream =
      typeof MediaStream !== "undefined"
        ? new MediaStream([...audioTracks, newVideoTrack])
        : camStream;

    this.attachTrackWatchers(this.stream);
    this.installDeviceChangeListener();
    return this.stream;
  }

  /**
   * Stop and release ONLY camera video tracks while preserving the active microphone track.
   */
  releaseVideoOnly(): MediaStream | null {
    this.videoCaptureEpoch += 1;
    this.switchingCamera = false;
    if (!this.stream) {
      return null;
    }
    const videoTracks = this.stream.getVideoTracks();
    for (const track of videoTracks) {
      try {
        track.stop();
      } catch {
        // Ignore stop errors
      }
    }
    this.videoPaused = false;
    if (this.lastCaptureOptions) {
      this.lastCaptureOptions = { ...this.lastCaptureOptions, preset: "audio-only" };
    }

    const audioTracks = this.externalAudioTrack
      ? this.externalAudioTrack.readyState !== "ended"
        ? [this.externalAudioTrack]
        : []
      : this.stream.getAudioTracks().filter((t) => t.readyState !== "ended");

    if (audioTracks.length === 0) {
      this.stream = null;
      this.clearTrackWatchers();
      return null;
    }

    this.stream = typeof MediaStream !== "undefined" ? new MediaStream(audioTracks) : this.stream;
    if (this.stream) {
      this.attachTrackWatchers(this.stream);
    }
    return this.stream;
  }

  /**
   * Release all local camera/mic tracks and listeners immediately.
   * When an external audio track is bound, pass keepExternalAudio=true to leave mic teardown to AudioTrackManager.
   */
  release(options?: { keepExternalAudio?: boolean }): void {
    this.videoCaptureEpoch += 1;
    this.switchingCamera = false;
    this.removeDeviceChangeListener();
    this.clearTrackWatchers();

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        if (options?.keepExternalAudio && track === this.externalAudioTrack) {
          continue;
        }
        try {
          track.stop();
        } catch {
          // Ignore stop errors
        }
      }
      this.stream = null;
    }
    if (!options?.keepExternalAudio) {
      this.externalAudioManaged = false;
      this.externalAudioTrack = null;
    }
    this.audioMuted = false;
    this.videoPaused = false;
  }

  private async acquireVideoTrackForFacing(
    preset: PublishVideoPreset,
    facing: CameraFacingMode,
    excludeDeviceId?: string,
    requireCurrent: (track?: MediaStreamTrack) => void = () => {},
  ): Promise<MediaStreamTrack> {
    if (!this.devices) {
      throw new Error("mediaDevices unavailable");
    }

    requireCurrent();
    // Attempt 1: facingMode: { exact }
    try {
      const exactStream = await this.devices.getUserMedia({
        audio: false,
        video: buildVideoConstraints(preset, facing, true),
      });
      const track = exactStream.getVideoTracks()[0];
      requireCurrent(track);
      if (track) {
        return track;
      }
    } catch {
      requireCurrent();
      // Fall through to deviceId / ideal fallback
    }

    // Attempt 2: explicit videoinput deviceId different from current lens
    if (this.devices.enumerateDevices) {
      try {
        const list = await this.devices.enumerateDevices();
        requireCurrent();
        const cameras = list.filter((d) => d.kind === "videoinput");
        const keyword = facing === "environment" ? /back|rear|environment/i : /front|user/i;
        const candidate =
          cameras.find((d) => d.deviceId !== excludeDeviceId && keyword.test(d.label)) ??
          cameras.find((d) => d.deviceId !== excludeDeviceId);

        if (candidate?.deviceId) {
          const base = buildVideoConstraints(preset, facing, false);
          if (base) {
            const { facingMode: _ignored, ...rest } = base;
            const byIdStream = await this.devices.getUserMedia({
              audio: false,
              video: { ...rest, deviceId: { exact: candidate.deviceId } },
            });
            const track = byIdStream.getVideoTracks()[0];
            requireCurrent(track);
            if (track) {
              return track;
            }
          }
        }
      } catch {
        // Fall through to ideal
      }
    }

    // Attempt 3: facingMode: { ideal }
    requireCurrent();
    const idealStream = await this.devices.getUserMedia({
      audio: false,
      video: buildVideoConstraints(preset, facing, false),
    });
    const track = idealStream.getVideoTracks()[0];
    requireCurrent(track);
    if (!track) {
      throw new Error("getUserMedia returned no video track");
    }
    return track;
  }

  private rebuildManagedStreamWithVideo(
    newVideoTrack: MediaStreamTrack,
    onPreviewStreamUpdated?: (freshPreviewStream: MediaStream) => void,
  ): void {
    const audioTracks = this.stream ? this.stream.getAudioTracks() : [];
    const nextTracks = [...audioTracks, newVideoTrack];

    if (typeof MediaStream !== "undefined") {
      // Create a brand new MediaStream reference so Chromium <video> always rebinds surface
      this.stream = new MediaStream(nextTracks);
    } else if (this.stream) {
      this.stream.addTrack(newVideoTrack);
    }

    this.clearTrackWatchers();
    if (this.stream) {
      this.attachTrackWatchers(this.stream);
      onPreviewStreamUpdated?.(this.stream);
    }
  }

  private attachTrackWatchers(stream: MediaStream): void {
    this.clearTrackWatchers();
    for (const track of stream.getTracks()) {
      const kind: "audio" | "video" = track.kind === "video" ? "video" : "audio";
      const onEnded = (): void => {
        this.log("warn", `Local ${kind} track ended unexpectedly`);
        this.options.onTrackEnded?.(kind, track);
      };
      const onMute = (): void => {
        this.log("warn", `Local ${kind} track muted by OS/hardware`);
        this.options.onTrackMuteChanged?.(kind, true);
      };
      const onUnmute = (): void => {
        this.log("info", `Local ${kind} track unmuted by OS/hardware`);
        this.options.onTrackMuteChanged?.(kind, false);
      };
      track.addEventListener?.("ended", onEnded);
      track.addEventListener?.("mute", onMute);
      track.addEventListener?.("unmute", onUnmute);
      this.trackCleanupFns.push(() => {
        track.removeEventListener?.("ended", onEnded);
        track.removeEventListener?.("mute", onMute);
        track.removeEventListener?.("unmute", onUnmute);
      });
    }
  }

  private clearTrackWatchers(): void {
    for (const fn of this.trackCleanupFns) {
      fn();
    }
    this.trackCleanupFns = [];
  }

  private installDeviceChangeListener(): void {
    if (!this.devices?.addEventListener || this.deviceChangeBound) {
      return;
    }
    this.deviceChangeBound = () => {
      this.log("info", "Media device list changed (e.g., Bluetooth headset)");
      this.options.onDeviceChange?.();
    };
    this.devices.addEventListener("devicechange", this.deviceChangeBound);
  }

  private removeDeviceChangeListener(): void {
    if (this.devices?.removeEventListener && this.deviceChangeBound) {
      this.devices.removeEventListener("devicechange", this.deviceChangeBound);
      this.deviceChangeBound = null;
    }
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    this.options.onLog?.(level, message);
  }
}

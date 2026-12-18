import { WhipPublisher } from "@pocketfamily/rtc-core";

export type PhoneCameraError = "not-configured" | "no-route" | "denied" | "failed";
export type PhoneCameraFacing = "user" | "environment";
export type PhoneCameraPublisherEvents = {
  stream: (stream: MediaStream, facing: PhoneCameraFacing | null) => void;
  ready?: (ready: boolean) => void;
  connected: () => void;
  error: (error: PhoneCameraError) => void;
};

export async function isPhoneCameraNotConfigured(response: Response): Promise<boolean> {
  if (response.status !== 404 || !response.headers.get("Content-Type")?.startsWith("application/json")) return false;
  const reader = response.body?.getReader();
  if (!reader) return false;
  try {
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 512) {
        void reader.cancel().catch(() => {});
        return false;
      }
      text += decoder.decode(next.value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text)?.error === "Camera stream is not configured";
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}

/** One local, explicit, call-bound camera owner. Never uses the main call's device manager. */
export class PhoneCameraPublisher {
  private readonly abort = new AbortController();
  private opening = false;
  private flipping = false;
  private closed = false;
  private released = false;
  private facing: PhoneCameraFacing | null = null;
  private requestedFacing: PhoneCameraFacing = "user";
  private stream: MediaStream | null = null;
  private activeTrack: MediaStreamTrack | null = null;
  private onTrackEnded: (() => void) | null = null;
  private publisher: WhipPublisher | null = null;

  constructor(
    private readonly endpoint: string,
    private readonly wireFetch: typeof fetch,
    private readonly current: () => boolean,
    private readonly release: () => void,
    private readonly events: PhoneCameraPublisherEvents,
  ) {}

  get currentFacing(): PhoneCameraFacing | null {
    return this.facing;
  }

  start(): void {
    if (this.closed || this.opening || this.publisher) return;
    this.opening = true;
    void this.open().finally(() => {
      this.opening = false;
      if (this.closed) this.releaseOnce();
    });
  }

  async flip(): Promise<PhoneCameraFacing | null> {
    const pub = this.publisher;
    const pc = pub?.peerConnection;
    if (!this.live() || this.opening || this.flipping || !pub || !pc || pub.lifecycleState !== "connected" ||
        !navigator.mediaDevices?.getUserMedia) return null;
    const sameSender = () => pub.peerConnection === pc && pub.lifecycleState === "connected";
    const previous = this.facing ?? this.requestedFacing;
    let target: PhoneCameraFacing = previous === "user" ? "environment" : "user";
    this.flipping = true;
    try {
      // Single-camera phones may require releasing the device before opening its
      // other lens. Never release the last good stream before WHIP owns a sender.
      const detached = await pub.replaceVideoTrack(null);
      if (!this.live()) { this.close(); return null; }
      if (!detached) return null;
      if (!sameSender()) {
        // A replacement PC is negotiating from the original (still live) stream.
        // If the same PC instead left ready state, never leave its sender detached.
        if (pub.peerConnection === pc) this.fail("failed");
        return null;
      }
      this.stopLocalTrack();

      let captured: MediaStream;
      try {
        captured = await this.captureCamera(target);
      } catch {
        if (!this.live()) { this.close(); return null; }
        if (!sameSender()) { this.fail("failed"); return null; }
        target = previous;
        captured = await this.captureCamera(target);
      }
      if (!this.live() || !sameSender()) {
        captured.getTracks().forEach((track) => track.stop());
        this.fail("failed");
        return null;
      }

      this.stream = captured; // close() owns this capture, including during replaceTrack().
      const track = this.bindSingleVideoTrack(captured);
      if (!track || !await pub.replaceVideoTrack(track) || !this.live() || !sameSender()) {
        this.fail("failed");
        return null;
      }
      this.reportStream(captured, track, target);
      return this.facing;
    } catch {
      this.fail("failed");
      return null;
    } finally {
      this.flipping = false;
      if (this.closed) this.releaseOnce();
    }
  }

  private reportStream(stream: MediaStream, track: MediaStreamTrack, requested: PhoneCameraFacing): void {
    // facingMode is a preference: a single-camera phone may return the same lens.
    const actual = track.getSettings?.().facingMode;
    this.facing = actual === "user" || actual === "environment" ? actual : null;
    this.requestedFacing = requested;
    this.events.stream(stream, this.facing);
  }

  private async captureCamera(facingMode: PhoneCameraFacing): Promise<MediaStream> {
    return navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode,
        width: { ideal: 480 },
        height: { ideal: 360 },
        frameRate: { ideal: 15, max: 18 },
      },
    });
  }

  private bindSingleVideoTrack(captured: MediaStream): MediaStreamTrack | null {
    const [videoTrack] = captured.getVideoTracks();
    for (const track of captured.getTracks()) {
      if (track === videoTrack) continue;
      track.stop();
      captured.removeTrack(track);
    }
    if (!videoTrack || videoTrack.readyState !== "live") {
      return null;
    }
    const endedHandler = () => this.fail("failed");
    this.activeTrack = videoTrack;
    this.onTrackEnded = endedHandler;
    videoTrack.addEventListener("ended", endedHandler, { once: true });
    return videoTrack;
  }

  private stopLocalTrack(): void {
    if (this.activeTrack && this.onTrackEnded) {
      this.activeTrack.removeEventListener("ended", this.onTrackEnded);
    }
    this.activeTrack = null;
    this.onTrackEnded = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
  }

  private async open(): Promise<void> {
    // Gate before asking for camera permission; old servers and disabled paths stay voice-only.
    const timeout = setTimeout(() => this.abort.abort(), 8_000);
    try {
      const check = await this.wireFetch(this.endpoint, { method: "OPTIONS", signal: this.abort.signal });
      if (!this.live() || this.abort.signal.aborted) { this.fail("failed"); return; }
      if (!check.ok) {
        const known = await isPhoneCameraNotConfigured(check);
        this.fail(known ? "not-configured" : check.status === 404 ? "no-route" : "failed");
        return;
      }
    } catch {
      this.fail("failed");
      return;
    } finally {
      clearTimeout(timeout);
    }

    try {
      if (!this.live() || !navigator.mediaDevices?.getUserMedia) { this.fail("failed"); return; }
      const captured = await this.captureCamera(this.requestedFacing);
      if (!this.live()) {
        captured.getTracks().forEach((track) => track.stop());
        this.close();
        return;
      }
      this.stream = captured;
      const videoTrack = this.bindSingleVideoTrack(captured);
      if (!videoTrack) {
        this.fail("failed");
        return;
      }
      this.reportStream(captured, videoTrack, this.requestedFacing);
      if (!this.live()) { this.close(); return; }
      this.publisher = new WhipPublisher({
        endpointUrl: this.endpoint,
        getStream: () => this.live() ? this.stream : null,
        videoOnly: true,
        preferredVideoCodec: "video/h264",
        maxVideoBitrateKbps: 450,
        maxReconnectAttempts: 2,
        httpTimeoutMs: 8_000,
        fetchImpl: this.wireFetch,
        deleteOnPageHide: true,
        onStateChange: (state) => { if (this.live()) this.events.ready?.(state === "connected"); },
        onConnected: () => { if (this.live()) this.events.connected(); },
        onError: ({ willRetry }) => { if (!willRetry) this.fail("failed"); },
      });
      this.publisher.start();
    } catch (error) {
      this.fail(error instanceof DOMException && error.name === "NotAllowedError" ? "denied" : "failed");
    }
  }

  private live(): boolean { return !this.closed && this.current(); }

  private releaseOnce(): void {
    if (this.released) return;
    this.released = true;
    this.release();
  }

  private fail(reason: PhoneCameraError): void {
    const visible = this.live();
    this.close();
    if (visible) this.events.error(reason);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    this.stopLocalTrack();
    this.publisher?.close();
    this.publisher = null;
    // An OS permission prompt or flip may not be cancellable. Keep the capture slot
    // reserved until its late tracks have been stopped, even after navigation.
    if (!this.opening && !this.flipping) this.releaseOnce();
  }
}

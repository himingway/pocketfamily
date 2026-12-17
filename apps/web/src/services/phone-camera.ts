import { WhipPublisher } from "@pocketfamily/rtc-core";

export type PhoneCameraError = "not-configured" | "no-route" | "denied" | "failed";
export type PhoneCameraFacing = "user" | "environment";
export type PhoneCameraPublisherEvents = {
  stream: (stream: MediaStream) => void;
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
  private facing: PhoneCameraFacing = "user";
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

  get currentFacing(): PhoneCameraFacing {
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
    if (!this.live() || this.opening || this.flipping || !this.publisher || !navigator.mediaDevices?.getUserMedia) {
      return null;
    }
    const previousFacing = this.facing;
    const nextFacing: PhoneCameraFacing = previousFacing === "user" ? "environment" : "user";
    this.flipping = true;
    try {
      await this.publisher.replaceVideoTrack(null);
      this.stopLocalTrack();

      let captured: MediaStream;
      let resolvedFacing = nextFacing;
      try {
        captured = await this.captureCamera(nextFacing);
      } catch {
        if (!this.live()) return null;
        captured = await this.captureCamera(previousFacing);
        resolvedFacing = previousFacing;
      }

      if (!this.live()) {
        captured.getTracks().forEach((track) => track.stop());
        this.close();
        return null;
      }

      const videoTrack = this.bindSingleVideoTrack(captured);
      if (!videoTrack) {
        this.fail("failed");
        return null;
      }
      this.facing = resolvedFacing;
      this.stream = captured;
      await this.publisher.replaceVideoTrack(videoTrack);
      this.events.stream(captured);
      return resolvedFacing;
    } catch {
      if (this.live()) this.fail("failed");
      return null;
    } finally {
      this.flipping = false;
      if (this.closed) this.releaseOnce();
    }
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
      const captured = await this.captureCamera(this.facing);
      if (!this.live()) {
        captured.getTracks().forEach((track) => track.stop());
        this.close();
        return;
      }
      const videoTrack = this.bindSingleVideoTrack(captured);
      if (!videoTrack) {
        this.fail("failed");
        return;
      }
      this.stream = captured;
      this.events.stream(this.stream);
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

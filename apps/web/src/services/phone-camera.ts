import { WhipPublisher } from "@pocketfamily/rtc-core";

export type PhoneCameraError = "not-configured" | "no-route" | "denied" | "failed";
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
  private closed = false;
  private stream: MediaStream | null = null;
  private publisher: WhipPublisher | null = null;

  constructor(
    private readonly endpoint: string,
    private readonly wireFetch: typeof fetch,
    private readonly current: () => boolean,
    private readonly release: () => void,
    private readonly events: PhoneCameraPublisherEvents,
  ) {}

  start(): void {
    if (this.closed || this.opening || this.publisher) return;
    this.opening = true;
    void this.open().finally(() => {
      this.opening = false;
      if (this.closed) this.release();
    });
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
      const captured = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: "user",
          width: { ideal: 480 }, height: { ideal: 360 },
          frameRate: { ideal: 15, max: 18 },
        },
      });
      if (!this.live()) {
        captured.getTracks().forEach((track) => track.stop());
        this.close();
        return;
      }
      const [videoTrack] = captured.getVideoTracks();
      for (const track of captured.getTracks()) {
        if (track === videoTrack) continue;
        track.stop();
        captured.removeTrack(track);
      }
      if (!videoTrack || videoTrack.readyState !== "live") {
        this.fail("failed");
        return;
      }
      this.stream = captured;
      videoTrack.addEventListener("ended", () => this.fail("failed"), { once: true });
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

  private fail(reason: PhoneCameraError): void {
    const visible = this.live();
    this.close();
    if (visible) this.events.error(reason);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.publisher?.close();
    this.publisher = null;
    // An OS permission prompt may not be cancellable. Keep the capture slot
    // reserved until its late tracks have been stopped, even after navigation.
    if (!this.opening) this.release();
  }
}

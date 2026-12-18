import { afterEach, describe, expect, it, vi } from "vitest";
import type { WhipPublisherOptions } from "@pocketfamily/rtc-core";
import { PhoneCameraPublisher } from "../services/phone-camera";

let whip: {
  options: WhipPublisherOptions;
  lifecycleState: string;
  peerConnection: object | null;
  replaceVideoTrack: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};
vi.mock("@pocketfamily/rtc-core", () => ({
  WhipPublisher: class {
    lifecycleState = "connecting";
    peerConnection: object | null = null;
    replaceVideoTrack = vi.fn().mockResolvedValue(true);
    close = vi.fn();
    constructor(public options: WhipPublisherOptions) { whip = this; }
    start() { this.options.onStateChange?.("connecting"); }
  },
}));

function camera(facingMode?: string) {
  const track = {
    kind: "video", readyState: "live", stop: vi.fn(), getSettings: () => ({ facingMode }),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  };
  const stream = {
    getTracks: () => [track], getVideoTracks: () => [track], removeTrack: vi.fn(),
  } as unknown as MediaStream;
  return { track, stream };
}

function pending<T>() {
  let resolve!: (value: T) => void;
  const wait = new Promise<T>((ok) => { resolve = ok; });
  return { wait, resolve };
}

async function open(capture: ReturnType<typeof vi.fn>, current = () => true) {
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: capture } });
  const events = { stream: vi.fn(), ready: vi.fn(), connected: vi.fn(), error: vi.fn() };
  const release = vi.fn();
  const publisher = new PhoneCameraPublisher(endpoint, async () => new Response(null, { status: 204 }),
    current, release, events);
  publisher.start();
  await vi.waitFor(() => expect(events.ready).toHaveBeenCalledWith(false));
  return { publisher, release, events };
}

function connected() {
  whip.peerConnection = {};
  whip.lifecycleState = "connected";
  whip.options.onStateChange?.("connected");
}

const endpoint = "https://disposable.example/api/rtc/whip/camera/home";

describe("foreground phone camera publisher", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [{ error: "Camera stream is not configured" }, "not-configured"],
    [{ error: "Unknown route" }, "no-route"],
  ])("does not acquire hardware or open WHIP when the route is unavailable (%j)", async (response, reason) => {
    const capture = vi.fn();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: capture } });
    const fetch = vi.fn(async () => Response.json(response, { status: 404 }));
    const error = vi.fn();
    const release = vi.fn();
    new PhoneCameraPublisher(endpoint, fetch, () => true, release,
      { stream: vi.fn(), connected: vi.fn(), error }).start();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(error).toHaveBeenCalledWith(reason);
    expect(capture).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(endpoint, expect.objectContaining({ method: "OPTIONS" }));
  });

  it("cancels a stale approval, stops its tracks and holds the capture slot until disposal", async () => {
    let approved: (stream: MediaStream) => void = () => {};
    const capture = vi.fn(() => new Promise<MediaStream>((resolve) => { approved = resolve; }));
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: capture } });
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const release = vi.fn();
    const stream = vi.fn();
    const publisher = new PhoneCameraPublisher(endpoint, fetch, () => true, release,
      { stream, connected: vi.fn(), error: vi.fn() });
    publisher.start();
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ audio: false }));
    publisher.close();
    expect(release).not.toHaveBeenCalled();
    const stop = vi.fn();
    approved({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(stop).toHaveBeenCalledOnce();
    expect(stream).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("preserves the current stream while WHIP OPTIONS is pending or its sender is unavailable", async () => {
    const first = camera("user");
    const capture = vi.fn().mockResolvedValue(first.stream);
    const { publisher, events } = await open(capture);
    expect(await publisher.flip()).toBeNull();
    expect(whip.replaceVideoTrack).not.toHaveBeenCalled();
    connected();
    expect(events.ready).toHaveBeenLastCalledWith(true);
    whip.replaceVideoTrack.mockResolvedValue(false);
    expect(await publisher.flip()).toBeNull();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(first.track.stop).not.toHaveBeenCalled();
    expect(whip.options.getStream()).toBe(first.stream);
    publisher.close();
  });

  it.each([false, true])("safely handles a session change while detaching (replacement PC: %s)", async (replaced) => {
    const first = camera("user");
    const capture = vi.fn().mockResolvedValue(first.stream);
    const { publisher, events } = await open(capture);
    connected();
    const detach = pending<boolean>();
    whip.replaceVideoTrack.mockReturnValue(detach.wait);
    const flip = publisher.flip();
    if (replaced) whip.peerConnection = {};
    whip.lifecycleState = "reconnecting";
    detach.resolve(true);
    expect(await flip).toBeNull();
    expect(capture).toHaveBeenCalledOnce();
    expect(first.track.stop).toHaveBeenCalledTimes(replaced ? 0 : 1);
    expect(events.error).toHaveBeenCalledTimes(replaced ? 0 : 1);
    if (replaced) expect(whip.options.getStream()).toBe(first.stream);
    publisher.close();
  });

  it.each(["close", "background"])("does not reopen the device after %s during a pending detach", async (reason) => {
    const first = camera("user");
    const capture = vi.fn().mockResolvedValue(first.stream);
    let current = true;
    const { publisher, release, events } = await open(capture, () => current);
    connected();
    const detach = pending<boolean>();
    whip.replaceVideoTrack.mockReturnValue(detach.wait);
    const flip = publisher.flip();
    if (reason === "close") publisher.close(); else current = false;
    detach.resolve(true);
    expect(await flip).toBeNull();
    expect(capture).toHaveBeenCalledOnce();
    expect(first.track.stop).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(events.error).not.toHaveBeenCalled();
  });

  it("stops a late capture and holds the capture slot until disposal when closed mid-flip", async () => {
    const first = camera("user");
    const late = camera("environment");
    const waiting = pending<MediaStream>();
    const capture = vi.fn().mockResolvedValueOnce(first.stream).mockReturnValueOnce(waiting.wait);
    const { publisher, release, events } = await open(capture);
    connected();
    const flip = publisher.flip();
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(2));
    publisher.close();
    expect(release).not.toHaveBeenCalled();
    waiting.resolve(late.stream);
    expect(await flip).toBeNull();
    expect(late.track.stop).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(events.stream).toHaveBeenCalledTimes(1);
  });

  it("does not publish a stale preview if closed during the final replace", async () => {
    const first = camera("user"), late = camera("environment");
    const capture = vi.fn().mockResolvedValueOnce(first.stream).mockResolvedValueOnce(late.stream);
    const { publisher, release, events } = await open(capture);
    connected();
    const attach = pending<boolean>();
    whip.replaceVideoTrack.mockResolvedValueOnce(true).mockReturnValueOnce(attach.wait);
    const flip = publisher.flip();
    await vi.waitFor(() => expect(whip.replaceVideoTrack).toHaveBeenCalledTimes(2));
    publisher.close();
    expect(late.track.stop).toHaveBeenCalledOnce();
    attach.resolve(true);
    expect(await flip).toBeNull();
    expect(release).toHaveBeenCalledOnce();
    expect(events.stream).toHaveBeenCalledTimes(1);
  });

  it("fails only the camera if WHIP loses its sender during capture", async () => {
    const first = camera("user"), next = camera("environment");
    const { publisher, events, release } = await open(vi.fn().mockResolvedValueOnce(first.stream).mockResolvedValueOnce(next.stream));
    connected();
    whip.replaceVideoTrack.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await publisher.flip()).toBeNull();
    expect(first.track.stop).toHaveBeenCalledOnce();
    expect(next.track.stop).toHaveBeenCalledOnce();
    expect(events.stream).toHaveBeenCalledTimes(1);
    expect(events.error).toHaveBeenCalledWith("failed");
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(["environment", undefined])("uses the actual lens for mirroring, not a requested preference (%s)", async (reported) => {
    const first = camera("environment"), next = camera(reported);
    const capture = vi.fn().mockResolvedValueOnce(first.stream).mockResolvedValueOnce(next.stream);
    const { publisher, events } = await open(capture);
    expect(events.stream).toHaveBeenLastCalledWith(first.stream, "environment");
    connected();
    expect(await publisher.flip()).toBe(reported ?? null);
    expect(capture).toHaveBeenLastCalledWith(expect.objectContaining({
      audio: false, video: expect.objectContaining({ facingMode: "user" }),
    }));
    expect(events.stream).toHaveBeenLastCalledWith(next.stream, reported ?? null);
    publisher.close();
  });
});

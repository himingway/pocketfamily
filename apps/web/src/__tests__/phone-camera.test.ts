import { afterEach, describe, expect, it, vi } from "vitest";
import { PhoneCameraPublisher } from "../services/phone-camera";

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
});

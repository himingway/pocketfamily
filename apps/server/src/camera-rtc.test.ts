import { describe, expect, it, vi } from "vitest";
import type { MediaMtxCredentialSet } from "./config.js";
import { RtcSignalingProxy } from "./rtc-proxy.js";

const credentials: MediaMtxCredentialSet = {
  dadCamera: {
    publish: { user: "dad-video-pub-fixture", pass: "fake-publish-password" },
    read: { user: "dad-video-read-fixture", pass: "fake-read-password" },
  },
};
const video = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n";
const answer = { status: 201, headers: { location: "/camera/dad/whip/fake-camera-session" } };

describe("camera-only paths", () => {
  it("leave camera off when credentials are absent or incomplete", () => {
    for (const creds of [{}, { dadCamera: {...credentials.dadCamera!, read: {user: "fixture", pass: ""}} }]) {
      const proxy = new RtcSignalingProxy({
        mediamtxWebrtcUrl: "http://127.0.0.1:18889", credentials: creds,
        getAuthorizedCallContext: () => ({ callId: "call-a", generation: 1 }),
      });
      expect(proxy.authorize("dad", "whip", "camera/dad", "call-a")).toMatchObject({ status: 404 });
      expect(proxy.authorize("dad", "whip", "call/dad")).toMatchObject({ ok: true });
    }
  });

  it("requires the current call and authorizes only own publish or opposite read", () => {
    let current: {callId: string; generation: number} | null = { callId: "call-a", generation: 1 };
    const proxy = new RtcSignalingProxy({
      mediamtxWebrtcUrl: "http://127.0.0.1:18889", credentials,
      getAuthorizedCallContext: () => current,
    });
    expect(proxy.authorize("dad", "whip", "camera/dad", "call-a")).toMatchObject({ ok: true });
    expect(proxy.authorize("home", "whep", "camera/dad", "call-a")).toMatchObject({ ok: true });
    expect(proxy.authorize("home", "whip", "camera/dad", "call-a")).toMatchObject({ status: 403 });
    expect(proxy.authorize("dad", "whep", "camera/dad", "call-a")).toMatchObject({ status: 403 });
    expect(proxy.authorize("dad", "whip", "camera/dad")).toMatchObject({ status: 409 });
    expect(proxy.authorize("dad", "whip", "camera/dad", "old-call")).toMatchObject({ status: 409 });
    current = null;
    expect(proxy.authorize("dad", "whip", "camera/dad", "call-a")).toMatchObject({ status: 403 });
  });

  it("never negotiates microphone on the camera path and injects the isolated publish credentials", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(video, answer));
    const proxy = new RtcSignalingProxy({
      mediamtxWebrtcUrl: "http://127.0.0.1:18889", credentials, fetchImpl,
      getAuthorizedCallContext: () => ({ callId: "call-a", generation: 1 }),
    });
    const denied = await proxy.handlePost("fixture-device", "dad", "whip", "camera/dad",
      video + "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n", "call-a");
    expect(denied.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
    const opened = await proxy.handlePost("fixture-device", "dad", "whip", "camera/dad", video, "call-a");
    expect(opened.status).toBe(201);
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:18889/camera/dad/whip",
      expect.objectContaining({
        method: "POST", headers: expect.objectContaining({
          Authorization: "Basic " + Buffer.from("dad-video-pub-fixture:fake-publish-password").toString("base64"),
        }),
      }));
    expect(opened.headers.Location).toMatch(/^\/api\/rtc\/sessions\//);
  });

  it("cleans up a late camera session when an accepted call changes", async () => {
    let current = { callId: "call-a", generation: 1 };
    const fetchImpl = vi.fn<typeof fetch>(async (_url, options) => {
      if (options?.method === "DELETE") return new Response(null, { status: 204 });
      current = { callId: "call-b", generation: 2 };
      return new Response(video, answer);
    });
    const proxy = new RtcSignalingProxy({
      mediamtxWebrtcUrl: "http://127.0.0.1:18889", credentials, fetchImpl,
      getAuthorizedCallContext: () => current,
    });
    const stale = await proxy.handlePost("fixture-device", "dad", "whip", "camera/dad", video, "call-a");
    expect(stale.status).toBe(409);
    expect(proxy.activeSessionCount).toBe(0);
    expect(fetchImpl).toHaveBeenLastCalledWith("http://127.0.0.1:18889/camera/dad/whip/fake-camera-session",
      expect.objectContaining({ method: "DELETE" }));
  });
});

import { describe, expect, it, vi } from "vitest";
import { PocketFamilyDb } from "../db.js";
import { MediaMtxApiClient } from "../mediamtx-client.js";
import { PushService } from "../push-service.js";

describe("MediaMtxApiClient & PushService", () => {
  it("tracks live/pocket4 online transitions and auto-falls back from v1.22 to v1.17 kick endpoint", async () => {
    let pocket4Ready = false;
    const transitions: boolean[] = [];
    const kickUrls: string[] = [];

    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/v3/paths/get/live/pocket4")) {
        return new Response(
          JSON.stringify({
            ready: pocket4Ready,
            readyTime: pocket4Ready ? "2026-12-15T00:00:00Z" : null,
          }),
          { status: 200 },
        );
      }
      if (u.includes("/v3/webrtc/sessions/kick/")) {
        kickUrls.push(u);
        // Simulate older MediaMTX v1.17 returning 404 on new path
        return new Response("not found", { status: 404 });
      }
      if (u.includes("/v3/webrtcsessions/kick/")) {
        kickUrls.push(u);
        return new Response('{"status":"ok"}', { status: 200 });
      }
      return new Response(null, { status: 404 });
    });

    const api = new MediaMtxApiClient({
      apiUrl: "http://mediamtx:9997",
      fetchImpl: fetchMock as unknown as typeof fetch,
      onPocket4StatusChanged: (s) => transitions.push(s.online),
    });

    await api.pollPocket4Once();
    expect(api.pocket4Status.online).toBe(false);

    pocket4Ready = true;
    await api.pollPocket4Once();
    await api.pollPocket4Once(); // Duplicate steady state must not re-fire
    expect(api.pocket4Status.online).toBe(true);
    expect(transitions).toEqual([true]);

    // Kick tries v1.22 path -> 404 -> falls back to v1.17 path and caches it
    expect(await api.kickWebRtcSession("sess-1")).toBe(true);
    expect(kickUrls).toEqual([
      "http://mediamtx:9997/v3/webrtc/sessions/kick/sess-1",
      "http://mediamtx:9997/v3/webrtcsessions/kick/sess-1",
    ]);

    // Subsequent kick uses cached v1.17 path directly
    expect(await api.kickWebRtcSession("sess-2")).toBe(true);
    expect(kickUrls[2]).toBe("http://mediamtx:9997/v3/webrtcsessions/kick/sess-2");
  });

  it("delivers Web Push notifications and prunes HTTP 410 expired subscriptions", async () => {
    const db = new PocketFamilyDb(":memory:");
    const inv = db.createInviteCode("home");
    const bound = db.consumeInviteAndBindDevice(inv.code, "Xiaomi 15 Pro", 3600)!;

    db.upsertPushSubscription(bound.device.id, {
      endpoint: "https://fcm.example/active",
      keys: { p256dh: "p1", auth: "a1" },
    });
    db.upsertPushSubscription(bound.device.id, {
      endpoint: "https://fcm.example/expired",
      keys: { p256dh: "p2", auth: "a2" },
    });

    const sent: string[] = [];
    const push = new PushService({
      db,
      vapidPublicKey: "BPublicKeyDemo",
      vapidPrivateKey: "PrivateKeyDemo",
      vapidSubject: "mailto:test@pocketfamily.local",
      senderFn: async (sub, payload) => {
        if (sub.endpoint.endsWith("/expired")) {
          throw Object.assign(new Error("Gone"), { statusCode: 410 });
        }
        sent.push(`${sub.endpoint}:${JSON.parse(payload).type}`);
      },
    });

    const count = await push.notifyRole("home", {
      type: "pocket4_live",
      title: "Pocket 4 已开播",
      body: "点击观看",
      url: "/?action=live",
      ts: Date.now(),
    });

    expect(count).toBe(1);
    expect(sent).toEqual(["https://fcm.example/active:pocket4_live"]);
    // Expired 410 subscription was automatically pruned from SQLite
    expect(db.listPushSubscriptionsForRole("home")).toHaveLength(1);
    db.close();
  });
});

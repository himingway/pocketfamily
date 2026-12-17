import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { PairResponse, ServerWsMessage } from "@pocketfamily/shared";
import { buildServerApp, type PocketFamilyApp } from "../app.js";
import type { ServerConfig } from "../config.js";

const SAMPLE_SDP = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

function createWsCollector(url: string): Promise<{
  ws: WebSocket;
  messages: ServerWsMessage[];
  waitFor: (predicate: (msg: ServerWsMessage) => boolean, timeoutMs?: number) => Promise<ServerWsMessage>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: ServerWsMessage[] = [];
    const waiters: Array<{
      predicate: (m: ServerWsMessage) => boolean;
      resolve: (m: ServerWsMessage) => void;
    }> = [];

    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString("utf8")) as ServerWsMessage;
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(msg)) {
          const w = waiters.splice(i, 1)[0];
          w.resolve(msg);
        }
      }
    });

    ws.once("open", () => {
      resolve({
        ws,
        messages,
        waitFor: (predicate, timeoutMs = 4000) => {
          const existing = messages.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error("WS waitFor timeout")), timeoutMs);
            waiters.push({
              predicate,
              resolve: (m) => {
                clearTimeout(timer);
                res(m);
              },
            });
          });
        },
      });
    });
    ws.once("error", reject);
  });
}

describe("Full Control Server HTTP + WebSocket + Mock MediaMTX E2E", () => {
  let instance: PocketFamilyApp | null = null;
  let mockMtxServer: http.Server | null = null;

  afterEach(async () => {
    if (instance) {
      await instance.app.close();
      instance = null;
    }
    if (mockMtxServer) {
      await new Promise<void>((r) => mockMtxServer!.close(() => r()));
      mockMtxServer = null;
    }
  });

  it("executes full family call lifecycle: admin invite -> pair -> WS presence -> call -> accept -> WHIP/WHEP proxy -> mode switch -> duplicate login preemption -> hangup cleanup", async () => {
    const mtxDeletes: string[] = [];
    let seq = 0;
    mockMtxServer = http.createServer((req, res) => {
      const url = req.url ?? "/";
      if (req.method === "OPTIONS") {
        res.setHeader("Link", '<stun:192.0.2.123:3478>; rel="ice-server"');
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "POST" && (url.endsWith("/whip") || url.endsWith("/whep"))) {
        const sec = `s-${++seq}`;
        res.setHeader("Content-Type", "application/sdp");
        res.setHeader("Location", `${url}/${sec}`);
        res.setHeader("ID", `id-${sec}`);
        res.setHeader("ETag", "*");
        res.writeHead(201);
        res.end(SAMPLE_SDP);
        return;
      }
      if (req.method === "DELETE") {
        mtxDeletes.push(url);
        res.writeHead(200);
        res.end('{"status":"ok"}');
        return;
      }
      res.writeHead(204);
      res.end();
    });

    await new Promise<void>((r) => mockMtxServer!.listen(0, "127.0.0.1", r));
    const mtxPort = (mockMtxServer.address() as AddressInfo).port;

    const pushEvents: string[] = [];
    const config: ServerConfig = {
      port: 0,
      host: "127.0.0.1",
      dbPath: ":memory:",
      jwtSecret: "test-jwt-secret-key-at-least-32-chars",
      adminSecret: "test-admin-secret-1234",
      accessTokenTtlSec: 900,
      refreshTokenTtlSec: 3600,
      mediamtxWebrtcUrl: `http://127.0.0.1:${mtxPort}`,
      mediamtxApiUrl: null,
      mediamtxCredentials: {
        dadPublish: { user: "dp", pass: "p1" },
        homeRead: { user: "hr", pass: "p2" },
      },
      callRingTimeoutMs: 10_000,
      peerDisconnectGraceMs: 5_000,
      pocket4PollIntervalMs: 60_000,
      vapidPublicKey: "BTestPublic",
      vapidPrivateKey: "TestPrivate",
      vapidSubject: "mailto:test@example.com",
      staticWebDir: null,
    };

    instance = await buildServerApp({
      config,
      pushSenderFn: async (_sub, payload) => {
        pushEvents.push(JSON.parse(payload).type);
      },
    });
    const baseUrl = await instance.app.listen({ host: "127.0.0.1", port: 0 });
    const wsBase = baseUrl.replace(/^http/, "ws");

    // 1. Admin endpoint rejects missing/wrong secret
    const badAdmin = await fetch(`${baseUrl}/api/admin/invites`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Secret": "wrong" },
      body: JSON.stringify({ role: "dad" }),
    });
    expect(badAdmin.status).toBe(401);

    // 2. Create invites for dad (x2 for duplicate login test) & home
    const createInvite = async (role: "dad" | "home"): Promise<string> => {
      const r = await fetch(`${baseUrl}/api/admin/invites`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": config.adminSecret },
        body: JSON.stringify({ role }),
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { code: string }).code;
    };

    const pair = async (code: string, name: string): Promise<PairResponse> => {
      const r = await fetch(`${baseUrl}/api/auth/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, displayName: name }),
      });
      expect(r.status).toBe(201);
      return (await r.json()) as PairResponse;
    };

    const dad1 = await pair(await createInvite("dad"), "iPhone 15");
    const home = await pair(await createInvite("home"), "Xiaomi 15 Pro");

    // Subscribe home device for Web Push
    const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${home.accessToken}`,
      },
      body: JSON.stringify({
        endpoint: "https://push.example/home-1",
        keys: { p256dh: "p", auth: "a" },
      }),
    });
    expect(subRes.status).toBe(201);

    // 3. Connect WebSockets & confirm presence
    const dadWs = await createWsCollector(`${wsBase}/ws?token=${encodeURIComponent(dad1.accessToken)}`);
    const homeWs = await createWsCollector(`${wsBase}/ws?token=${encodeURIComponent(home.accessToken)}`);

    await homeWs.waitFor(
      (m) => m.type === "presence:sync" && m.presence.dadOnline && m.presence.homeOnline,
    );

    // 4. Dad initiates voice call -> home gets ringing state & Web Push
    dadWs.ws.send(JSON.stringify({ type: "call:initiate", mode: "voice" }));
    const ringingMsg = await homeWs.waitFor(
      (m) => m.type === "call:state" && m.call?.status === "ringing",
    );
    const callId = ringingMsg.type === "call:state" ? ringingMsg.call!.id : "";
    expect(callId).toBeTruthy();

    // Wait briefly for async push notification dispatch
    await new Promise((r) => setTimeout(r, 50));
    expect(pushEvents).toContain("incoming_voice_call");

    // 5. Home accepts -> active -> dad publishes call/dad via WHIP Auth Proxy
    homeWs.ws.send(JSON.stringify({ type: "call:accept", callId }));
    await dadWs.waitFor((m) => m.type === "call:state" && m.call?.status === "active");

    const whipRes = await fetch(`${baseUrl}/api/rtc/whip/call/dad`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${dad1.accessToken}`,
        "Content-Type": "application/sdp",
      },
      body: SAMPLE_SDP,
    });
    expect(whipRes.status).toBe(201);
    expect(whipRes.headers.get("location")).toMatch(/^\/api\/rtc\/sessions\//);

    // 6. Switch mode voice -> external camera mode
    homeWs.ws.send(JSON.stringify({ type: "call:switch_mode", callId, mode: "external" }));
    await dadWs.waitFor(
      (m) => m.type === "call:state" && m.call?.mode === "external" && m.call.media.pocket4Preferred,
    );

    // 7. Duplicate dad device logs in -> preempts dad1 socket & cleans up dad1's WHIP session!
    const dad2 = await pair(await createInvite("dad"), "iPhone Backup");
    const dad2Ws = await createWsCollector(`${wsBase}/ws?token=${encodeURIComponent(dad2.accessToken)}`);
    await dadWs.waitFor((m) => m.type === "session:replaced");
    await new Promise((r) => setTimeout(r, 50));
    expect(mtxDeletes).toContain("/call/dad/whip/s-1");

    // 8. Dad2 publishes new WHIP session, then home hangs up -> server deterministically DELETEs it & logs history
    const whip2 = await fetch(`${baseUrl}/api/rtc/whip/call/dad`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${dad2.accessToken}`,
        "Content-Type": "application/sdp",
      },
      body: SAMPLE_SDP,
    });
    expect(whip2.status).toBe(201);

    homeWs.ws.send(JSON.stringify({ type: "call:hangup", callId }));
    await dad2Ws.waitFor((m) => m.type === "call:ended" && m.call.endReason === "hangup");
    await new Promise((r) => setTimeout(r, 50));
    expect(mtxDeletes).toContain("/call/dad/whip/s-2");

    const histRes = await fetch(`${baseUrl}/api/calls/history`, {
      headers: { Authorization: `Bearer ${home.accessToken}` },
    });
    const hist = (await histRes.json()) as { items: Array<{ id: string; endReason: string }> };
    expect(hist.items[0]).toMatchObject({ id: callId, endReason: "hangup" });

    // 9. Verify BOTH /healthz and /api/health return 200 (Docker HEALTHCHECK compatibility)
    expect((await fetch(`${baseUrl}/healthz`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/health`)).status).toBe(200);

    // 10. Verify admin invite respects expiresInHours (24h, not silently clamped to 600s)
    const nowBefore = Date.now();
    const inv24 = await fetch(`${baseUrl}/api/admin/invites`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Secret": config.adminSecret },
      body: JSON.stringify({ role: "dad", expiresInHours: 24 }),
    });
    expect(inv24.status).toBe(201);
    const inv24Json = (await inv24.json()) as { expiresAt: number };
    expect(inv24Json.expiresAt - nowBefore).toBeGreaterThan(23 * 3600 * 1000);

    // 11. Mid-call device revocation MUST immediately terminate the active call (never wait 2h!)
    dad2Ws.ws.send(JSON.stringify({ type: "call:initiate", mode: "voice" }));
    const ring2 = await homeWs.waitFor(
      (m) => m.type === "call:state" && m.call?.status === "ringing" && m.call.id !== callId,
    );
    const callId2 = (ring2 as Extract<ServerWsMessage, { type: "call:state" }>).call!.id;
    homeWs.ws.send(JSON.stringify({ type: "call:accept", callId: callId2 }));
    await dad2Ws.waitFor(
      (m) => m.type === "call:state" && m.call?.id === callId2 && m.call.status === "active",
    );

    const revokeRes = await fetch(`${baseUrl}/api/devices/${encodeURIComponent(dad2.device.id)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${home.accessToken}` },
    });
    expect(revokeRes.status).toBe(200);
    await homeWs.waitFor((m) => m.type === "call:ended" && m.call.id === callId2);
    expect(instance.callManager.currentCall).toBeNull();

    // 12. A native client advertises audio-only call signaling, while its own video remains opt-in.
    const nativeHome = await createWsCollector(
      `${wsBase}/ws?token=${encodeURIComponent(home.accessToken)}&callModes=voice`,
    );
    const dad3 = await pair(await createInvite("dad"), "Browser");
    const dad3Ws = await createWsCollector(`${wsBase}/ws?token=${encodeURIComponent(dad3.accessToken)}`);
    await dad3Ws.waitFor(
      (m) => m.type === "presence:sync" && m.presence.homeVoiceOnly === true &&
        m.presence.capabilities?.callAttemptId === true,
    );
    for (const mode of ["external", "video"] as const) {
      const attemptId = randomUUID();
      dad3Ws.ws.send(JSON.stringify({ type: "call:initiate", mode, attemptId }));
      const offered = await dad3Ws.waitFor(
        (m) => m.type === "call:state" && m.call?.attemptId === attemptId,
      );
      if (offered.type !== "call:state" || !offered.call) throw new Error("missing call");
      const id = offered.call.id;
      expect(offered.call.mode).toBe("voice");

      const peerOffer = await nativeHome.waitFor((m) => m.type === "call:state" && m.call?.id === id);
      expect(peerOffer).toMatchObject({ call: { mode: "voice" } });
      if (peerOffer.type === "call:state") expect(peerOffer.call?.attemptId).toBeUndefined();

      // In the second iteration the callee's accept can land before the caller's cancellation.
      if (mode === "video") {
        nativeHome.ws.send(JSON.stringify({ type: "call:accept", callId: id }));
        await dad3Ws.waitFor((m) => m.type === "call:state" && m.call?.id === id && m.call.status === "active");
      }
      dad3Ws.ws.send(JSON.stringify({ type: "call:cancel_attempt", attemptId }));
      await dad3Ws.waitFor((m) => m.type === "call:attempt_cancelled" && m.attemptId === attemptId);
      await nativeHome.waitFor((m) => m.type === "call:ended" && m.call.id === id);
      expect(instance.callManager.currentCall).toBeNull();
    }

    dadWs.ws.close();
    dad2Ws.ws.close();
    homeWs.ws.close();
    nativeHome.ws.close();
    dad3Ws.ws.close();
  });
});

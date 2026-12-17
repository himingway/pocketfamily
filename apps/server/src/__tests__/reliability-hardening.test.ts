import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { PairResponse } from "@pocketfamily/shared";
import { buildServerApp, isSafeWebPushEndpoint, type PocketFamilyApp } from "../app.js";
import { CallManager } from "../call-manager.js";
import type { ServerConfig } from "../config.js";
import { MediaMtxApiClient } from "../mediamtx-client.js";
import { RtcSignalingProxy } from "../rtc-proxy.js";

const SAMPLE_OFFER = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

function deferred<T = void>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("M6 Reliability Hardening — Transaction, FSM, Concurrency, GC & Security Corner Cases", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Checklist #1: WHIP POST in-flight when Hangup occurs
  it("1) WHIP POST in-flight during hangup immediately DELETEs newly created upstream session and returns 409", async () => {
    const callMgr = new CallManager(
      { ringTimeoutMs: 45_000, peerDisconnectGraceMs: 15_000 },
      { onCallStateChanged: () => {}, onCallEnded: () => {} },
    );
    const c1 = callMgr.initiate("dad", "voice");
    callMgr.accept("home", c1.id);

    const postGate = deferred<void>();
    const postStarted = deferred<void>();
    const deletedUrls: string[] = [];

    const proxy = new RtcSignalingProxy({
      mediamtxWebrtcUrl: "http://mediamtx:8889",
      credentials: { dadPublish: { user: "dp", pass: "p" } },
      getAuthorizedCallContext: (role) => callMgr.getAuthorizedCallContext(role),
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "POST") {
          postStarted.resolve();
          await postGate.promise;
          return new Response(SAMPLE_OFFER, {
            status: 201,
            headers: { Location: "/call/dad/whip/in-flight-sec-1", ID: "mtx-1" },
          });
        }
        if (method === "DELETE") {
          deletedUrls.push(url);
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 204 });
      },
    });

    const postPromise = proxy.handlePost("dev-dad", "dad", "whip", "call/dad", SAMPLE_OFFER);
    await postStarted.promise;

    // Hangup occurs BEFORE upstream POST resolves!
    callMgr.hangup("dad", c1.id);
    await proxy.cleanupAllCallSessions(c1.id);

    // Now the stale upstream POST completes with 201 Created
    postGate.resolve();
    const res = await postPromise;

    expect(res.status).toBe(409);
    expect(deletedUrls).toEqual(["http://mediamtx:8889/call/dad/whip/in-flight-sec-1"]);
    expect(proxy.activeSessionCount).toBe(0);
    expect(proxy.terminatingSessionCount).toBe(0);
  });

  // Checklist #2: Old Call's slow POST resolves AFTER a brand-new Call starts
  it("2) Stale POST from Call #1 resolving after Call #2 begins is rejected with 409 and cleaned up without disturbing Call #2", async () => {
    const callMgr = new CallManager(
      { ringTimeoutMs: 45_000, peerDisconnectGraceMs: 15_000 },
      { onCallStateChanged: () => {}, onCallEnded: () => {} },
    );
    const c1 = callMgr.initiate("dad", "voice");
    callMgr.accept("home", c1.id);

    const oldPostGate = deferred<void>();
    const oldPostStarted = deferred<void>();
    const deletedUrls: string[] = [];
    let postSeq = 0;

    const proxy = new RtcSignalingProxy({
      mediamtxWebrtcUrl: "http://mediamtx:8889",
      credentials: {
        dadPublish: { user: "dp", pass: "p" },
        homePublish: { user: "hp", pass: "p" },
      },
      getAuthorizedCallContext: (role) => callMgr.getAuthorizedCallContext(role),
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "POST") {
          const id = ++postSeq;
          if (id === 1) {
            oldPostStarted.resolve();
            await oldPostGate.promise;
            return new Response(SAMPLE_OFFER, {
              status: 201,
              headers: { Location: "/call/dad/whip/old-call-1", ID: "mtx-old" },
            });
          }
          return new Response(SAMPLE_OFFER, {
            status: 201,
            headers: { Location: "/call/home/whip/new-call-2", ID: "mtx-new" },
          });
        }
        if (method === "DELETE") {
          deletedUrls.push(url);
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 204 });
      },
    });

    const stalePost = proxy.handlePost("dev-dad", "dad", "whip", "call/dad", SAMPLE_OFFER);
    await oldPostStarted.promise;
    const queued = proxy.handlePost("dev-dad", "dad", "whip", "call/dad", SAMPLE_OFFER);

    // End Call #1 and immediately start & accept Call #2
    callMgr.hangup("dad", c1.id);
    const c2 = callMgr.initiate("home", "voice");
    callMgr.accept("dad", c2.id);

    // Home publishes cleanly on Call #2
    const c2HomePost = await proxy.handlePost("dev-home", "home", "whip", "call/home", SAMPLE_OFFER);
    expect(c2HomePost.status).toBe(201);

    // Now Call #1's stale Dad POST finally resolves -> MUST abort with 409 & DELETE ONLY old-call-1!
    oldPostGate.resolve();
    const staleRes = await stalePost;
    expect(staleRes.status).toBe(409);
    expect((await queued).status).toBe(409);
    expect(postSeq).toBe(2); // Call #1 Dad and Call #2 Home only.
    expect(deletedUrls).toEqual(["http://mediamtx:8889/call/dad/whip/old-call-1"]);
    // Call #2's home session remains intact!
    expect(proxy.activeSessionCount).toBe(1);
  });

  it("ignores a media probe from a previous disconnect window of the same call", async () => {
    vi.useFakeTimers();
    const probe = deferred<boolean>();
    const mgr = new CallManager(
      { ringTimeoutMs: 5000, peerDisconnectGraceMs: 4000, bothPeersDisconnectGraceMs: 1000 },
      {
        onCallStateChanged: () => {},
        onCallEnded: () => {},
        isMediaPlaneAlive: () => probe.promise,
      },
    );
    const call = mgr.initiate("dad", "voice");
    mgr.accept("home", call.id);
    mgr.handlePeerDisconnected("dad");
    mgr.handlePeerDisconnected("home");
    await vi.advanceTimersByTimeAsync(1000);
    mgr.handlePeerReconnected("dad");
    mgr.handlePeerDisconnected("dad");
    probe.resolve(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(mgr.currentCall?.id).toBe(call.id);
    await vi.advanceTimersByTimeAsync(1);
    expect(mgr.currentCall).toBeNull();
  });

  // Checklist #3: Caller WS disconnects while ringing, Callee accepts within 5s
  it("3) Ringing-phase 5s disconnect timer NEVER kills an already-accepted active call", () => {
    vi.useFakeTimers();
    const endedReasons: string[] = [];
    const callMgr = new CallManager(
      {
        ringTimeoutMs: 45_000,
        peerDisconnectGraceMs: 15_000,
        activeCallSinglePeerDisconnectGraceMs: 3_600_000,
      },
      {
        onCallStateChanged: () => {},
        onCallEnded: (c) => endedReasons.push(String(c.endReason)),
      },
    );

    const call = callMgr.initiate("dad", "voice");
    // Dad WS disconnects while ringing -> arms 5s ringing cancel timer
    callMgr.handlePeerDisconnected("dad");
    vi.advanceTimersByTime(2000);

    // Home accepts at t=2s -> call becomes active; ringing cancel timer MUST be cleared/converted
    const accepted = callMgr.accept("home", call.id);
    expect(accepted.status).toBe("active");

    // Advance well past 5s (and 15s) -> call MUST STILL BE ACTIVE!
    vi.advanceTimersByTime(30_000);
    expect(callMgr.currentCall?.id).toBe(call.id);
    expect(callMgr.currentCall?.status).toBe("active");
    expect(endedReasons).toEqual([]);
  });

  // Checklist #4: Two concurrent WHIP POSTs on same streamPath serialized cleanly
  it("4) Two concurrent WHIP POSTs on call/dad execute strictly serially with zero overlapping live publishers", async () => {
    const callMgr = new CallManager(
      { ringTimeoutMs: 45_000, peerDisconnectGraceMs: 15_000 },
      { onCallStateChanged: () => {}, onCallEnded: () => {} },
    );
    const c1 = callMgr.initiate("dad", "voice");
    callMgr.accept("home", c1.id);

    const timeline: string[] = [];
    let seq = 0;

    const proxy = new RtcSignalingProxy({
      mediamtxWebrtcUrl: "http://mediamtx:8889",
      credentials: { dadPublish: { user: "dp", pass: "p" } },
      getAuthorizedCallContext: (role) => callMgr.getAuthorizedCallContext(role),
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "POST") {
          const myId = ++seq;
          timeline.push(`POST-start-${myId}`);
          await new Promise((r) => setTimeout(r, 25));
          timeline.push(`POST-end-${myId}`);
          return new Response(SAMPLE_OFFER, {
            status: 201,
            headers: { Location: `/call/dad/whip/s-${myId}`, ID: `mtx-${myId}` },
          });
        }
        if (method === "DELETE") {
          timeline.push(`DELETE-${url.split("/").pop()}`);
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 204 });
      },
    });

    const [r1, r2] = await Promise.all([
      proxy.handlePost("dev-dad", "dad", "whip", "call/dad", SAMPLE_OFFER),
      proxy.handlePost("dev-dad", "dad", "whip", "call/dad", SAMPLE_OFFER),
    ]);

    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    // Strict serialization: #1 finishes completely -> #2 deletes #1 -> #2 posts!
    expect(timeline).toEqual([
      "POST-start-1",
      "POST-end-1",
      "DELETE-s-1",
      "POST-start-2",
      "POST-end-2",
    ]);
    expect(proxy.activeSessionCount).toBe(1);
  });

  // Checklist #8: Both DELETE and MediaMTX kick fail transiently -> TERMINATING + GC retry
  it("5) Failed DELETE + Kick keeps session in TERMINATING (returns 202) and background GC completes cleanup on recovery", async () => {
    const callMgr = new CallManager(
      { ringTimeoutMs: 45_000, peerDisconnectGraceMs: 15_000 },
      { onCallStateChanged: () => {}, onCallEnded: () => {} },
    );
    const c1 = callMgr.initiate("dad", "voice");
    callMgr.accept("home", c1.id);

    let failUpstreamTeardown = true;
    let deleteAttempts = 0;
    let kickAttempts = 0;

    const apiClient = new MediaMtxApiClient({
      apiUrl: "http://mediamtx:9997",
      fetchImpl: async () => {
        kickAttempts += 1;
        return new Response(null, { status: failUpstreamTeardown ? 503 : 200 });
      },
    });

    const proxy = new RtcSignalingProxy({
      mediamtxWebrtcUrl: "http://mediamtx:8889",
      credentials: { dadPublish: { user: "dp", pass: "p" } },
      getAuthorizedCallContext: (role) => callMgr.getAuthorizedCallContext(role),
      mediamtxApi: apiClient,
      fetchImpl: async (_input, init) => {
        if (init?.method === "POST") {
          return new Response(SAMPLE_OFFER, {
            status: 201,
            headers: { Location: "/call/dad/whip/gc-sec-1", ID: "mtx-gc-1" },
          });
        }
        if (init?.method === "DELETE") {
          deleteAttempts += 1;
          return new Response(null, { status: failUpstreamTeardown ? 500 : 200 });
        }
        return new Response(null, { status: 204 });
      },
    });

    const created = await proxy.handlePost("dev-dad", "dad", "whip", "call/dad", SAMPLE_OFFER);
    expect(created.status).toBe(201);
    const opaqueId = created.headers.Location.split("/").pop()!;

    // First DELETE fails AND MediaMTX kick fails -> returns 202 and keeps session in TERMINATING!
    const delRes = await proxy.handleDelete("dev-dad", opaqueId);
    expect(delRes.status).toBe(202);
    expect(deleteAttempts).toBe(1);
    expect(kickAttempts).toBe(1);
    expect(proxy.activeSessionCount).toBe(0);
    expect(proxy.terminatingSessionCount).toBe(1);

    // PATCH on TERMINATING session is rejected with 404
    const patchRes = await proxy.handlePatch("dev-dad", opaqueId, "a=candidate:...");
    expect(patchRes.status).toBe(404);

    // Upstream recovers -> GC pass confirms deletion and removes from map
    failUpstreamTeardown = false;
    const gcResult = await proxy.runGcPass(Date.now() + 5_000);
    expect(gcResult.cleaned).toBe(1);
    expect(gcResult.remainingTerminating).toBe(0);
    expect(proxy.terminatingSessionCount).toBe(0);
  });

  // Checklist #10: Both phones locked (both WS dropped) while MediaMTX Media Plane is alive!
  it("6) Both WebSockets disconnected keeps active call alive while MediaMTX confirms active call media, and terminates once MediaMTX paths go offline", async () => {
    vi.useFakeTimers();
    let mediaAlive = true;
    const endedReasons: string[] = [];

    const apiClient = new MediaMtxApiClient({
      apiUrl: "http://mediamtx:9997",
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/v3/paths/get/call/dad") && mediaAlive) {
          return new Response(JSON.stringify({ name: "call/dad", ready: true, readers: [{}] }), {
            status: 200,
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    const callMgr = new CallManager(
      {
        ringTimeoutMs: 45_000,
        peerDisconnectGraceMs: 15_000,
        activeCallSinglePeerDisconnectGraceMs: 7_200_000,
        bothPeersDisconnectGraceMs: 120_000,
      },
      {
        onCallStateChanged: () => {},
        onCallEnded: (c) => endedReasons.push(String(c.endReason)),
        isMediaPlaneAlive: () => apiClient.hasActiveCallMedia(),
      },
    );

    const call = callMgr.initiate("dad", "voice");
    callMgr.accept("home", call.id);

    // Both phones lock screens -> both WS connections close
    callMgr.handlePeerDisconnected("dad");
    callMgr.handlePeerDisconnected("home");

    // Advance 6 minutes (3 orphan probes) while MediaMTX confirms audio is flowing -> MUST STAY ALIVE!
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(callMgr.currentCall?.id).toBe(call.id);
    }
    expect(endedReasons).toEqual([]);

    // Now both phones actually lose media -> MediaMTX paths go offline -> next probe cleanly terminates!
    mediaAlive = false;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(callMgr.currentCall).toBeNull();
    expect(endedReasons).toEqual(["peer_disconnected"]);
  });

  // Checklist #6, #7, #9 + Security Hardening (Query token rejected, SSRF Push blocked, Auth DELETE, Server Restart)
  it("7) Enforces WS preemption message drop, locked-device mid-call revocation, HTTP header-only auth, Push SSRF guard, and clean DB persistence across server restart", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-hardening-"));
    const dbPath = path.join(tmpDir, "test.sqlite");
    let app1: PocketFamilyApp | null = null;
    let app2: PocketFamilyApp | null = null;
    let mockMtx: http.Server | null = null;

    const createConfig = (mtxPort: number): ServerConfig => ({
      port: 0,
      host: "127.0.0.1",
      dbPath,
      jwtSecret: "hardening-jwt-secret-at-least-32-chars-long!",
      adminSecret: "hardening-admin-secret-999",
      accessTokenTtlSec: 900,
      refreshTokenTtlSec: 3600,
      mediamtxWebrtcUrl: `http://127.0.0.1:${mtxPort}`,
      mediamtxApiUrl: null,
      mediamtxCredentials: {
        dadPublish: { user: "u", pass: "p" },
        dadRead: { user: "u", pass: "p" },
        homePublish: { user: "u", pass: "p" },
        homeRead: { user: "u", pass: "p" },
        pocket4Read: { user: "u", pass: "p" },
      },
      callRingTimeoutMs: 45_000,
      peerDisconnectGraceMs: 15_000,
      pocket4PollIntervalMs: 5000,
      vapidPublicKey: null,
      vapidPrivateKey: null,
      vapidSubject: "mailto:test@example.com",
      staticWebDir: null,
    });

    try {
      mockMtx = http.createServer((req, res) => {
        if (req.method === "POST") {
          res.writeHead(201, {
            "Content-Type": "application/sdp",
            Location: `${req.url}/s1`,
            ID: "mtx-1",
          });
          res.end(SAMPLE_OFFER);
          return;
        }
        res.writeHead(200);
        res.end();
      });
      await new Promise<void>((r) => mockMtx!.listen(0, "127.0.0.1", r));
      const mtxPort = (mockMtx.address() as AddressInfo).port;

      app1 = await buildServerApp({ config: createConfig(mtxPort) });
      const baseUrl = await app1.app.listen({ host: "127.0.0.1", port: 0 });
      const wsBase = baseUrl.replace("http://", "ws://");

      const pairRole = async (role: "dad" | "home", name: string): Promise<PairResponse> => {
        const inv = await fetch(`${baseUrl}/api/admin/invites`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Admin-Secret": "hardening-admin-secret-999" },
          body: JSON.stringify({ role, ttlSec: 600 }),
        });
        const { code } = (await inv.json()) as { code: string };
        const p = await fetch(`${baseUrl}/api/auth/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, displayName: name }),
        });
        return (await p.json()) as PairResponse;
      };

      const dad1 = await pairRole("dad", "Dad 1");
      const dad2 = await pairRole("dad", "Dad 2");
      const home = await pairRole("home", "Home");

      // Security: HTTP endpoints MUST reject ?token= query param!
      const queryAuthRes = await fetch(
        `${baseUrl}/api/presence?token=${encodeURIComponent(dad1.accessToken)}`,
      );
      expect(queryAuthRes.status).toBe(401);

      // Security: SSRF Web Push endpoints MUST be rejected with 400!
      expect(isSafeWebPushEndpoint("https://fcm.googleapis.com/fcm/send/abc")).toBe(true);
      expect(isSafeWebPushEndpoint("https://web.push.apple.com/QABCD")).toBe(true);
      for (const badEndpoint of [
        "http://fcm.googleapis.com/fcm/send/abc",
        "https://127.0.0.1/internal",
        "https://192.168.50.10/internal",
        "https://10.0.0.1/secret",
        "https://[::1]/loopback",
        "https://localhost/admin",
        "https://mediamtx:9997/v3/paths/list",
        "https://server.local/push",
        "https://user:pass@fcm.googleapis.com/push",
        "https://fcm.googleapis.com:8443/push",
      ]) {
        expect(isSafeWebPushEndpoint(badEndpoint)).toBe(false);
        const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${dad1.accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            endpoint: badEndpoint,
            keys: { p256dh: "k1", auth: "k2" },
          }),
        });
        expect(subRes.status).toBe(400);
      }

      // Security: Unauthenticated DELETE /api/rtc/sessions/:opaqueId MUST return 401!
      const unauthDel = await fetch(`${baseUrl}/api/rtc/sessions/any-opaque-id`, {
        method: "DELETE",
      });
      expect(unauthDel.status).toBe(401);

      // Checklist #6: Replaced old WS sending call:hangup BEFORE closing MUST be ignored!
      const openWs = (token: string) =>
        new Promise<WebSocket>((res, rej) => {
          const ws = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(token)}`);
          ws.once("open", () => res(ws));
          ws.once("error", rej);
        });

      const wsDad1 = await openWs(dad1.accessToken);
      const wsHome = await openWs(home.accessToken);
      await new Promise((r) => setTimeout(r, 40));

      wsDad1.send(JSON.stringify({ type: "call:initiate", mode: "voice" }));
      await new Promise((r) => setTimeout(r, 40));
      const callId = app1.callManager.currentCall!.id;
      wsHome.send(JSON.stringify({ type: "call:accept", callId }));
      await new Promise((r) => setTimeout(r, 40));
      expect(app1.callManager.currentCall?.status).toBe("active");

      // Dad2 preempts Dad1; immediately fire a spoofed call:hangup on Dad1's old socket -> MUST BE IGNORED
      const wsDad2 = await openWs(dad2.accessToken);
      try {
        wsDad1.send(JSON.stringify({ type: "call:hangup", callId }));
      } catch {
        // Already closed by server
      }
      await new Promise((r) => setTimeout(r, 60));
      expect(app1.callManager.currentCall?.id).toBe(callId);
      expect(app1.callManager.currentCall?.status).toBe("active");

      // Checklist #7: Dad2 locks screen (WS closed!), THEN Home revokes Dad2 -> active call MUST terminate immediately!
      wsDad2.close();
      await new Promise((r) => setTimeout(r, 50));
      // Call is still active because Dad2 just locked screen
      expect(app1.callManager.currentCall?.id).toBe(callId);

      // Revoking the retired Dad1 must not terminate the currently paired Dad2 call.
      const retired = await fetch(`${baseUrl}/api/devices/${encodeURIComponent(dad1.device.id)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${home.accessToken}` },
      });
      expect(retired.status).toBe(200);
      expect(app1.callManager.currentCall?.id).toBe(callId);

      // Now Home revokes Dad2 while Dad2's WS is offline!
      const revRes = await fetch(`${baseUrl}/api/devices/${encodeURIComponent(dad2.device.id)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${home.accessToken}` },
      });
      expect(revRes.status).toBe(200);
      // Active call MUST be terminated immediately (NOT waiting 2 hours!)
      expect(app1.callManager.currentCall).toBeNull();

      wsHome.close();
      wsDad1.close();

      // Checklist #9: Simulate server restart on same SQLite DB -> paired devices & history persist, zero zombie active call
      await app1.app.close();
      app1 = null;

      app2 = await buildServerApp({ config: createConfig(mtxPort) });
      const baseUrl2 = await app2.app.listen({ host: "127.0.0.1", port: 0 });
      expect(app2.callManager.currentCall).toBeNull();

      const histAfterRestart = await fetch(`${baseUrl2}/api/calls/history`, {
        headers: { Authorization: `Bearer ${home.accessToken}` },
      });
      expect(histAfterRestart.status).toBe(200);
      const histBody = (await histAfterRestart.json()) as { items: Array<{ id: string }> };
      expect(histBody.items.some((i) => i.id === callId)).toBe(true);

      // Revoked Dad2 stays revoked across restart
      const revokedRes = await fetch(`${baseUrl2}/api/presence`, {
        headers: { Authorization: `Bearer ${dad2.accessToken}` },
      });
      expect(revokedRes.status).toBe(401);
    } finally {
      if (app1) await app1.app.close();
      if (app2) await app2.app.close();
      if (mockMtx) await new Promise<void>((r) => mockMtx!.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("retires a pending media response when its pairing is revoked", async () => {
    let active = true;
    const pending = deferred<void>();
    const started = deferred<void>();
    const retired: string[] = [];
    const proxy = new RtcSignalingProxy({
      mediamtxWebrtcUrl: "http://mediamtx:8889",
      credentials: {},
      isDeviceActive: () => active,
      fetchImpl: async (url, init) => {
        if (init?.method === "POST") {
          started.resolve();
          await pending.promise;
          return new Response(SAMPLE_OFFER, { status: 201, headers: { Location: "/live/pocket4/whep/pending" } });
        }
        retired.push(String(url));
        return new Response(null, { status: 204 });
      },
    });
    const request = proxy.handlePost("home-device", "home", "whep", "live/pocket4", SAMPLE_OFFER);
    await started.promise;
    active = false;
    pending.resolve();
    expect((await request).status).toBe(401);
    expect(retired).toEqual(["http://mediamtx:8889/live/pocket4/whep/pending"]);
    expect(proxy.activeSessionCount).toBe(0);
  });

  it("cleans up a created media slot if reading the upstream SDP answer fails", async () => {
    let first = true;
    let deletes = 0;
    const proxy = new RtcSignalingProxy({
      mediamtxWebrtcUrl: "http://mediamtx:8889",
      credentials: {},
      fetchImpl: async (_url, init) => {
        if (init?.method === "DELETE") {
          deletes++;
          return new Response(null, { status: 204 });
        }
        const answer = first ? new ReadableStream({
          start(controller) { controller.error(new Error("upstream ended early")); },
        }) : SAMPLE_OFFER;
        first = false;
        return new Response(answer, { status: 201, headers: { Location: "/live/pocket4/whep/created" } });
      },
    });
    expect((await proxy.handlePost("device", "home", "whep", "live/pocket4", SAMPLE_OFFER)).status).toBe(504);
    expect(deletes).toBe(1);
    expect(proxy.activeSessionCount).toBe(0);
    expect((await proxy.handlePost("device", "home", "whep", "live/pocket4", SAMPLE_OFFER)).status).toBe(201);
  });

});

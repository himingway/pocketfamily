import { describe, expect, it, vi } from "vitest";
import { RtcSignalingProxy } from "../rtc-proxy.js";

const SAMPLE_OFFER = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

describe("RtcSignalingProxy security & zombie-eviction matrix", () => {
  it("enforces least-privilege RBAC, hides MediaMTX credentials, proactively DELETEs stale WHIP slots, and isolates live/pocket4 on hangup", async () => {
    let callActive = false;
    let secretSeq = 0;
    const upstreamCalls: Array<{ method: string; url: string; auth: string | null }> = [];

    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      upstreamCalls.push({ method, url: u, auth: headers.get("authorization") });

      if (method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { Link: '<stun:192.0.2.123:3478>; rel="ice-server"' },
        });
      }
      if (method === "POST") {
        const sec = `mtx-secret-${++secretSeq}`;
        const pathPart = new URL(u).pathname;
        return new Response(SAMPLE_OFFER, {
          status: 201,
          headers: {
            Location: `${pathPart}/${sec}`,
            ID: `id-${sec}`,
            ETag: "*",
            Link: '<stun:192.0.2.123:3478>; rel="ice-server"',
          },
        });
      }
      if (method === "PATCH") {
        return new Response(null, { status: 204 });
      }
      if (method === "DELETE") {
        return new Response('{"status":"ok"}', { status: 200 });
      }
      return new Response(null, { status: 500 });
    });

    const proxy = new RtcSignalingProxy({
      mediamtxWebrtcUrl: "http://mediamtx:8889",
      credentials: {
        dadPublish: { user: "dad_pub", pass: "SECRET_DAD_PUB" },
        dadRead: { user: "dad_read", pass: "SECRET_DAD_READ" },
        homePublish: { user: "home_pub", pass: "SECRET_HOME_PUB" },
        homeRead: { user: "home_read", pass: "SECRET_HOME_READ" },
        pocket4Read: { user: "p4_read", pass: "SECRET_P4_READ" },
      },
      isCallMediaAuthorized: () => callActive,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // 1. Without active call: call/dad & call/home are FORBIDDEN (403), but live/pocket4 WHEP read IS allowed!
    expect((await proxy.handlePost("dev-dad", "dad", "whip", "call/dad", SAMPLE_OFFER)).status).toBe(403);
    expect((await proxy.handlePost("dev-home", "home", "whep", "call/dad", SAMPLE_OFFER)).status).toBe(403);

    const p4Read = await proxy.handlePost("dev-home", "home", "whep", "live/pocket4", SAMPLE_OFFER);
    expect(p4Read.status).toBe(201);
    expect(p4Read.headers.Location).toMatch(/^\/api\/rtc\/sessions\/.+$/);
    // MediaMTX internal secret and password NEVER leak to client
    expect(JSON.stringify(p4Read)).not.toContain("mtx-secret-");
    expect(JSON.stringify(p4Read)).not.toContain("SECRET_P4_READ");

    // 2. Publishing to live/pocket4 is ALWAYS forbidden for both roles
    callActive = true;
    expect((await proxy.handlePost("dev-dad", "dad", "whip", "live/pocket4", SAMPLE_OFFER)).status).toBe(403);
    expect((await proxy.handlePost("dev-home", "home", "whip", "live/pocket4", SAMPLE_OFFER)).status).toBe(403);

    // 3. Cross-role hijacking is FORBIDDEN
    expect((await proxy.handlePost("dev-dad", "dad", "whip", "call/home", SAMPLE_OFFER)).status).toBe(403);
    expect((await proxy.handlePost("dev-home", "home", "whip", "call/dad", SAMPLE_OFFER)).status).toBe(403);
    expect((await proxy.handlePost("dev-dad", "dad", "whep", "call/dad", SAMPLE_OFFER)).status).toBe(403);

    // 4. Valid WHIP publish by dad -> injects private Basic Auth on proxy_network
    const dadPub1 = await proxy.handlePost("dev-dad", "dad", "whip", "call/dad", SAMPLE_OFFER);
    expect(dadPub1.status).toBe(201);
    const dadOpaque1 = dadPub1.headers.Location.split("/").pop()!;
    expect(upstreamCalls.at(-1)?.auth).toBe(
      `Basic ${Buffer.from("dad_pub:SECRET_DAD_PUB").toString("base64")}`,
    );

    // 5. Device ownership enforced on PATCH & DELETE
    expect((await proxy.handlePatch("dev-home", dadOpaque1, "a=candidate:...")).status).toBe(403);
    expect((await proxy.handleDelete("dev-home", dadOpaque1)).status).toBe(403);
    expect((await proxy.handlePatch("dev-dad", dadOpaque1, "a=candidate:...")).status).toBe(204);

    // 6. Proactive zombie eviction: dad reconnects WHIP without prior DELETE -> proxy DELETEs mtx-secret-2 BEFORE posting #3!
    upstreamCalls.length = 0;
    const dadPub2 = await proxy.handlePost("dev-dad", "dad", "whip", "call/dad", SAMPLE_OFFER);
    expect(dadPub2.status).toBe(201);
    expect(upstreamCalls.map((c) => c.method)).toEqual(["DELETE", "POST"]);
    expect(upstreamCalls[0].url).toContain("mtx-secret-2");

    // 7. Call hangup cleanup: deletes call/* sessions while PRESERVING live/pocket4 reader!
    upstreamCalls.length = 0;
    const cleaned = await proxy.cleanupAllCallSessions();
    expect(cleaned).toBe(1);
    expect(upstreamCalls[0].method).toBe("DELETE");
    expect(upstreamCalls[0].url).toContain("call/dad");
    // live/pocket4 session is still alive!
    expect(proxy.activeSessionCount).toBe(1);

    // 8. Re-opening live/pocket4 WHEP from same device evicts its previous stale WHEP session
    upstreamCalls.length = 0;
    const p4Again = await proxy.handlePost("dev-home", "home", "whep", "live/pocket4", SAMPLE_OFFER);
    expect(p4Again.status).toBe(201);
    expect(upstreamCalls.map((c) => c.method)).toEqual(["DELETE", "POST"]);
    expect(proxy.activeSessionCount).toBe(1);
  });

  it("maps upstream MediaMTX 401 on OPTIONS to 502 without leaking WWW-Authenticate", async () => {
    const proxy = new RtcSignalingProxy({
      mediamtxWebrtcUrl: "http://mediamtx:8889",
      credentials: {
        dadPublish: { user: "u", pass: "wrong" },
        dadRead: { user: "u", pass: "wrong" },
        homePublish: { user: "u", pass: "wrong" },
        homeRead: { user: "u", pass: "wrong" },
        pocket4Read: { user: "u", pass: "wrong" },
      },
      isCallMediaAuthorized: () => true,
      fetchImpl: async () =>
        new Response("unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="mediamtx"' },
        }),
    });

    const opt = await proxy.handleOptions("home", "whep", "live/pocket4");
    expect(opt.status).toBe(502);
    expect(opt.headers["WWW-Authenticate"]).toBeUndefined();
  });
});

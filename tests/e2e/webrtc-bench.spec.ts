import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Page } from "@playwright/test";

interface MockMediaMtxStats {
  optionsCount: number;
  postPaths: string[];
  patchCount: number;
  deletedSecrets: string[];
}

interface MockMediaMtxHandle {
  baseUrl: string;
  stats: MockMediaMtxStats;
  setOfflinePaths: (paths: string[]) => void;
  close: () => Promise<void>;
}

/**
 * Starts a local MediaMTX-compatible WHIP/WHEP HTTP server backed by a real headless
 * Chromium WebRTC peer page (`peerHostPage`), enabling genuine ICE + DTLS + SRTP
 * H.264/Opus media transfer in E2E tests against an isolated local mock server.
 */
async function startMockMediaMtxBridge(
  peerHostPage: Page,
  expectedAuthBasic: string,
): Promise<MockMediaMtxHandle> {
  // Load a secure-context blank page on localhost so peerHostPage can call getUserMedia & RTCPeerConnection
  await peerHostPage.goto("http://127.0.0.1:4173/");
  await peerHostPage.evaluate(() => {
    const win = window as unknown as Record<string, unknown>;
    const peers = new Map<string, RTCPeerConnection>();
    let cachedMedia: MediaStream | null = null;

    async function getFakeMedia(): Promise<MediaStream> {
      if (!cachedMedia) {
        cachedMedia = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: { width: 640, height: 480, frameRate: 20 },
        });
      }
      return cachedMedia;
    }

    win.__mockMtxCreateSession = async (
      secret: string,
      mode: "whip" | "whep",
      offerSdp: string,
    ): Promise<string> => {
      const pc = new RTCPeerConnection({ iceServers: [] });
      peers.set(secret, pc);

      if (mode === "whep") {
        const stream = await getFakeMedia();
        for (const track of stream.getTracks()) {
          pc.addTrack(track, stream);
        }
      }

      await pc.setRemoteDescription({ type: "offer", sdp: offerSdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      // Wait briefly for localhost host candidates to embed in SDP Answer (just like MediaMTX)
      await new Promise<void>((resolve) => {
        if (pc.iceGatheringState === "complete") {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 600);
        pc.addEventListener("icegatheringstatechange", () => {
          if (pc.iceGatheringState === "complete") {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      return pc.localDescription?.sdp ?? answer.sdp ?? "";
    };

    win.__mockMtxAddCandidates = async (
      secret: string,
      items: Array<{ candidate: string; sdpMid: string }>,
    ): Promise<boolean> => {
      const pc = peers.get(secret);
      if (!pc) return false;
      for (const item of items) {
        try {
          await pc.addIceCandidate({
            candidate: item.candidate,
            sdpMid: item.sdpMid,
          });
        } catch {
          // Ignore incompatible candidate formats
        }
      }
      return true;
    };

    win.__mockMtxDeleteSession = (secret: string): boolean => {
      const pc = peers.get(secret);
      if (!pc) return false;
      pc.close();
      peers.delete(secret);
      return true;
    };
  });

  const stats: MockMediaMtxStats = {
    optionsCount: 0,
    postPaths: [],
    patchCount: 0,
    deletedSecrets: [],
  };
  let offlinePaths = new Set<string>();
  let secretSeq = 0;

  const readBody = (req: http.IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    const method = req.method ?? "GET";

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "OPTIONS, GET, POST, PATCH, DELETE");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, If-Match");
    res.setHeader(
      "Access-Control-Expose-Headers",
      "Accept-Post, Accept-Patch, ETag, ID, Link, Location",
    );

    // CORS preflight
    if (method === "OPTIONS" && req.headers["access-control-request-method"]) {
      res.writeHead(204);
      res.end();
      return;
    }

    // Session PATCH / DELETE: /<path>/(whip|whep)/<secret>
    const sessionMatch = url.match(/^\/(.+)\/(whip|whep)\/([^/?]+)$/);
    if (sessionMatch) {
      const secret = sessionMatch[3];
      if (method === "PATCH") {
        stats.patchCount += 1;
        const frag = await readBody(req);
        const lines = frag.split(/\r?\n/);
        let currentMid = "0";
        const candidates: Array<{ candidate: string; sdpMid: string }> = [];
        for (const line of lines) {
          if (line.startsWith("a=mid:")) {
            currentMid = line.slice("a=mid:".length).trim();
          } else if (line.startsWith("a=candidate:")) {
            candidates.push({
              candidate: line.slice("a=".length).trim(),
              sdpMid: currentMid,
            });
          }
        }
        const ok = await peerHostPage.evaluate(
          ({ s, c }) =>
            (
              window as unknown as {
                __mockMtxAddCandidates: (
                  secret: string,
                  items: Array<{ candidate: string; sdpMid: string }>,
                ) => Promise<boolean>;
              }
            ).__mockMtxAddCandidates(s, c),
          { s: secret, c: candidates },
        );
        res.writeHead(ok ? 204 : 404);
        res.end();
        return;
      }

      if (method === "DELETE") {
        stats.deletedSecrets.push(secret);
        await peerHostPage.evaluate(
          (s) =>
            (
              window as unknown as {
                __mockMtxDeleteSession: (secret: string) => boolean;
              }
            ).__mockMtxDeleteSession(s),
          secret,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"status":"ok"}');
        return;
      }
    }

    // Signaling OPTIONS / POST: /<path>/(whip|whep)
    const endpointMatch = url.match(/^\/(.+)\/(whip|whep)$/);
    if (!endpointMatch) {
      res.writeHead(404);
      res.end("not found");
      return;
    }

    const streamPath = endpointMatch[1];
    const mode = endpointMatch[2] as "whip" | "whep";

    const authHeader = req.headers["authorization"] ?? "";
    if (authHeader !== `Basic ${expectedAuthBasic}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end('{"error":"unauthorized"}');
      return;
    }

    if (method === "OPTIONS") {
      stats.optionsCount += 1;
      res.setHeader("Accept-Post", "application/sdp");
      res.setHeader("Link", '<stun:127.0.0.1:3478>; rel="ice-server"');
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "POST") {
      stats.postPaths.push(streamPath);
      if (offlinePaths.has(streamPath)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `no stream is available on path '${streamPath}'` }));
        return;
      }

      const offerSdp = await readBody(req);
      const secret = `sec-${++secretSeq}`;
      const answerSdp = await peerHostPage.evaluate(
        ({ s, m, o }) =>
          (
            window as unknown as {
              __mockMtxCreateSession: (
                secret: string,
                mode: "whip" | "whep",
                offerSdp: string,
              ) => Promise<string>;
            }
          ).__mockMtxCreateSession(s, m, o),
        { s: secret, m: mode, o: offerSdp },
      );

      res.setHeader("Content-Type", "application/sdp");
      res.setHeader("ETag", "*");
      res.setHeader("ID", `uuid-${secret}`);
      res.setHeader("Location", `/${streamPath}/${mode}/${secret}`);
      res.setHeader("Accept-Patch", "application/trickle-ice-sdpfrag");
      res.setHeader("Link", '<stun:127.0.0.1:3478>; rel="ice-server"');
      res.writeHead(201);
      res.end(answerSdp);
      return;
    }

    res.writeHead(405);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    stats,
    setOfflinePaths: (paths: string[]) => {
      offlinePaths = new Set(paths);
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

test.describe("Real Chromium WebRTC E2E Simulation", () => {
  test("establishes real WHIP + WHEP H.264/Opus media, switches camera 3x without black screen, cleans up via DELETE, and leaks zero secrets", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      permissions: ["camera", "microphone"],
    });
    const peerHostPage = await context.newPage();
    const appPage = await context.newPage();

    const pageErrors: string[] = [];
    appPage.on("pageerror", (err) => pageErrors.push(err.message));

    const testUser = "e2e_home";
    const testPass = "SuperSecretE2EPass999";
    const expectedBasic = Buffer.from(`${testUser}:${testPass}`).toString("base64");

    const mockMtx = await startMockMediaMtxBridge(peerHostPage, expectedBasic);

    try {
      await appPage.goto("/");
      await appPage.click("#preset-home");
      await appPage.fill("#cfg-base-url", mockMtx.baseUrl);
      await appPage.fill("#cfg-user", testUser);
      await appPage.fill("#cfg-pass", testPass);
      await appPage.selectOption("#pub-preset", "480p");

      // Start WHIP publish & WHEP peer subscribe
      await appPage.click("#btn-pub-start");
      await appPage.click("#btn-peer-start");

      await expect(appPage.locator("#status-publish")).toHaveText("connected", {
        timeout: 15_000,
      });
      await expect(appPage.locator("#status-peer")).toHaveText("connected", {
        timeout: 15_000,
      });

      // Wait ~2.5s for real RTP media packets & getStats() framesDecoded to populate
      await appPage.waitForTimeout(2500);

      // Verify REAL decoded video on WHEP peer element (not blank/black)
      const peerVideoInfo = await appPage.evaluate(() => {
        const v = document.getElementById("video-peer") as HTMLVideoElement;
        return {
          readyState: v.readyState,
          videoWidth: v.videoWidth,
          videoHeight: v.videoHeight,
          hasSrcObject: v.srcObject !== null,
        };
      });
      expect(peerVideoInfo.hasSrcObject).toBe(true);
      expect(peerVideoInfo.readyState).toBeGreaterThanOrEqual(2);
      expect(peerVideoInfo.videoWidth).toBeGreaterThan(0);

      // Verify Objective Health Summary reports real bitrate, codec, and GOOD/WARN (not UNKNOWN)
      const summaryText = await appPage.locator("#health-summary-box").innerText();
      expect(summaryText).toContain("[publish]");
      expect(summaryText).toContain("[peer]");
      expect(summaryText).not.toContain("UNKNOWN");
      expect(summaryText).toMatch(/video\/(H264|VP8)/i);

      // T03 Regression in REAL Chromium: flip camera 3 consecutive times without black screen
      for (let i = 0; i < 3; i++) {
        await appPage.click("#btn-pub-flip");
        await expect(appPage.locator("#btn-pub-flip")).toBeEnabled({ timeout: 5000 });
        await appPage.waitForTimeout(300);

        const localInfo = await appPage.evaluate(() => {
          const v = document.getElementById("video-local") as HTMLVideoElement;
          const stream = v.srcObject as MediaStream | null;
          return {
            readyState: v.readyState,
            videoWidth: v.videoWidth,
            trackState: stream?.getVideoTracks()[0]?.readyState ?? "none",
          };
        });
        expect(localInfo.trackState).toBe("live");
        expect(localInfo.readyState).toBeGreaterThanOrEqual(2);
        expect(localInfo.videoWidth).toBeGreaterThan(0);
        await expect(appPage.locator("#status-publish")).toHaveText("connected");
      }

      // Trigger manual rebuild on WHIP and assert old session received DELETE + fresh POST connects
      const postsBeforeRebuild = mockMtx.stats.postPaths.length;
      const deletesBeforeRebuild = mockMtx.stats.deletedSecrets.length;
      await appPage.click("#btn-pub-rebuild");
      await expect
        .poll(() => mockMtx.stats.deletedSecrets.length, { timeout: 5000 })
        .toBeGreaterThan(deletesBeforeRebuild);
      await expect
        .poll(() => mockMtx.stats.postPaths.length, { timeout: 5000 })
        .toBeGreaterThan(postsBeforeRebuild);
      await expect(appPage.locator("#status-publish")).toHaveText("connected", {
        timeout: 10_000,
      });

      // T16 Real Cleanup: click Stop All -> EVERY created server session must be deleted (zero zombies!)
      await appPage.click("#btn-stop-all");
      await expect
        .poll(() => mockMtx.stats.deletedSecrets.length, { timeout: 5000 })
        .toBe(mockMtx.stats.postPaths.length);

      const postStopState = await appPage.evaluate(() => ({
        localSrc: (document.getElementById("video-local") as HTMLVideoElement).srcObject,
        peerSrc: (document.getElementById("video-peer") as HTMLVideoElement).srcObject,
      }));
      expect(postStopState.localSrc).toBeNull();
      expect(postStopState.peerSrc).toBeNull();

      // Security check: password & Basic token MUST NOT appear anywhere in logs or summary DOM
      const logText = await appPage.locator("#event-log").innerText();
      expect(logText).not.toContain(testPass);
      expect(logText).not.toContain(expectedBasic);
      expect(summaryText).not.toContain(testPass);
      expect(pageErrors).toEqual([]);
    } finally {
      await mockMtx.close();
      await context.close();
    }
  });

  test("auto-recovers WHIP + WHEP cleanly on simulated Android cellular -> wifi handover (T12) in real Chromium", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      permissions: ["camera", "microphone"],
    });
    const peerHostPage = await context.newPage();
    const appPage = await context.newPage();

    // Inject controllable Android-like navigator.connection before page scripts load
    await appPage.addInitScript(() => {
      const listeners = new Set<() => void>();
      const fakeConn = {
        type: "cellular",
        effectiveType: "4g",
        addEventListener: (_t: string, cb: () => void) => listeners.add(cb),
        removeEventListener: (_t: string, cb: () => void) => listeners.delete(cb),
        _setType: (nextType: string) => {
          fakeConn.type = nextType;
          for (const cb of listeners) cb();
        },
      };
      Object.defineProperty(navigator, "connection", {
        configurable: true,
        get: () => fakeConn,
      });
    });

    const validBasic = Buffer.from("e2e_home:HandoverPass").toString("base64");
    const mockMtx = await startMockMediaMtxBridge(peerHostPage, validBasic);

    try {
      await appPage.goto("/");
      await appPage.click("#preset-home");
      await appPage.fill("#cfg-base-url", mockMtx.baseUrl);
      await appPage.fill("#cfg-user", "e2e_home");
      await appPage.fill("#cfg-pass", "HandoverPass");

      await appPage.click("#btn-pub-start");
      await appPage.click("#btn-peer-start");
      await expect(appPage.locator("#status-publish")).toHaveText("connected", { timeout: 15_000 });
      await expect(appPage.locator("#status-peer")).toHaveText("connected", { timeout: 15_000 });
      expect(mockMtx.stats.postPaths).toHaveLength(2);

      // Simulate a route change without media progress, despite live ICE on the test host.
      await appPage.evaluate(() => {
        const prototype = RTCPeerConnection.prototype;
        const original = prototype.getStats;
        let suppressRtp = true;
        (window as unknown as { __restoreHandoverStats: () => void }).__restoreHandoverStats = () => {
          suppressRtp = false;
        };
        prototype.getStats = async function (selector) {
          const stats = await original.call(this, selector);
          if (!suppressRtp) return stats;
          const filtered = new Map<string, RTCStats>();
          stats.forEach((stat, id) => { if (!String(stat.type).endsWith("-rtp")) filtered.set(id, stat); });
          return filtered as unknown as RTCStatsReport;
        };
        (navigator as unknown as { connection: { _setType: (t: string) => void } }).connection._setType("wifi");
      });

      // Both WHIP and WHEP must automatically DELETE old sessions and establish fresh sessions
      await expect
        .poll(() => mockMtx.stats.deletedSecrets.length, { timeout: 5000 })
        .toBe(2);
      await expect
        .poll(() => mockMtx.stats.postPaths.length, { timeout: 5000 })
        .toBe(4);
      await appPage.evaluate(() => (window as unknown as {
        __restoreHandoverStats: () => void;
      }).__restoreHandoverStats());
      await expect(appPage.locator("#status-publish")).toHaveText("connected", { timeout: 10_000 });
      await expect(appPage.locator("#status-peer")).toHaveText("connected", { timeout: 10_000 });

      // Stop cleans up all 4 created sessions
      await appPage.click("#btn-stop-all");
      await expect
        .poll(() => mockMtx.stats.deletedSecrets.length, { timeout: 5000 })
        .toBe(4);
    } finally {
      await mockMtx.close();
      await context.close();
    }
  });

  test("handles 401 AUTH_FAILURE (zero retry) and 404 SOURCE_OFFLINE (bounded retry) accurately in real browser UI", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const peerHostPage = await context.newPage();
    const appPage = await context.newPage();

    const validBasic = Buffer.from("e2e_home:RightPass").toString("base64");
    const mockMtx = await startMockMediaMtxBridge(peerHostPage, validBasic);
    mockMtx.setOfflinePaths(["live/pocket4"]);

    try {
      await appPage.goto("/");
      await appPage.fill("#cfg-base-url", mockMtx.baseUrl);
      await appPage.fill("#cfg-user", "e2e_home");
      await appPage.fill("#cfg-pass", "WrongPass");

      // 1) Wrong password -> AUTH_FAILURE, failed immediately, 0 POST attempts
      await appPage.click("#btn-p4-start");
      await expect(appPage.locator("#fault-pocket4")).toHaveText("AUTH_FAILURE", {
        timeout: 5000,
      });
      await expect(appPage.locator("#status-pocket4")).toHaveText("failed");
      expect(mockMtx.stats.postPaths).toHaveLength(0);

      // 2) Right password, offline source -> SOURCE_OFFLINE + enters reconnecting
      await appPage.click("#btn-p4-stop");
      await appPage.fill("#cfg-pass", "RightPass");
      await appPage.click("#btn-p4-start");

      await expect(appPage.locator("#fault-pocket4")).toHaveText("SOURCE_OFFLINE", {
        timeout: 5000,
      });
      await expect(appPage.locator("#status-pocket4")).toHaveText("reconnecting");

      // Stop immediately halts reconnects
      await appPage.click("#btn-p4-stop");
      await expect(appPage.locator("#status-pocket4")).toHaveText("idle");
    } finally {
      await mockMtx.close();
      await context.close();
    }
  });
});

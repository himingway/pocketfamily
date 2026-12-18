import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { buildServerApp, type PocketFamilyApp } from "../../apps/server/dist/app.js";
import type { ServerConfig } from "../../apps/server/dist/config.js";

const MOCK_MTX_PASS = randomBytes(32).toString("hex");
const ADMIN_SECRET = randomBytes(32).toString("hex");
const JWT_SECRET = randomBytes(32).toString("hex");

interface MockMediaMtxFullStats {
  whipPostPaths: string[];
  whepPostPaths: string[];
  cameraStartsBeforeReady: number;
  deletedPaths: string[];
  apiKickedIds: string[];
  authHeadersSeen: string[];
}

interface MockMediaMtxFullHandle {
  webrtcUrl: string;
  apiUrl: string;
  stats: MockMediaMtxFullStats;
  setPocket4Online: (online: boolean) => void;
  close: () => Promise<void>;
}

/**
 * Local MediaMTX WHIP/WHEP + Control API v3 mock backed by a real headless Chromium
 * RTCPeerConnection host page so genuine ICE + DTLS + SRTP H.264/Opus packets flow
 * end-to-end through the real PocketFamily Control Server & Vue 3 PWA.
 */
async function startFullMockMediaMtx(peerHostPage: Page, relayPhoneCameras = false): Promise<MockMediaMtxFullHandle> {
  // Navigate to localhost preview origin (from playwright webServer) for secure getUserMedia context
  await peerHostPage.goto("http://127.0.0.1:4173/");
  await peerHostPage.evaluate((relayCameras) => {
    const win = window as unknown as Record<string, unknown>;
    const peers = new Map<string, RTCPeerConnection>();
    const cameraTracks = new Map<string, { sender: RTCPeerConnection; track: MediaStreamTrack }>();
    win.__pfCameraReady = (path: string) => cameraTracks.get(path)?.track.readyState === "live";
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

    win.__pfMtxCreate = async (
      secret: string,
      mode: "whip" | "whep",
      offerSdp: string,
      path: string,
    ): Promise<string> => {
      const pc = new RTCPeerConnection({ iceServers: [] });
      peers.set(secret, pc);

      const relay = relayCameras && path.startsWith("camera/");
      if (relay && mode === "whip") {
        pc.ontrack = ({ track }) => {
          if (track.kind === "video") cameraTracks.set(path, { sender: pc, track });
        };
      }
      if (mode === "whep") {
        const fromPublisher = cameraTracks.get(path);
        const stream = relay && fromPublisher
          ? new MediaStream([fromPublisher.track])
          : await getFakeMedia();
        const wantsVideo = /\r?\nm=video\s/.test(offerSdp);
        const wantsAudio = /\r?\nm=audio\s/.test(offerSdp);
        for (const track of stream.getTracks()) {
          if (track.kind === "video" && !wantsVideo) continue;
          if (track.kind === "audio" && !wantsAudio) continue;
          pc.addTrack(track, stream);
        }
      }

      await pc.setRemoteDescription({ type: "offer", sdp: offerSdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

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

    win.__pfMtxPatch = async (
      secret: string,
      items: Array<{ candidate: string; sdpMid: string }>,
    ): Promise<boolean> => {
      const pc = peers.get(secret);
      if (!pc) return false;
      for (const item of items) {
        try {
          await pc.addIceCandidate({ candidate: item.candidate, sdpMid: item.sdpMid });
        } catch {
          // Ignore incompatible candidate formats
        }
      }
      return true;
    };

    win.__pfMtxDelete = (secret: string): boolean => {
      const pc = peers.get(secret);
      if (!pc) return false;
      for (const [path, value] of cameraTracks) if (value.sender === pc) cameraTracks.delete(path);
      pc.close();
      peers.delete(secret);
      return true;
    };
  }, relayPhoneCameras);

  const stats: MockMediaMtxFullStats = {
    whipPostPaths: [],
    whepPostPaths: [],
    cameraStartsBeforeReady: 0,
    deletedPaths: [],
    apiKickedIds: [],
    authHeadersSeen: [],
  };

  let pocket4Online = false;
  let pocket4ReadyTime = new Date().toISOString();
  let seq = 0;
  const secretToPath = new Map<string, string>();

  const readBody = (req: http.IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    const method = req.method ?? "GET";

    if (req.headers.authorization) {
      stats.authHeadersSeen.push(req.headers.authorization);
    }

    // --- MediaMTX Control API v3 ---
    if (url === "/v3/paths/get/live/pocket4" && method === "GET") {
      if (!pocket4Online) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "path not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: "live/pocket4",
          ready: true,
          readyTime: pocket4ReadyTime,
          tracks: ["H265", "Opus"],
        }),
      );
      return;
    }

    const kickMatch = url.match(/^\/v3\/webrtc\/sessions\/kick\/([^/?]+)$/);
    if (kickMatch && method === "POST") {
      stats.apiKickedIds.push(kickMatch[1]);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }

    // --- Session PATCH / DELETE ---
    const sessionMatch = url.match(/^\/(.+)\/(whip|whep)\/([^/?]+)$/);
    if (sessionMatch) {
      const secret = sessionMatch[3];
      if (method === "PATCH") {
        const frag = await readBody(req);
        const lines = frag.split(/\r?\n/);
        let currentMid = "0";
        const candidates: Array<{ candidate: string; sdpMid: string }> = [];
        for (const line of lines) {
          if (line.startsWith("a=mid:")) {
            currentMid = line.slice("a=mid:".length).trim();
          } else if (line.startsWith("a=candidate:")) {
            candidates.push({ candidate: line.slice("a=".length).trim(), sdpMid: currentMid });
          }
        }
        const ok = await peerHostPage.evaluate(
          ({ s, c }) =>
            (
              window as unknown as {
                __pfMtxPatch: (
                  secret: string,
                  items: Array<{ candidate: string; sdpMid: string }>,
                ) => Promise<boolean>;
              }
            ).__pfMtxPatch(s, c),
          { s: secret, c: candidates },
        );
        res.writeHead(ok ? 204 : 404);
        res.end();
        return;
      }

      if (method === "DELETE") {
        const streamPath = secretToPath.get(secret) ?? sessionMatch[1];
        stats.deletedPaths.push(streamPath);
        secretToPath.delete(secret);
        await peerHostPage.evaluate(
          (s) => (window as unknown as { __pfMtxDelete: (secret: string) => boolean }).__pfMtxDelete(s),
          secret,
        );
        res.writeHead(200);
        res.end();
        return;
      }
    }

    // --- Endpoint OPTIONS / POST ---
    const epMatch = url.match(/^\/(.+)\/(whip|whep)$/);
    if (!epMatch) {
      res.writeHead(404);
      res.end("not found");
      return;
    }

    const streamPath = epMatch[1];
    const mode = epMatch[2] as "whip" | "whep";

    // Require MediaMTX internal Basic Auth (injected ONLY by Control Server proxy!)
    const upstreamUser = streamPath.startsWith("camera/") ? (mode === "whep" ? "ci_camera_reader" : "ci_camera_publisher") : "mtx_user";
    const expectedBasic = `Basic ${Buffer.from(`${upstreamUser}:${MOCK_MTX_PASS}`).toString("base64")}`;
    if (req.headers.authorization !== expectedBasic) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="mediamtx"' });
      res.end("unauthorized");
      return;
    }

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Accept-Post": "application/sdp",
        Link: '<stun:127.0.0.1:3478>; rel="ice-server"',
      });
      res.end();
      return;
    }

    if (method === "POST") {
      if (relayPhoneCameras && mode === "whep" && streamPath.startsWith("camera/") &&
          !(await peerHostPage.evaluate(
            (p) => (window as unknown as { __pfCameraReady: (p: string) => boolean }).__pfCameraReady(p),
            streamPath,
          ))) {
        stats.cameraStartsBeforeReady += 1;
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("no phone publisher yet");
        return;
      }
      if (!relayPhoneCameras && streamPath === "camera/home" && mode === "whep" && stats.cameraStartsBeforeReady < 1) {
        stats.cameraStartsBeforeReady += 1;
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("no stream is available on path 'camera/home'");
        return;
      }
      if (streamPath === "live/pocket4" && !pocket4Online) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("no stream is available on path 'live/pocket4'");
        return;
      }

      const offerSdp = await readBody(req);
      const secret = `mtx-secret-${++seq}`;
      secretToPath.set(secret, streamPath);
      if (mode === "whip") {
        stats.whipPostPaths.push(streamPath);
      } else {
        stats.whepPostPaths.push(streamPath);
      }

      const answerSdp = await peerHostPage.evaluate(
        ({ s, m, o, p }) =>
          (
            window as unknown as {
              __pfMtxCreate: (secret: string, mode: "whip" | "whep", offer: string, path: string) => Promise<string>;
            }
          ).__pfMtxCreate(s, m, o, p),
        { s: secret, m: mode, o: offerSdp, p: streamPath },
      );

      res.writeHead(201, {
        "Content-Type": "application/sdp",
        Location: `/${streamPath}/${mode}/${secret}`,
        ETag: "*",
        ID: `internal-mtx-id-${seq}`,
        "Accept-Patch": "application/trickle-ice-sdpfrag",
      });
      res.end(answerSdp);
      return;
    }

    res.writeHead(405);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    webrtcUrl: baseUrl,
    apiUrl: baseUrl,
    stats,
    setPocket4Online: (online: boolean) => {
      pocket4Online = online;
      if (online) {
        pocket4ReadyTime = new Date().toISOString();
      }
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function startRealControlServer(
  mtx: MockMediaMtxFullHandle,
  bilateralCamera = false,
  pushEnabled = false,
): Promise<{ pfApp: PocketFamilyApp; baseUrl: string }> {
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 0,
    dbPath: ":memory:",
    jwtSecret: JWT_SECRET,
    adminSecret: ADMIN_SECRET,
    accessTokenTtlSec: 900,
    refreshTokenTtlSec: 86400,
    mediamtxWebrtcUrl: mtx.webrtcUrl,
    mediamtxApiUrl: mtx.apiUrl,
    mediamtxApiAuth: null,
    mediamtxCredentials: {
      dadPublish: { user: "mtx_user", pass: MOCK_MTX_PASS },
      dadRead: { user: "mtx_user", pass: MOCK_MTX_PASS },
      homePublish: { user: "mtx_user", pass: MOCK_MTX_PASS },
      homeRead: { user: "mtx_user", pass: MOCK_MTX_PASS },
      pocket4Read: { user: "mtx_user", pass: MOCK_MTX_PASS },
      dadCamera: bilateralCamera ? {
        publish: { user: "ci_camera_publisher", pass: MOCK_MTX_PASS },
        read: { user: "ci_camera_reader", pass: MOCK_MTX_PASS },
      } : undefined,
      homeCamera: {
        publish: { user: "ci_camera_publisher", pass: MOCK_MTX_PASS },
        read: { user: "ci_camera_reader", pass: MOCK_MTX_PASS },
      },
    },
    pocket4PollIntervalMs: 300,
    callRingTimeoutMs: 45_000,
    peerDisconnectGraceMs: 10_000,
    vapidPublicKey: pushEnabled ? "AQ" : null,
    vapidPrivateKey: null,
    vapidSubject: "mailto:test@example.com",
    staticWebDir: path.resolve(process.cwd(), "apps/web/dist"),
  };

  const pfApp = await buildServerApp({ config, pushSenderFn: pushEnabled ? async () => {} : undefined });
  pfApp.mediamtxApi.startPolling();
  const baseUrl = await pfApp.app.listen({ host: "127.0.0.1", port: 0 });
  return { pfApp, baseUrl };
}

async function createInviteCode(baseUrl: string, role: "dad" | "home"): Promise<string> {
  const res = await fetch(`${baseUrl}/api/admin/invites`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Admin-Secret": ADMIN_SECRET,
    },
    body: JSON.stringify({ role, expiresInHours: 1 }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { code: string };
  return body.code;
}

async function pairInBrowser(page: Page, baseUrl: string, code: string, name: string) {
  await page.goto(baseUrl);
  await page.fill("#pf-invite-code", code);
  await page.fill("#pf-device-name", name);
  await page.click('button[type="submit"]');
  await expect(page.locator("header")).toContainText("PocketFamily", { timeout: 10_000 });
}

test.describe("PocketFamily Full-Stack Real Chromium E2E (apps/web + apps/server + Mock MediaMTX)", () => {
  test("Full family lifecycle: pairing, Pocket 4 live auto-preview, Voice -> Video -> External Call, camera flip, diagnostics sanitization, hangup cleanup", async ({
    browser,
  }) => {
    const hostCtx = await browser.newContext();
    const hostPage = await hostCtx.newPage();
    const mtx = await startFullMockMediaMtx(hostPage);
    const { pfApp, baseUrl } = await startRealControlServer(mtx);

    const dadCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const homeCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const dadPage = await dadCtx.newPage();
    const homePage = await homeCtx.newPage();
    const pageErrors: string[] = [];
    const rtcLog: string[] = [];
    dadPage.on("pageerror", (e) => pageErrors.push(`dad:${e.message}`));
    homePage.on("pageerror", (e) => pageErrors.push(`home:${e.message}`));
    dadPage.on("response", async (r) => {
      if (r.url().includes("/api/rtc/")) {
        rtcLog.push(`dad ${r.request().method()} ${new URL(r.url()).pathname} -> ${r.status()}`);
      }
    });
    homePage.on("response", async (r) => {
      if (r.url().includes("/api/rtc/")) {
        rtcLog.push(`home ${r.request().method()} ${new URL(r.url()).pathname} -> ${r.status()}`);
      }
    });

    try {
      // 1. Pair Dad & Home via real invite codes
      const [dadCode, homeCode] = await Promise.all([
        createInviteCode(baseUrl, "dad"),
        createInviteCode(baseUrl, "home"),
      ]);
      await pairInBrowser(dadPage, baseUrl, dadCode, "爸爸的 iPhone 15");
      await pairInBrowser(homePage, baseUrl, homeCode, "家里的小米 15 Pro");

      // Both see each other online over live WebSocket presence
      await expect(dadPage.locator("header")).toContainText("家里在线", { timeout: 8_000 });
      await expect(homePage.locator("header")).toContainText("父亲在线", { timeout: 8_000 });

      // Security check: MediaMTX password must NEVER exist in browser storage or DOM
      const dadStorage = await dadPage.evaluate(() => JSON.stringify(localStorage));
      expect(dadStorage).not.toContain(MOCK_MTX_PASS);
      expect(await dadPage.content()).not.toContain(MOCK_MTX_PASS);

      // 2. Pocket 4 goes online -> Home automatically previews muted live/pocket4 without camera/mic
      mtx.setPocket4Online(true);
      await expect(homePage.getByTestId("pocket4-live-badge")).toBeVisible({ timeout: 6_000 });
      await expect
        .poll(
          async () =>
            homePage.evaluate(() => {
              const v = document.querySelector<HTMLVideoElement>('[data-testid="home-pocket4-video"]');
              return Boolean(v && v.readyState >= 2 && v.videoWidth > 0 && v.muted);
            }),
          { timeout: 10_000 },
        )
        .toBe(true);

      // Verify HomeView Pocket 4 fullscreen enters & exits cleanly without recreating WHEP stream
      await homePage.getByTestId("home-pocket4-fullscreen-btn").click();
      await expect(homePage.getByTestId("home-pocket4-stage")).toHaveAttribute(
        "data-fullscreen",
        "true",
      );
      await expect(homePage.getByTestId("home-pocket4-exit-fullscreen-btn")).toBeVisible();
      await homePage.getByTestId("home-pocket4-fit-btn").click();
      await homePage.getByTestId("home-pocket4-exit-fullscreen-btn").click();
      await expect(homePage.getByTestId("home-pocket4-stage")).toHaveAttribute(
        "data-fullscreen",
        "false",
      );

      // Dad sees live badge too, but does NOT auto-pull live/pocket4 on Home screen (saves cellular data!)
      await expect(dadPage.getByTestId("pocket4-live-badge")).toBeVisible({ timeout: 6_000 });
      expect(mtx.stats.whepPostPaths.filter((p) => p === "live/pocket4").length).toBe(1);

      // 3. Dad initiates Voice Call -> Home accepts -> Pure audio WebRTC flows, NO camera opened
      await dadPage.getByTestId("call-voice-btn").click();
      await expect(dadPage.getByTestId("call-ringing-overlay")).toBeVisible();
      await expect(homePage.getByTestId("call-ringing-overlay")).toBeVisible({ timeout: 5_000 });

      await homePage.getByTestId("accept-call-btn").click();
      await expect(dadPage.getByTestId("active-call-screen")).toBeVisible({ timeout: 5_000 });
      await expect(homePage.getByTestId("active-call-screen")).toBeVisible({ timeout: 5_000 });

      // Wait until both WHIP publish and WHEP peer connect through Control Server proxy
      await expect
        .poll(
          () => ({
            whip: mtx.stats.whipPostPaths,
            whep: mtx.stats.whepPostPaths,
            rtcLog,
            errs: pageErrors,
          }),
          { timeout: 6_000 },
        )
        .toEqual(
          expect.objectContaining({
            whip: expect.arrayContaining(["call/dad", "call/home"]),
          }),
        );
      await expect
        .poll(() => mtx.stats.whepPostPaths.includes("call/home") && mtx.stats.whepPostPaths.includes("call/dad"), {
          timeout: 10_000,
        })
        .toBe(true);

      // Test actual Chromium playout wiring in both directions with the mock media source.
      for (const page of [dadPage, homePage]) {
        await expect.poll(() => page.evaluate(() => {
          const elements = document.querySelectorAll<HTMLAudioElement>("audio[data-pocketfamily-remote-audio]");
          const audio = elements[0];
          const stream = audio?.srcObject;
          return elements.length === 1 && audio.isConnected && !audio.paused && !audio.muted &&
            audio.readyState >= 2 && stream instanceof MediaStream &&
            stream.getVideoTracks().length === 0 &&
            stream.getAudioTracks().some((track) => track.readyState === "live" && !track.muted);
        }), { timeout: 10_000 }).toBe(true);
      }

      // Verify Voice call does NOT activate local video preview
      await expect(dadPage.getByTestId("call-local-video")).toBeHidden();
      await expect(homePage.getByTestId("call-local-video")).toBeHidden();

      // A camera prompt may take seconds or be denied; neither end should lose the voice leg.
      await homePage.evaluate(() => {
        const devices = navigator.mediaDevices;
        const original = devices.getUserMedia.bind(devices);
        const state = window as unknown as {
          __cameraPrompt?: boolean;
          __rejectCamera?: () => void;
        };
        devices.getUserMedia = (constraints) => {
          if (!constraints?.video) return original(constraints);
          state.__cameraPrompt = true;
          return new Promise<MediaStream>((_, reject) => {
            state.__rejectCamera = () => {
              devices.getUserMedia = original;
              reject(new DOMException("Synthetic denied camera permission", "NotAllowedError"));
            };
          });
        };
      });
      const beforeCamera = mtx.stats.deletedPaths.filter((p) => p.startsWith("call/")).length;
      await homePage.getByTestId("call-camera-btn").click();
      await expect.poll(() => homePage.evaluate(() =>
        Boolean((window as unknown as { __cameraPrompt?: boolean }).__cameraPrompt),
      )).toBe(true);
      expect(pfApp.callManager.currentCall?.media.homeVideoEnabled).toBe(false);
      expect(mtx.stats.deletedPaths.filter((p) => p.startsWith("call/")).length).toBe(beforeCamera);
      await homePage.evaluate(() =>
        (window as unknown as { __rejectCamera: () => void }).__rejectCamera(),
      );
      await expect(homePage.getByTestId("call-camera-btn")).toContainText(/开(?:视频|(?:网页)?镜头)/);
      expect(pfApp.callManager.currentCall?.media.homeVideoEnabled).toBe(false);
      expect(mtx.stats.deletedPaths.filter((p) => p.startsWith("call/")).length).toBe(beforeCamera);

      // 4. Mid-call per-device camera enable: Home enables ONLY Home's camera -> Dad receives Home video
      // while Dad's own camera stays OFF (never forces the peer's camera on!)
      await homePage.getByTestId("call-camera-btn").click();
      await expect
        .poll(
          async () =>
            homePage.evaluate(() => {
              const v = document.querySelector<HTMLVideoElement>('[data-testid="call-local-video"]');
              return Boolean(v && v.readyState >= 2 && v.videoWidth > 0);
            }),
          { timeout: 10_000 },
        )
        .toBe(true);
      await expect
        .poll(
          async () =>
            dadPage.evaluate(() => {
              const v = document.querySelector<HTMLVideoElement>('[data-testid="call-peer-video"]');
              return Boolean(v && v.readyState >= 2 && v.videoWidth > 0);
            }),
          { timeout: 10_000 },
        )
        .toBe(true);
      await expect(dadPage.getByTestId("call-local-video")).toBeHidden();

      // Flip camera 2 times (front -> rear -> front) and verify local preview NEVER goes black
      for (let i = 0; i < 2; i++) {
        await homePage.getByTestId("call-flip-btn").click();
        await expect(homePage.getByTestId("call-flip-btn")).toBeEnabled({ timeout: 5_000 });
        await expect
          .poll(
            async () =>
              homePage.evaluate(() => {
                const v = document.querySelector<HTMLVideoElement>('[data-testid="call-local-video"]');
                return Boolean(v && v.readyState >= 2 && v.videoWidth > 0);
              }),
            { timeout: 6_000 },
          )
          .toBe(true);
      }

      // 5. Home toggles local Pocket 4 view -> ONLY Home sees Pocket 4 primary (muted to prevent double audio!);
      // Dad is NOT forced to open Pocket 4 or open Dad's camera!
      const pocket4PostsBeforeHomeToggle = mtx.stats.whepPostPaths.filter(
        (p) => p === "live/pocket4",
      ).length;
      await homePage.getByTestId("call-external-mode-btn").click();
      await expect
        .poll(
          async () =>
            homePage.evaluate(() => {
              const v = document.querySelector<HTMLVideoElement>('[data-testid="call-pocket4-video"]');
              return Boolean(v && v.readyState >= 2 && v.videoWidth > 0 && v.muted);
            }),
          { timeout: 10_000 },
        )
        .toBe(true);
      await expect(dadPage.getByTestId("call-pocket4-video")).toBeHidden();
      await expect(dadPage.getByTestId("call-local-video")).toBeHidden();
      expect(mtx.stats.whepPostPaths.filter((p) => p === "live/pocket4").length).toBe(
        pocket4PostsBeforeHomeToggle + 1,
      );

      // Verify CallScreen fullscreen / immersive toggle works cleanly while keeping Pocket 4 & call active
      await homePage.getByTestId("call-fullscreen-btn").click();
      await expect(homePage.getByTestId("active-call-screen")).toHaveAttribute(
        "data-fullscreen",
        "true",
      );
      await homePage.getByTestId("call-restore-controls-btn").click();
      await homePage.getByTestId("call-fullscreen-btn").click();
      await expect(homePage.getByTestId("active-call-screen")).toHaveAttribute(
        "data-fullscreen",
        "false",
      );

      // 6. Open hidden RTC Diagnostics Drawer -> Verify all 21 fields & zero secret leakage
      await homePage.getByRole("button", { name: "状态" }).click();
      const drawer = homePage.getByTestId("diagnostics-drawer");
      await expect(drawer).toBeVisible();
      await expect(drawer).toContainText("1. lifecycleState");
      await expect(drawer).toContainText("21. pageVisibility / session");
      const drawerText = await drawer.innerText();
      expect(drawerText).not.toContain(MOCK_MTX_PASS);
      expect(drawerText).not.toContain("internal-mtx-id-"); // Internal MediaMTX ID must stay hidden!
      await drawer.getByRole("button", { name: "✕" }).click();

      // 7. Hangup -> Server & clients DELETE call/* sessions, call appears in history, live/pocket4 untouched
      const callPostsBeforeHangup =
        mtx.stats.whipPostPaths.filter((p) => p.startsWith("call/")).length +
        mtx.stats.whepPostPaths.filter((p) => p.startsWith("call/")).length;

      await dadPage.getByTestId("call-hangup-btn").click();
      await expect(dadPage.getByTestId("active-call-screen")).toBeHidden({ timeout: 6_000 });
      await expect(homePage.getByTestId("active-call-screen")).toBeHidden({ timeout: 6_000 });

      // All call/* MediaMTX sessions must be cleanly DELETEd (zero zombies!)
      await expect
        .poll(() => mtx.stats.deletedPaths.filter((p) => p.startsWith("call/")).length, {
          timeout: 6_000,
        })
        .toBeGreaterThanOrEqual(callPostsBeforeHangup);

      // Call history updated on Home Screen (stayed a voice call since Pocket 4 view is local-only)
      // & independent Pocket 4 preview stays healthy
      await expect(homePage.getByRole("listitem").getByText("语音通话")).toBeVisible({
        timeout: 5_000,
      });
      await expect
        .poll(
          async () =>
            homePage.evaluate(() => {
              const v = document.querySelector<HTMLVideoElement>('[data-testid="home-pocket4-video"]');
              return Boolean(v && v.readyState >= 2 && v.videoWidth > 0 && v.muted);
            }),
          { timeout: 8_000 },
        )
        .toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      await dadCtx.close();
      await homeCtx.close();
      await pfApp.app.close();
      await mtx.close();
      await hostCtx.close();
    }
  });

  test("Phone camera viewer retries warm-up and closes without ending voice", async ({ browser }) => {
    test.setTimeout(60_000);
    const hostCtx = await browser.newContext();
    const mtx = await startFullMockMediaMtx(await hostCtx.newPage());
    const { pfApp, baseUrl } = await startRealControlServer(mtx);
    const viewport = { width: 390, height: 844 };
    const [dadCtx, homeCtx] = await Promise.all([browser.newContext({ viewport }), browser.newContext({ viewport })]);
    try {
      const [dad, home] = await Promise.all([dadCtx.newPage(), homeCtx.newPage()]);
      const [dadCode, homeCode] = await Promise.all([
        createInviteCode(baseUrl, "dad"), createInviteCode(baseUrl, "home"),
      ]);
      await Promise.all([
        pairInBrowser(dad, baseUrl, dadCode, "Dad"),
        pairInBrowser(home, baseUrl, homeCode, "Home"),
      ]);
      await expect(dad.locator("header")).toContainText("家里在线", { timeout: 8_000 });
      await dad.getByTestId("call-voice-btn").click({ timeout: 5_000 });
      await expect(home.getByTestId("call-ringing-overlay")).toBeVisible({ timeout: 6_000 });
      await home.getByTestId("accept-call-btn").click({ timeout: 5_000 });
      await expect(dad.getByTestId("active-call-screen")).toBeVisible({ timeout: 6_000 });
      await expect.poll(() => mtx.stats.whepPostPaths, { timeout: 7_000 })
        .toEqual(expect.arrayContaining(["call/dad", "call/home"]));
      const originalCallId = pfApp.callManager.currentCall?.id;
      expect(originalCallId).toBeTruthy();
      const sidecar = dad.getByTestId("peer-phone-camera-toggle");
      const beforeDelete = mtx.stats.deletedPaths.filter((p) => p.startsWith("call/")).length;
      await expect(sidecar).toBeVisible({ timeout: 5_000 });
      await sidecar.click({ timeout: 5_000 });
      await expect.poll(() => mtx.stats.cameraStartsBeforeReady, { timeout: 5_000 }).toBe(1);
      await expect.poll(() => dad.getByTestId("peer-phone-video").evaluate(
        (video: HTMLVideoElement) => video.videoWidth > 0 && video.currentTime > 0 &&
          video.getVideoPlaybackQuality().totalVideoFrames >= 6, undefined, { timeout: 3000 },
      ), { timeout: 18_000 }).toBe(true);
      await sidecar.click({ timeout: 5_000 });
      await expect.poll(() => mtx.stats.deletedPaths.includes("camera/home"), { timeout: 5_000 }).toBe(true);
      expect(mtx.stats.deletedPaths.filter((p) => p.startsWith("call/")).length).toBe(beforeDelete);
      expect(pfApp.callManager.currentCall?.id).toBe(originalCallId);
    } finally {
      await Promise.allSettled([dadCtx.close(), homeCtx.close()]);
      await pfApp.app.close();
      await mtx.close();
      await hostCtx.close();
    }
  });

  test("Bilateral phone cameras relay both real streams without replacing voice or capturing a second mic", async ({ browser }) => {
    test.setTimeout(70_000);
    const host = await browser.newContext();
    const mtx = await startFullMockMediaMtx(await host.newPage(), true);
    const { pfApp, baseUrl } = await startRealControlServer(mtx, true);
    const viewport = { width: 390, height: 844 };
    const [dadCtx, homeCtx] = await Promise.all([browser.newContext({ viewport }), browser.newContext({ viewport })]);
    type Samples = { micRequests: number; cameraRequests: number; liveCameras: number; audioPackets: number };
    async function samples(page: Page): Promise<Samples> {
      return page.evaluate(async () => (window as unknown as {
        __cameraSamples: () => Promise<Samples>;
      }).__cameraSamples());
    }
    const frames = (page: Page) => page.getByTestId("peer-phone-video").evaluate(
      (video: HTMLVideoElement) => video.videoWidth > 0 && video.currentTime > 0 &&
        video.getVideoPlaybackQuality().totalVideoFrames >= 6,
    );
    try {
      const [dad, home] = await Promise.all([dadCtx.newPage(), homeCtx.newPage()]);
      for (const page of [dad, home]) {
        await page.addInitScript(() => {
          let micRequests = 0;
          let cameraRequests = 0;
          const local: MediaStreamTrack[] = [];
          const pcs: RTCPeerConnection[] = [];
          const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
          navigator.mediaDevices.getUserMedia = async (input) => {
            if (input?.audio) micRequests += 1;
            if (input?.video) cameraRequests += 1;
            const stream = await get(input);
            local.push(...stream.getVideoTracks());
            return stream;
          };
          const Original = window.RTCPeerConnection;
          window.RTCPeerConnection = class extends Original {
            constructor(config?: RTCConfiguration) {
              super(config);
              pcs.push(this);
            }
          };
          (window as unknown as { __cameraSamples: () => Promise<Samples> }).__cameraSamples = async () => {
            let audioPackets = 0;
            for (const pc of pcs) {
              if (pc.connectionState !== "connected") continue;
              (await pc.getStats()).forEach(stat => {
                if (stat.type === "inbound-rtp" && stat.kind === "audio") audioPackets += stat.packetsReceived ?? 0;
              });
            }
            return { micRequests, cameraRequests, liveCameras: local.filter(track => track.readyState === "live").length, audioPackets };
          };
        });
      }
      const [dadCode, homeCode] = await Promise.all([createInviteCode(baseUrl, "dad"), createInviteCode(baseUrl, "home")]);
      await Promise.all([pairInBrowser(dad, baseUrl, dadCode, "Dad"), pairInBrowser(home, baseUrl, homeCode, "Home")]);
      await expect(dad.locator("header")).toContainText("家里在线", { timeout: 8_000 });
      await dad.getByTestId("call-voice-btn").click();
      await home.getByTestId("accept-call-btn").click({ timeout: 10_000 });
      for (const page of [dad, home]) {
        await expect.poll(async () => (await samples(page)).audioPackets, { timeout: 12_000 }).toBeGreaterThan(6);
        expect(await samples(page)).toMatchObject({ micRequests: 1, cameraRequests: 0, liveCameras: 0 });
      }
      const id = pfApp.callManager.currentCall?.id;
      expect(id).toBeTruthy();
      const voicePosts = mtx.stats.whipPostPaths.filter(p => p.startsWith("call/")).length;
      const voiceReaders = mtx.stats.whepPostPaths.filter(p => p.startsWith("call/")).length;
      const voiceDeletes = mtx.stats.deletedPaths.filter(p => p.startsWith("call/")).length;

      // First phone can view the other only if it independently opts in.
      await dad.getByTestId("phone-video-toggle").click();
      await expect.poll(() => mtx.stats.cameraStartsBeforeReady, { timeout: 8_000 }).toBeGreaterThan(0);
      await expect.poll(async () => (await samples(dad)).liveCameras).toBe(1);
      expect(await samples(home)).toMatchObject({ micRequests: 1, cameraRequests: 0, liveCameras: 0 });
      await expect(dad.getByTestId("call-camera-btn")).toBeDisabled();
      await home.getByTestId("phone-video-toggle").click();
      await expect.poll(() => frames(dad), { timeout: 22_000 }).toBe(true);
      await expect.poll(() => frames(home), { timeout: 22_000 }).toBe(true);
      expect(mtx.stats.whipPostPaths).toEqual(expect.arrayContaining(["camera/dad", "camera/home"]));

      // Switch the live camera after WHIP is ready; packets and the original voice call keep flowing.
      const decoded = () => home.getByTestId("peer-phone-video").evaluate(
        (video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames,
      );
      await dad.getByRole("button", { name: "翻转手机摄像头" }).click();
      await expect.poll(async () => (await samples(dad)).cameraRequests).toBe(2);
      await expect.poll(async () => (await samples(dad)).liveCameras).toBe(1);
      const beforeFlipFrames = await decoded();
      await expect.poll(decoded, { timeout: 10_000 }).toBeGreaterThan(beforeFlipFrames + 5);

      // With both sources live, tap either PiP to make it the big view, without reopening media.
      mtx.setPocket4Online(true);
      await home.getByTestId("call-external-mode-btn").click();
      const pocket = home.getByTestId("call-pocket4-video");
      const phone = home.getByTestId("peer-phone-video");
      await expect.poll(() => pocket.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 10_000 }).toBeGreaterThan(0);
      const stageWidth = (element: typeof phone) => element.evaluate((v) => v.getBoundingClientRect().width);
      const posts = () => [mtx.stats.whipPostPaths.length, mtx.stats.whepPostPaths.length, mtx.stats.deletedPaths.length];
      const beforeSwap = posts();
      await expect.poll(() => stageWidth(phone)).toBeLessThan(viewport.width / 2);
      await home.getByRole("button", { name: "放大对方手机画面" }).click();
      await expect.poll(() => stageWidth(phone)).toBeGreaterThan(viewport.width * 0.9);
      await expect.poll(() => stageWidth(pocket)).toBeLessThan(viewport.width / 2);
      await home.getByRole("button", { name: "放大 Pocket 4 画面" }).click();
      await expect.poll(() => stageWidth(pocket)).toBeGreaterThan(viewport.width * 0.9);
      await expect.poll(() => stageWidth(phone)).toBeLessThan(viewport.width / 2);
      expect(posts()).toEqual(beforeSwap);

      // Turning off dad's camera/view detaches only those video legs. Voice stays live.
      const [beforeDad, beforeHome] = await Promise.all([samples(dad), samples(home)]);
      await dad.getByTestId("phone-video-toggle").click();
      await expect.poll(async () => (await samples(dad)).liveCameras).toBe(0);
      await expect.poll(() => mtx.stats.deletedPaths, { timeout: 8_000 }).toEqual(expect.arrayContaining(["camera/dad", "camera/home"]));
      await expect.poll(async () => (await samples(dad)).audioPackets).toBeGreaterThan(beforeDad.audioPackets);
      await expect.poll(async () => (await samples(home)).audioPackets).toBeGreaterThan(beforeHome.audioPackets);
      expect(await samples(dad)).toMatchObject({ micRequests: 1, cameraRequests: 2, liveCameras: 0 });
      expect(await samples(home)).toMatchObject({ micRequests: 1, cameraRequests: 1, liveCameras: 1 });
      expect(mtx.stats.whipPostPaths.filter(p => p.startsWith("call/")).length).toBe(voicePosts);
      expect(mtx.stats.whepPostPaths.filter(p => p.startsWith("call/")).length).toBe(voiceReaders);
      expect(mtx.stats.deletedPaths.filter(p => p.startsWith("call/")).length).toBe(voiceDeletes);
      expect(pfApp.callManager.currentCall?.id).toBe(id);
      await home.getByTestId("call-hangup-btn").click();
      await expect.poll(async () => (await samples(home)).liveCameras).toBe(0);
    } finally {
      await Promise.allSettled([dadCtx.close(), homeCtx.close()]);
      await pfApp.app.close();
      await mtx.close();
      await host.close();
    }
  });

  test("Call rejection, cancellation (zero pre-answer media), and immediate device revocation", async ({
    browser,
  }) => {
    const hostCtx = await browser.newContext();
    const hostPage = await hostCtx.newPage();
    const mtx = await startFullMockMediaMtx(hostPage);
    const { pfApp, baseUrl } = await startRealControlServer(mtx);

    const dadCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const homeCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const dadPage = await dadCtx.newPage();
    const homePage = await homeCtx.newPage();
    const pageErrors: string[] = [];
    const rtcLog: string[] = [];
    dadPage.on("pageerror", (e) => pageErrors.push(`dad:${e.message}`));
    homePage.on("pageerror", (e) => pageErrors.push(`home:${e.message}`));
    dadPage.on("response", async (r) => {
      if (r.url().includes("/api/rtc/")) {
        rtcLog.push(`dad ${r.request().method()} ${new URL(r.url()).pathname} -> ${r.status()}`);
      }
    });
    homePage.on("response", async (r) => {
      if (r.url().includes("/api/rtc/")) {
        rtcLog.push(`home ${r.request().method()} ${new URL(r.url()).pathname} -> ${r.status()}`);
      }
    });

    try {
      const [dadCode, homeCode] = await Promise.all([
        createInviteCode(baseUrl, "dad"),
        createInviteCode(baseUrl, "home"),
      ]);
      await pairInBrowser(dadPage, baseUrl, dadCode, "Dad Phone");
      await pairInBrowser(homePage, baseUrl, homeCode, "Home Phone");
      await expect(dadPage.locator("header")).toContainText("家里在线", { timeout: 8_000 });

      // 1. Reject incoming call -> zero WHIP/WHEP calls made
      await dadPage.getByTestId("call-video-btn").click();
      await expect(homePage.getByTestId("call-ringing-overlay")).toBeVisible({ timeout: 5_000 });
      await homePage.getByTestId("reject-call-btn").click();
      await expect(dadPage.getByTestId("call-ringing-overlay")).toBeHidden({ timeout: 5_000 });
      expect(mtx.stats.whipPostPaths).toHaveLength(0);

      // 2. Cancel outgoing call -> callee overlay dismisses cleanly
      await homePage.getByTestId("call-voice-btn").click();
      await expect(dadPage.getByTestId("call-ringing-overlay")).toBeVisible({ timeout: 5_000 });
      await homePage.getByTestId("cancel-call-btn").click();
      await expect(dadPage.getByTestId("call-ringing-overlay")).toBeHidden({ timeout: 5_000 });
      expect(mtx.stats.whipPostPaths).toHaveLength(0);

      // 3. Revoke Home device from Dad's Settings modal -> Home immediately loses access
      await dadPage.getByTestId("open-settings-btn").click();
      await expect(dadPage.getByTestId("settings-modal")).toBeVisible();
      const homeRow = dadPage
        .getByTestId("settings-modal")
        .locator("li", { hasText: "Home Phone" });
      await expect(homeRow).toBeVisible({ timeout: 5_000 });
      await homeRow.getByRole("button", { name: "撤销" }).click();

      // Home's token refresh / API call must fail and kick Home back to Pairing screen
      await expect(homePage.locator("#pf-invite-code")).toBeVisible({ timeout: 8_000 });

      // 4. Verify CacheStorage never stored any /api/ or /ws entries
      const cachedApiUrls = await dadPage.evaluate(async () => {
        if (!("caches" in window)) return [];
        const keys = await caches.keys();
        const bad: string[] = [];
        for (const k of keys) {
          const cache = await caches.open(k);
          const reqs = await cache.keys();
          for (const r of reqs) {
            if (r.url.includes("/api/") || r.url.includes("/ws")) {
              bad.push(r.url);
            }
          }
        }
        return bad;
      });
      expect(cachedApiUrls).toEqual([]);
    } finally {
      await dadCtx.close();
      await homeCtx.close();
      await pfApp.app.close();
      await mtx.close();
      await hostCtx.close();
    }
  });

  test("Pocket 4 mid-call drop never breaks active call + same-role duplicate device gracefully preempts old tab", async ({
    browser,
  }) => {
    const hostCtx = await browser.newContext();
    const hostPage = await hostCtx.newPage();
    const mtx = await startFullMockMediaMtx(hostPage);
    const { pfApp, baseUrl } = await startRealControlServer(mtx);

    const dad1Ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const dad2Ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const homeCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    type VoicePackets = { sent: number; received: number };
    const observeVoicePackets = () => {
      const connections: RTCPeerConnection[] = [];
      const Original = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends Original {
        constructor(config?: RTCConfiguration) {
          super(config);
          connections.push(this);
        }
      };
      Object.assign(window, {
        __pfVoicePackets: async (): Promise<VoicePackets> => {
          const packets: VoicePackets = { sent: 0, received: 0 };
          for (const pc of connections) {
            if (pc.connectionState !== "connected") continue;
            const report = await pc.getStats();
            report.forEach((stat) => {
              if ((stat.kind ?? stat.mediaType) !== "audio") return;
              if (stat.type === "outbound-rtp") packets.sent += stat.packetsSent ?? 0;
              if (stat.type === "inbound-rtp") packets.received += stat.packetsReceived ?? 0;
            });
          }
          return packets;
        },
      });
    };
    await Promise.all([dad1Ctx.addInitScript(observeVoicePackets), homeCtx.addInitScript(observeVoicePackets)]);
    const dad1Page = await dad1Ctx.newPage();
    const dad2Page = await dad2Ctx.newPage();
    const homePage = await homeCtx.newPage();
    const voicePackets = () => Promise.all([dad1Page, homePage].map((page) =>
      page.evaluate(() => (window as unknown as { __pfVoicePackets: () => Promise<VoicePackets> }).__pfVoicePackets()),
    ));
    const countVoiceTransports = () => ({
      publishers: mtx.stats.whipPostPaths.filter((p) => p.startsWith("call/")).length,
      readers: mtx.stats.whepPostPaths.filter((p) => p.startsWith("call/")).length,
      deletes: mtx.stats.deletedPaths.filter((p) => p.startsWith("call/")).length,
    });
    const voiceContinued = async (previous: VoicePackets[]): Promise<boolean> =>
      (await voicePackets()).every((now, i) =>
        now.sent > previous[i].sent && now.received > previous[i].received,
      );

    try {
      const [dadCode1, dadCode2, homeCode] = await Promise.all([
        createInviteCode(baseUrl, "dad"),
        createInviteCode(baseUrl, "dad"),
        createInviteCode(baseUrl, "home"),
      ]);
      await pairInBrowser(dad1Page, baseUrl, dadCode1, "Dad Phone 1");
      await pairInBrowser(homePage, baseUrl, homeCode, "Home Phone");
      await expect(dad1Page.locator("header")).toContainText("家里在线", { timeout: 8_000 });

      // Start External Camera Call while Pocket 4 is online
      mtx.setPocket4Online(true);
      await expect(dad1Page.getByTestId("call-external-btn")).toBeVisible({ timeout: 6_000 });
      await dad1Page.getByTestId("call-external-btn").click();
      await homePage.getByTestId("accept-call-btn").click();
      await expect(homePage.getByTestId("active-call-screen")).toBeVisible({ timeout: 5_000 });
      await expect
        .poll(
          async () =>
            homePage.evaluate(() => {
              const v = document.querySelector<HTMLVideoElement>('[data-testid="call-pocket4-video"]');
              return Boolean(v && v.readyState >= 2 && v.videoWidth > 0);
            }),
          { timeout: 10_000 },
        )
        .toBe(true);

      await expect.poll(
        async () => (await voicePackets()).every(({ sent, received }) => sent > 0 && received > 0),
        { timeout: 10_000 },
      ).toBe(true);
      const beforeDrop = await voicePackets();
      const voiceTransports = countVoiceTransports();
      const callId = pfApp.callManager.currentCall?.id;
      expect(callId).toBeTruthy();

      // Pocket status and voice readiness are independent; check the fallback and actual packet progress.
      mtx.setPocket4Online(false);
      await expect(homePage.getByTestId("active-call-screen").getByText("外置镜头暂未推流")).toBeVisible({
        timeout: 6_000,
      });
      await expect(dad1Page.getByTestId("active-call-screen")).toBeVisible();
      await expect(homePage.getByTestId("active-call-screen")).toBeVisible();
      await expect.poll(() => voiceContinued(beforeDrop), { timeout: 8_000 }).toBe(true);
      expect(pfApp.callManager.currentCall).toMatchObject({ id: callId, status: "active" });
      expect(countVoiceTransports()).toEqual(voiceTransports);
      const beforeRecovery = await voicePackets();

      // Pocket 4 reconnects -> Home automatically resumes HD video while call stays uninterrupted
      mtx.setPocket4Online(true);
      await expect
        .poll(
          async () =>
            homePage.evaluate(() => {
              const v = document.querySelector<HTMLVideoElement>('[data-testid="call-pocket4-video"]');
              return Boolean(v && v.readyState >= 2 && v.videoWidth > 0);
            }),
          { timeout: 10_000 },
        )
        .toBe(true);

      await expect.poll(() => voiceContinued(beforeRecovery), { timeout: 8_000 }).toBe(true);
      expect(pfApp.callManager.currentCall).toMatchObject({ id: callId, status: "active" });
      expect(countVoiceTransports()).toEqual(voiceTransports);

      // End call cleanly, then pair Dad Phone 2 -> Dad Phone 1 gracefully sees preemption notice
      await dad1Page.getByTestId("call-hangup-btn").click();
      await expect(dad1Page.getByTestId("active-call-screen")).toBeHidden({ timeout: 6_000 });

      await pairInBrowser(dad2Page, baseUrl, dadCode2, "Dad Phone 2");
      await expect(dad1Page.locator("text=同一角色已在其他设备上线")).toBeVisible({
        timeout: 6_000,
      });
      await expect(dad2Page.locator("header")).toContainText("家里在线", { timeout: 6_000 });
    } finally {
      await dad1Ctx.close();
      await dad2Ctx.close();
      await homeCtx.close();
      await pfApp.app.close();
      await mtx.close();
      await hostCtx.close();
    }
  });

  test("iOS background/lock-screen audio reliability: AudioSession play-and-record, zero DELETE on pagehide, WS drop preserves active call, video power-pause & unlock recovery, honest iOS Audio diagnostics", async ({
    browser,
  }) => {
    const hostCtx = await browser.newContext();
    const hostPage = await hostCtx.newPage();
    const mtx = await startFullMockMediaMtx(hostPage);
    const { pfApp, baseUrl } = await startRealControlServer(mtx);

    const dadCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const homeCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });

    // Simulate iOS Safari navigator.audioSession + controllable document.visibilityState
    const installIosHarness = () => {
      const audioSession = { type: "auto", state: "active" };
      Object.defineProperty(navigator, "audioSession", {
        value: audioSession,
        configurable: true,
      });
      let mockVis: DocumentVisibilityState = "visible";
      Object.defineProperty(document, "visibilityState", {
        get: () => mockVis,
        configurable: true,
      });
      (window as unknown as Record<string, unknown>).__setMockVisibility = (
        next: DocumentVisibilityState,
      ) => {
        mockVis = next;
        document.dispatchEvent(new Event("visibilitychange"));
      };
      (window as unknown as Record<string, unknown>).__getAudioSessionType = () =>
        audioSession.type;
    };
    await dadCtx.addInitScript(installIosHarness);
    await homeCtx.addInitScript(installIosHarness);

    const dadPage = await dadCtx.newPage();
    const homePage = await homeCtx.newPage();
    const pageErrors: string[] = [];
    dadPage.on("pageerror", (e) => pageErrors.push(`dad:${e.message}`));
    homePage.on("pageerror", (e) => pageErrors.push(`home:${e.message}`));

    try {
      const [dadCode, homeCode] = await Promise.all([
        createInviteCode(baseUrl, "dad"),
        createInviteCode(baseUrl, "home"),
      ]);
      await pairInBrowser(dadPage, baseUrl, dadCode, "Dad iPhone 15 Pro");
      await pairInBrowser(homePage, baseUrl, homeCode, "Home Android");
      await expect(dadPage.locator("header")).toContainText("家里在线", { timeout: 8_000 });

      // Pocket 4 live + External Camera Call active
      mtx.setPocket4Online(true);
      await expect(dadPage.getByTestId("call-external-btn")).toBeVisible({ timeout: 6_000 });
      await dadPage.getByTestId("call-external-btn").click();
      await homePage.getByTestId("accept-call-btn").click();
      await expect(dadPage.getByTestId("active-call-screen")).toBeVisible({ timeout: 5_000 });
      await expect(homePage.getByTestId("active-call-screen")).toBeVisible({ timeout: 5_000 });

      // Wait for real WHIP/WHEP voice + Pocket 4 video
      await expect
        .poll(() => mtx.stats.whipPostPaths.includes("call/dad") && mtx.stats.whipPostPaths.includes("call/home"), {
          timeout: 10_000,
        })
        .toBe(true);
      await expect
        .poll(
          async () =>
            homePage.evaluate(() => {
              const v = document.querySelector<HTMLVideoElement>('[data-testid="call-pocket4-video"]');
              return Boolean(v && v.readyState >= 2 && v.videoWidth > 0);
            }),
          { timeout: 10_000 },
        )
        .toBe(true);

      // 1. Verify iOS AudioSession switched to "play-and-record" and peer <video> stays muted (no double audio)
      expect(
        await dadPage.evaluate(() =>
          (window as unknown as { __getAudioSessionType: () => string }).__getAudioSessionType(),
        ),
      ).toBe("play-and-record");
      expect(
        await dadPage.evaluate(() => {
          const v = document.querySelector<HTMLVideoElement>('[data-testid="call-peer-video"]');
          return Boolean(v && v.muted);
        }),
      ).toBe(true);

      const callDeletesBeforeLock = mtx.stats.deletedPaths.filter((p) => p.startsWith("call/")).length;

      // 2. Simulate iPhone Lock Screen (visibilitychange:hidden + pagehide(persisted=true)) on Dad AND Home
      await dadPage.evaluate(() => {
        (window as unknown as { __setMockVisibility: (v: DocumentVisibilityState) => void }).__setMockVisibility(
          "hidden",
        );
        const evt = new Event("pagehide");
        Object.defineProperty(evt, "persisted", { value: true });
        window.dispatchEvent(evt);
      });
      await homePage.evaluate(() => {
        (window as unknown as { __setMockVisibility: (v: DocumentVisibilityState) => void }).__setMockVisibility(
          "hidden",
        );
      });

      // Simulate Control Plane WS drop on Dad (single-peer WS disconnect while active)
      pfApp.callManager.handlePeerDisconnected("dad");
      await dadPage.waitForTimeout(1500);

      // CRITICAL INVARIANTS:
      // a) ZERO call/* DELETEs were triggered by pagehide or WS drop!
      expect(mtx.stats.deletedPaths.filter((p) => p.startsWith("call/")).length).toBe(
        callDeletesBeforeLock,
      );
      // b) Authoritative CallManager kept the call ACTIVE!
      expect(pfApp.callManager.currentCall?.status).toBe("active");
      // c) Home paused Pocket 4 HD video while backgrounded for power/thermal savings
      await expect
        .poll(() => mtx.stats.deletedPaths.includes("live/pocket4"), { timeout: 6_000 })
        .toBe(true);

      // d) Hidden iOS Audio Diagnostics honestly reports "Unavailable while backgrounded" while hidden
      await dadPage.getByRole("button", { name: "状态" }).click();
      await dadPage.getByTestId("diag-tab-ios-audio").click();
      const iosPanel = dadPage.getByTestId("ios-audio-diagnostics-panel");
      await expect(iosPanel).toContainText("BACKGROUND_ACTIVE", { timeout: 5_000 });
      await expect(iosPanel).toContainText("Unavailable while backgrounded", { timeout: 5_000 });

      // 3. Simulate iPhone Unlock (pageshow + visibilitychange:visible)
      pfApp.callManager.handlePeerReconnected("dad");
      await dadPage.evaluate(() => {
        (window as unknown as { __setMockVisibility: (v: DocumentVisibilityState) => void }).__setMockVisibility(
          "visible",
        );
        window.dispatchEvent(new Event("pageshow"));
      });
      await homePage.evaluate(() => {
        (window as unknown as { __setMockVisibility: (v: DocumentVisibilityState) => void }).__setMockVisibility(
          "visible",
        );
        window.dispatchEvent(new Event("pageshow"));
      });

      // Diagnostics updates to ACTIVE + live audioSession type=play-and-record + live RTP metrics
      await expect(iosPanel).toContainText("ACTIVE", { timeout: 6_000 });
      await expect(iosPanel).toContainText("play-and-record");
      await expect(iosPanel).toContainText("supported");
      await dadPage.getByTestId("diagnostics-drawer").getByRole("button", { name: "✕" }).click();

      // Home independently restores Pocket 4 HD video after unlock without dropping call
      await expect
        .poll(
          async () =>
            homePage.evaluate(() => {
              const v = document.querySelector<HTMLVideoElement>('[data-testid="call-pocket4-video"]');
              return Boolean(v && v.readyState >= 2 && v.videoWidth > 0);
            }),
          { timeout: 10_000 },
        )
        .toBe(true);

      // 4. Explicit User Hangup -> restores audioSession="auto" and DELETEs all call/* sessions
      await dadPage.getByTestId("call-hangup-btn").click();
      await expect(dadPage.getByTestId("active-call-screen")).toBeHidden({ timeout: 6_000 });
      expect(
        await dadPage.evaluate(() =>
          (window as unknown as { __getAudioSessionType: () => string }).__getAudioSessionType(),
        ),
      ).toBe("auto");
      await expect
        .poll(() => mtx.stats.deletedPaths.filter((p) => p.startsWith("call/")).length, {
          timeout: 6_000,
        })
        .toBeGreaterThanOrEqual(2);
      expect(pageErrors).toEqual([]);
    } finally {
      await dadCtx.close();
      await homeCtx.close();
      await pfApp.app.close();
      await mtx.close();
      await hostCtx.close();
    }
  });

  test("Offline call ending survives reconnect and reload; stale calls never restart the microphone", async ({ browser }) => {
    test.setTimeout(70_000);
    const hostCtx = await browser.newContext();
    const mtx = await startFullMockMediaMtx(await hostCtx.newPage());
    const { pfApp, baseUrl } = await startRealControlServer(mtx);
    const dadCtx = await browser.newContext();
    const homeCtx = await browser.newContext();

    try {
      await dadCtx.addInitScript(() => {
        const tracks: MediaStreamTrack[] = [];
        const acquire = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          const stream = await acquire(constraints);
          tracks.push(...stream.getAudioTracks());
          return stream;
        };
        const NativeWebSocket = window.WebSocket;
        let socket: WebSocket;
        window.WebSocket = class extends NativeWebSocket {
          constructor(...args: ConstructorParameters<typeof WebSocket>) {
            super(...args);
            socket = this;
          }
        };
        Object.assign(window, {
          __micStates: () => tracks.map((track) => track.readyState),
          __blockSignalingSend: () => Object.defineProperty(socket, "readyState", {
            configurable: true,
            value: NativeWebSocket.CONNECTING,
          }),
          __reconnectSignaling: () => {
            Reflect.deleteProperty(socket, "readyState");
            socket.close(1000);
          },
        });
      });
      const dad = await dadCtx.newPage();
      const home = await homeCtx.newPage();
      const [dadCode, homeCode] = await Promise.all([
        createInviteCode(baseUrl, "dad"),
        createInviteCode(baseUrl, "home"),
      ]);
      await pairInBrowser(dad, baseUrl, dadCode, "Dad");
      await pairInBrowser(home, baseUrl, homeCode, "Home");
      await expect(dad.locator("header")).toContainText("家里在线");
      await dad.getByTestId("call-voice-btn").click();
      await home.getByTestId("accept-call-btn").click();
      await expect(dad.getByTestId("active-call-screen")).toBeVisible();

      const micStates = () => dad.evaluate(() =>
        (window as unknown as { __micStates: () => string[] }).__micStates(),
      );
      await expect.poll(micStates).toContain("live");
      const beforeHangup = await micStates();
      await dad.evaluate(() =>
        (window as unknown as { __blockSignalingSend: () => void }).__blockSignalingSend(),
      );
      await dad.getByTestId("call-hangup-btn").click();
      await expect(dad.getByTestId("active-call-screen")).toBeHidden({ timeout: 3000 });
      expect(await micStates()).toEqual(beforeHangup.map(() => "ended"));
      expect(pfApp.callManager.currentCall?.status).toBe("active");

      await dad.evaluate(() =>
        (window as unknown as { __reconnectSignaling: () => void }).__reconnectSignaling(),
      );
      await expect.poll(() => pfApp.callManager.currentCall, { timeout: 8000 }).toBeNull();
      await expect(home.getByTestId("active-call-screen")).toBeHidden();
      expect(await micStates()).toEqual(beforeHangup.map(() => "ended"));

      // A fresh tab needs explicit consent even when the server legitimately still has an active call.
      await dad.getByTestId("call-voice-btn").click();
      await home.getByTestId("accept-call-btn").click();
      await expect.poll(micStates).toContain("live");
      await dad.getByTestId("call-mute-btn").click();
      await expect.poll(() => pfApp.callManager.currentCall?.media.dadAudioMuted).toBe(true);
      await dad.reload();
      await expect(dad.getByTestId("restore-call-overlay")).toBeVisible();
      expect(await micStates()).toEqual([]);
      await dad.getByTestId("resume-call-btn").click();
      await expect(dad.getByTestId("call-mute-btn")).toContainText("已静音");
      expect(await micStates()).toEqual([]);
      await dad.getByTestId("call-mute-btn").click();
      await expect.poll(micStates).toEqual(["live"]);

      // Close the old page before the queued end has made it to the server.
      await dad.evaluate(() =>
        (window as unknown as { __blockSignalingSend: () => void }).__blockSignalingSend(),
      );
      await dad.getByTestId("call-hangup-btn").click();
      expect(await micStates()).toEqual(["ended"]);
      expect(pfApp.callManager.currentCall?.status).toBe("active");
      await dad.reload();
      await expect.poll(() => pfApp.callManager.currentCall, { timeout: 8000 }).toBeNull();
      await expect(dad.getByTestId("restore-call-overlay")).toBeHidden();
      await expect(dad.getByTestId("active-call-screen")).toBeHidden();
      expect(await micStates()).toEqual([]);

      // An offline cancel is also terminal even if the peer answers before reconnect.
      await dad.getByTestId("call-voice-btn").click();
      await expect(home.getByTestId("call-ringing-overlay")).toBeVisible();
      await dad.evaluate(() =>
        (window as unknown as { __blockSignalingSend: () => void }).__blockSignalingSend(),
      );
      await dad.getByTestId("cancel-call-btn").click();
      await home.getByTestId("accept-call-btn").click();
      await expect.poll(() => pfApp.callManager.currentCall?.status).toBe("active");
      await expect(dad.getByTestId("active-call-screen")).toBeHidden();
      expect(await micStates()).toEqual([]);
      await dad.reload();
      await expect.poll(() => pfApp.callManager.currentCall, { timeout: 8000 }).toBeNull();
      expect(await micStates()).toEqual([]);
    } finally {
      await dadCtx.close();
      await homeCtx.close();
      await pfApp.app.close();
      await mtx.close();
      await hostCtx.close();
    }
  });

  test("Reports a failed receive leg and retries it without rebuilding the publisher", async ({ browser }) => {
    const host = await browser.newContext();
    const mtx = await startFullMockMediaMtx(await host.newPage());
    const { pfApp, baseUrl } = await startRealControlServer(mtx);
    const dadCtx = await browser.newContext();
    const homeCtx = await browser.newContext();
    try {
      const [dad, home] = await Promise.all([dadCtx.newPage(), homeCtx.newPage()]);
      const [dadCode, homeCode] = await Promise.all([createInviteCode(baseUrl, "dad"), createInviteCode(baseUrl, "home")]);
      await pairInBrowser(dad, baseUrl, dadCode, "Dad");
      await pairInBrowser(home, baseUrl, homeCode, "Home");
      let readerChecks = 0;
      await dad.route("**/api/rtc/whep/call/home", (route) => {
        if (route.request().method() === "OPTIONS") readerChecks += 1;
        // Test the app's terminal/retry UI independently of fixture browser ICE behavior.
        return route.fulfill({ status: 403, body: "Unable to open receive channel" });
      });
      await expect(dad.locator("header")).toContainText("家里在线");
      await dad.getByTestId("call-voice-btn").click();
      await home.getByTestId("accept-call-btn").click();
      await expect(dad.getByTestId("retry-voice-downlink")).toBeVisible();
      await expect(dad.getByTestId("call-mute-btn")).toBeEnabled();
      await expect(dad.getByText("语音通道未完全接通")).toBeVisible();
      await expect.poll(() => mtx.stats.whipPostPaths.filter((p) => p === "call/dad").length).toBe(1);
      const priorChecks = readerChecks;
      await dad.getByTestId("retry-voice-downlink").click({ timeout: 5_000 });
      await expect.poll(() => readerChecks, { timeout: 5_000 }).toBe(priorChecks + 1);
      await expect(dad.getByTestId("retry-voice-downlink")).toBeVisible();
      expect(mtx.stats.whipPostPaths.filter((p) => p === "call/dad")).toHaveLength(1);
      await dad.getByTestId("call-hangup-btn").click();
    } finally {
      await Promise.allSettled([dadCtx.close(), homeCtx.close()]);
      await pfApp.app.close();
      await mtx.close();
      await host.close();
    }
  });

  test("Replacing a paired Web tab closes its phone-camera capture during an active call", async ({ browser }) => {
    const host = await browser.newContext();
    const mtx = await startFullMockMediaMtx(await host.newPage(), true);
    const { pfApp, baseUrl } = await startRealControlServer(mtx, true);
    const dadCtx = await browser.newContext();
    const homeCtx = await browser.newContext();
    try {
      await dadCtx.addInitScript(() => {
        Object.defineProperty(document, "visibilityState", { get: () => "visible" });
        const tracks: MediaStreamTrack[] = [];
        const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          const stream = await get(constraints);
          tracks.push(...stream.getTracks());
          return stream;
        };
        Object.assign(window, { __tracks: () => tracks.map((track) => [track.kind, track.readyState]) });
      });
      const [dad, home] = await Promise.all([dadCtx.newPage(), homeCtx.newPage()]);
      const [dadCode, homeCode] = await Promise.all([createInviteCode(baseUrl, "dad"), createInviteCode(baseUrl, "home")]);
      await pairInBrowser(dad, baseUrl, dadCode, "Dad");
      await pairInBrowser(home, baseUrl, homeCode, "Home");
      await expect(dad.locator("header")).toContainText("家里在线");
      await dad.getByTestId("call-voice-btn").click();
      await home.getByTestId("accept-call-btn").click();
      await dad.getByTestId("phone-video-toggle").click();
      const tracks = (page: Page) => page.evaluate(() =>
        (window as unknown as { __tracks: () => [string, string][] }).__tracks());
      await expect.poll(() => tracks(dad)).toContainEqual(["video", "live"]);
      const newDadTab = await dadCtx.newPage();
      await newDadTab.goto(baseUrl);
      await expect(newDadTab.getByTestId("restore-call-overlay")).toBeVisible();
      await expect(dad.getByTestId("active-call-screen")).toBeHidden();
      await expect.poll(() => tracks(dad)).toEqual(expect.arrayContaining([["audio", "ended"], ["video", "ended"]]));
      expect(await tracks(newDadTab)).toEqual([]);
      await newDadTab.getByTestId("discard-call-btn").click();
      await expect.poll(() => pfApp.callManager.currentCall).toBeNull();
    } finally {
      await Promise.allSettled([dadCtx.close(), homeCtx.close()]);
      await pfApp.app.close();
      await mtx.close();
      await host.close();
    }
  });

  test("Re-pairing binds the previously approved browser push subscription to the new device", async ({ browser }) => {
    const host = await browser.newContext();
    const mtx = await startFullMockMediaMtx(await host.newPage());
    const { pfApp, baseUrl } = await startRealControlServer(mtx, false, true);
    const context = await browser.newContext();
    try {
      await context.addInitScript(() => {
        Object.defineProperty(Notification, "permission", { get: () => "granted" });
        Notification.requestPermission = async () => {
          throw new Error("re-binding an existing subscription does not need to prompt");
        };
        const persisted = {
          options: { applicationServerKey: Uint8Array.of(1).buffer },
          toJSON: () => ({
            endpoint: "https://push.example/pocketfamily-ci",
            keys: { p256dh: "test-ecdh", auth: "test-push-auth" },
          }),
        };
        navigator.serviceWorker.getRegistration = async () => ({
          pushManager: { getSubscription: async () => persisted },
        }) as unknown as ServiceWorkerRegistration;
      });
      const page = await context.newPage();
      const bindIds = () => pfApp.db.listPushSubscriptionsForRole("dad").map((sub) => sub.deviceId);
      await pairInBrowser(page, baseUrl, await createInviteCode(baseUrl, "dad"), "Original");
      await expect.poll(bindIds).toHaveLength(1);
      const before = bindIds()[0];
      await page.getByTestId("open-settings-btn").click();
      await expect(page.getByTestId("settings-modal").getByText("已开启", { exact: true })).toBeVisible();
      await page.getByTestId("logout-btn").click();
      await expect.poll(bindIds).toEqual([]);
      await pairInBrowser(page, baseUrl, await createInviteCode(baseUrl, "dad"), "Re-paired");
      await expect.poll(bindIds).toHaveLength(1);
      expect(bindIds()[0]).not.toBe(before);
      await page.getByTestId("open-settings-btn").click();
      await expect(page.getByTestId("settings-modal").getByText("已开启", { exact: true })).toBeVisible();
    } finally {
      await context.close();
      await pfApp.app.close();
      await mtx.close();
      await host.close();
    }
  });

  test("Track-stop mute survives foreground recovery and camera upgrade until explicit unmute", async ({ browser }) => {
    const hostCtx = await browser.newContext();
    const mtx = await startFullMockMediaMtx(await hostCtx.newPage());
    const { pfApp, baseUrl } = await startRealControlServer(mtx);
    const dadCtx = await browser.newContext();
    const homeCtx = await browser.newContext();

    try {
      await dadCtx.addInitScript(() => {
        const tracks: MediaStreamTrack[] = [];
        let micRequests = 0;
        let cameraRequests = 0;
        let visibility: DocumentVisibilityState = "visible";
        Object.defineProperty(document, "visibilityState", { get: () => visibility });
        const acquire = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          if (constraints?.audio) micRequests += 1;
          if (constraints?.video) cameraRequests += 1;
          const stream = await acquire(constraints);
          tracks.push(...stream.getAudioTracks());
          return stream;
        };
        Object.assign(window, {
          __capture: () => ({
            micRequests,
            cameraRequests,
            liveMics: tracks.filter((track) => track.readyState === "live" && track.enabled).length,
          }),
          __lockState: (next: DocumentVisibilityState) => {
            visibility = next;
            document.dispatchEvent(new Event("visibilitychange"));
          },
        });
      });
      const dad = await dadCtx.newPage();
      const home = await homeCtx.newPage();
      const [dadCode, homeCode] = await Promise.all([
        createInviteCode(baseUrl, "dad"),
        createInviteCode(baseUrl, "home"),
      ]);
      await pairInBrowser(dad, baseUrl, dadCode, "Dad");
      await pairInBrowser(home, baseUrl, homeCode, "Home");
      await expect(dad.locator("header")).toContainText("家里在线");
      await dad.getByTestId("call-voice-btn").click();
      await home.getByTestId("accept-call-btn").click();
      const capture = () => dad.evaluate(() => (window as unknown as {
        __capture: () => { micRequests: number; cameraRequests: number; liveMics: number };
      }).__capture());
      await expect.poll(capture).toEqual({ micRequests: 1, cameraRequests: 0, liveMics: 1 });

      await dad.getByRole("button", { name: "状态" }).click();
      await dad.getByTestId("diag-tab-ios-audio").click();
      await dad.locator("#pf-mute-strategy").selectOption("track-stop");
      await dad.getByTestId("diagnostics-drawer").getByRole("button", { name: "✕" }).click();
      await dad.getByTestId("call-mute-btn").click();
      await expect(dad.getByTestId("call-mute-btn")).toContainText("已静音");
      await expect.poll(capture).toEqual({ micRequests: 1, cameraRequests: 0, liveMics: 0 });

      const waitForDadOffer = () => dad.waitForRequest((request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === "/api/rtc/whip/call/dad" &&
        /^m=video /m.test(request.postData() ?? ""),
      );
      // Unlock and switch to video without using or publishing the microphone.
      await dad.evaluate(() => {
        const win = window as unknown as { __lockState: (state: DocumentVisibilityState) => void };
        win.__lockState("hidden");
        win.__lockState("visible");
      });
      const [upgradeOffer] = await Promise.all([
        waitForDadOffer(),
        dad.getByTestId("call-camera-btn").click(),
      ]);
      expect(upgradeOffer.postData()).not.toMatch(/^m=audio /m);
      await expect
        .poll(() => ({
          dadVideo: pfApp.callManager.currentCall?.media.dadVideoEnabled,
          homeVideo: pfApp.callManager.currentCall?.media.homeVideoEnabled,
        }))
        .toEqual({ dadVideo: true, homeVideo: false });
      await expect.poll(capture).toEqual({ micRequests: 1, cameraRequests: 1, liveMics: 0 });
      await dad.getByRole("button", { name: "状态" }).click();
      const [rebuildOffer] = await Promise.all([
        waitForDadOffer(),
        dad.getByRole("button", { name: "手动重连全部通道" }).click(),
      ]);
      expect(rebuildOffer.postData()).not.toMatch(/^m=audio /m);
      await dad.getByTestId("diagnostics-drawer").getByRole("button", { name: "✕" }).click();
      await expect.poll(capture).toEqual({ micRequests: 1, cameraRequests: 1, liveMics: 0 });

      const [unmuteOffer] = await Promise.all([
        waitForDadOffer(),
        dad.getByTestId("call-mute-btn").click(),
      ]);
      expect(unmuteOffer.postData()).toMatch(/^m=audio /m);
      await expect.poll(capture).toEqual({ micRequests: 2, cameraRequests: 1, liveMics: 1 });
      await expect(dad.getByTestId("call-mute-btn")).toContainText("麦克风");
    } finally {
      await dadCtx.close();
      await homeCtx.close();
      await pfApp.app.close();
      await mtx.close();
      await hostCtx.close();
    }
  });

});

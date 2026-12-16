// Disposal-only Linux Chromium receiver for the Android virtual Camera2 fixture.
import assert from "node:assert/strict";
import dgram from "node:dgram";
import { writeFile } from "node:fs/promises";
import http from "node:http";
import { chromium } from "@playwright/test";

const [stamp] = process.argv.slice(2);
const host = process.env.PF_BROWSER_ICE_HOST;
assert.ok(stamp && process.env.PF_CHROMIUM && host && /^\d+\.\d+\.\d+\.\d+$/.test(host));
const front = dgram.createSocket("udp4");
const back = dgram.createSocket("udp4");
let browserPort;
front.on("message", (packet, peer) => {
  if (peer.address !== host) return;
  if (browserPort !== undefined && peer.port !== browserPort) return;
  browserPort = peer.port;
  back.send(packet, 18189, "127.0.0.1", () => {});
});
back.on("message", (packet, remote) => {
  if (remote.address !== "127.0.0.1" || remote.port !== 18189 || browserPort === undefined) return;
  front.send(packet, browserPort, host, () => {});
});
// Use a fresh port for the host-only browser bridge, not the emulator candidate.
await new Promise((resolve, reject) => front.once("error", reject).bind(0, host, resolve));
const browserMediaPort = front.address().port;
const camera = "/camera/home/whep";
const origin = "http://127.0.0.1:18889";
const authorization = "Basic " +
  Buffer.from("camera-home-ci-read:disposable-home-camera-read").toString("base64");
let activeSession;
const relay = http.createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/") {
      return res.end("<!doctype html><title>Isolated camera receiver</title>");
    }
    if (req.method === "POST" && req.url === "/camera") {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 1_048_576) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const upstream = await fetch(origin + camera, {
        method: "POST",
        headers: { authorization, "content-type": "application/sdp" },
        body: Buffer.concat(chunks), redirect: "error", signal: AbortSignal.timeout(8000),
      });
      if (upstream.status !== 201) return res.writeHead(upstream.status).end();
      const location = new URL(upstream.headers.get("location"), origin);
      assert.equal(location.origin, origin);
      assert.match(location.pathname, /^\/camera\/home\/whep\/[^/]+$/);
      activeSession = location.href;
      const answer = await upstream.text();
      let mapped = 0;
      const localAnswer = answer.replace(/^a=candidate:[^\r\n]+/gm, (line) => {
        const parts = line.trimEnd().split(/\s+/);
        if (parts[2]?.toLowerCase() !== "udp" || parts[5] !== "18189") return line;
        parts[4] = host;
        parts[5] = String(browserMediaPort);
        mapped++;
        return parts.join(" ");
      });
      assert.ok(mapped > 0, "Expected a UDP candidate from isolated MediaMTX");
      return res.writeHead(201, { "content-type": "application/sdp" }).end(localAnswer);
    }
    if (req.method === "DELETE" && req.url === "/camera" && activeSession) {
      const state = await fetch(activeSession, {
        method: "DELETE", headers: { authorization }, redirect: "error", signal: AbortSignal.timeout(5000),
      });
      if (state.ok) activeSession = null;
      return res.writeHead(state.status).end();
    }
    res.writeHead(404).end();
  } catch {
    res.writeHead(502).end();
  }
});
await new Promise((resolve) => relay.listen(0, "127.0.0.1", resolve));
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.PF_CHROMIUM,
    args: ["--autoplay-policy=no-user-gesture-required", "--disable-dev-shm-usage"], timeout: 42000 });
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:" + relay.address().port, {timeout: 10000});
  await writeFile(stamp + ".launched", "ready", {mode: 0o600});
  const decoded = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const pc = new RTCPeerConnection();
    const video = document.createElement("video");
    video.muted = true;
    video.autoplay = true;
    document.body.append(video);
    let allocated = false;
    try {
      pc.addTransceiver("video", { direction: "recvonly" });
      pc.ontrack = ({track}) => { video.srcObject = new MediaStream([track]); };
      await pc.setLocalDescription(await pc.createOffer());
      const gatheringEnds = Date.now() + 6000;
      while (pc.iceGatheringState !== "complete" && Date.now() < gatheringEnds) await sleep(80);
      const publishEnds = Date.now() + 270000;
      let reply;
      do {
        reply = await fetch("/camera", {method: "POST", body: pc.localDescription.sdp});
        if (reply.status !== 404) break;
        await sleep(350);
      } while (Date.now() < publishEnds);
      if (reply.status !== 201) throw new Error("Isolated camera WHEP status " + reply.status);
      allocated = true;
      await pc.setRemoteDescription({type: "answer", sdp: await reply.text()});
      const playbackEnds = Date.now() + 20000;
      do {
        const frames = video.getVideoPlaybackQuality().totalVideoFrames;
        if (video.videoWidth > 0 && video.currentTime > 0 && frames >= 6) {
          return { frames, width: video.videoWidth, height: video.videoHeight };
        }
        await sleep(160);
      } while (Date.now() < playbackEnds);
      throw new Error("Chrome did not render six virtual Camera2 frames: ICE=" + pc.iceConnectionState);
    } finally {
      try {
        if (allocated && !(await fetch("/camera", {method: "DELETE"})).ok) {
          throw new Error("Chrome WHEP session did not close");
        }
      } finally { pc.close(); }
    }
  });
  assert.ok(decoded.frames >= 6);
  await writeFile(stamp, "decoded-and-closed", {mode: 0o600});
  console.log("Chromium decoded real Camera2 via MediaMTX and deleted its viewer:", JSON.stringify(decoded));
} finally {
  if (browser) await browser.close();
  if (activeSession) await fetch(activeSession, {
    method: "DELETE", headers: { authorization }, redirect: "error", signal: AbortSignal.timeout(3000),
  }).catch(() => {});
  relay.close();
  front.close();
  back.close();
}

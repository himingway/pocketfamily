// Only used on the disposable Android emulator CI runner, never by the app or NAS.
import { spawn } from "node:child_process";
import dgram from "node:dgram";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

const [certificate, key, ...watchArgs] = process.argv.slice(2);
const watchOnly = process.env.PF_TEST_PROFILE === "watch-only" && watchArgs.length > 0;
let publisher = null;
let lastViewer = null;
let viewerOrdinal = 0;
if (watchOnly) process.once("SIGTERM", () => {
  publisher?.kill();
  process.exit(0);
});

// No input from HTTP reaches the command or its arguments. Expose only counts,
// not MediaMTX session IDs, headers, addresses, or the content of the video.
async function watchState() {
  const fetchItems = async name => {
    const reply = await fetch("http://127.0.0.1:19997/v3/" + name + "/list", {
      signal: AbortSignal.timeout(2000),
    });
    if (!reply.ok) throw new Error("Fixture API unavailable");
    const { items } = await reply.json();
    if (!Array.isArray(items)) throw new Error("Invalid fixture API result");
    return items;
  };
  const [paths, sessions] = await Promise.all([fetchItems("paths"), fetchItems("webrtcsessions")]);
  const viewers = sessions.filter(s => s.path === "live/pocket4" && s.state === "read");
  if (viewers.length === 1) {
    const id = viewers[0].id;
    if (typeof id !== "string" || !id) throw new Error("Missing fixture viewer identity");
    if (id !== lastViewer) viewerOrdinal++;
    lastViewer = id;
  } else lastViewer = null;
  return {
    // Only an ephemeral ordinal leaves the disposable fixture process.
    viewerOrdinal: viewers.length === 1 ? viewerOrdinal : 0,
    live: paths.some(p => p.name === "live/pocket4" && p.ready && p.tracks?.[0] === "H264"),
    viewers: viewers.length,
    otherMedia: sessions.filter(s => s.path !== "live/pocket4" || s.state !== "read").length,
  };
}
const suppliedKey = process.env.PF_EMULATOR_NET_KEY;
if (!suppliedKey || !/^[a-f0-9]{48}$/.test(suppliedKey)) {
  throw new Error("An ephemeral emulator control token is required");
}
const expectedKey = Buffer.from(suppliedKey);
const frontHost = "127.0.0.1";
const upstreamHost = "127.0.0.2";
const mediaPort = 18189;
const front = dgram.createSocket("udp4");
const peers = new Map();
const empty = () => ({ toServer: 0, toDevice: 0, dropServer: 0, dropDevice: 0 });
const seen = { clean: empty(), moderate: empty(), blackout: empty() };

let mode = "clean";
let epoch = 0;
let blackoutDone = false;
let blackoutTimer = null;
let pending = 0;

function setMode(next) {
  mode = next;
  epoch++;
  if (blackoutTimer) clearTimeout(blackoutTimer);
  blackoutTimer = null;
}

function guardedSend(buffer, towardsServer, submit) {
  const key = towardsServer ? "toServer" : "toDevice";
  const dropKey = towardsServer ? "dropServer" : "dropDevice";
  const count = seen[mode];
  const ordinal = count[key] + count[dropKey] + 1;
  if (mode === "blackout" || (mode === "moderate" && ordinal % 20 === 0) || pending >= 2048) {
    count[dropKey]++;
    return;
  }
  count[key]++;
  if (mode === "clean") {
    submit(buffer);
    return;
  }
  const packetEpoch = epoch;
  // Deterministic jitter (70–110 ms per direction) and one drop per twenty per direction.
  const delay = 70 + (ordinal * 17) % 41;
  pending++;
  setTimeout(() => {
    pending--;
    if (packetEpoch === epoch) submit(buffer);
  }, delay);
}

front.on("message", (packet, addr) => {
  if (addr.address !== frontHost) return;
  let peer = peers.get(addr.port);
  if (!peer) {
    if (peers.size >= 32) return;
    const upstream = dgram.createSocket("udp4");
    peer = { upstream, seenAt: Date.now() };
    peers.set(addr.port, peer);
    upstream.on("message", (reply, remote) => {
      if (remote.address !== upstreamHost || remote.port !== mediaPort) return;
      peer.seenAt = Date.now();
      guardedSend(reply, false, bytes => front.send(bytes, addr.port, frontHost, () => {}));
    });
    upstream.on("error", () => {});
  }
  peer.seenAt = Date.now();
  guardedSend(packet, true, bytes => {
    if (peers.get(addr.port) === peer) peer.upstream.send(bytes, mediaPort, upstreamHost, () => {});
  });
});
if (process.env.PF_DIRECT_MEDIA !== "1") front.bind(mediaPort, frontHost);
setInterval(() => {
  const cutoff = Date.now() - 45000;
  for (const [port, peer] of peers) {
    if (peer.seenAt < cutoff) {
      peers.delete(port);
      peer.upstream.close();
    }
  }
}, 10000).unref();

const api = createServer({ cert: readFileSync(certificate), key: readFileSync(key),
  minVersion: "TLSv1.2", requestTimeout: 4000, headersTimeout: 4000 }, (req, res) => {
  const proposed = Buffer.from(typeof req.headers["x-pf-emulator-key"] === "string"
    ? req.headers["x-pf-emulator-key"] : "");
  if (proposed.length !== expectedKey.length || !timingSafeEqual(proposed, expectedKey)) {
    res.writeHead(401).end();
    return;
  }
  const route = req.url;
  if (watchOnly && route === "/pocket" && req.method === "GET") {
    watchState().then(state => {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        .end(JSON.stringify(state));
    }).catch(() => res.writeHead(502).end());
    return;
  }
  if (watchOnly && route === "/pocket/start" && req.method === "POST" && !publisher) {
    publisher = spawn("ffmpeg", watchArgs, { stdio: ["ignore", "ignore", "inherit"] });
    publisher.once("close", () => { publisher = null; });
    res.writeHead(204).end();
    return;
  }
  if (watchOnly && route === "/pocket/stop" && req.method === "POST" && publisher) {
    publisher.kill();
    res.writeHead(204).end();
    return;
  }
  if (route === "/browser-camera-ready" && req.method === "GET") {
    let ready = false;
    try { ready = readFileSync(process.env.PF_BROWSER_CAMERA_STAMP, "utf8") === "decoded-and-closed"; }
    catch { /* The concurrent Chrome reader has not passed yet. */ }
    res.writeHead(ready ? 204 : 404, { "Cache-Control": "no-store" }).end();
    return;
  }
  if ((route === "/handoff-uplink" || route === "/camera-uplink") && req.method === "GET") {
    // The handoff artifact measures app upload from the stationary Linux process.
    // Never return addresses, paths other than the fixed fixture path, or credentials.
    const pathName = route === "/camera-uplink" ? "camera/home" : "call/home";
    fetch("http://127.0.0.1:19997/v3/paths/get/" + pathName, { signal: AbortSignal.timeout(2000) })
      .then(async reply => {
        if (reply.status === 404) return 0;
        if (!reply.ok) throw new Error("Fixture API unavailable");
        const path = await reply.json();
        return path.ready && Number.isSafeInteger(path.inboundBytes) ? path.inboundBytes : 0;
      }).then(bytesReceived => {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          .end(JSON.stringify({ bytesReceived }));
      }).catch(() => res.writeHead(502).end());
    return;
  }
  if (req.method === "POST" && route === "/moderate" && mode === "clean") {
    setMode("moderate");
  } else if (req.method === "POST" && route === "/blackout" && mode === "moderate" && !blackoutDone) {
    setMode("blackout");
    blackoutDone = true;
    blackoutTimer = setTimeout(() => setMode("moderate"), 1400);
  } else if (!(req.method === "GET" && route === "/stats")) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
    .end(JSON.stringify({ mode, blackoutDone, seen }));
});
api.listen(18444, frontHost);

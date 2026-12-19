import fs from "node:fs";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { MemberRole, PairResponse, PushSubscriptionPayload } from "@pocketfamily/shared";
import { CallManager } from "./call-manager.js";
import type { ServerConfig } from "./config.js";
import {
  signAccessToken,
  timingSafeEqualString,
  verifyAccessToken,
  type AccessTokenPayload,
} from "./crypto.js";
import { PocketFamilyDb } from "./db.js";
import { MediaMtxApiClient } from "./mediamtx-client.js";
import { PushService, type PushSenderFn } from "./push-service.js";
import { RtcSignalingProxy, type RtcProtocol } from "./rtc-proxy.js";
import { WsHub } from "./ws-hub.js";

export interface BuildAppOptions {
  config: ServerConfig;
  fetchImpl?: typeof fetch;
  pushSenderFn?: PushSenderFn;
  logger?: boolean;
}

export interface PocketFamilyApp {
  app: FastifyInstance;
  db: PocketFamilyDb;
  callManager: CallManager;
  rtcProxy: RtcSignalingProxy;
  mediamtxApi: MediaMtxApiClient;
  pushService: PushService;
  wsHub: WsHub;
}

function extractHttpBearerToken(req: FastifyRequest): string | null {
  // HTTP endpoints strictly accept Authorization header only (NEVER URL query token,
  // preventing JWT leakage into reverse-proxy / NPM access logs).
  const auth = req.headers.authorization;
  if (auth && auth.startsWith("Bearer ")) {
    const token = auth.slice("Bearer ".length).trim();
    return token.length > 0 ? token : null;
  }
  return null;
}

function extractWsToken(req: FastifyRequest): string | null {
  const fromHeader = extractHttpBearerToken(req);
  if (fromHeader) {
    return fromHeader;
  }
  // Browser WebSocket API cannot set custom Authorization headers during upgrade
  const query = req.query as Record<string, unknown> | undefined;
  if (query && typeof query.token === "string" && query.token.trim()) {
    return query.token.trim();
  }
  return null;
}

/**
 * SSRF guard for Web Push subscription endpoints.
 * Only permits HTTPS URLs on port 443 targeting public multi-label hostnames (rejects
 * localhost, RFC1918/link-local/loopback IPs, IPv6 literals, and single-label Docker names).
 */
export function isSafeWebPushEndpoint(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }
  if (parsed.port && parsed.port !== "443") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes(".")) {
    return false;
  }
  // Reject IPv6 literals and IPv4 dotted-quad literals (prevents 127.0.0.1, 10.x, 192.168.x, 169.254.x)
  if (host.startsWith("[") || host.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return false;
  }
  const blockedSuffixes = [".local", ".localhost", ".internal", ".lan", ".home", ".arpa"];
  if (host === "localhost" || blockedSuffixes.some((s) => host.endsWith(s))) {
    return false;
  }
  return true;
}

function sanitizeLogUrl(rawUrl: string | undefined): string {
  if (!rawUrl) return "";
  return rawUrl
    .replace(/([?&]token=)[^&]+/gi, "$1[REDACTED]")
    .replace(/(\/api\/rtc\/sessions\/)[^/?]+/gi, "$1[REDACTED]");
}

const TRUSTED_PRIVATE_PROXIES = [
  "127.0.0.1",
  "::1",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
];

export async function buildServerApp(options: BuildAppOptions): Promise<PocketFamilyApp> {
  const { config } = options;
  const app = Fastify({
    trustProxy: TRUSTED_PRIVATE_PROXIES,
    logger: options.logger
      ? {
          redact: ["req.headers.authorization", "req.headers.x-admin-secret"],
          serializers: {
            req(req) {
              return {
                method: req.method,
                url: sanitizeLogUrl(req.url),
                ip: req.ip,
              };
            },
          },
        }
      : false,
  });

  // Lightweight in-memory sliding-window rate limiter for public auth/admin endpoints
  const rateBuckets = new Map<string, number[]>();
  const MAX_RATE_BUCKETS = 4096;
  let lastRateSweepAt = 0;
  const checkRateLimit = (
    req: FastifyRequest,
    reply: FastifyReply,
    bucket: string,
    maxPerMin = 30,
  ): boolean => {
    const now = Date.now();
    const key = `${bucket}:${req.ip || "unknown"}`;
    const list = (rateBuckets.get(key) ?? []).filter((ts) => now - ts < 60_000);
    if (list.length >= maxPerMin) {
      void reply.code(429).send({ error: "Too many requests; please wait a minute" });
      return false;
    }
    list.push(now);
    rateBuckets.delete(key);
    rateBuckets.set(key, list);
    if (rateBuckets.size > 512 && now - lastRateSweepAt >= 15_000) {
      lastRateSweepAt = now;
      for (const [k, v] of rateBuckets) {
        if (v.every((ts) => now - ts >= 60_000)) {
          rateBuckets.delete(k);
        }
      }
    }
    while (rateBuckets.size > MAX_RATE_BUCKETS) {
      const oldestKey = rateBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      rateBuckets.delete(oldestKey);
    }
    return true;
  };

  // Register WHIP/WHEP raw text media types so Fastify does not reject with 415
  app.addContentTypeParser(
    ["application/sdp", "application/trickle-ice-sdpfrag"],
    { parseAs: "string" },
    (_req, body, done) => {
      done(null, typeof body === "string" ? body : body.toString("utf8"));
    },
  );

  await app.register(fastifyWebsocket, {
    options: { maxPayload: 16 * 1024 },
  });

  const db = new PocketFamilyDb(config.dbPath);

  const pushService = new PushService({
    db,
    vapidPublicKey: config.vapidPublicKey,
    vapidPrivateKey: config.vapidPrivateKey,
    vapidSubject: config.vapidSubject,
    senderFn: options.pushSenderFn,
  });

  let wsHub!: WsHub;
  let rtcProxy!: RtcSignalingProxy;
  let lastPocket4PushAt = 0;

  const mediamtxApi = new MediaMtxApiClient({
    apiUrl: config.mediamtxApiUrl,
    auth: config.mediamtxApiAuth,
    pollIntervalMs: config.pocket4PollIntervalMs,
    fetchImpl: options.fetchImpl,
    onPocket4StatusChanged: (status) => {
      wsHub?.broadcastPresence();
      if (status.online) {
        const now = Date.now();
        // 60s cooldown prevents push spam if Pocket 4 briefly reconnects
        if (now - lastPocket4PushAt > 60_000) {
          lastPocket4PushAt = now;
          void pushService.notifyRole("home", {
            type: "pocket4_live",
            title: "Pocket 4 已开播",
            body: "父亲正在分享高清第一视角画面，点击立即观看",
            url: "/?action=live",
            ts: now,
          });
        }
      }
    },
  });

  const callManager = new CallManager(
    {
      ringTimeoutMs: config.callRingTimeoutMs,
      peerDisconnectGraceMs: config.peerDisconnectGraceMs,
      activeCallSinglePeerDisconnectGraceMs: config.activeCallSinglePeerDisconnectGraceMs,
      bothPeersDisconnectGraceMs: config.bothPeersDisconnectGraceMs,
    },
    {
      onCallStateChanged: () => {
        wsHub?.broadcastCallState();
      },
      onCallEnded: (ended, historyEntry) => {
        db.recordCallEvent(historyEntry);
        wsHub?.broadcastCallEnded(ended);
        // Scoped server-side teardown of ended call's MediaMTX sessions (preserves live/pocket4 & any future call!)
        void rtcProxy?.cleanupAllCallSessions(ended.id);
      },
      isMediaPlaneAlive: () => mediamtxApi.hasActiveCallMedia(),
      onIncomingCall: (call) => {
        const type =
          call.mode === "external"
            ? "incoming_external_call"
            : call.mode === "video"
              ? "incoming_video_call"
              : "incoming_voice_call";
        const modeLabel =
          call.mode === "external"
            ? "高清互动通话"
            : call.mode === "video"
              ? "视频通话"
              : "语音通话";
        const callerLabel = call.callerRole === "dad" ? "父亲" : "家人";
        void pushService.notifyRole(call.calleeRole, {
          type,
          title: `${callerLabel}发来${modeLabel}`,
          body: "点击打开 PocketFamily 接听",
          url: `/?action=call&callId=${encodeURIComponent(call.id)}`,
          callId: call.id,
          ts: Date.now(),
        });
      },
      onMissedCall: (ended) => {
        const callerLabel = ended.callerRole === "dad" ? "父亲" : "家人";
        void pushService.notifyRole(ended.calleeRole, {
          type: "missed_call",
          title: "未接家庭来电",
          body: `${callerLabel}刚才呼叫了你，点击查看`,
          url: "/?action=history",
          callId: ended.id,
          ts: Date.now(),
        });
      },
    },
  );

  rtcProxy = new RtcSignalingProxy({
    mediamtxWebrtcUrl: config.mediamtxWebrtcUrl,
    credentials: config.mediamtxCredentials,
    getAuthorizedCallContext: (role) => callManager.getAuthorizedCallContext(role),
    isDeviceActive: (deviceId) => db.getDeviceById(deviceId)?.revokedAt === null,
    mediamtxApi,
    fetchImpl: options.fetchImpl,
  });

  wsHub = new WsHub({
    db,
    callManager,
    rtcProxy,
    mediamtxApi,
  });

  // Auth helpers
  const requireAdmin = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const provided = String(req.headers["x-admin-secret"] ?? "");
    if (!provided || !timingSafeEqualString(provided, config.adminSecret)) {
      void reply.code(401).send({ error: "Invalid admin secret" });
      return false;
    }
    return true;
  };

  const requireAuth = (
    req: FastifyRequest,
    reply: FastifyReply,
  ): AccessTokenPayload | null => {
    const token = extractHttpBearerToken(req);
    if (!token) {
      void reply.code(401).send({ error: "Missing authentication token" });
      return null;
    }
    const payload = verifyAccessToken(token, config.jwtSecret);
    if (!payload) {
      void reply.code(401).send({ error: "Invalid or expired access token" });
      return null;
    }
    const activeDevice = db.getActiveDevice(payload.sub);
    if (!activeDevice) {
      void reply.code(401).send({ error: "Device has been revoked" });
      return null;
    }
    return payload;
  };

  // --- Health (both /healthz and /api/health supported for Docker HEALTHCHECK & NPM) ---
  const healthHandler = async () => ({
    status: "ok",
    uptimeSec: Math.floor(process.uptime()),
  });
  app.get("/healthz", healthHandler);
  app.get("/api/health", healthHandler);

  // --- Admin: Create one-time device pairing invite ---
  app.post("/api/admin/invites", async (req, reply) => {
    if (!checkRateLimit(req, reply, "admin_invites", 30)) return;
    if (!requireAdmin(req, reply)) return;
    const body = (req.body ?? {}) as {
      role?: unknown;
      ttlSec?: unknown;
      expiresInHours?: unknown;
    };
    if (body.role !== "dad" && body.role !== "home") {
      return reply.code(400).send({ error: "role must be 'dad' or 'home'" });
    }
    const rawTtl =
      typeof body.ttlSec === "number"
        ? body.ttlSec
        : typeof body.expiresInHours === "number"
          ? body.expiresInHours * 3600
          : 600;
    const ttlSec =
      Number.isFinite(rawTtl) && rawTtl >= 60 && rawTtl <= 604_800
        ? Math.floor(rawTtl)
        : 600;
    const invite = db.createInviteCode(body.role as MemberRole, ttlSec);
    return reply.code(201).send(invite);
  });

  // --- Auth: Device pairing, refresh rotation, logout ---
  app.post("/api/auth/pair", async (req, reply) => {
    if (!checkRateLimit(req, reply, "auth_pair", 30)) return;
    const body = (req.body ?? {}) as { code?: unknown; displayName?: unknown };
    if (typeof body.code !== "string" || body.code.trim().length < 4) {
      return reply.code(400).send({ error: "Valid invite code is required" });
    }
    const displayName =
      typeof body.displayName === "string" ? body.displayName : "Family Device";
    const bound = db.consumeInviteAndBindDevice(
      body.code,
      displayName,
      config.refreshTokenTtlSec,
    );
    if (!bound) {
      return reply.code(401).send({ error: "Invite code is invalid, used, or expired" });
    }
    const accessToken = signAccessToken(
      bound.device.id,
      bound.device.role,
      config.jwtSecret,
      config.accessTokenTtlSec,
    );
    const response: PairResponse = {
      device: bound.device,
      accessToken,
      refreshToken: bound.refreshToken,
      accessExpiresInSec: config.accessTokenTtlSec,
    };
    return reply.code(201).send(response);
  });

  app.post("/api/auth/refresh", async (req, reply) => {
    if (!checkRateLimit(req, reply, "auth_refresh", 60)) return;
    const body = (req.body ?? {}) as { refreshToken?: unknown };
    if (typeof body.refreshToken !== "string" || body.refreshToken.length < 16) {
      return reply.code(400).send({ error: "refreshToken is required" });
    }
    const rotated = db.rotateRefreshToken(body.refreshToken, config.refreshTokenTtlSec);
    if (!rotated) {
      return reply.code(401).send({ error: "Refresh token invalid, expired, or revoked" });
    }
    const accessToken = signAccessToken(
      rotated.device.id,
      rotated.device.role,
      config.jwtSecret,
      config.accessTokenTtlSec,
    );
    const response: PairResponse = {
      device: rotated.device,
      accessToken,
      refreshToken: rotated.refreshToken,
      accessExpiresInSec: config.accessTokenTtlSec,
    };
    return reply.code(200).send(response);
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    db.revokeDevice(auth.sub);
    wsHub.disconnectDevice(auth.sub, "device logged out", auth.role);
    await rtcProxy.cleanupDeviceSessions(auth.sub);
    return reply.code(200).send({ status: "logged_out" });
  });

  // --- Device management ---
  app.get("/api/devices", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    return reply.code(200).send({
      currentDeviceId: auth.sub,
      devices: db.listDevices(),
    });
  });

  app.delete("/api/devices/:id", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const targetDevice = db.getDeviceById(id);
    const revoked = db.revokeDevice(id);
    if (!revoked) {
      return reply.code(404).send({ error: "Device not found or already revoked" });
    }
    wsHub.disconnectDevice(id, "device revoked", targetDevice?.role);
    await rtcProxy.cleanupDeviceSessions(id);
    return reply.code(200).send({ status: "revoked", deviceId: id });
  });

  // --- Presence & Call History ---
  app.get("/api/presence", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    return reply.code(200).send(wsHub.getPresenceSnapshot(auth.sub));
  });

  app.get("/api/calls/history", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    return reply.code(200).send({ items: db.listRecentCalls(20) });
  });

  // --- Web Push (M5) ---
  app.get("/api/push/vapid-key", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    return reply.code(200).send({
      enabled: pushService.isEnabled,
      publicKey: pushService.vapidPublicKey,
    });
  });

  app.post("/api/push/subscribe", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const body = (req.body ?? {}) as Partial<PushSubscriptionPayload>;
    if (
      typeof body.endpoint !== "string" ||
      !isSafeWebPushEndpoint(body.endpoint) ||
      typeof body.keys?.p256dh !== "string" ||
      typeof body.keys?.auth !== "string"
    ) {
      return reply.code(400).send({ error: "Valid public HTTPS PushSubscription payload required" });
    }
    db.upsertPushSubscription(auth.sub, {
      endpoint: body.endpoint,
      keys: { p256dh: body.keys.p256dh, auth: body.keys.auth },
    });
    return reply.code(201).send({ status: "subscribed" });
  });

  // --- Authenticated WHIP / WHEP Signaling Proxy ---
  const sendProxyReply = (reply: FastifyReply, result: { status: number; headers: Record<string, string>; body: string }) => {
    for (const [k, v] of Object.entries(result.headers)) {
      reply.header(k, v);
    }
    reply.header("Cache-Control", "no-store");
    return reply.code(result.status).send(result.body);
  };

  for (const protocol of ["whip", "whep"] as RtcProtocol[]) {
    app.options(`/api/rtc/${protocol}/*`, async (req, reply) => {
      const auth = requireAuth(req, reply);
      if (!auth) return;
      const wildcard = (req.params as { "*": string })["*"];
      const callId = req.headers["x-pf-camera-call-id"];
      const result = await rtcProxy.handleOptions(auth.role, protocol, wildcard,
        typeof callId === "string" ? callId : undefined);
      return sendProxyReply(reply, result);
    });

    app.post(`/api/rtc/${protocol}/*`, async (req, reply) => {
      const auth = requireAuth(req, reply);
      if (!auth) return;
      const wildcard = (req.params as { "*": string })["*"];
      const sdpOffer = typeof req.body === "string" ? req.body : "";
      const callId = req.headers["x-pf-camera-call-id"];
      const result = await rtcProxy.handlePost(
        auth.sub,
        auth.role,
        protocol,
        wildcard,
        sdpOffer,
        typeof callId === "string" ? callId : undefined,
      );
      return sendProxyReply(reply, result);
    });
  }

  app.patch("/api/rtc/sessions/:opaqueId", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const { opaqueId } = req.params as { opaqueId: string };
    const frag = typeof req.body === "string" ? req.body : "";
    const ifMatch = String(req.headers["if-match"] ?? "*");
    const result = await rtcProxy.handlePatch(auth.sub, opaqueId, frag, ifMatch);
    return sendProxyReply(reply, result);
  });

  app.delete("/api/rtc/sessions/:opaqueId", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const { opaqueId } = req.params as { opaqueId: string };
    const result = await rtcProxy.handleDelete(auth.sub, opaqueId);
    return sendProxyReply(reply, result);
  });

  // --- WebSocket Signaling ---
  app.get("/ws", { websocket: true }, (socket, req) => {
    const token = extractWsToken(req);
    if (!token) {
      socket.close(4001, "missing token");
      return;
    }
    const payload = verifyAccessToken(token, config.jwtSecret);
    if (!payload || !db.getActiveDevice(payload.sub)) {
      socket.close(4001, "invalid or revoked token");
      return;
    }
    const query = req.query as Record<string, unknown> | undefined;
    wsHub.registerConnection(socket, payload.sub, payload.role, query?.callModes === "voice");
  });

  // --- Optional built PWA static serving (same-origin deployment!) ---
  if (config.staticWebDir && fs.existsSync(config.staticWebDir)) {
    const rootDir = path.resolve(config.staticWebDir);
    await app.register(fastifyStatic, {
      root: rootDir,
      wildcard: false,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith("sw.js") || filePath.endsWith("index.html")) {
          res.header("Cache-Control", "no-store, no-cache, must-revalidate");
        }
      },
    });
    app.get("/*", async (req, reply) => {
      if (req.url.startsWith("/api/") || req.url.startsWith("/ws")) {
        return reply.code(404).send({ error: "Not found" });
      }
      return reply.sendFile("index.html");
    });
  }

  app.addHook("onClose", async () => {
    mediamtxApi.stopPolling();
    wsHub.closeAll();
    callManager.dispose();
    await rtcProxy.cleanupAllSessions();
    db.close();
  });

  return {
    app,
    db,
    callManager,
    rtcProxy,
    mediamtxApi,
    pushService,
    wsHub,
  };
}

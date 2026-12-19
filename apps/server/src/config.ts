import path from "node:path";

export interface MediaMtxCredentialSet {
  dadPublish?: { user: string; pass: string };
  dadRead?: { user: string; pass: string };
  homePublish?: { user: string; pass: string };
  homeRead?: { user: string; pass: string };
  pocket4Read?: { user: string; pass: string };
  dadCamera?: CameraRtcCredentials;
  homeCamera?: CameraRtcCredentials;
}

interface CameraRtcCredentials {
  publish: { user: string; pass: string };
  read: { user: string; pass: string };
}

function readCameraCreds(env: NodeJS.ProcessEnv, role: "DAD" | "HOME"): CameraRtcCredentials | undefined {
  const prefix = `MTX_CAMERA_${role}_`;
  const publish = readOptionalCred(env[prefix + "PUBLISH_USER"], env[prefix + "PUBLISH_PASS"]);
  const read = readOptionalCred(env[prefix + "READ_USER"], env[prefix + "READ_PASS"]);
  if (!publish?.pass || !read?.pass || publish.user === read.user) return undefined;
  return { publish, read };
}

export interface ServerConfig {
  port: number;
  host: string;
  dbPath: string;
  jwtSecret: string;
  adminSecret: string;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  mediamtxWebrtcUrl: string;
  mediamtxApiUrl: string | null;
  mediamtxApiAuth?: { user: string; pass: string };
  mediamtxCredentials: MediaMtxCredentialSet;
  callRingTimeoutMs: number;
  peerDisconnectGraceMs: number;
  activeCallSinglePeerDisconnectGraceMs?: number;
  bothPeersDisconnectGraceMs?: number;
  pocket4PollIntervalMs: number;
  vapidPublicKey: string | null;
  vapidPrivateKey: string | null;
  vapidSubject: string;
  staticWebDir: string | null;
}

function readOptionalCred(
  userEnv: string | undefined,
  passEnv: string | undefined,
): { user: string; pass: string } | undefined {
  if (userEnv && userEnv.trim()) {
    return { user: userEnv.trim(), pass: passEnv ?? "" };
  }
  return undefined;
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const jwtSecret = env.JWT_SECRET?.trim() ?? "";
  if (jwtSecret.length < 16) {
    throw new Error("JWT_SECRET environment variable must be set (min 16 chars)");
  }

  const adminSecret = env.ADMIN_SECRET?.trim() ?? "";
  if (adminSecret.length < 12) {
    throw new Error("ADMIN_SECRET environment variable must be set (min 12 chars)");
  }

  const positiveInt = (raw: string | undefined, fallback: number): number => {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
  };

  const dataDir = env.DATA_DIR?.trim() || path.resolve(process.cwd(), "data");
  const dbPath = env.DB_PATH?.trim() || path.join(dataDir, "pocketfamily.db");

  return {
    port: positiveInt(env.PORT, 3000),
    host: env.HOST?.trim() || "0.0.0.0",
    dbPath,
    jwtSecret,
    adminSecret,
    accessTokenTtlSec: positiveInt(env.ACCESS_TOKEN_TTL_SEC, 900), // 15 min
    refreshTokenTtlSec: positiveInt(env.REFRESH_TOKEN_TTL_SEC, 60 * 60 * 24 * 30), // 30 days
    mediamtxWebrtcUrl: (env.MEDIAMTX_WEBRTC_URL?.trim() || "http://mediamtx:8889").replace(
      /\/+$/,
      "",
    ),
    mediamtxApiUrl: env.MEDIAMTX_API_URL?.trim()
      ? env.MEDIAMTX_API_URL.trim().replace(/\/+$/, "")
      : null,
    mediamtxApiAuth: readOptionalCred(env.MEDIAMTX_API_USER, env.MEDIAMTX_API_PASS),
    mediamtxCredentials: {
      dadCamera: readCameraCreds(env, "DAD"),
      homeCamera: readCameraCreds(env, "HOME"),
      dadPublish: readOptionalCred(
        env.MTX_DAD_PUBLISH_USER ?? env.MEDIAMTX_DAD_PUB_USER,
        env.MTX_DAD_PUBLISH_PASS ?? env.MEDIAMTX_DAD_PUB_PASS,
      ),
      dadRead: readOptionalCred(
        env.MTX_DAD_READ_USER ?? env.MEDIAMTX_DAD_READ_USER,
        env.MTX_DAD_READ_PASS ?? env.MEDIAMTX_DAD_READ_PASS,
      ),
      homePublish: readOptionalCred(
        env.MTX_HOME_PUBLISH_USER ?? env.MEDIAMTX_HOME_PUB_USER,
        env.MTX_HOME_PUBLISH_PASS ?? env.MEDIAMTX_HOME_PUB_PASS,
      ),
      homeRead: readOptionalCred(
        env.MTX_HOME_READ_USER ?? env.MEDIAMTX_HOME_READ_USER,
        env.MTX_HOME_READ_PASS ?? env.MEDIAMTX_HOME_READ_PASS,
      ),
      pocket4Read: readOptionalCred(
        env.MTX_POCKET4_READ_USER ?? env.MEDIAMTX_POCKET4_READ_USER,
        env.MTX_POCKET4_READ_PASS ?? env.MEDIAMTX_POCKET4_READ_PASS,
      ),
    },
    callRingTimeoutMs: positiveInt(env.CALL_RING_TIMEOUT_MS, 45_000),
    peerDisconnectGraceMs: positiveInt(env.PEER_DISCONNECT_GRACE_MS, 15_000),
    activeCallSinglePeerDisconnectGraceMs: positiveInt(
      env.ACTIVE_CALL_SINGLE_PEER_GRACE_MS,
      2 * 60 * 60 * 1000,
    ),
    bothPeersDisconnectGraceMs: positiveInt(env.BOTH_PEERS_DISCONNECT_GRACE_MS, 120_000),
    pocket4PollIntervalMs: positiveInt(env.POCKET4_POLL_INTERVAL_MS, 3_000),
    vapidPublicKey: env.VAPID_PUBLIC_KEY?.trim() || null,
    vapidPrivateKey: env.VAPID_PRIVATE_KEY?.trim() || null,
    vapidSubject: env.VAPID_SUBJECT?.trim() || "mailto:admin@pocketfamily.local",
    staticWebDir: env.STATIC_WEB_DIR?.trim() || null,
  };
}

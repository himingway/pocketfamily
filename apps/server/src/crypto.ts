import crypto from "node:crypto";
import type { MemberRole } from "@pocketfamily/shared";

export interface AccessTokenPayload {
  sub: string; // deviceId
  role: MemberRole;
  iat: number;
  exp: number;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, "base64url").toString("utf8");
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function randomToken(byteLength = 32): string {
  return crypto.randomBytes(byteLength).toString("base64url");
}

export function randomInviteCode(): string {
  // Human-typeable 8-char uppercase alphanumeric code excluding ambiguous 0/O/1/I
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = crypto.randomBytes(8);
  let code = "";
  for (let i = 0; i < 8; i++) {
    code += alphabet[bytes[i] % alphabet.length];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function signAccessToken(
  deviceId: string,
  role: MemberRole,
  secret: string,
  ttlSec: number,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload: AccessTokenPayload = {
    sub: deviceId,
    role,
    iat: nowSec,
    exp: nowSec + ttlSec,
  };
  const body = base64UrlEncode(JSON.stringify(payload));
  const data = `${header}.${body}`;
  const sig = crypto.createHmac("sha256", secret).update(data).digest("base64url");
  return `${data}.${sig}`;
}

export function verifyAccessToken(
  token: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): AccessTokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }

  const [headerB64, payloadB64, sigB64] = parts;
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest("base64url");

  if (!timingSafeEqualString(sigB64, expectedSig)) {
    return null;
  }

  try {
    const header = JSON.parse(base64UrlDecode(headerB64)) as { alg?: string };
    if (header.alg !== "HS256") {
      return null;
    }
    const payload = JSON.parse(base64UrlDecode(payloadB64)) as Partial<AccessTokenPayload>;
    if (
      typeof payload.sub !== "string" ||
      (payload.role !== "dad" && payload.role !== "home") ||
      typeof payload.exp !== "number" ||
      typeof payload.iat !== "number"
    ) {
      return null;
    }
    if (payload.exp <= nowSec) {
      return null;
    }
    return payload as AccessTokenPayload;
  } catch {
    return null;
  }
}

export function encodeBasicAuth(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

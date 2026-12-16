import { describe, expect, it } from "vitest";
import { signAccessToken, timingSafeEqualString, verifyAccessToken } from "../crypto.js";
import { PocketFamilyDb } from "../db.js";

describe("crypto & PocketFamilyDb (node:sqlite)", () => {
  it("signs and verifies HS256 JWTs and rejects tampered, expired, or wrong-secret tokens", () => {
    const secret = "super-secret-jwt-key-123456";
    const now = 1_700_000_000;
    const token = signAccessToken("dev-1", "dad", secret, 900, now);

    expect(verifyAccessToken(token, secret, now + 100)).toMatchObject({
      sub: "dev-1",
      role: "dad",
    });
    // Expired
    expect(verifyAccessToken(token, secret, now + 901)).toBeNull();
    // Wrong secret
    expect(verifyAccessToken(token, "wrong-secret-key-123456", now + 10)).toBeNull();
    // Tampered payload
    const parts = token.split(".");
    const fakePayload = Buffer.from(
      JSON.stringify({ sub: "dev-1", role: "home", iat: now, exp: now + 900 }),
    ).toString("base64url");
    expect(verifyAccessToken(`${parts[0]}.${fakePayload}.${parts[2]}`, secret, now + 10)).toBeNull();
    // Timing-safe compare
    expect(timingSafeEqualString("abc", "abc")).toBe(true);
    expect(timingSafeEqualString("abc", "abcd")).toBe(false);
  });

  it("enforces single-use invite codes, refresh rotation, and device revocation", () => {
    const db = new PocketFamilyDb(":memory:");
    const now = 1_700_000_000_000;

    // 1. Expired invite cannot be consumed
    const expiredInvite = db.createInviteCode("dad", 60, now);
    expect(db.consumeInviteAndBindDevice(expiredInvite.code, "iPhone 15", 3600, now + 61_000)).toBeNull();

    // 2. Valid invite binds once, second use rejected
    const invite = db.createInviteCode("dad", 600, now);
    const bound = db.consumeInviteAndBindDevice(invite.code.toLowerCase(), "iPhone 15", 3600, now + 1000);
    expect(bound).not.toBeNull();
    expect(bound?.device.role).toBe("dad");
    expect(db.consumeInviteAndBindDevice(invite.code, "Attacker", 3600, now + 2000)).toBeNull();

    // 3. Refresh token rotation invalidates previous refresh token
    const rotated = db.rotateRefreshToken(bound!.refreshToken, 3600, now + 5000);
    expect(rotated).not.toBeNull();
    expect(rotated!.refreshToken).not.toBe(bound!.refreshToken);
    expect(db.rotateRefreshToken(bound!.refreshToken, 3600, now + 6000)).toBeNull();

    // 4. Push subscription stored & deleted when device revoked
    db.upsertPushSubscription(bound!.device.id, {
      endpoint: "https://push.example/sub-1",
      keys: { p256dh: "k1", auth: "a1" },
    });
    expect(db.listPushSubscriptionsForRole("dad")).toHaveLength(1);

    expect(db.revokeDevice(bound!.device.id, now + 9000)).toBe(true);
    expect(db.getActiveDevice(bound!.device.id)).toBeNull();
    expect(db.rotateRefreshToken(rotated!.refreshToken, 3600, now + 10_000)).toBeNull();
    expect(db.listPushSubscriptionsForRole("dad")).toHaveLength(0);

    // 5. Call history persistence
    db.recordCallEvent({
      id: "call-1",
      mode: "external",
      callerRole: "dad",
      calleeRole: "home",
      startedAt: now,
      answeredAt: now + 3000,
      endedAt: now + 600_000,
      endReason: "hangup",
      missed: false,
    });
    expect(db.listRecentCalls(10)).toHaveLength(1);
    db.close();
  });
});

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CallEndReason,
  CallHistoryEntry,
  CallMode,
  DeviceInfo,
  MemberRole,
  PushSubscriptionPayload,
} from "@pocketfamily/shared";
import { randomInviteCode, randomToken, sha256Hex } from "./crypto.js";

export interface StoredPushSubscription {
  deviceId: string;
  role: MemberRole;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export class PocketFamilyDb {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS invite_codes (
        id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL CHECK(role IN ('dad', 'home')),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK(role IN ('dad', 'home')),
        display_name TEXT NOT NULL,
        refresh_token_hash TEXT NOT NULL UNIQUE,
        refresh_expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS push_subscriptions (
        device_id TEXT NOT NULL,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS call_events (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL CHECK(mode IN ('external', 'video', 'voice')),
        caller_role TEXT NOT NULL CHECK(caller_role IN ('dad', 'home')),
        callee_role TEXT NOT NULL CHECK(callee_role IN ('dad', 'home')),
        started_at INTEGER NOT NULL,
        answered_at INTEGER,
        ended_at INTEGER NOT NULL,
        end_reason TEXT NOT NULL,
        missed INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  createInviteCode(
    role: MemberRole,
    ttlSec = 600,
    nowMs = Date.now(),
  ): { id: string; code: string; role: MemberRole; expiresAt: number } {
    const id = randomToken(12);
    const code = randomInviteCode();
    const codeHash = sha256Hex(code.toUpperCase());
    const expiresAt = nowMs + ttlSec * 1000;

    this.db
      .prepare(
        `INSERT INTO invite_codes (id, code_hash, role, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, codeHash, role, nowMs, expiresAt);

    return { id, code, role, expiresAt };
  }

  consumeInviteAndBindDevice(
    rawCode: string,
    displayName: string,
    refreshTtlSec: number,
    nowMs = Date.now(),
  ): { device: DeviceInfo; refreshToken: string } | null {
    const normalized = rawCode.trim().toUpperCase();
    const codeHash = sha256Hex(normalized);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const invite = this.db
        .prepare(
          `SELECT id, role, expires_at, used_at FROM invite_codes WHERE code_hash = ?`,
        )
        .get(codeHash) as
        | { id: string; role: MemberRole; expires_at: number; used_at: number | null }
        | undefined;

      if (!invite || invite.used_at !== null || invite.expires_at <= nowMs) {
        this.db.exec("ROLLBACK");
        return null;
      }

      this.db
        .prepare(`UPDATE invite_codes SET used_at = ? WHERE id = ?`)
        .run(nowMs, invite.id);

      const deviceId = randomToken(16);
      const refreshToken = randomToken(32);
      const refreshHash = sha256Hex(refreshToken);
      const refreshExpiresAt = nowMs + refreshTtlSec * 1000;
      const cleanName = displayName.trim().slice(0, 64) || `${invite.role}-device`;

      this.db
        .prepare(
          `INSERT INTO devices (id, role, display_name, refresh_token_hash, refresh_expires_at, created_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(deviceId, invite.role, cleanName, refreshHash, refreshExpiresAt, nowMs, nowMs);

      this.db.exec("COMMIT");

      return {
        device: {
          id: deviceId,
          role: invite.role,
          displayName: cleanName,
          createdAt: nowMs,
          lastSeenAt: nowMs,
          revokedAt: null,
        },
        refreshToken,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getActiveDevice(deviceId: string): DeviceInfo | null {
    const dev = this.getDeviceById(deviceId);
    if (!dev || dev.revokedAt !== null) {
      return null;
    }
    return dev;
  }

  getDeviceById(deviceId: string): DeviceInfo | null {
    const row = this.db
      .prepare(
        `SELECT id, role, display_name, created_at, last_seen_at, revoked_at
         FROM devices WHERE id = ?`,
      )
      .get(deviceId) as
      | {
          id: string;
          role: MemberRole;
          display_name: string;
          created_at: number;
          last_seen_at: number;
          revoked_at: number | null;
        }
      | undefined;

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      role: row.role,
      displayName: row.display_name,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      revokedAt: row.revoked_at,
    };
  }

  listDevices(): DeviceInfo[] {
    const rows = this.db
      .prepare(
        `SELECT id, role, display_name, created_at, last_seen_at, revoked_at
         FROM devices ORDER BY created_at DESC`,
      )
      .all() as Array<{
      id: string;
      role: MemberRole;
      display_name: string;
      created_at: number;
      last_seen_at: number;
      revoked_at: number | null;
    }>;

    return rows.map((r) => ({
      id: r.id,
      role: r.role,
      displayName: r.display_name,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
      revokedAt: r.revoked_at,
    }));
  }

  touchDevice(deviceId: string, nowMs = Date.now()): void {
    this.db
      .prepare(`UPDATE devices SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(nowMs, deviceId);
  }

  rotateRefreshToken(
    rawRefreshToken: string,
    refreshTtlSec: number,
    nowMs = Date.now(),
  ): { device: DeviceInfo; refreshToken: string } | null {
    const hash = sha256Hex(rawRefreshToken);
    const row = this.db
      .prepare(
        `SELECT id, role, display_name, refresh_expires_at, created_at, revoked_at
         FROM devices WHERE refresh_token_hash = ?`,
      )
      .get(hash) as
      | {
          id: string;
          role: MemberRole;
          display_name: string;
          refresh_expires_at: number;
          created_at: number;
          revoked_at: number | null;
        }
      | undefined;

    if (!row || row.revoked_at !== null || row.refresh_expires_at <= nowMs) {
      return null;
    }

    const nextRefresh = randomToken(32);
    const nextHash = sha256Hex(nextRefresh);
    const nextExpires = nowMs + refreshTtlSec * 1000;

    this.db
      .prepare(
        `UPDATE devices SET refresh_token_hash = ?, refresh_expires_at = ?, last_seen_at = ?
         WHERE id = ?`,
      )
      .run(nextHash, nextExpires, nowMs, row.id);

    return {
      device: {
        id: row.id,
        role: row.role,
        displayName: row.display_name,
        createdAt: row.created_at,
        lastSeenAt: nowMs,
        revokedAt: null,
      },
      refreshToken: nextRefresh,
    };
  }

  revokeDevice(deviceId: string, nowMs = Date.now()): boolean {
    const result = this.db
      .prepare(`UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(nowMs, deviceId);
    this.db.prepare(`DELETE FROM push_subscriptions WHERE device_id = ?`).run(deviceId);
    return Number(result.changes) > 0;
  }

  upsertPushSubscription(
    deviceId: string,
    sub: PushSubscriptionPayload,
    nowMs = Date.now(),
  ): void {
    this.db
      .prepare(
        `INSERT INTO push_subscriptions (device_id, endpoint, p256dh, auth, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET
           device_id = excluded.device_id,
           p256dh = excluded.p256dh,
           auth = excluded.auth,
           updated_at = excluded.updated_at`,
      )
      .run(deviceId, sub.endpoint, sub.keys.p256dh, sub.keys.auth, nowMs);
  }

  removePushSubscriptionByEndpoint(endpoint: string): void {
    this.db.prepare(`DELETE FROM push_subscriptions WHERE endpoint = ?`).run(endpoint);
  }

  listPushSubscriptionsForRole(role: MemberRole): StoredPushSubscription[] {
    const rows = this.db
      .prepare(
        `SELECT ps.device_id, d.role, ps.endpoint, ps.p256dh, ps.auth
         FROM push_subscriptions ps
         JOIN devices d ON d.id = ps.device_id
         WHERE d.role = ? AND d.revoked_at IS NULL`,
      )
      .all(role) as Array<{
      device_id: string;
      role: MemberRole;
      endpoint: string;
      p256dh: string;
      auth: string;
    }>;

    return rows.map((r) => ({
      deviceId: r.device_id,
      role: r.role,
      endpoint: r.endpoint,
      p256dh: r.p256dh,
      auth: r.auth,
    }));
  }

  recordCallEvent(entry: CallHistoryEntry): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO call_events
          (id, mode, caller_role, callee_role, started_at, answered_at, ended_at, end_reason, missed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.mode,
        entry.callerRole,
        entry.calleeRole,
        entry.startedAt,
        entry.answeredAt,
        entry.endedAt,
        entry.endReason,
        entry.missed ? 1 : 0,
      );
  }

  listRecentCalls(limit = 20): CallHistoryEntry[] {
    const rows = this.db
      .prepare(
        `SELECT id, mode, caller_role, callee_role, started_at, answered_at, ended_at, end_reason, missed
         FROM call_events ORDER BY started_at DESC LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string;
      mode: CallMode;
      caller_role: MemberRole;
      callee_role: MemberRole;
      started_at: number;
      answered_at: number | null;
      ended_at: number;
      end_reason: CallEndReason;
      missed: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      mode: r.mode,
      callerRole: r.caller_role,
      calleeRole: r.callee_role,
      startedAt: r.started_at,
      answeredAt: r.answered_at,
      endedAt: r.ended_at,
      endReason: r.end_reason,
      missed: r.missed === 1,
    }));
  }
}

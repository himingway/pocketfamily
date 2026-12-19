import * as webpush from "web-push";
import type { MemberRole, PushEventType } from "@pocketfamily/shared";
import type { PocketFamilyDb, StoredPushSubscription } from "./db.js";

export interface PushNotificationPayload {
  type: PushEventType;
  title: string;
  body: string;
  url: string;
  callId?: string;
  ts: number;
}

export type PushSenderFn = (
  subscription: webpush.PushSubscription,
  payload: string,
) => Promise<void>;

export interface PushServiceOptions {
  db: PocketFamilyDb;
  vapidPublicKey: string | null;
  vapidPrivateKey: string | null;
  vapidSubject: string;
  senderFn?: PushSenderFn;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

/**
 * Web Push + VAPID dispatcher.
 * Gracefully degrades to no-op when VAPID keys are not configured, and auto-prunes
 * expired/unsubscribed endpoints (HTTP 404 / 410).
 */
export class PushService {
  private readonly db: PocketFamilyDb;
  private readonly publicKey: string | null;
  private readonly enabled: boolean;
  private readonly senderFn: PushSenderFn;
  private readonly onLog?: (level: "info" | "warn" | "error", message: string) => void;

  constructor(options: PushServiceOptions) {
    this.db = options.db;
    this.publicKey = options.vapidPublicKey;
    this.onLog = options.onLog;

    if (options.senderFn) {
      this.enabled = true;
      this.senderFn = options.senderFn;
    } else if (options.vapidPublicKey && options.vapidPrivateKey) {
      webpush.setVapidDetails(
        options.vapidSubject,
        options.vapidPublicKey,
        options.vapidPrivateKey,
      );
      this.enabled = true;
      this.senderFn = async (sub, payload) => {
        await webpush.sendNotification(sub, payload, { TTL: 60, timeout: 5000 });
      };
    } else {
      this.enabled = false;
      this.senderFn = async () => {};
    }
  }

  get vapidPublicKey(): string | null {
    return this.publicKey;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  async notifyRole(role: MemberRole, payload: PushNotificationPayload): Promise<number> {
    if (!this.enabled) {
      return 0;
    }
    const subs = this.db.listPushSubscriptionsForRole(role);
    if (subs.length === 0) {
      return 0;
    }

    const body = JSON.stringify(payload);
    let delivered = 0;

    await Promise.all(
      subs.map(async (sub: StoredPushSubscription) => {
        try {
          await this.senderFn(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            body,
          );
          delivered += 1;
        } catch (err) {
          const statusCode =
            err && typeof err === "object" && "statusCode" in err
              ? Number((err as { statusCode: number }).statusCode)
              : 0;
          if (statusCode === 404 || statusCode === 410) {
            this.db.removePushSubscriptionByEndpoint(sub.endpoint);
            this.onLog?.("info", `Pruned expired push subscription for device ${sub.deviceId}`);
          } else {
            this.onLog?.("warn", `Web Push delivery failed: ${String(err)}`);
          }
        }
      }),
    );

    return delivered;
  }
}

import type { PushSubscriptionPayload } from "@pocketfamily/shared";

export interface PushSupportInfo {
  supported: boolean;
  isIos: boolean;
  isStandalonePwa: boolean;
  permission: NotificationPermission | "unsupported";
  reason: string | null;
}

export function detectPushSupport(): PushSupportInfo {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return {
      supported: false,
      isIos: false,
      isStandalonePwa: false,
      permission: "unsupported",
      reason: "非浏览器环境",
    };
  }

  const ua = navigator.userAgent;
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  const isStandalonePwa =
    window.matchMedia?.("(display-mode: standalone)").matches ||
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone);

  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    return {
      supported: false,
      isIos,
      isStandalonePwa,
      permission: "unsupported",
      reason: isIos && !isStandalonePwa
        ? "iPhone 需先点 Safari 底部“分享 → 添加到主屏幕”，从桌面图标打开后才支持推送通知。"
        : "当前浏览器不支持 Web Push 通知。",
    };
  }

  return {
    supported: true,
    isIos,
    isStandalonePwa,
    permission: Notification.permission,
    reason: null,
  };
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export async function subscribeBrowserPush(
  vapidPublicKey: string,
): Promise<PushSubscriptionPayload> {
  const permission = Notification.permission === "granted"
    ? "granted" : await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error("未授予通知权限");
  }

  const reg = await navigator.serviceWorker.ready;
  const applicationServerKey = urlBase64ToUint8Array(vapidPublicKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub && !subscriptionMatchesKey(sub, applicationServerKey)) {
    await sub.unsubscribe();
    sub = null;
  }
  if (!sub) {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  }
  return pushPayload(sub);
}

/** Rebind an already-approved subscription without requesting another permission. */
export async function readExistingBrowserPush(vapidPublicKey: string): Promise<PushSubscriptionPayload | null> {
  if (Notification.permission !== "granted") return null;
  const registration = await navigator.serviceWorker.getRegistration();
  const sub = await registration?.pushManager.getSubscription();
  return sub && subscriptionMatchesKey(sub, urlBase64ToUint8Array(vapidPublicKey))
    ? pushPayload(sub) : null;
}

function subscriptionMatchesKey(sub: PushSubscription, key: Uint8Array): boolean {
  const actual = sub.options?.applicationServerKey;
  if (!actual) return true; // Some browser versions do not expose the stored key.
  const bytes = new Uint8Array(actual);
  return bytes.length === key.length && key.every((value, index) => value === bytes[index]);
}

function pushPayload(sub: PushSubscription): PushSubscriptionPayload {
  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
    throw new Error("浏览器返回的 PushSubscription 缺少密钥字段");
  }

  return {
    endpoint: json.endpoint,
    keys: {
      p256dh: json.keys.p256dh,
      auth: json.keys.auth,
    },
  };
}

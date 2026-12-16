import type {
  CallHistoryEntry,
  DeviceInfo,
  PairResponse,
  PresenceSnapshot,
  PushSubscriptionPayload,
} from "@pocketfamily/shared";

const STORAGE_KEY = "pf_auth_v1";

export interface StoredAuth {
  device: DeviceInfo;
  accessToken: string;
  refreshToken: string;
}

export class ApiClient {
  private auth: StoredAuth | null = null;
  private refreshing: { auth: StoredAuth; promise: Promise<StoredAuth | null> } | null = null;
  private onAuthLost?: () => void;

  constructor(onAuthLost?: () => void) {
    this.onAuthLost = onAuthLost;
    this.auth = this.loadFromStorage();
  }

  get currentAuth(): StoredAuth | null {
    return this.auth;
  }

  get accessToken(): string | null {
    return this.auth?.accessToken ?? null;
  }

  setAuth(next: StoredAuth | null): void {
    this.auth = next;
    try {
      if (next) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } else {
        localStorage.removeItem(STORAGE_KEY);
      }
    } catch {
      // Ignore storage quota errors
    }
  }

  async pairDevice(code: string, displayName: string): Promise<PairResponse> {
    const res = await fetch("/api/auth/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, displayName }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `配对失败 (${res.status})`);
    }
    const pair = data as PairResponse;
    this.setAuth({
      device: pair.device,
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
    });
    return pair;
  }

  async refreshAccessToken(): Promise<StoredAuth | null> {
    const auth = this.auth;
    if (!auth?.refreshToken) return null;
    if (this.refreshing?.auth === auth) return this.refreshing.promise;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    const pending = (async () => {
      try {
        const res = await fetch("/api/auth/refresh", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refreshToken: auth.refreshToken }),
          signal: controller.signal,
        });
        if (this.auth !== auth) return null;
        if (!res.ok) {
          // Only a definitive rejection invalidates pairing; proxy outages and rate limits do not.
          if (res.status === 401) {
            this.setAuth(null);
            this.onAuthLost?.();
          }
          return null;
        }
        const pair = (await res.json()) as Partial<PairResponse> | null;
        if (this.auth !== auth || pair?.device?.id !== auth.device.id ||
            typeof pair.accessToken !== "string" || !pair.accessToken ||
            typeof pair.refreshToken !== "string" || !pair.refreshToken) return null;
        const next = { device: pair.device, accessToken: pair.accessToken, refreshToken: pair.refreshToken };
        this.setAuth(next);
        return next;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    })();
    this.refreshing = { auth, promise: pending };
    void pending.then(() => {
      if (this.refreshing?.promise === pending) this.refreshing = null;
    });
    return pending;
  }

  async logout(): Promise<void> {
    const auth = this.auth;
    this.setAuth(null);
    try {
      if (auth?.accessToken) {
        await fetch("/api/auth/logout", {
          method: "POST",
          headers: { Authorization: `Bearer ${auth.accessToken}` },
        });
      }
    } catch {
      // Best-effort logout; a later pairing must not be cleared by this request.
    }
  }

  async getPresence(): Promise<PresenceSnapshot> {
    return this.authedJson<PresenceSnapshot>("/api/presence");
  }

  async getCallHistory(): Promise<CallHistoryEntry[]> {
    const data = await this.authedJson<{ items: CallHistoryEntry[] }>("/api/calls/history");
    return data.items;
  }

  async listDevices(): Promise<{ currentDeviceId: string; devices: DeviceInfo[] }> {
    return this.authedJson("/api/devices");
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.authedJson(`/api/devices/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
    });
  }

  async getVapidKey(): Promise<{ enabled: boolean; publicKey: string | null }> {
    return this.authedJson("/api/push/vapid-key");
  }

  async subscribePush(sub: PushSubscriptionPayload): Promise<void> {
    await this.authedJson("/api/push/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sub),
    });
  }

  private async authedJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    const auth = this.auth;
    const token = auth?.accessToken;
    if (!token) {
      throw new Error("未登录");
    }

    const run = (bearer: string) =>
      fetch(url, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          Authorization: `Bearer ${bearer}`,
        },
      });

    let res = await run(token);
    if (res.status === 401) {
      if (this.auth?.device.id !== auth?.device.id) throw new Error("设备配对已变更");
      const refreshed = this.auth !== auth ? this.auth : await this.refreshAccessToken();
      if (!refreshed) {
        throw new Error(this.auth ? "暂时无法刷新登录状态，请重试" : "登录状态已失效，请重新配对设备");
      }
      res = await run(refreshed.accessToken);
    }

    const body = await res.json().catch(() => ({}));
    if (this.auth?.device.id !== auth?.device.id) throw new Error("设备配对已变更");
    if (!res.ok) {
      throw new Error((body as { error?: string }).error || `请求失败 (${res.status})`);
    }
    return body as T;
  }

  private loadFromStorage(): StoredAuth | null {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<StoredAuth>;
      if (parsed.device?.id && parsed.accessToken && parsed.refreshToken) {
        return parsed as StoredAuth;
      }
      return null;
    } catch {
      return null;
    }
  }
}

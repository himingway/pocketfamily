import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../services/api";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

describe("ApiClient", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, "localStorage", {
      value: new MemoryStorage(),
      configurable: true,
    });
  });

  it("pairs device, persists tokens, and refreshes once across concurrent 401 calls", async () => {
    let refreshCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/pair") {
        return new Response(
          JSON.stringify({
            device: {
              id: "dev-1",
              role: "dad",
              displayName: "Dad iPhone",
              createdAt: 1,
              lastSeenAt: 1,
              revokedAt: null,
            },
            accessToken: "expired-token",
            refreshToken: "refresh-1",
            accessExpiresInSec: 900,
          }),
          { status: 201 },
        );
      }

      if (url === "/api/auth/refresh") {
        refreshCount += 1;
        return new Response(
          JSON.stringify({
            device: {
              id: "dev-1",
              role: "dad",
              displayName: "Dad iPhone",
              createdAt: 1,
              lastSeenAt: 2,
              revokedAt: null,
            },
            accessToken: "fresh-token",
            refreshToken: "refresh-2",
            accessExpiresInSec: 900,
          }),
          { status: 200 },
        );
      }

      const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (authHeader === "Bearer expired-token") {
        return new Response(JSON.stringify({ error: "expired" }), { status: 401 });
      }
      if (authHeader === "Bearer fresh-token") {
        if (url === "/api/presence") {
          return new Response(
            JSON.stringify({
              dadOnline: true,
              homeOnline: false,
              pocket4Online: false,
              pocket4ReadySince: null,
              activeCall: null,
              serverTime: 100,
            }),
            { status: 200 },
          );
        }
        if (url === "/api/calls/history") {
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        }
      }
      return new Response("unexpected", { status: 500 });
    });

    vi.stubGlobal("fetch", fetchMock);

    const onAuthLost = vi.fn();
    const client = new ApiClient(onAuthLost);
    await client.pairDevice("ABCD-1234", "Dad iPhone");
    expect(client.accessToken).toBe("expired-token");

    // Trigger two concurrent requests with expired access token; refresh must coalesce to 1 call
    const [presence, history] = await Promise.all([
      client.getPresence(),
      client.getCallHistory(),
    ]);

    expect(refreshCount).toBe(1);
    expect(presence.dadOnline).toBe(true);
    expect(history).toEqual([]);
    expect(client.accessToken).toBe("fresh-token");
    expect(onAuthLost).not.toHaveBeenCalled();

    // Reloading a brand new ApiClient restores persisted rotated tokens
    const reloaded = new ApiClient();
    expect(reloaded.accessToken).toBe("fresh-token");
    expect(reloaded.currentAuth?.refreshToken).toBe("refresh-2");
  });

  it("clears stored credentials and invokes onAuthLost when refresh token is revoked", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/presence") {
        return new Response(JSON.stringify({ error: "revoked" }), { status: 401 });
      }
      if (url === "/api/auth/refresh") {
        return new Response(JSON.stringify({ error: "invalid refresh" }), { status: 401 });
      }
      return new Response("unexpected", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const onAuthLost = vi.fn();
    const client = new ApiClient(onAuthLost);
    client.setAuth({
      device: {
        id: "dev-2",
        role: "home",
        displayName: "Xiaomi",
        createdAt: 1,
        lastSeenAt: 1,
        revokedAt: null,
      },
      accessToken: "tok-1",
      refreshToken: "ref-1",
    });

    await expect(client.getPresence()).rejects.toThrow("登录状态已失效");
    expect(onAuthLost).toHaveBeenCalledTimes(1);
    expect(client.currentAuth).toBeNull();
    expect(localStorage.getItem("pf_auth_v1")).toBeNull();
  });

  it("preserves pairing during a temporary refresh failure and rejects a late old refresh", async () => {
    const client = new ApiClient(vi.fn());
    const device = {
      id: "device-1", role: "dad" as const, displayName: "Dad", createdAt: 0, lastSeenAt: 0, revokedAt: null,
    };
    const old = { device, accessToken: "old", refreshToken: "refresh" };
    client.setAuth(old);
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await client.refreshAccessToken()).toBeNull();
    expect(client.currentAuth).toBe(old);
    expect(new ApiClient().currentAuth?.device.id).toBe(device.id);

    let release!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { release = resolve; }));
    const refresh = client.refreshAccessToken();
    const replacement = { ...old, device: { ...device, id: "device-2" } };
    client.setAuth(replacement);
    release(Response.json({ ...old, accessToken: "late" }));
    expect(await refresh).toBeNull();
    expect(client.currentAuth).toBe(replacement);
  });

});

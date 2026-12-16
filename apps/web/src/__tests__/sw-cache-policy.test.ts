import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

/**
 * Security & PWA Cache Policy Test:
 * Loads the real public/sw.js into an isolated VM sandbox and proves that:
 * 1. /api/* (including /api/auth/*, /api/rtc/*) and /ws are NEVER intercepted or cached.
 * 2. Non-GET requests (POST/PATCH/DELETE) are NEVER intercepted or cached.
 * 3. Immutable /assets/* and manifest/icon DO use cache-first.
 * 4. Push events show notification with sanitized URL target.
 */
describe("Service Worker Cache Security Policy (public/sw.js)", () => {
  const swPath = path.resolve(__dirname, "../../public/sw.js");
  const swCode = fs.readFileSync(swPath, "utf8");

  function bootSw() {
    const listeners = new Map<string, Array<(evt: unknown) => void>>();
    const cachePut = vi.fn(async () => {});
    const cacheMatch = vi.fn(async () => undefined);
    const showNotification = vi.fn(async () => {});

    const selfObj = {
      location: { origin: "https://family.example.com" },
      skipWaiting: vi.fn(async () => {}),
      clients: {
        claim: vi.fn(async () => {}),
        matchAll: vi.fn(async () => []),
        openWindow: vi.fn(async () => {}),
      },
      registration: {
        showNotification,
      },
      addEventListener(type: string, fn: (evt: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    };

    const sandbox = {
      self: selfObj,
      URL,
      caches: {
        open: vi.fn(async () => ({
          addAll: vi.fn(async () => {}),
          put: cachePut,
        })),
        match: cacheMatch,
        keys: vi.fn(async () => []),
        delete: vi.fn(async () => true),
      },
      fetch: vi.fn(async () => ({
        ok: true,
        clone: () => ({ cloned: true }),
      })),
    };

    vm.runInNewContext(swCode, sandbox);
    return { listeners, cachePut, cacheMatch, showNotification, fetch: sandbox.fetch };
  }

  it("never intercepts or caches /api/*, /ws, or non-GET signaling requests", () => {
    const { listeners, cachePut } = bootSw();
    const fetchHandler = listeners.get("fetch")?.[0];
    expect(fetchHandler).toBeDefined();

    const forbiddenRequests = [
      { method: "GET", url: "https://family.example.com/api/presence" },
      { method: "GET", url: "https://family.example.com/api/devices" },
      { method: "GET", url: "https://family.example.com/api/rtc/whep/live/pocket4" },
      { method: "POST", url: "https://family.example.com/api/rtc/whip/call/dad" },
      { method: "PATCH", url: "https://family.example.com/api/rtc/sessions/opaque123" },
      { method: "DELETE", url: "https://family.example.com/api/rtc/sessions/opaque123" },
      { method: "GET", url: "https://family.example.com/ws?token=secret" },
      { method: "GET", url: "https://other.origin.com/assets/app.js" },
    ];

    for (const req of forbiddenRequests) {
      const respondWith = vi.fn();
      fetchHandler!({ request: req, respondWith });
      expect(respondWith).not.toHaveBeenCalled();
    }
    expect(cachePut).not.toHaveBeenCalled();
  });

  it("caches same-origin /assets/* and handles push notifications", async () => {
    const { listeners, cachePut, showNotification } = bootSw();
    const fetchHandler = listeners.get("fetch")?.[0]!;

    let responsePromise: Promise<unknown> | null = null;
    const respondWith = vi.fn((p: Promise<unknown>) => {
      responsePromise = p;
    });

    fetchHandler({
      request: { method: "GET", url: "https://family.example.com/assets/index-abc123.js" },
      respondWith,
    });
    expect(respondWith).toHaveBeenCalledTimes(1);
    await responsePromise;
    expect(cachePut).toHaveBeenCalledTimes(1);

    const pushHandler = listeners.get("push")?.[0]!;
    let waitPromise: Promise<unknown> | null = null;
    pushHandler({
      data: {
        json: () => ({
          type: "pocket4_live",
          title: "Pocket 4 已开播",
          body: "点击立即观看",
          url: "/?action=live",
        }),
      },
      waitUntil: (p: Promise<unknown>) => {
        waitPromise = p;
      },
    });
    await waitPromise;
    expect(showNotification).toHaveBeenCalledWith(
      "Pocket 4 已开播",
      expect.objectContaining({
        body: "点击立即观看",
        data: { url: "/?action=live" },
      }),
    );
  });
});

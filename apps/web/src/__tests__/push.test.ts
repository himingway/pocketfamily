import { afterEach, describe, expect, it, vi } from "vitest";
import { readExistingBrowserPush, subscribeBrowserPush } from "../services/push";

describe("persisted Web Push subscription", () => {
  afterEach(() => vi.unstubAllGlobals());

  function setup(key: number) {
    const unsubscribe = vi.fn(async () => true);
    const sub = {
      options: { applicationServerKey: Uint8Array.of(key).buffer },
      toJSON: () => ({ endpoint: "https://push.example/sub", keys: { p256dh: "public", auth: "client" } }),
      unsubscribe,
    };
    const subscribe = vi.fn(async () => sub);
    const manager = { pushManager: { getSubscription: vi.fn(async () => sub), subscribe } };
    const requestPermission = vi.fn(async () => "granted");
    vi.stubGlobal("Notification", { permission: "granted", requestPermission });
    vi.stubGlobal("navigator", { serviceWorker: {
      getRegistration: vi.fn(async () => manager), ready: Promise.resolve(manager),
    } });
    return { subscribe, unsubscribe, requestPermission };
  }

  it("recovers a browser endpoint for the new device binding without prompting", async () => {
    const { subscribe, unsubscribe, requestPermission } = setup(1);
    expect(await readExistingBrowserPush("AQ")).toEqual({
      endpoint: "https://push.example/sub", keys: { p256dh: "public", auth: "client" },
    });
    expect(subscribe).not.toHaveBeenCalled();
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it("replaces a subscription for an obsolete VAPID key only from the explicit enable path", async () => {
    const { subscribe, unsubscribe } = setup(1);
    expect(await readExistingBrowserPush("Ag")).toBeNull();
    expect(unsubscribe).not.toHaveBeenCalled();
    await subscribeBrowserPush("Ag");
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: Uint8Array.of(2) });
  });
});

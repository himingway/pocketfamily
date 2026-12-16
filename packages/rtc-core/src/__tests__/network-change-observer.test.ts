import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NetworkChangeObserver, type NetworkEvent } from "../NetworkChangeObserver";

describe("NetworkChangeObserver (T12 Android handover)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("detects debounced Android navigator.connection cellular -> wifi handover", () => {
    const winHandlers = new Map<string, () => void>();
    const docHandlers = new Map<string, () => void>();
    const connHandlers = new Map<string, () => void>();

    const conn = {
      type: "cellular",
      effectiveType: "4g",
      addEventListener: (t: string, cb: () => void) => connHandlers.set(t, cb),
      removeEventListener: (t: string) => connHandlers.delete(t),
    };
    const doc = {
      visibilityState: "visible" as DocumentVisibilityState,
      addEventListener: (t: string, cb: () => void) => docHandlers.set(t, cb),
      removeEventListener: (t: string) => docHandlers.delete(t),
    };
    const win = {
      addEventListener: (t: string, cb: () => void) => winHandlers.set(t, cb),
      removeEventListener: (t: string) => winHandlers.delete(t),
    };

    const observer = new NetworkChangeObserver({
      interfaceDebounceMs: 800,
      targets: {
        win: win as unknown as Window,
        doc: doc as unknown as Document,
        connection: conn,
      },
    });

    const events: NetworkEvent[] = [];
    const unsubscribe = observer.subscribe((e) => events.push(e));

    // Simulate Xiaomi switching cellular -> wifi without firing window.online
    conn.type = "wifi";
    connHandlers.get("change")?.();
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(0);

    vi.advanceTimersByTime(350);
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("interface_changed");
    expect(events[0].detail).toContain("cellular -> wifi");

    // Pure effectiveType fluctuation (4g -> 3g) on the SAME interface MUST NOT falsely rebuild!
    conn.effectiveType = "3g";
    connHandlers.get("change")?.();
    vi.advanceTimersByTime(1000);
    expect(events).toHaveLength(1);

    conn.type = "cellular";
    connHandlers.get("change")?.();
    vi.advanceTimersByTime(300);
    conn.type = "wifi";
    connHandlers.get("change")?.();
    vi.advanceTimersByTime(900);
    expect(events).toHaveLength(1); // Debounced bounce back to the same Wi-Fi.

    // Visibility hidden -> visible
    doc.visibilityState = "hidden";
    docHandlers.get("visibilitychange")?.();
    doc.visibilityState = "visible";
    docHandlers.get("visibilitychange")?.();
    expect(events.map((e) => e.kind)).toEqual([
      "interface_changed",
      "background",
      "foreground",
    ]);

    unsubscribe();
    expect(connHandlers.size).toBe(0);
  });
});

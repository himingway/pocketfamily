import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundAudioManager } from "../background-audio-manager";

function createLifecycleHarness() {
  const winListeners = new Map<string, Set<(evt: Event) => void>>();
  const docListeners = new Map<string, Set<(evt: Event) => void>>();
  const store = new Map<string, string>();

  const win = {
    addEventListener: (t: string, fn: (evt: Event) => void) => {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t)!.add(fn);
    },
    removeEventListener: (t: string, fn: (evt: Event) => void) => {
      winListeners.get(t)?.delete(fn);
    },
  };

  const doc = {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener: (t: string, fn: (evt: Event) => void) => {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t)!.add(fn);
    },
    removeEventListener: (t: string, fn: (evt: Event) => void) => {
      docListeners.get(t)?.delete(fn);
    },
  };

  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };

  return {
    win,
    doc,
    storage,
    emitWin: (t: string, evt: Partial<PageTransitionEvent> = {}) => {
      for (const fn of winListeners.get(t) ?? []) fn(evt as Event);
    },
    emitDoc: (t: string, vis?: DocumentVisibilityState) => {
      if (vis) doc.visibilityState = vis;
      for (const fn of docListeners.get(t) ?? []) fn({} as Event);
    },
  };
}

describe("BackgroundAudioManager (7-State iOS Call Lifecycle)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("treats visibilitychange(hidden) and pagehide as BACKGROUND_ACTIVE (never hangup), coalesces unlock recovery, and persists call breadcrumb", () => {
    const h = createLifecycleHarness();
    const transitions: string[] = [];
    const onBg = vi.fn();
    const onRecover = vi.fn();

    const mgr = new BackgroundAudioManager({
      targets: { win: h.win, doc: h.doc, storage: h.storage },
      onStateChange: (next) => transitions.push(next),
      onEnterBackground: onBg,
      onForegroundRecover: onRecover,
    });
    mgr.start();

    mgr.markConnecting({ callId: "call-1", mode: "voice", role: "dad" });
    mgr.markActive({ callId: "call-1", mode: "voice", role: "dad" });
    expect(mgr.lifecycleState).toBe("ACTIVE");
    expect(mgr.readPersistedBreadcrumb()?.callId).toBe("call-1");

    // Lock screen: iOS fires visibilitychange(hidden) + pagehide(persisted=true)
    h.emitDoc("visibilitychange", "hidden");
    h.emitWin("pagehide", { persisted: true });
    expect(mgr.lifecycleState).toBe("BACKGROUND_ACTIVE");
    expect(onBg).toHaveBeenCalledTimes(1);

    // Optional browser freeze records interruption without terminating
    h.emitDoc("freeze");
    expect(mgr.lifecycleState).toBe("INTERRUPTED");
    expect(mgr.latestInterruption?.cause).toBe("page_frozen");

    // Unlock: iOS may fire resume + pageshow + visibilitychange(visible) back-to-back -> coalesced to 1 recovery
    h.emitDoc("resume");
    h.emitWin("pageshow", { persisted: true });
    h.emitDoc("visibilitychange", "visible");
    expect(mgr.lifecycleState).toBe("RECOVERING");

    vi.advanceTimersByTime(300);
    expect(onRecover).toHaveBeenCalledTimes(1);

    mgr.markRecovered();
    expect(mgr.lifecycleState).toBe("ACTIVE");

    // Only explicit hangup transitions to TERMINATED and clears persisted breadcrumb
    mgr.markTerminated();
    expect(mgr.lifecycleState).toBe("TERMINATED");
    expect(mgr.readPersistedBreadcrumb()).toBeNull();
    expect(transitions).toEqual([
      "CONNECTING",
      "ACTIVE",
      "BACKGROUND_ACTIVE",
      "INTERRUPTED",
      "RECOVERING",
      "ACTIVE",
      "TERMINATED",
    ]);

    mgr.stop();
  });
});

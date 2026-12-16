import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canUseElementFullscreen,
  canUseVideoNativeFullscreen,
  enterElementFullscreen,
  enterVideoNativeFullscreen,
  exitElementFullscreen,
  isDocumentFullscreen,
} from "../utils/fullscreen";

describe("fullscreen helper (Android/Desktop Fullscreen API + iOS Safari fallback)", () => {
  const originalDocument = globalThis.document;
  const originalScreen = globalThis.screen;

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, "document", {
      value: originalDocument,
      configurable: true,
    });
    Object.defineProperty(globalThis, "screen", {
      value: originalScreen,
      configurable: true,
    });
  });

  it("enters and exits standard element fullscreen with best-effort landscape lock on Android/Desktop", async () => {
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    const exitFullscreen = vi.fn().mockResolvedValue(undefined);
    const lock = vi.fn().mockResolvedValue(undefined);
    const unlock = vi.fn();

    const el = { requestFullscreen } as unknown as HTMLElement;
    const mockDoc = {
      fullscreenEnabled: true,
      fullscreenElement: null as Element | null,
      exitFullscreen,
    };
    Object.defineProperty(globalThis, "document", {
      value: mockDoc,
      configurable: true,
    });
    Object.defineProperty(globalThis, "screen", {
      value: { orientation: { lock, unlock } },
      configurable: true,
    });

    expect(canUseElementFullscreen(el)).toBe(true);
    expect(isDocumentFullscreen()).toBe(false);

    const entered = await enterElementFullscreen(el, true);
    expect(entered).toBe(true);
    expect(requestFullscreen).toHaveBeenCalledTimes(1);
    expect(lock).toHaveBeenCalledWith("landscape");

    mockDoc.fullscreenElement = el;
    expect(isDocumentFullscreen()).toBe(true);

    await exitElementFullscreen();
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
  });

  it("gracefully detects iOS Safari (no element fullscreen) and supports optional video webkitEnterFullscreen", async () => {
    Object.defineProperty(globalThis, "document", {
      value: { fullscreenEnabled: false, fullscreenElement: null },
      configurable: true,
    });
    const divEl = {} as HTMLElement;
    expect(canUseElementFullscreen(divEl)).toBe(false);
    expect(await enterElementFullscreen(divEl, true)).toBe(false);

    const webkitEnterFullscreen = vi.fn();
    const iosVideo = {
      webkitSupportsFullscreen: true,
      webkitEnterFullscreen,
    } as unknown as HTMLVideoElement;

    expect(canUseVideoNativeFullscreen(iosVideo)).toBe(true);
    expect(enterVideoNativeFullscreen(iosVideo)).toBe(true);
    expect(webkitEnterFullscreen).toHaveBeenCalledTimes(1);
  });
});

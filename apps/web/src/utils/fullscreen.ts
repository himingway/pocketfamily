interface WebKitDocument extends Document {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
  webkitFullscreenEnabled?: boolean;
}

interface WebKitElement extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}

interface WebKitVideoElement extends HTMLVideoElement {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitSupportsFullscreen?: boolean;
}

interface LockableScreenOrientation {
  lock?: (orientation: "landscape" | "portrait" | "any") => Promise<void>;
  unlock?: () => void;
}

export function isDocumentFullscreen(): boolean {
  if (typeof document === "undefined") return false;
  const doc = document as WebKitDocument;
  return Boolean(doc.fullscreenElement ?? doc.webkitFullscreenElement);
}

export function canUseElementFullscreen(el: HTMLElement | null): boolean {
  if (!el || typeof document === "undefined") return false;
  const doc = document as WebKitDocument;
  const target = el as WebKitElement;
  const enabled = doc.fullscreenEnabled ?? doc.webkitFullscreenEnabled ?? true;
  if (!enabled) return false;
  return (
    typeof target.requestFullscreen === "function" ||
    typeof target.webkitRequestFullscreen === "function"
  );
}

export function canUseVideoNativeFullscreen(video: HTMLVideoElement | null): boolean {
  if (!video) return false;
  const v = video as WebKitVideoElement;
  if (typeof v.webkitEnterFullscreen !== "function") return false;
  if (typeof v.webkitSupportsFullscreen === "boolean") {
    return v.webkitSupportsFullscreen;
  }
  return true;
}

export async function enterElementFullscreen(
  el: HTMLElement | null,
  preferLandscape = false,
): Promise<boolean> {
  if (!el || !canUseElementFullscreen(el)) return false;
  const target = el as WebKitElement;
  try {
    if (typeof target.requestFullscreen === "function") {
      await target.requestFullscreen();
    } else if (typeof target.webkitRequestFullscreen === "function") {
      await target.webkitRequestFullscreen();
    } else {
      return false;
    }

    if (preferLandscape && typeof screen !== "undefined") {
      try {
        const orientation = screen.orientation as LockableScreenOrientation | undefined;
        await orientation?.lock?.("landscape");
      } catch {
        // Best-effort only (unsupported on desktop & iOS Safari)
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function exitElementFullscreen(): Promise<void> {
  if (typeof screen !== "undefined") {
    try {
      const orientation = screen.orientation as LockableScreenOrientation | undefined;
      orientation?.unlock?.();
    } catch {
      // Ignore orientation unlock errors
    }
  }

  if (typeof document === "undefined") return;
  const doc = document as WebKitDocument;
  if (!doc.fullscreenElement && !doc.webkitFullscreenElement) return;
  try {
    if (typeof doc.exitFullscreen === "function") {
      await doc.exitFullscreen();
    } else if (typeof doc.webkitExitFullscreen === "function") {
      await doc.webkitExitFullscreen();
    }
  } catch {
    // Ignore exit errors if already exited by user/system
  }
}

export function enterVideoNativeFullscreen(video: HTMLVideoElement | null): boolean {
  if (!video || !canUseVideoNativeFullscreen(video)) return false;
  const v = video as WebKitVideoElement;
  try {
    v.webkitEnterFullscreen?.();
    return true;
  } catch {
    return false;
  }
}

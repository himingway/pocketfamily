const STORAGE_KEY = "pf_call_intents_v1";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 8;

type IntentPatch = { ended?: true; muted?: boolean };
interface CallIntent extends IntentPatch {
  deviceId: string;
  callId: string;
  updatedAt: number;
}
type StoragePort = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): StoragePort | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function validEntry(value: unknown, now: number): value is CallIntent {
  const v = value as Partial<CallIntent> | null;
  return Boolean(v && validId(v.deviceId) && validId(v.callId) &&
    typeof v.updatedAt === "number" && Number.isFinite(v.updatedAt) &&
    v.updatedAt <= now && now - v.updatedAt <= MAX_AGE_MS &&
    (v.ended === undefined || v.ended === true) &&
    (v.muted === undefined || typeof v.muted === "boolean"));
}

/** Small, device-scoped intent journal. Never stores auth or resumes media. */
export class LocalCallIntents {
  private memory: CallIntent[] = [];

  constructor(
    private readonly storage = browserStorage(),
    private readonly now = Date.now,
  ) {}

  get(deviceId: string | null, callId: string): IntentPatch | undefined {
    if (!deviceId) return undefined;
    return this.entries().find((entry) => entry.deviceId === deviceId && entry.callId === callId);
  }

  record(deviceId: string | null, callId: string, intent: IntentPatch): void {
    if (!validId(deviceId) || !validId(callId)) return;
    const entries = this.entries();
    const current = entries.find((entry) => entry.deviceId === deviceId && entry.callId === callId);
    this.memory = [
      { ...current, ...intent, deviceId, callId, updatedAt: this.now() },
      ...entries.filter((entry) => entry !== current),
    ].slice(0, MAX_ENTRIES);
    try {
      this.storage?.setItem(STORAGE_KEY, JSON.stringify(this.memory));
    } catch {
      // Terminal intent still applies for the lifetime of this page.
    }
  }

  private entries(): CallIntent[] {
    const now = this.now();
    let stored: unknown = null;
    try { stored = JSON.parse(this.storage?.getItem(STORAGE_KEY) ?? "null"); } catch { /* best effort */ }
    const merged = new Map<string, CallIntent>();
    for (const entry of [...this.memory, ...(Array.isArray(stored) ? stored.slice(0, MAX_ENTRIES) : [])]) {
      if (!validEntry(entry, now)) continue;
      const key = `${entry.deviceId}:${entry.callId}`;
      const prior = merged.get(key);
      if (!prior || entry.updatedAt >= prior.updatedAt) {
        merged.set(key, prior?.ended ? { ...entry, ended: true } : entry);
      } else if (entry.ended) {
        merged.set(key, { ...prior, ended: true });
      }
    }
    return [...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_ENTRIES);
  }
}

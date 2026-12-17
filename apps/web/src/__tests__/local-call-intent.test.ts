import { describe, expect, it } from "vitest";
import { LocalCallIntents } from "../services/local-call-intent";

describe("local call intent journal", () => {
  it("survives a reload, does not affect later calls or a newly paired device, and expires", () => {
    const items = new Map<string, string>();
    const storage = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => { items.set(key, value); },
    };
    let now = 100;
    const before = new LocalCallIntents(storage, () => now);
    before.record("device_1", "call_1", { muted: true });
    before.record("device_1", "call_1", { ended: true });
    const after = new LocalCallIntents(storage, () => now);
    expect(after.get("device_1", "call_1")).toMatchObject({ muted: true, ended: true });
    expect(after.get("device_2", "call_1")).toBeUndefined();
    expect(after.get("device_1", "call_2")).toBeUndefined();
    now = 99;
    expect(after.get("device_1", "call_1")).toBeUndefined();
    now += 24 * 60 * 60 * 1000 + 10;
    expect(after.get("device_1", "call_1")).toBeUndefined();
  });

  it("remembers an explicit unmute but never unends a call, even when storage is disabled", () => {
    const journal = new LocalCallIntents(null, () => 100);
    journal.record("device", "call", { muted: true, ended: true });
    journal.record("device", "call", { muted: false });
    expect(journal.get("device", "call")).toMatchObject({ ended: true, muted: false });
  });
});

import { describe, expect, it } from "vitest";
import { WeakNetworkController } from "../services/weak-network";

describe("WeakNetworkController (Voice > Interactive Video > External HD Video)", () => {
  it("ignores normal cellular RTT/loss jitter and only degrades on sustained severe degradation, then recovers cleanly", () => {
    const ctrl = new WeakNetworkController({ degradeTicks: 2, recoverTicks: 3 });

    // Healthy & typical cellular 4G/5G + hotspot fluctuations -> stay normal (zero false positives)
    expect(ctrl.evaluate({ rttMs: 40, packetLossPct: 0, hasActiveStall: false }).level).toBe("normal");
    for (let i = 0; i < 10; i++) {
      expect(ctrl.evaluate({ rttMs: 280, packetLossPct: 3, hasActiveStall: false }).level).toBe("normal");
    }

    // Sustained severe loss/RTT -> step 1: conserve_video (350 kbps)
    const d1 = ctrl.evaluate({ rttMs: 850, packetLossPct: 14, hasActiveStall: false });
    expect(d1.level).toBe("conserve_video");
    expect(d1.targetMobileVideoBitrateKbps).toBe(350);
    expect(d1.shouldPauseInteractiveVideo).toBe(false);
    expect(d1.shouldPauseExternalHd).toBe(true);

    // Continued stall -> step 2: pause interactive video (keep voice)
    const d2 = ctrl.evaluate({ rttMs: 900, packetLossPct: 15, hasActiveStall: true });
    expect(d2.level).toBe("pause_interactive_video");
    expect(d2.shouldPauseInteractiveVideo).toBe(true);
    expect(d2.shouldPauseExternalHd).toBe(true);

    // Still severe -> step 3: stay in voice-first emergency mode
    const d3 = ctrl.evaluate({ rttMs: 950, packetLossPct: 18, hasActiveStall: true });
    expect(d3.level).toBe("voice_only_emergency");
    expect(d3.shouldPauseInteractiveVideo).toBe(true);
    expect(d3.shouldPauseExternalHd).toBe(true);

    // Network recovers (3 healthy ticks per step up)
    for (let i = 0; i < 3; i++) {
      ctrl.evaluate({ rttMs: 120, packetLossPct: 1, hasActiveStall: false });
    }
    expect(ctrl.currentLevel).toBe("pause_interactive_video");

    for (let i = 0; i < 3; i++) {
      ctrl.evaluate({ rttMs: 120, packetLossPct: 1, hasActiveStall: false });
    }
    expect(ctrl.currentLevel).toBe("conserve_video");

    for (let i = 0; i < 3; i++) {
      ctrl.evaluate({ rttMs: 120, packetLossPct: 1, hasActiveStall: false });
    }
    expect(ctrl.currentLevel).toBe("normal");
  });

  it("sheds Pocket HD at the first effective step and requires real healthy samples to restore it", () => {
    const ctrl = new WeakNetworkController({ degradeTicks: 2, recoverTicks: 2 });
    const bad = { rttMs: null, packetLossPct: 12, hasActiveStall: false, hasLocalCamera: false };
    const good = { ...bad, packetLossPct: 0 };
    const unknown = { ...bad, packetLossPct: null };
    expect(ctrl.evaluate(bad)).toMatchObject({ level: "conserve_video", shouldPauseExternalHd: true });
    expect(ctrl.evaluate(bad).level).toBe("conserve_video"); // no imaginary local camera to downgrade
    ctrl.evaluate(good);
    for (let i = 0; i < 5; i++) expect(ctrl.evaluate(unknown).shouldPauseExternalHd).toBe(true);
    expect(ctrl.evaluate(good).shouldPauseExternalHd).toBe(true);
    expect(ctrl.evaluate(good)).toMatchObject({ level: "normal", shouldPauseExternalHd: false });
  });

});

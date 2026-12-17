import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallError, CallManager } from "../call-manager.js";

describe("CallManager authoritative state machine", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("handles initiate -> accept -> switch mode (voice -> video -> external) -> hangup and enforces single-room busy lock", () => {
    const endedCalls: string[] = [];
    const incomingCalls: string[] = [];

    const mgr = new CallManager(
      { ringTimeoutMs: 45_000, peerDisconnectGraceMs: 15_000 },
      {
        onCallStateChanged: () => {},
        onCallEnded: (c) => endedCalls.push(`${c.id}:${c.endReason}`),
        onIncomingCall: (c) => incomingCalls.push(c.id),
      },
    );

    // Before answer, call media is NOT authorized
    const call = mgr.initiate("dad", "voice");
    expect(call.status).toBe("ringing");
    expect(call.calleeRole).toBe("home");
    expect(call.media.dadVideoEnabled).toBe(false);
    expect(mgr.isMediaAuthorizedForRole("dad")).toBe(false);
    expect(incomingCalls).toEqual([call.id]);

    // Second concurrent call rejected with BUSY
    expect(() => mgr.initiate("home", "video")).toThrowError(CallError);
    try {
      mgr.initiate("home", "video");
    } catch (err) {
      expect((err as CallError).code).toBe("BUSY");
    }

    // Caller cannot accept own call
    expect(() => mgr.accept("dad", call.id)).toThrowError(CallError);

    // Callee accepts -> active + media authorized for both
    const active = mgr.accept("home", call.id);
    expect(active.status).toBe("active");
    expect(active.answeredAt).not.toBeNull();
    expect(mgr.isMediaAuthorizedForRole("dad")).toBe(true);
    expect(mgr.isMediaAuthorizedForRole("home")).toBe(true);

    // Upgrade voice -> video -> external camera mode
    const videoCall = mgr.switchMode("dad", call.id, "video");
    expect(videoCall.media.dadVideoEnabled).toBe(true);
    expect(videoCall.media.homeVideoEnabled).toBe(true);

    const extCall = mgr.switchMode("home", call.id, "external");
    expect(extCall.media.pocket4Preferred).toBe(true);
    expect(extCall.media.dadVideoEnabled).toBe(false);
    expect(extCall.media.homeVideoEnabled).toBe(false);

    // Media mute toggle
    const muted = mgr.updateMediaFlags("dad", call.id, { audioMuted: true });
    expect(muted.media.dadAudioMuted).toBe(true);

    // Hangup ends session and revokes media auth
    mgr.hangup("home", call.id);
    expect(mgr.currentCall).toBeNull();
    expect(mgr.isMediaAuthorizedForRole("dad")).toBe(false);
    expect(endedCalls).toEqual([`${call.id}:hangup`]);
  });

  it("retries transient unknown media status and caps consecutive unknown results", async () => {
    const probe = vi.fn<() => Promise<boolean | null>>()
      .mockRejectedValueOnce(new Error("control API temporarily unavailable"))
      .mockResolvedValueOnce(true)
      .mockResolvedValue(null);
    const ended = vi.fn();
    const mgr = new CallManager(
      { ringTimeoutMs: 45_000, peerDisconnectGraceMs: 5_000, bothPeersDisconnectGraceMs: 20_000 },
      { onCallStateChanged: () => {}, onCallEnded: ended, isMediaPlaneAlive: probe },
    );
    const call = mgr.initiate("dad", "voice");
    mgr.accept("home", call.id);
    mgr.handlePeerDisconnected("dad");
    mgr.handlePeerDisconnected("home");

    await vi.advanceTimersByTimeAsync(20_000);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(mgr.currentCall?.id).toBe(call.id);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(mgr.currentCall?.id).toBe(call.id);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(probe).toHaveBeenCalledTimes(4);
    expect(mgr.currentCall?.id).toBe(call.id);
    await vi.advanceTimersByTimeAsync(1);
    expect(probe).toHaveBeenCalledTimes(5);
    expect(mgr.currentCall).toBeNull();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("triggers missed call on ring timeout and keeps active call alive across single-peer iOS lock-screen WS disconnect while expiring orphan both-peer disconnect", () => {
    const missed: string[] = [];
    const reasons: string[] = [];

    const mgr = new CallManager(
      {
        ringTimeoutMs: 5000,
        peerDisconnectGraceMs: 4000,
        activeCallSinglePeerDisconnectGraceMs: 3_600_000, // 1h
        bothPeersDisconnectGraceMs: 60_000, // 60s
      },
      {
        onCallStateChanged: () => {},
        onCallEnded: (c) => reasons.push(String(c.endReason)),
        onMissedCall: (c) => missed.push(c.id),
      },
    );

    // 1. Ring timeout -> missed call
    const c1 = mgr.initiate("dad", "video");
    vi.advanceTimersByTime(5000);
    expect(mgr.currentCall).toBeNull();
    expect(missed).toEqual([c1.id]);
    expect(reasons).toEqual(["timeout"]);

    // 2. Single-peer WS drop (e.g. iPhone locked for 30 min) MUST NOT terminate active call
    const c2 = mgr.initiate("home", "voice");
    mgr.accept("dad", c2.id);
    mgr.handlePeerDisconnected("dad");
    expect(mgr.currentCall?.status).toBe("active");

    vi.advanceTimersByTime(30 * 60 * 1000);
    expect(mgr.currentCall?.id).toBe(c2.id);
    expect(mgr.isMediaAuthorizedForRole("dad")).toBe(true);
    expect(mgr.isMediaAuthorizedForRole("home")).toBe(true);

    // Unlocking iPhone and reconnecting WS keeps the exact same CallSession
    mgr.handlePeerReconnected("dad");
    expect(mgr.currentCall?.id).toBe(c2.id);
    expect(mgr.currentCall?.status).toBe("active");

    // 3. Both peers simultaneously disconnected -> enters reconnecting and cleans up after orphan grace (60s)
    mgr.handlePeerDisconnected("dad");
    mgr.handlePeerDisconnected("home");
    expect(mgr.currentCall?.status).toBe("reconnecting");

    vi.advanceTimersByTime(30_000);
    expect(mgr.currentCall?.id).toBe(c2.id);
    vi.advanceTimersByTime(31_000);
    expect(mgr.currentCall).toBeNull();
    expect(reasons).toEqual(["timeout", "peer_disconnected"]);
  });
});

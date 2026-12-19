import type {
  CallEndReason,
  CallHistoryEntry,
  CallMediaFlags,
  CallMode,
  CallSessionSnapshot,
  MemberRole,
} from "@pocketfamily/shared";
import { randomToken } from "./crypto.js";

export interface AuthorizedCallContext {
  callId: string;
  generation: number;
}

export interface CallManagerHooks {
  onCallStateChanged: (call: CallSessionSnapshot | null) => void;
  onCallEnded: (endedCall: CallSessionSnapshot, historyEntry: CallHistoryEntry) => void;
  onIncomingCall?: (call: CallSessionSnapshot) => void;
  onMissedCall?: (call: CallSessionSnapshot) => void;
  /**
   * Optional independent Media Plane liveness probe (e.g., MediaMtxApiClient.hasActiveCallMedia).
   * When both WebSockets disconnect simultaneously (e.g., both iPhones locked), returning `true`
   * keeps the active call alive while SRTP transport remains healthy on MediaMTX.
   */
  isMediaPlaneAlive?: () => Promise<boolean | null>;
}

export interface CallManagerConfig {
  ringTimeoutMs: number;
  peerDisconnectGraceMs: number;
  /**
   * How long an already-active call stays alive when ONLY ONE participant's WebSocket drops
   * (e.g. iOS Safari/PWA suspends WS while locked even though WebRTC SRTP audio keeps flowing).
   * Defaults to 2 hours (7,200,000 ms) so Control Plane WS drop NEVER kills active Audio Plane.
   */
  activeCallSinglePeerDisconnectGraceMs?: number;
  /**
   * Orphan check/expiration interval when BOTH participants' WebSockets are simultaneously disconnected.
   * Defaults to max(peerDisconnectGraceMs, 120_000) unless overridden.
   */
  bothPeersDisconnectGraceMs?: number;
}

interface CallAttempt {
  id: string;
  deviceId: string;
}

const MAX_UNKNOWN_MEDIA_RETRIES = 2;
const UNKNOWN_MEDIA_RETRY_MS = 10_000;

interface BoundDisconnectTimer {
  timer: ReturnType<typeof setTimeout>;
  callId: string;
  expectedPhase: "ringing" | "active";
}

function defaultMediaFlags(mode: CallMode): CallMediaFlags {
  if (mode === "voice") {
    return {
      dadAudioMuted: false,
      dadVideoEnabled: false,
      homeAudioMuted: false,
      homeVideoEnabled: false,
      pocket4Preferred: false,
    };
  }
  if (mode === "external") {
    return {
      dadAudioMuted: false,
      dadVideoEnabled: false,
      homeAudioMuted: false,
      homeVideoEnabled: false,
      pocket4Preferred: true,
    };
  }
  return {
    dadAudioMuted: false,
    dadVideoEnabled: true,
    homeAudioMuted: false,
    homeVideoEnabled: true,
    pocket4Preferred: false,
  };
}

export class CallError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Authoritative single-room Call Session state machine.
 * Completely decoupled from WebRTC peer connection lifecycles so media rebuilds
 * or Pocket 4 drops never prematurely end the business call.
 */
export class CallManager {
  private readonly config: CallManagerConfig;
  private readonly hooks: CallManagerHooks;

  private activeCall: CallSessionSnapshot | null = null;
  private callAttempt: CallAttempt | null = null;
  private generation = 0;
  private ringTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectTimers = new Map<MemberRole, BoundDisconnectTimer>();
  private disconnectedRoles = new Set<MemberRole>();
  private orphanEpoch = 0;
  private orphanTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(config: CallManagerConfig, hooks: CallManagerHooks) {
    this.config = config;
    this.hooks = hooks;
  }

  get currentCall(): CallSessionSnapshot | null {
    return this.activeCall ? { ...this.activeCall, media: { ...this.activeCall.media } } : null;
  }

  /** Keep the originator correlation ID out of the peer snapshot and call history. */
  currentCallForDevice(deviceId?: string): CallSessionSnapshot | null {
    const call = this.currentCall;
    return call && this.callAttempt && this.callAttempt.deviceId === deviceId
      ? { ...call, attemptId: this.callAttempt.id }
      : call;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  /**
   * Transaction-safe call authorization context (callId + monotonic generation).
   * Used by RtcSignalingProxy to reject stale in-flight WHIP/WHEP POSTs after hangup or new call.
   */
  getAuthorizedCallContext(role: MemberRole): AuthorizedCallContext | null {
    if (!this.activeCall) {
      return null;
    }
    const status = this.activeCall.status;
    if (status === "connecting" || status === "active" || status === "reconnecting") {
      if (this.activeCall.callerRole === role || this.activeCall.calleeRole === role) {
        return { callId: this.activeCall.id, generation: this.generation };
      }
    }
    return null;
  }

  /**
   * Whether call/* WHIP/WHEP media signaling is currently authorized.
   */
  isMediaAuthorizedForRole(role: MemberRole): boolean {
    return this.getAuthorizedCallContext(role) !== null;
  }

  initiate(
    callerRole: MemberRole, mode: CallMode, nowMs = Date.now(), attempt?: CallAttempt,
  ): CallSessionSnapshot {
    if (this.activeCall) {
      if (attempt && this.callAttempt?.id === attempt.id &&
          this.callAttempt.deviceId === attempt.deviceId && this.activeCall.callerRole === callerRole) {
        return this.currentCallForDevice(attempt.deviceId)!;
      }
      throw new CallError("BUSY", "Another call session is already active or ringing");
    }

    this.generation += 1;
    this.clearAllDisconnectTimers();
    const calleeRole: MemberRole = callerRole === "dad" ? "home" : "dad";
    const call: CallSessionSnapshot = {
      id: randomToken(12),
      mode,
      status: "ringing",
      callerRole,
      calleeRole,
      createdAt: nowMs,
      answeredAt: null,
      endedAt: null,
      endReason: null,
      media: defaultMediaFlags(mode),
    };

    this.activeCall = call;
    this.callAttempt = attempt ?? null;
    this.startRingTimer(call.id);
    this.hooks.onCallStateChanged(this.currentCall);
    this.hooks.onIncomingCall?.(this.currentCall!);
    return this.currentCall!;
  }

  accept(actorRole: MemberRole, callId: string, nowMs = Date.now()): CallSessionSnapshot {
    const call = this.requireCall(callId);
    if (call.status !== "ringing") {
      throw new CallError("INVALID_STATE", `Cannot accept call in state ${call.status}`);
    }
    if (call.calleeRole !== actorRole) {
      throw new CallError("FORBIDDEN", "Only the callee can accept an incoming call");
    }

    this.clearRingTimer();
    call.status = "active";
    call.answeredAt = nowMs;

    // CRITICAL FSM FIX: Clear any ringing-phase 5s cancel timer so an already-accepted call
    // is NEVER killed by a stale ringing timer! Re-evaluate active disconnect policy for any
    // role that happened to disconnect during ringing (e.g., caller locked/dropped briefly).
    const previouslyDisconnected = Array.from(this.disconnectedRoles);
    for (const [role, entry] of this.disconnectTimers) {
      if (entry.expectedPhase === "ringing") {
        clearTimeout(entry.timer);
        this.disconnectTimers.delete(role);
      }
    }
    this.disconnectedRoles.clear();
    this.clearOrphanTimer();

    for (const role of previouslyDisconnected) {
      if (role !== actorRole) {
        this.applyActiveDisconnectPolicy(role);
      }
    }

    this.hooks.onCallStateChanged(this.currentCall);
    return this.currentCall!;
  }

  reject(actorRole: MemberRole, callId: string, nowMs = Date.now()): CallSessionSnapshot {
    const call = this.requireCall(callId);
    if (call.status !== "ringing") {
      throw new CallError("INVALID_STATE", `Cannot reject call in state ${call.status}`);
    }
    if (call.calleeRole !== actorRole) {
      throw new CallError("FORBIDDEN", "Only the callee can reject an incoming call");
    }
    return this.terminate("rejected", nowMs);
  }

  cancel(actorRole: MemberRole, callId: string, nowMs = Date.now()): CallSessionSnapshot {
    const call = this.requireCall(callId);
    if (call.status !== "ringing") {
      throw new CallError("INVALID_STATE", `Cannot cancel call in state ${call.status}`);
    }
    if (call.callerRole !== actorRole) {
      throw new CallError("FORBIDDEN", "Only the caller can cancel an outgoing call");
    }
    return this.terminate("cancelled", nowMs);
  }

  cancelAttempt(actorRole: MemberRole, deviceId: string, attemptId: string): void {
    if (!this.activeCall || this.activeCall.callerRole !== actorRole ||
        this.callAttempt?.deviceId !== deviceId || this.callAttempt.id !== attemptId) return;
    this.hangup(actorRole, this.activeCall.id);
  }

  hangup(actorRole: MemberRole, callId: string, nowMs = Date.now()): CallSessionSnapshot {
    const call = this.requireCall(callId);
    if (call.callerRole !== actorRole && call.calleeRole !== actorRole) {
      throw new CallError("FORBIDDEN", "Not a participant of this call");
    }
    const reason: CallEndReason =
      call.status === "ringing"
        ? call.callerRole === actorRole
          ? "cancelled"
          : "rejected"
        : "hangup";
    return this.terminate(reason, nowMs);
  }

  switchMode(actorRole: MemberRole, callId: string, mode: CallMode): CallSessionSnapshot {
    const call = this.requireCall(callId);
    if (call.callerRole !== actorRole && call.calleeRole !== actorRole) {
      throw new CallError("FORBIDDEN", "Not a participant of this call");
    }
    if (call.status !== "active" && call.status !== "reconnecting") {
      throw new CallError("INVALID_STATE", "Can only switch mode during an active call");
    }

    call.mode = mode;
    if (mode === "voice") {
      call.media.dadVideoEnabled = false;
      call.media.homeVideoEnabled = false;
      call.media.pocket4Preferred = false;
    } else if (mode === "video") {
      call.media.dadVideoEnabled = true;
      call.media.homeVideoEnabled = true;
      call.media.pocket4Preferred = false;
    } else if (mode === "external") {
      call.media.dadVideoEnabled = false;
      call.media.homeVideoEnabled = false;
      call.media.pocket4Preferred = true;
    }

    this.hooks.onCallStateChanged(this.currentCall);
    return this.currentCall!;
  }

  updateMediaFlags(
    actorRole: MemberRole,
    callId: string,
    patch: { audioMuted?: boolean; videoEnabled?: boolean },
  ): CallSessionSnapshot {
    const call = this.requireCall(callId);
    if (call.callerRole !== actorRole && call.calleeRole !== actorRole) {
      throw new CallError("FORBIDDEN", "Not a participant of this call");
    }
    if (actorRole === "dad") {
      if (typeof patch.audioMuted === "boolean") call.media.dadAudioMuted = patch.audioMuted;
      if (typeof patch.videoEnabled === "boolean") call.media.dadVideoEnabled = patch.videoEnabled;
    } else {
      if (typeof patch.audioMuted === "boolean") call.media.homeAudioMuted = patch.audioMuted;
      if (typeof patch.videoEnabled === "boolean") call.media.homeVideoEnabled = patch.videoEnabled;
    }

    this.hooks.onCallStateChanged(this.currentCall);
    return this.currentCall!;
  }

  /**
   * Handle abnormal WebSocket disconnect of a participant.
   *
   * Architectural invariant (Control Plane != Audio Plane):
   * - During `ringing`: short grace (<=5s) cancels unanswered outgoing call.
   * - During `active` / `reconnecting`: a single-party WS disconnect (e.g. iPhone locked in pocket
   *   while WebRTC UDP audio keeps running) MUST NOT kill the call after 15s! Keep the call active
   *   with a long session expiration window (default 2h) while the peer remains connected, and use
   *   a shorter orphan timer only when BOTH WebSockets are offline simultaneously.
   */
  handlePeerDisconnected(role: MemberRole): void {
    if (!this.activeCall) {
      return;
    }
    const call = this.activeCall;

    // If caller drops before callee answers, cancel after short grace (bound strictly to "ringing" phase!)
    if (call.status === "ringing" && call.callerRole === role) {
      this.disconnectedRoles.add(role);
      this.startDisconnectTimer(
        role,
        Math.min(5000, this.config.peerDisconnectGraceMs),
        "cancelled",
        "ringing",
      );
      return;
    }

    if (call.status === "active" || call.status === "reconnecting") {
      this.applyActiveDisconnectPolicy(role);
    }
  }

  handlePeerReconnected(role: MemberRole): void {
    this.disconnectedRoles.delete(role);
    const entry = this.disconnectTimers.get(role);
    if (entry) {
      clearTimeout(entry.timer);
      this.disconnectTimers.delete(role);
    }
    this.clearOrphanTimer();
    if (this.activeCall && this.activeCall.status === "reconnecting") {
      this.activeCall.status = "active";
      this.hooks.onCallStateChanged(this.currentCall);
    }
  }

  forceTerminate(reason: CallEndReason, nowMs = Date.now()): CallSessionSnapshot | null {
    if (!this.activeCall) {
      return null;
    }
    return this.terminate(reason, nowMs);
  }

  dispose(): void {
    this.clearRingTimer();
    this.clearAllDisconnectTimers();
    this.activeCall = null;
    this.callAttempt = null;
  }

  private requireCall(callId: string): CallSessionSnapshot {
    if (!this.activeCall || this.activeCall.id !== callId) {
      throw new CallError("NOT_FOUND", "Call session not found");
    }
    return this.activeCall;
  }

  private startRingTimer(callId: string): void {
    this.clearRingTimer();
    this.ringTimer = setTimeout(() => {
      this.ringTimer = null;
      if (this.activeCall && this.activeCall.id === callId && this.activeCall.status === "ringing") {
        const ended = this.terminate("timeout", Date.now());
        this.hooks.onMissedCall?.(ended);
      }
    }, this.config.ringTimeoutMs);
  }

  private clearRingTimer(): void {
    if (this.ringTimer !== null) {
      clearTimeout(this.ringTimer);
      this.ringTimer = null;
    }
  }

  private applyActiveDisconnectPolicy(role: MemberRole): void {
    if (!this.activeCall) return;
    this.disconnectedRoles.add(role);
    const singlePeerGrace =
      this.config.activeCallSinglePeerDisconnectGraceMs ?? 2 * 60 * 60 * 1000;
    const bothPeersGrace =
      this.config.bothPeersDisconnectGraceMs ??
      Math.max(this.config.peerDisconnectGraceMs, 120_000);

    // Keep single-peer timeout generous so iOS lock-screen WS suspension never kills live audio
    this.startDisconnectTimer(role, singlePeerGrace, "peer_disconnected", "active");

    if (this.disconnectedRoles.has("dad") && this.disconnectedRoles.has("home")) {
      // Both control-plane sockets are offline -> start Media-Plane-aware orphan check
      this.activeCall.status = "reconnecting";
      this.hooks.onCallStateChanged(this.currentCall);
      this.startOrphanTimer(bothPeersGrace);
    }
  }

  private startDisconnectTimer(
    role: MemberRole,
    ms: number,
    reason: CallEndReason,
    expectedPhase: "ringing" | "active",
  ): void {
    const existing = this.disconnectTimers.get(role);
    if (existing) {
      clearTimeout(existing.timer);
    }
    const callId = this.activeCall?.id;
    if (!callId) return;
    const timer = setTimeout(() => {
      this.disconnectTimers.delete(role);
      if (!this.activeCall || this.activeCall.id !== callId) {
        return;
      }
      const inExpectedPhase =
        expectedPhase === "ringing"
          ? this.activeCall.status === "ringing"
          : this.activeCall.status === "active" || this.activeCall.status === "reconnecting";
      if (!inExpectedPhase) {
        return;
      }
      this.terminate(reason, Date.now());
    }, ms);
    this.disconnectTimers.set(role, { timer, callId, expectedPhase });
  }

  private clearAllDisconnectTimers(): void {
    for (const entry of this.disconnectTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.disconnectTimers.clear();
    this.disconnectedRoles.clear();
    this.clearOrphanTimer();
  }

  private startOrphanTimer(ms: number, unknownRetries = 0, delayMs = ms): void {
    this.clearOrphanTimer();
    const epoch = this.orphanEpoch;
    const callId = this.activeCall?.id;
    if (!callId) return;

    const onOrphanTick = () => {
      if (epoch !== this.orphanEpoch) return;
      this.orphanTimer = null;
      if (
        !this.activeCall ||
        this.activeCall.id !== callId ||
        !(this.disconnectedRoles.has("dad") && this.disconnectedRoles.has("home"))
      ) {
        return;
      }

      if (!this.hooks.isMediaPlaneAlive) {
        this.terminate("peer_disconnected", Date.now());
        return;
      }

      // A control API error says nothing about SRTP. Retry a bounded number of times
      // so a brief MediaMTX control-plane outage cannot sever a healthy call.
      const probe = this.hooks.isMediaPlaneAlive;
      void Promise.resolve().then(() => probe()).catch(() => null).then((alive) => {
        if (epoch !== this.orphanEpoch || this.activeCall?.id !== callId ||
            !this.disconnectedRoles.has("dad") || !this.disconnectedRoles.has("home")) return;
        if (alive === true) {
          this.startOrphanTimer(ms);
        } else if (alive === null && unknownRetries < MAX_UNKNOWN_MEDIA_RETRIES) {
          this.startOrphanTimer(ms, unknownRetries + 1, Math.min(ms, UNKNOWN_MEDIA_RETRY_MS));
        } else {
          this.terminate("peer_disconnected", Date.now());
        }
      });
    };

    this.orphanTimer = setTimeout(onOrphanTick, delayMs);
  }

  private clearOrphanTimer(): void {
    // Invalidate any in-flight probe, even after the timer has fired.
    this.orphanEpoch += 1;
    if (this.orphanTimer !== null) {
      clearTimeout(this.orphanTimer);
      this.orphanTimer = null;
    }
  }

  private terminate(reason: CallEndReason, nowMs: number): CallSessionSnapshot {
    this.generation += 1;
    this.clearRingTimer();
    this.clearAllDisconnectTimers();

    const ended: CallSessionSnapshot = {
      ...this.activeCall!,
      status: "ended",
      endedAt: nowMs,
      endReason: reason,
      media: { ...this.activeCall!.media },
    };
    this.activeCall = null;
    this.callAttempt = null;

    const historyEntry: CallHistoryEntry = {
      id: ended.id,
      mode: ended.mode,
      callerRole: ended.callerRole,
      calleeRole: ended.calleeRole,
      startedAt: ended.createdAt,
      answeredAt: ended.answeredAt,
      endedAt: nowMs,
      endReason: reason,
      missed: ended.answeredAt === null && (reason === "timeout" || reason === "cancelled"),
    };

    this.hooks.onCallStateChanged(null);
    this.hooks.onCallEnded(ended, historyEntry);
    return ended;
  }
}

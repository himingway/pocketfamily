import type { WebSocket } from "ws";
import type {
  CallMode,
  ClientWsMessage,
  MemberRole,
  PresenceSnapshot,
  ServerWsMessage,
} from "@pocketfamily/shared";
import { CallError, type CallManager } from "./call-manager.js";
import type { PocketFamilyDb } from "./db.js";
import type { MediaMtxApiClient } from "./mediamtx-client.js";
import type { RtcSignalingProxy } from "./rtc-proxy.js";

interface ConnectedClient {
  socket: WebSocket;
  deviceId: string;
  role: MemberRole;
  connectedAt: number;
  voiceOnly: boolean;
  responsive: boolean;
}

export interface WsHubOptions {
  db: PocketFamilyDb;
  callManager: CallManager;
  rtcProxy: RtcSignalingProxy;
  mediamtxApi: MediaMtxApiClient;
}

function isCallAttemptId(value: unknown): value is string {
  return typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
}

function isCallMode(value: unknown): value is CallMode {
  return value === "external" || value === "video" || value === "voice";
}

/**
 * WebSocket signaling & presence hub.
 * Enforces single active connection per role (dad/home): duplicate login gracefully
 * preempts the stale socket and cleans up its residual MediaMTX WHIP/WHEP sessions.
 */
export class WsHub {
  private readonly db: PocketFamilyDb;
  private readonly callManager: CallManager;
  private readonly rtcProxy: RtcSignalingProxy;
  private readonly mediamtxApi: MediaMtxApiClient;

  private readonly clients = new Map<MemberRole, ConnectedClient>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly lastDeviceByRole = new Map<MemberRole, string>();
  private readonly lastDeviceTouchAt = new Map<string, number>();

  constructor(options: WsHubOptions) {
    this.db = options.db;
    this.callManager = options.callManager;
    this.rtcProxy = options.rtcProxy;
    this.mediamtxApi = options.mediamtxApi;
  }

  getPresenceSnapshot(deviceId?: string): PresenceSnapshot {
    const p4 = this.mediamtxApi.pocket4Status;
    return {
      dadOnline: this.clients.has("dad"),
      homeOnline: this.clients.has("home"),
      pocket4Online: p4.online,
      pocket4ReadySince: p4.readySince,
      dadVoiceOnly: this.clients.get("dad")?.voiceOnly ?? false,
      homeVoiceOnly: this.clients.get("home")?.voiceOnly ?? false,
      capabilities: { callAttemptId: true },
      activeCall: this.callManager.currentCallForDevice(deviceId),
      serverTime: Date.now(),
    };
  }

  registerConnection(socket: WebSocket, deviceId: string, role: MemberRole, voiceOnly = false): void {
    const existing = this.clients.get(role);
    if (existing) {
      this.send(existing.socket, {
        type: "session:replaced",
        reason: "Another device signed in with the same family role",
      });
      // Remove before closing so its close handler does not trigger peer disconnect grace
      this.clients.delete(role);
      try {
        existing.socket.close(4001, "session replaced");
      } catch {
        // Ignore close error
      }
      if (existing.deviceId !== deviceId) {
        void this.rtcProxy.cleanupDeviceSessions(existing.deviceId);
      }
    }

    const entry: ConnectedClient = {
      socket,
      deviceId,
      role,
      connectedAt: Date.now(),
      voiceOnly,
      responsive: true,
    };
    this.clients.set(role, entry);
    this.lastDeviceByRole.set(role, deviceId);
    this.db.touchDevice(deviceId);
    this.callManager.handlePeerReconnected(role);

    socket.on("pong", () => { entry.responsive = true; });
    this.startHeartbeat();
    socket.on("message", (raw: Buffer | string) => {
      this.handleMessage(entry, raw.toString("utf8"));
    });

    socket.on("error", () => {
      try {
        socket.terminate();
      } catch {
        // Ignore socket termination errors
      }
    });

    socket.on("close", () => {
      if (this.clients.get(role) === entry) {
        this.clients.delete(role);
        this.callManager.handlePeerDisconnected(role);
        this.broadcastPresence();
        if (this.clients.size === 0) this.stopHeartbeat();
      }
    });

    this.broadcastPresence();
  }

  disconnectDevice(
    deviceId: string,
    reason = "device revoked",
    knownRole?: MemberRole,
  ): void {
    let terminatedActiveCall = false;
    let affectedRole: MemberRole | undefined = knownRole;

    for (const [role, client] of this.clients) {
      if (client.deviceId === deviceId) {
        affectedRole = role;
        this.clients.delete(role);
        this.send(client.socket, { type: "session:replaced", reason });
        try {
          client.socket.close(4003, reason);
        } catch {
          // Ignore
        }
      }
    }

    // Even if the revoked device's WS was ALREADY closed (e.g., locked iPhone in pocket!),
    // immediately terminate any active/ringing call unless another active device holds that role.
    if (!affectedRole) {
      affectedRole = this.db.getDeviceById(deviceId)?.role;
    }
    const call = this.callManager.currentCall;
    if (
      call &&
      affectedRole &&
      (call.callerRole === affectedRole || call.calleeRole === affectedRole)
    ) {
      const owner = this.clients.get(affectedRole)?.deviceId ?? this.lastDeviceByRole.get(affectedRole);
      if (owner === deviceId) {
        this.callManager.forceTerminate("hangup");
        terminatedActiveCall = true;
      }
    }

    if (affectedRole && this.lastDeviceByRole.get(affectedRole) === deviceId) {
      this.lastDeviceByRole.delete(affectedRole);
    }
    if (!terminatedActiveCall) this.broadcastPresence();
    if (this.clients.size === 0) this.stopHeartbeat();
  }

  broadcastPresence(): void {
    for (const client of this.clients.values()) {
      this.send(client.socket, { type: "presence:sync", presence: this.getPresenceSnapshot(client.deviceId) });
    }
  }

  broadcastCallState(): void {
    for (const client of this.clients.values()) {
      this.send(client.socket, { type: "call:state", call: this.callManager.currentCallForDevice(client.deviceId) });
    }
    this.broadcastPresence();
  }

  broadcastCallEnded(endedCall: NonNullable<PresenceSnapshot["activeCall"]>): void {
    this.broadcast({
      type: "call:ended",
      call: endedCall,
    });
    this.broadcastPresence();
  }

  closeAll(): void {
    this.stopHeartbeat();
    for (const client of this.clients.values()) {
      try {
        client.socket.close(1001, "server shutting down");
      } catch {
        // Ignore
      }
    }
    this.clients.clear();
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null) return;
    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients.values()) {
        if (client.socket.readyState !== 1) continue; // WebSocket.OPEN
        if (!client.responsive) {
          client.socket.terminate();
          continue;
        }
        client.responsive = false;
        client.socket.ping(undefined, false, (error) => {
          if (error) client.socket.terminate();
        });
      }
    }, 30_000);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private handleMessage(client: ConnectedClient, raw: string): void {
    // CRITICAL SECURITY CHECK (M6.5):
    // Ignore frames arriving on a superseded/replaced socket before TCP close finishes,
    // and reject messages from any device that has been revoked since WS upgrade.
    if (this.clients.get(client.role) !== client) {
      return;
    }
    if (!this.db.getActiveDevice(client.deviceId)) {
      this.disconnectDevice(client.deviceId, "device revoked", client.role);
      return;
    }

    let parsed: ClientWsMessage;
    try {
      parsed = JSON.parse(raw) as ClientWsMessage;
    } catch {
      this.send(client.socket, {
        type: "error",
        code: "BAD_JSON",
        message: "Malformed WebSocket JSON message",
      });
      return;
    }

    if (!parsed || typeof parsed.type !== "string") {
      this.send(client.socket, {
        type: "error",
        code: "INVALID_MESSAGE",
        message: "Missing message type",
      });
      return;
    }

    try {
      switch (parsed.type) {
        case "ping": {
          const now = Date.now();
          const lastTouch = this.lastDeviceTouchAt.get(client.deviceId) ?? 0;
          if (now - lastTouch >= 30_000) {
            this.lastDeviceTouchAt.set(client.deviceId, now);
            this.db.touchDevice(client.deviceId);
          }
          this.send(client.socket, {
            type: "pong",
            ts: typeof parsed.ts === "number" ? parsed.ts : now,
            serverTime: now,
          });
          break;
        }

        case "call:initiate":
          if (!isCallMode(parsed.mode)) {
            throw new CallError("INVALID_MODE", "Call mode must be external, video, or voice");
          }
          if (parsed.attemptId !== undefined && !isCallAttemptId(parsed.attemptId)) {
            throw new CallError("INVALID_ARGUMENT", "attemptId must be a UUID");
          }
          this.callManager.initiate(
            client.role, this.compatibleMode(parsed.mode), Date.now(),
            parsed.attemptId ? { id: parsed.attemptId, deviceId: client.deviceId } : undefined,
          );
          break;

        case "call:cancel_attempt":
          if (!isCallAttemptId(parsed.attemptId)) {
            throw new CallError("INVALID_ARGUMENT", "attemptId must be a UUID");
          }
          this.callManager.cancelAttempt(client.role, client.deviceId, parsed.attemptId);
          this.send(client.socket, { type: "call:attempt_cancelled", attemptId: parsed.attemptId });
          break;

        case "call:accept":
          if (typeof parsed.callId !== "string") {
            throw new CallError("INVALID_ARGUMENT", "callId is required");
          }
          this.callManager.accept(client.role, parsed.callId);
          break;

        case "call:reject":
          if (typeof parsed.callId !== "string") {
            throw new CallError("INVALID_ARGUMENT", "callId is required");
          }
          this.callManager.reject(client.role, parsed.callId);
          break;

        case "call:cancel":
          if (typeof parsed.callId !== "string") {
            throw new CallError("INVALID_ARGUMENT", "callId is required");
          }
          this.callManager.cancel(client.role, parsed.callId);
          break;

        case "call:hangup":
          if (typeof parsed.callId !== "string") {
            throw new CallError("INVALID_ARGUMENT", "callId is required");
          }
          this.callManager.hangup(client.role, parsed.callId);
          break;

        case "call:switch_mode":
          if (typeof parsed.callId !== "string" || !isCallMode(parsed.mode)) {
            throw new CallError("INVALID_ARGUMENT", "Valid callId and mode are required");
          }
          this.callManager.switchMode(client.role, parsed.callId, this.compatibleMode(parsed.mode));
          break;

        case "call:media_state":
          if (typeof parsed.callId !== "string") {
            throw new CallError("INVALID_ARGUMENT", "callId is required");
          }
          this.callManager.updateMediaFlags(client.role, parsed.callId, {
            audioMuted: parsed.audioMuted,
            videoEnabled: parsed.videoEnabled,
          });
          break;

        default:
          this.send(client.socket, {
            type: "error",
            code: "UNKNOWN_TYPE",
            message: "Unsupported WebSocket message type",
          });
      }
    } catch (err) {
      if (err instanceof CallError) {
        this.send(client.socket, {
          type: "error",
          code: err.code,
          message: err.message,
        });
      } else {
        this.send(client.socket, {
          type: "error",
          code: "INTERNAL_ERROR",
          message: "Failed to process signaling message",
        });
      }
    }
  }

  private compatibleMode(requested: CallMode): CallMode {
    return this.clients.get("dad")?.voiceOnly || this.clients.get("home")?.voiceOnly
      ? "voice" : requested;
  }

  private broadcast(message: ServerWsMessage): void {
    for (const client of this.clients.values()) {
      this.send(client.socket, message);
    }
  }

  private send(socket: WebSocket, message: ServerWsMessage): void {
    if (socket.readyState === socket.OPEN) {
      try {
        socket.send(JSON.stringify(message));
      } catch {
        // Ignore send errors on closing sockets
      }
    }
  }
}

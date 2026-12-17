import { ReconnectController } from "@pocketfamily/rtc-core";
import type { ClientWsMessage, ServerWsMessage } from "@pocketfamily/shared";

export interface SignalingWsOptions {
  getAccessToken: () => string | null;
  onRefreshToken: () => Promise<string | null>;
  onAuthRevoked?: () => void;
  onMessage: (msg: ServerWsMessage) => void;
  onConnectionChange: (connected: boolean) => void;
}

const HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_DEADLINE_MS = 10_000;
const OPEN_DEADLINE_MS = 15_000;

export class SignalingWsClient {
  private readonly options: SignalingWsOptions;
  private readonly reconnect = new ReconnectController({
    baseDelayMs: 1000,
    maxDelayMs: 15000,
    maxAttempts: 12,
  });

  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPing: number | null = null;
  private stopped = true;
  private terminalBlock = false;
  private epoch = 0;

  constructor(options: SignalingWsOptions) {
    this.options = options;
  }

  get isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  connect(): void {
    this.stopped = false;
    this.terminalBlock = false;
    this.reconnect.arm();
    void this.openOnce();
  }

  /**
   * Re-establish signaling WebSocket immediately on foreground unlock / pageshow / online
   * without disrupting already-established WebRTC media connections.
   */
  ensureConnected(): void {
    if (this.stopped || this.terminalBlock) {
      return;
    }
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.probe(this.ws);
      return;
    }
    if (this.ws?.readyState === WebSocket.CONNECTING) return;
    this.reconnect.arm();
    void this.openOnce();
  }

  disconnect(): void {
    this.epoch += 1;
    this.stopped = true;
    this.reconnect.stop();
    this.clearPing();
    this.clearOpenTimer();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onmessage = null;
      this.ws.onopen = null;
      try {
        this.ws.close(1000, "client disconnect");
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    this.options.onConnectionChange(false);
  }

  send(msg: ClientWsMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      this.retireUnresponsive(this.ws);
      return false;
    }
  }

  private hasLiveSocket(): boolean {
    return this.ws?.readyState === WebSocket.OPEN || this.ws?.readyState === WebSocket.CONNECTING;
  }

  private async openOnce(): Promise<void> {
    if (this.stopped || this.terminalBlock || this.hasLiveSocket()) return;
    const epoch = this.epoch;
    let token = this.options.getAccessToken();
    if (!token) {
      token = await this.options.onRefreshToken().catch(() => null);
    }
    if (!token || this.stopped || this.terminalBlock || epoch !== this.epoch || this.hasLiveSocket()) return;

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${window.location.host}/ws?token=${encodeURIComponent(token)}`;
    const ws = new WebSocket(url);
    this.ws = ws;
    this.clearOpenTimer();
    this.openTimer = setTimeout(() => this.retireUnresponsive(ws), OPEN_DEADLINE_MS);

    ws.onopen = () => {
      if (this.stopped || this.ws !== ws) return;
      this.clearOpenTimer();
      this.reconnect.resetBackoff();
      this.options.onConnectionChange(true);
      this.startPing(ws);
    };

    ws.onmessage = (evt) => {
      if (this.stopped || this.ws !== ws) return;
      try {
        const msg = JSON.parse(String(evt.data)) as ServerWsMessage;
        if (msg.type === "session:replaced") {
          this.blockReplacedSession();
        } else if (msg.type === "pong" && this.pendingPing !== null && msg.ts === this.pendingPing) {
          this.clearPendingPing();
        }
        this.options.onMessage(msg);
      } catch {
        // Ignore malformed frame
      }
    };

    ws.onclose = (evt) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearPing();
      this.clearOpenTimer();
      this.options.onConnectionChange(false);
      if (!this.terminalBlock && evt.code === 4001 && evt.reason === "session replaced") {
        // The closing frame can survive a network interruption that lost the preceding message.
        this.blockReplacedSession();
        this.options.onMessage({ type: "session:replaced", reason: evt.reason });
        return;
      }
      if (this.stopped || evt.code === 4001 || evt.code === 4003) {
        if (evt.code === 4003) {
          this.stopped = true;
          this.terminalBlock = true;
          this.reconnect.stop();
          this.options.onAuthRevoked?.();
          return;
        }
        // 4001 may be expired JWT; try one refresh unless explicitly replaced/revoked
        if (!this.stopped && evt.code === 4001 && evt.reason !== "session replaced") {
          void this.options.onRefreshToken().catch(() => null).then((nextToken) => {
            if ((nextToken || this.options.getAccessToken()) && epoch === this.epoch &&
                !this.stopped && !this.terminalBlock && !this.hasLiveSocket()) {
              this.reconnect.schedule(() => void this.openOnce());
            }
          });
        }
        return;
      }
      this.reconnect.schedule(() => void this.openOnce());
    };
  }

  private blockReplacedSession(): void {
    this.stopped = true;
    this.terminalBlock = true;
    this.reconnect.stop();
    this.clearPing();
    this.clearOpenTimer();
  }

  private retireUnresponsive(ws: WebSocket): void {
    if (this.stopped || this.terminalBlock || this.ws !== ws) return;
    this.ws = null;
    this.clearPing();
    this.clearOpenTimer();
    this.options.onConnectionChange(false);
    try { ws.close(); } catch { /* stale socket */ }
    // Reconnect signaling only: callers continue to own their healthy media sessions.
    this.reconnect.schedule(() => void this.openOnce());
  }

  private startPing(ws: WebSocket): void {
    this.clearPing();
    this.pingTimer = setInterval(() => this.probe(ws), HEARTBEAT_INTERVAL_MS);
  }

  private isForeground(): boolean {
    return typeof document === "undefined" || document.visibilityState !== "hidden";
  }

  private probe(ws: WebSocket): void {
    if (!this.isForeground() || this.ws !== ws || this.pendingPing !== null ||
        ws.readyState !== WebSocket.OPEN) return;
    const ts = Date.now();
    if (!this.send({ type: "ping", ts })) return;
    this.pendingPing = ts;
    this.pongTimer = setTimeout(() => {
      this.clearPendingPing();
      if (this.isForeground()) this.retireUnresponsive(ws);
    }, HEARTBEAT_DEADLINE_MS);
  }

  private clearPendingPing(): void {
    if (this.pongTimer !== null) clearTimeout(this.pongTimer);
    this.pongTimer = null;
    this.pendingPing = null;
  }

  private clearPing(): void {
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.clearPendingPing();
  }

  private clearOpenTimer(): void {
    if (this.openTimer !== null) clearTimeout(this.openTimer);
    this.openTimer = null;
  }
}

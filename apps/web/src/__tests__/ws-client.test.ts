import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignalingWsClient } from "../services/ws-client";

class Socket {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  static readonly sockets: Socket[] = [];
  readyState = Socket.CONNECTING as number;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  send = vi.fn();
  close = vi.fn();
  constructor(readonly url: string) { Socket.sockets.push(this); }
  open() { this.readyState = Socket.OPEN; this.onopen?.(); }
}

describe("signaling socket ownership", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Socket.sockets.length = 0;
    vi.stubGlobal("WebSocket", Socket);
    vi.stubGlobal("window", { location: { protocol: "https:", host: "example.invalid" } });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("ignores a closing socket's late close after its replacement is open", () => {
    const change = vi.fn();
    const revoked = vi.fn();
    const client = new SignalingWsClient({
      getAccessToken: () => "token", onRefreshToken: async () => null,
      onMessage: vi.fn(), onConnectionChange: change, onAuthRevoked: revoked,
    });
    client.connect();
    const old = Socket.sockets[0];
    old.open();
    old.readyState = 2;
    client.ensureConnected();
    const fresh = Socket.sockets[1];
    fresh.open();
    old.onclose?.({ code: 4003, reason: "old socket" });
    vi.advanceTimersByTime(15_000);
    expect(change.mock.calls).toEqual([[true], [true]]);
    expect(revoked).not.toHaveBeenCalled();
    expect(fresh.send).toHaveBeenCalledOnce();
    expect(Socket.sockets).toHaveLength(2);
    client.disconnect();
  });

  it("does not open duplicate sockets when concurrent token refreshes resolve together", async () => {
    let resolve!: (token: string) => void;
    const token = new Promise<string>((fn) => { resolve = fn; });
    const client = new SignalingWsClient({
      getAccessToken: () => null, onRefreshToken: () => token,
      onMessage: vi.fn(), onConnectionChange: vi.fn(),
    });
    client.connect();
    client.ensureConnected();
    resolve("token");
    await token;
    await Promise.resolve();
    expect(Socket.sockets).toHaveLength(1);
    client.disconnect();
  });
});

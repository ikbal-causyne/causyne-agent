/**
 * Causyne Agent — Blind Relay Client (Node 24 Built-in WebSocket)
 *
 * Connects outbound to a blind WebSocket relay (default `wss://relay.causyne.com`
 * or self-hosted `--relay-url`) using strictly Node.js 24's built-in
 * `globalThis.WebSocket` (zero third-party `ws` dependency).
 *
 * Only opaque binary Noise_IK frames ever traverse this socket.
 */

import crypto from 'node:crypto';
import { FRAME_KEEPALIVE } from './crypto.js';

export const DEFAULT_RELAY_URL = 'wss://relay.causyne.com';
export const MAX_RELAY_FRAME_BYTES = 256 * 1024;
const HOST_CHALLENGE = 0x80;
const HOST_PROOF = 0x81;
const HOST_READY = 0x82;
const PEER_LEFT = 0x83;
const DROP_PEER = 0x84;
const AUTH_TIMEOUT_MS = 10_000;
const MAX_RELAY_OUTBOUND_BYTES = 2 * 1024 * 1024;
const AUTH_CONTEXT = Buffer.from('causyne-relay-host-v1\0');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export interface RelayHostIdentity {
  readonly channelId: string;
  prove(challenge: Buffer): Buffer;
}

export function deriveRelayHostIdentity(hostSecret: Buffer, scope: string): RelayHostIdentity {
  if (hostSecret.length !== 32) throw new Error('Invalid relay host secret');
  const seed = crypto.createHmac('sha256', hostSecret).update('causyne-relay-key-v1\0').update(scope).digest();
  const encodedKey = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privateKey = crypto.createPrivateKey({ key: encodedKey, format: 'der', type: 'pkcs8' });
  seed.fill(0);
  encodedKey.fill(0);
  const publicKey = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  const channelId = crypto.createHash('sha256').update(publicKey).digest('hex');
  return {
    channelId,
    prove(challenge) {
      if (challenge.length !== 32) throw new Error('Invalid relay challenge');
      const transcript = Buffer.concat([AUTH_CONTEXT, Buffer.from(channelId), challenge]);
      return Buffer.concat([Buffer.from([HOST_PROOF]), publicKey, crypto.sign(null, transcript, privateKey)]);
    }
  };
}

export interface RelaySocketLike {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount?: number | undefined;
  send(data: Uint8Array | ArrayBuffer | string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
}

export type RelayWebSocketFactory = (url: string) => RelaySocketLike;

export interface BlindRelayClientOptions {
  readonly relayUrl: string;
  readonly channelId: string;
  readonly role: 'host' | 'client';
  readonly hostIdentity?: RelayHostIdentity | undefined;
  readonly reconnect?: boolean | undefined;
  readonly maxFrameBytes?: number | undefined;
  readonly heartbeatMs?: number | undefined;
  readonly webSocketFactory?: RelayWebSocketFactory | undefined;
  readonly onBinaryFrame: (frame: Buffer) => void;
  readonly onPeerDisconnected?: (() => void) | undefined;
  readonly onStateChange?: ((state: 'connecting' | 'open' | 'closed' | 'error', detail?: string) => void) | undefined;
}

const WS_OPEN = 1;

export function buildRelayEndpoint(relayUrl: string, channelId: string, role: 'host' | 'client'): string {
  const cleanChannel = channelId.trim();
  if (!/^[a-f0-9]{64}$/.test(cleanChannel)) {
    throw new Error('Invalid relay channel identifier');
  }
  const parsed = new URL(relayUrl.trim());
  const local = parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]' || parsed.hostname === 'localhost';
  if ((parsed.protocol !== 'wss:' && !(local && parsed.protocol === 'ws:')) || parsed.username || parsed.password || parsed.hash) {
    throw new Error('Relay URL must use wss://, with ws:// accepted on loopback');
  }
  const pathname = parsed.pathname;
  let end = pathname.length;
  while (end > 0 && pathname[end - 1] === '/') end--;
  const basePath = pathname.slice(0, end);
  parsed.pathname = `${basePath}/v1/channel/${encodeURIComponent(cleanChannel)}`;
  parsed.searchParams.set('role', role);
  return parsed.toString();
}

export class BlindRelayClient {
  private readonly options: BlindRelayClientOptions;
  private readonly maxFrameBytes: number;
  private readonly heartbeatMs: number;
  private readonly endpoint: string;
  private socket: RelaySocketLike | null = null;
  private closed = false;
  private attempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private authTimer: NodeJS.Timeout | null = null;
  private ready = false;

  constructor(options: BlindRelayClientOptions) {
    if (options.role === 'host' && options.hostIdentity?.channelId !== options.channelId) {
      throw new Error('Relay host identity must match its channel');
    }
    this.options = options;
    this.maxFrameBytes = typeof options.maxFrameBytes === 'number' && Number.isFinite(options.maxFrameBytes)
      ? Math.max(4096, Math.min(MAX_RELAY_FRAME_BYTES, Math.round(options.maxFrameBytes)))
      : MAX_RELAY_FRAME_BYTES;
    this.heartbeatMs = typeof options.heartbeatMs === 'number' && Number.isFinite(options.heartbeatMs)
      ? Math.max(5_000, Math.round(options.heartbeatMs))
      : 25_000;
    this.endpoint = buildRelayEndpoint(options.relayUrl, options.channelId, options.role);
  }

  get url(): string {
    return this.endpoint;
  }

  get connected(): boolean {
    return Boolean(this.ready && this.socket && this.socket.readyState === WS_OPEN && !this.closed);
  }

  connect(): void {
    if (this.closed || this.socket) return;
    this.clearTimers();
    this.options.onStateChange?.('connecting');

    const factory: RelayWebSocketFactory = this.options.webSocketFactory ?? ((url) => {
      const WsCtor = globalThis.WebSocket as unknown as new (u: string) => RelaySocketLike;
      if (typeof WsCtor !== 'function') {
        throw new Error('Node.js 24 built-in WebSocket is required');
      }
      return new WsCtor(url);
    });

    let ws: RelaySocketLike;
    try {
      ws = factory(this.endpoint);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.options.onStateChange?.('error', msg);
      this.scheduleReconnect();
      return;
    }

    ws.binaryType = 'arraybuffer';
    this.socket = ws;
    let proofSent = false;

    ws.addEventListener('open', () => {
      if (this.closed || this.socket !== ws) return;
      if (this.options.role === 'host') {
        this.authTimer = setTimeout(() => ws.close(1008), AUTH_TIMEOUT_MS);
        this.authTimer.unref();
      } else {
        this.markReady();
      }
    });

    ws.addEventListener('message', (event: unknown) => {
      if (this.closed || this.socket !== ws) return;
      const data = (event as { data?: unknown })?.data;
      let buf: Buffer | null = null;
      if (data instanceof ArrayBuffer) {
        buf = Buffer.from(data);
      } else if (ArrayBuffer.isView(data)) {
        buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      }
      if (!buf || buf.length === 0 || buf.length > this.maxFrameBytes) return;
      if (!this.ready) {
        if (!proofSent && buf[0] === HOST_CHALLENGE && buf.length === 33 && this.options.hostIdentity) {
          try {
            ws.send(this.options.hostIdentity.prove(buf.subarray(1)));
            proofSent = true;
          } catch {
            ws.close(1008);
          }
        } else if (proofSent && buf[0] === HOST_READY && buf.length === 1) {
          this.markReady();
        } else {
          ws.close(1008);
        }
        return;
      }
      if (this.options.role === 'host' && buf.length === 1 && buf[0] === PEER_LEFT) {
        this.options.onPeerDisconnected?.();
        return;
      }
      if (buf.length === 1 && buf[0] === FRAME_KEEPALIVE) return;
      try {
        this.options.onBinaryFrame(buf);
      } catch {
        // Consumer exceptions must not tear down the relay transport
      }
    });

    ws.addEventListener('error', () => {
      if (this.closed || this.socket !== ws) return;
      this.options.onStateChange?.('error', 'Relay socket error');
    });

    ws.addEventListener('close', () => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.ready = false;
      this.clearTimers();
      this.options.onStateChange?.('closed');
      this.scheduleReconnect();
    });
  }

  sendBinary(frame: Buffer | Uint8Array): boolean {
    if (!this.socket || !this.connected) {
      return false;
    }
    if (frame.byteLength > this.maxFrameBytes) {
      throw new Error(`Outbound relay frame exceeds ${this.maxFrameBytes} bytes`);
    }
    if ((this.socket.bufferedAmount ?? 0) + frame.byteLength > MAX_RELAY_OUTBOUND_BYTES) {
      this.socket.close(1013);
      throw new Error('Relay socket backlog exceeded its limit');
    }
    this.socket.send(frame);
    return true;
  }

  disconnectPeer(): void {
    if (this.options.role === 'host') this.sendBinary(new Uint8Array([DROP_PEER]));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.clearTimers();
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      try {
        ws.close(1000, 'client_closed');
      } catch {
        // ignore close failure
      }
    }
    this.options.onStateChange?.('closed');
  }

  private markReady(): void {
    if (this.authTimer) clearTimeout(this.authTimer);
    this.authTimer = null;
    this.ready = true;
    this.attempt = 0;
    this.options.onStateChange?.('open');
    this.startHeartbeat();
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.connected) return;
      try {
        this.socket?.send(new Uint8Array([FRAME_KEEPALIVE]));
      } catch {
        // close listener will handle reconnect
      }
    }, this.heartbeatMs);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.options.reconnect === false) return;
    const baseMs = Math.min(30_000, 1_000 * Math.pow(2, Math.min(this.attempt, 5)));
    const jitter = Math.floor(baseMs * 0.2 * Math.random());
    this.attempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, baseMs + jitter);
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref();
  }

  private clearTimers(): void {
    this.stopHeartbeat();
    if (this.authTimer) clearTimeout(this.authTimer);
    this.authTimer = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}

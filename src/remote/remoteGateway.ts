/**
 * Causyne Agent — Zero-Knowledge Remote Gateway
 *
 * Bridges authenticated Noise_IK_25519_ChaChaPoly_SHA256 mobile/remote peers
 * to local Causyne Skybridge HTTP endpoints and a multi-workspace ACP Engine v2
 * over either:
 *   1. Direct LAN / Tailscale binary WebSockets (zero third-party `ws` dep), or
 *   2. Outbound Blind Relay WebSocket channels (`wss://relay.causyne.com` or `--relay-url`).
 *
 * Security invariants:
 *   - Explicit foreground opt-in only (`causyne remote start`); never auto-starts on boot.
 *   - Every tunnel frame is Noise_IK authenticated & encrypted end-to-end.
 *   - Every HTTP & ACP request passes strict role-based allowlists (`remotePolicy.ts`).
 *   - Vault API keys, raw Chrome CDP sockets, and host shutdown are permanently blocked.
 *   - Revoking a device drops its active tunnel immediately.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { AcpServer, type AcpLoopFactory } from '../acp/server.js';
import { FrameAcpTransport } from '../acp/transport.js';
import { ACP_ERROR_CODES } from '../acp/protocol.js';
import {
  FRAME_HANDSHAKE_INIT,
  FRAME_KEEPALIVE,
  FRAME_TRANSPORT_DATA,
  processNoiseIKResponder,
  startNoiseIKInitiator,
  type NoiseTransportCipher,
  type X25519KeyPair
} from './crypto.js';
import { RemoteDeviceStore, type HostIdentity, type PairedDeviceRecord } from './deviceStore.js';
import { PairingManager, type PairingTicket } from './pairing.js';
import {
  authorizeRemoteAcp,
  authorizeRemoteHttp,
  scopeRemoteEventPath,
  type RemoteDeviceRole
} from './remotePolicy.js';
import { RemotePushNotifier, validatePushCallbackUrl, type RemotePushPayload } from './pushNotifier.js';
import { acceptLanWebSocketUpgrade, type LanWebSocketConnection } from './lanWsServer.js';
import { BlindRelayClient, MAX_RELAY_FRAME_BYTES, deriveRelayHostIdentity, type RelayHostIdentity, type RelayWebSocketFactory } from './relayClient.js';
import { physicalPath } from '../agent/workspaceBoundary.js';
import {
  MAX_REMOTE_HTTP_REQUEST_BYTES, REMOTE_HTTP_CHUNK_BYTES, RemoteHttpResponseTooLargeError,
  filterRemoteRequestHeaders, filterRemoteResponseHeaders, isRemoteHttpId, openSkybridgeResponse,
  readSkybridgeBody, sendRemoteHttpStream, type RemoteHttpControl, type RemoteHttpOperation,
  type RemoteHttpRequestPayload, type RemoteHttpResponsePayload, type RemoteHttpStreamFrame,
  type RemoteHttpStreamResponse
} from './remoteHttp.js';

export type { RemoteHttpRequestPayload, RemoteHttpResponsePayload, RemoteHttpStreamResponse } from './remoteHttp.js';

export interface RemoteAcpEnvelope {
  readonly kind: 'acp';
  readonly message: Record<string, unknown>;
}

export interface RemotePushRegisterEnvelope {
  readonly kind: 'push_register';
  readonly reqId: string;
  readonly pushCallbackUrl: string | null;
  readonly pushKeyBase64?: string | null | undefined;
}

export interface RemotePingEnvelope {
  readonly kind: 'ping' | 'pong';
  readonly ts: number;
}

export interface RemoteErrorEnvelope {
  readonly kind: 'error';
  readonly reqId?: string | undefined;
  readonly code: number;
  readonly message: string;
}

export type RemoteTunnelEnvelope =
  | RemoteHttpRequestPayload
  | RemoteHttpResponsePayload
  | RemoteHttpStreamFrame
  | RemoteHttpControl
  | RemoteAcpEnvelope
  | RemotePushRegisterEnvelope
  | RemotePingEnvelope
  | RemoteErrorEnvelope;

export interface RemoteHttpDispatchResult {
  readonly status: number;
  readonly headers?: Record<string, string> | undefined;
  readonly body: string;
}

export type RemoteHttpDispatcher = (req: {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string | undefined;
  deviceId: string;
  role: RemoteDeviceRole;
}) => Promise<RemoteHttpDispatchResult>;

export interface RemoteGatewayOptions {
  readonly allowedWorkspaces: string[];
  readonly deviceStore?: RemoteDeviceStore | undefined;
  readonly pairingManager?: PairingManager | undefined;
  readonly skybridgePort?: number | undefined;
  readonly skybridgeToken?: string | undefined;
  readonly skybridgeWorkspace?: string | undefined;
  readonly httpDispatcher?: RemoteHttpDispatcher | undefined;
  readonly acpLoopFactory?: AcpLoopFactory | undefined;
  readonly agentVersion?: string | undefined;
  readonly lanBindHost?: string | undefined;
  readonly lanPort?: number | undefined;
  readonly enableLan?: boolean | undefined;
  readonly relayUrl?: string | undefined;
  readonly enableRelay?: boolean | undefined;
  readonly webSocketFactory?: RelayWebSocketFactory | undefined;
  readonly allowLoopbackPushHttp?: boolean | undefined;
  readonly pushFetchFn?: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
  readonly onDeviceConnected?: ((device: PairedDeviceRecord) => void) | undefined;
  readonly onDeviceDisconnected?: ((deviceId: string) => void) | undefined;
  readonly onDevicePaired?: ((device: PairedDeviceRecord) => void) | undefined;
}

interface ActiveTunnelPeer {
  readonly connId: string;
  readonly device: PairedDeviceRecord;
  readonly transport: NoiseTransportCipher;
  readonly acpTransport: FrameAcpTransport;
  readonly acpServer: AcpServer;
  readonly allowedWorkspaces: ReadonlySet<string>;
  readonly http: Map<string, RemoteHttpOperation>;
  readonly sendBinary: (frame: Buffer) => void;
  readonly closeLink: () => void;
}

const MAX_HTTP_OPERATIONS = 8;
const MAX_LAN_CONNECTIONS = 32;
const LAN_HANDSHAKE_TIMEOUT_MS = 15_000;
const LAN_WS_PATH = '/remote/v1/ws';

// A new pairing can reuse a device ID. An open tunnel only belongs to the
// original grant, even when revocation and re-pairing occur between polls.
function matchesPairing(original: PairedDeviceRecord, current: PairedDeviceRecord | null | undefined): current is PairedDeviceRecord {
  return !!current && !current.revokedAt
    && current.channelId === original.channelId
    && current.publicKeyBase64 === original.publicKeyBase64
    && current.role === original.role
    && current.allowedWorkspaces.length === original.allowedWorkspaces.length
    && current.allowedWorkspaces.every((workspace, i) => workspace === original.allowedWorkspaces[i]);
}

function directLanHost(address: string): string {
  if (address !== '0.0.0.0' && address !== '::') return address;
  const ipv6 = address === '::';
  try {
    for (const entries of Object.values(os.networkInterfaces())) {
      const candidate = entries?.find((entry) => !entry.internal && (ipv6
        ? entry.family === 'IPv6' && entry.scopeid === 0 && /^f[cd]/i.test(entry.address)
        : entry.family === 'IPv4'));
      if (candidate) return candidate.address;
    }
  } catch {
    // Some hosts cannot enumerate interfaces. The bound loopback remains usable.
  }
  return ipv6 ? '::1' : '127.0.0.1';
}

interface PendingHttpStream {
  receive: (frame: RemoteHttpStreamFrame | RemoteHttpResponsePayload) => void;
  fail: (error: Error) => void;
}

export class CausyneRemoteGateway {
  readonly deviceStore: RemoteDeviceStore;
  readonly pairingManager: PairingManager;
  readonly pushNotifier: RemotePushNotifier;
  readonly identity: HostIdentity;
  private readonly options: RemoteGatewayOptions;
  private readonly skybridgeWorkspace: string | null;
  private readonly peers = new Map<string, ActiveTunnelPeer>();
  private readonly relayClients = new Map<string, BlindRelayClient>();
  private readonly lanConnections = new Set<LanWebSocketConnection>();
  private lanServer: http.Server | null = null;
  private boundLanAddress: AddressInfo | null = null;
  private stopDeviceWatch: (() => void) | undefined;
  private closed = false;

  constructor(options: RemoteGatewayOptions) {
    this.options = options;
    const workspace = options.skybridgeWorkspace ?? (options.allowedWorkspaces.length === 1 ? options.allowedWorkspaces[0] : undefined);
    this.skybridgeWorkspace = workspace ? physicalPath(workspace) : null;
    this.deviceStore = options.deviceStore ?? new RemoteDeviceStore();
    this.pairingManager = options.pairingManager ?? new PairingManager();
    this.identity = this.deviceStore.getOrCreateHostIdentity();
    this.pushNotifier = new RemotePushNotifier({
      store: this.deviceStore,
      ...(options.pushFetchFn ? { fetchFn: options.pushFetchFn } : {}),
      allowLoopbackHttp: Boolean(options.allowLoopbackPushHttp)
    });
  }

  get lanPort(): number | null {
    return this.boundLanAddress?.port ?? null;
  }

  get lanWsUrl(): string | null {
    if (!this.boundLanAddress) return null;
    const { address, family, port } = this.boundLanAddress;
    const host = directLanHost(address);
    const authority = family === 'IPv6' ? `[${host}]` : host;
    return URL.parse(`ws://${authority}:${port}${LAN_WS_PATH}`)?.href ?? null;
  }

  connectedDeviceIds(): Set<string> {
    const ids = new Set<string>();
    for (const peer of this.peers.values()) {
      ids.add(peer.device.deviceId);
    }
    return ids;
  }

  createPairingTicket(opts: {
    role?: RemoteDeviceRole | undefined;
    ttlMs?: number | undefined;
    lanUrlOverride?: string | undefined;
  } = {}): PairingTicket {
    return this.pairingManager.createTicket({
      hostPublicKey: this.identity.keyPair.publicKey,
      hostName: this.identity.hostName,
      role: opts.role,
      allowedWorkspaces: this.options.allowedWorkspaces,
      relayUrl: this.options.enableRelay !== false ? this.options.relayUrl : undefined,
      relayChannelId: this.options.enableRelay !== false && this.options.relayUrl
        ? this.relayIdentity().channelId
        : undefined,
      lanUrl: opts.lanUrlOverride ?? this.lanWsUrl ?? undefined,
      ttlMs: opts.ttlMs
    });
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('Remote gateway is already closed');
    if (this.options.enableLan !== false) {
      await this.startLanServer();
    }
    if (this.options.enableRelay !== false && this.options.relayUrl) {
      this.syncRelayChannels();
    }
    this.stopDeviceWatch ??= this.deviceStore.watchDevices(() => {
      const active = new Map(this.deviceStore.listDevices(false).map(device => [device.deviceId, device]));
      for (const peer of this.peers.values()) {
        if (!matchesPairing(peer.device, active.get(peer.device.deviceId))) this.teardownPeer(peer.connId);
      }
      this.syncRelayChannels();
    });
  }

  /**
   * Ensure outbound blind relay WebSocket connections exist for all active
   * paired devices (and the host pairing channel).
   */
  syncRelayChannels(): void {
    if (this.closed || this.options.enableRelay === false || !this.options.relayUrl) return;
    const relayUrl = this.options.relayUrl;
    const desiredChannels = new Map<string, { identity: RelayHostIdentity; deviceId?: string }>();
    const pairingIdentity = this.relayIdentity();
    desiredChannels.set(pairingIdentity.channelId, { identity: pairingIdentity });

    for (const device of this.deviceStore.listDevices(false)) {
      const identity = this.relayIdentity(device);
      desiredChannels.set(identity.channelId, { identity, deviceId: device.deviceId });
    }

    for (const [channelId, client] of this.relayClients.entries()) {
      if (!desiredChannels.has(channelId)) {
        client.close();
        this.relayClients.delete(channelId);
      }
    }

    for (const [channelId, channel] of desiredChannels) {
      if (this.relayClients.has(channelId)) continue;
      let activePeer: ActiveTunnelPeer | null = null;
      const disconnected = (): void => {
        if (!activePeer) return;
        const { connId } = activePeer;
        activePeer = null;
        this.teardownPeer(connId, false);
      };
      const relayClient = new BlindRelayClient({
        relayUrl,
        channelId,
        role: 'host',
        hostIdentity: channel.identity,
        ...(this.options.webSocketFactory ? { webSocketFactory: this.options.webSocketFactory } : {}),
        onBinaryFrame: (frame) => {
          if (frame.length === 0) return;
          if (frame[0] === FRAME_HANDSHAKE_INIT) {
            if (activePeer) {
              relayClient.disconnectPeer();
              return;
            }
            activePeer = this.handleHandshakeFrame(
              frame,
              (out) => {
                if (!relayClient.sendBinary(out)) throw new Error('Relay connection closed');
              },
              () => {
                activePeer = null;
                relayClient.disconnectPeer();
              },
              channel.deviceId
            );
            if (!activePeer) relayClient.disconnectPeer();
            return;
          }
          if (frame[0] === FRAME_TRANSPORT_DATA && activePeer) {
            void this.handleEncryptedFrame(activePeer, frame);
          }
        },
        onPeerDisconnected: disconnected,
        onStateChange: (state) => {
          if (state === 'closed') disconnected();
        }
      });
      this.relayClients.set(channelId, relayClient);
      relayClient.connect();
    }
  }

  private relayIdentity(device?: PairedDeviceRecord): RelayHostIdentity {
    const scope = device ? `device:${device.channelId}` : 'pairing';
    return deriveRelayHostIdentity(this.identity.keyPair.privateKey, scope);
  }

  private async startLanServer(): Promise<void> {
    if (this.lanServer) return;
    const server = http.createServer((req, res) => {
      const pathname = (req.url || '/').split('?')[0];
      if (req.method === 'GET' && pathname === '/remote/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({
          status: 'ok',
          protocol: 'Noise_IK_25519_ChaChaPoly_SHA256',
          hostId: this.identity.hostId,
          fingerprint: this.identity.fingerprint
        }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    server.on('upgrade', (req, socket, head) => {
      const pathname = (req.url || '/').split('?')[0];
      if (pathname !== LAN_WS_PATH) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (this.lanConnections.size >= MAX_LAN_CONNECTIONS) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        return;
      }
      const wsConn = acceptLanWebSocketUpgrade(req, socket, head);
      if (!wsConn) return;
      this.lanConnections.add(wsConn);
      this.attachLanConnection(wsConn);
    });

    const bindHost = this.options.lanBindHost || '127.0.0.1';
    const requestedPort = typeof this.options.lanPort === 'number' && Number.isInteger(this.options.lanPort)
      ? this.options.lanPort
      : 0;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(requestedPort, bindHost, () => {
        server.off('error', reject);
        const addr = server.address();
        this.boundLanAddress = typeof addr === 'object' ? addr : null;
        this.lanServer = server;
        resolve();
      });
    });
  }

  private attachLanConnection(ws: LanWebSocketConnection): void {
    let activePeer: ActiveTunnelPeer | null = null;
    const handshakeTimeout = setTimeout(() => ws.close(1008), LAN_HANDSHAKE_TIMEOUT_MS);
    handshakeTimeout.unref();
    ws.onBinaryFrame((frame) => {
      if (this.closed || frame.length === 0) return;
      if (frame.length === 1 && frame[0] === FRAME_KEEPALIVE) return;
      if (!activePeer) {
        if (frame[0] !== FRAME_HANDSHAKE_INIT) {
          ws.close(1008);
          return;
        }
        activePeer = this.handleHandshakeFrame(
          frame,
          (out) => ws.sendBinary(out),
          () => ws.close(1000)
        );
        if (!activePeer) {
          ws.close(1008);
        } else {
          clearTimeout(handshakeTimeout);
        }
        return;
      }
      if (frame[0] === FRAME_TRANSPORT_DATA) {
        void this.handleEncryptedFrame(activePeer, frame);
      }
    });
    ws.onClose(() => {
      clearTimeout(handshakeTimeout);
      this.lanConnections.delete(ws);
      if (activePeer) {
        const id = activePeer.connId;
        activePeer = null;
        this.teardownPeer(id);
      }
    });
  }

  /**
   * Process a Noise_IK initiator frame (`FRAME_HANDSHAKE_INIT`).
   * Authenticates either an existing paired device OR a valid single-use
   * pairing ticket before calling `responder.accept()`.
   */
  handleHandshakeFrame(
    frame1: Buffer,
    sendBinary: (frame: Buffer) => void,
    closeLink: () => void,
    expectedDeviceId?: string
  ): ActiveTunnelPeer | null {
    try {
      const responder = processNoiseIKResponder(this.identity.keyPair, frame1);
      let meta: Record<string, unknown> = {};
      if (responder.payload1.length > 0) {
        const parsed: unknown = JSON.parse(responder.payload1.toString('utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          meta = parsed as Record<string, unknown>;
        }
      }

      let device = this.deviceStore.findActiveDeviceByPublicKey(responder.initiatorStaticPublicKey);
      if (expectedDeviceId && device?.deviceId !== expectedDeviceId) return null;
      let newlyPaired = false;

      if (!device) {
        const candidateToken = typeof meta.pairingToken === 'string' ? meta.pairingToken : '';
        const ticket = this.pairingManager.consumeTicket(candidateToken);
        if (!ticket) {
          return null;
        }
        const pushUrlRaw = typeof meta.pushCallbackUrl === 'string' ? meta.pushCallbackUrl : undefined;
        const validPushUrl = pushUrlRaw
          ? validatePushCallbackUrl(pushUrlRaw, Boolean(this.options.allowLoopbackPushHttp)) ?? undefined
          : undefined;
        const pushKeyB64 = typeof meta.pushKeyBase64 === 'string' && Buffer.from(meta.pushKeyBase64, 'base64').length === 32
          ? meta.pushKeyBase64
          : undefined;

        device = this.deviceStore.registerDevice({
          name: typeof meta.deviceName === 'string' ? meta.deviceName : 'Mobile Device',
          publicKey: responder.initiatorStaticPublicKey,
          role: ticket.role,
          allowedWorkspaces: ticket.allowedWorkspaces,
          ...(validPushUrl && pushKeyB64 ? { pushCallbackUrl: validPushUrl, pushKeyBase64: pushKeyB64 } : {})
        });
        newlyPaired = true;
      } else {
        this.deviceStore.touchDevice(device.deviceId);
        if (typeof meta.pushCallbackUrl === 'string') {
          const validPush = validatePushCallbackUrl(meta.pushCallbackUrl, Boolean(this.options.allowLoopbackPushHttp));
          const pushKey = typeof meta.pushKeyBase64 === 'string' && Buffer.from(meta.pushKeyBase64, 'base64').length === 32
            ? meta.pushKeyBase64
            : undefined;
          if (validPush && pushKey) {
            this.deviceStore.updateDevicePush(device.deviceId, validPush, pushKey);
            device = this.deviceStore.getDevice(device.deviceId) ?? device;
          }
        }
      }

      const currentWorkspaces = new Set(this.options.allowedWorkspaces.map(physicalPath).filter(Boolean));
      const effectiveWorkspaces = device.allowedWorkspaces.flatMap((workspace) => {
        const root = physicalPath(workspace);
        return root !== null && currentWorkspaces.has(root) ? [root] : [];
      });
      if (effectiveWorkspaces.length === 0) return null;

      const payload2 = Buffer.from(JSON.stringify({
        hostId: this.identity.hostId,
        hostName: this.identity.hostName,
        deviceId: device.deviceId,
        role: device.role,
        channelId: this.relayIdentity(device).channelId,
        version: this.options.agentVersion ?? '0.0.0'
      }), 'utf8');

      const { frame2, transport } = responder.accept(payload2);
      sendBinary(frame2);

      const connId = `conn_${crypto.randomBytes(8).toString('hex')}`;
      const acpTransport = new FrameAcpTransport({
        sendFrame: (jsonLine) => {
          try {
            const parsed = JSON.parse(jsonLine) as Record<string, unknown>;
            this.sendEncryptedEnvelope(peer, { kind: 'acp', message: parsed });
          } catch {
            // ignore serialization failure
          }
        }
      });

      const acpServer = new AcpServer({
        transport: acpTransport,
        allowMultiWorkspace: true,
        allowedWorkspaces: effectiveWorkspaces,
        includePersistedSessions: true,
        ...(this.options.acpLoopFactory ? { loopFactory: this.options.acpLoopFactory } : {}),
        ...(this.options.agentVersion ? { agentVersion: this.options.agentVersion } : {})
      });
      acpServer.start();

      const peer: ActiveTunnelPeer = {
        connId,
        device,
        transport,
        acpTransport,
        acpServer,
        allowedWorkspaces: new Set(effectiveWorkspaces),
        http: new Map(),
        sendBinary,
        closeLink
      };
      this.peers.set(connId, peer);

      if (newlyPaired) {
        this.syncRelayChannels();
        this.options.onDevicePaired?.(device);
      }
      this.options.onDeviceConnected?.(device);
      return peer;
    } catch {
      return null;
    }
  }

  private currentGrant(peer: ActiveTunnelPeer): PairedDeviceRecord | null {
    if (this.peers.get(peer.connId) !== peer) return null;
    const device = this.deviceStore.getDevice(peer.device.deviceId);
    if (matchesPairing(peer.device, device)) return device;
    this.teardownPeer(peer.connId);
    return null;
  }

  private sendEncryptedEnvelope(peer: ActiveTunnelPeer, envelope: RemoteTunnelEnvelope): void {
    if (!this.currentGrant(peer)) return;
    try {
      const frame = peer.transport.encryptFrame(JSON.stringify(envelope));
      peer.sendBinary(frame);
    } catch {
      this.teardownPeer(peer.connId);
    }
  }

  private async handleEncryptedFrame(peer: ActiveTunnelPeer, frame: Buffer): Promise<void> {
    const freshDevice = this.currentGrant(peer);
    if (!freshDevice) return;

    let envelope: RemoteTunnelEnvelope;
    try {
      const plain = peer.transport.decryptFrame(frame);
      const parsed: unknown = JSON.parse(plain.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Malformed encrypted tunnel envelope');
      }
      envelope = parsed as RemoteTunnelEnvelope;
    } catch {
      this.teardownPeer(peer.connId);
      return;
    }

    if (envelope.kind === 'ping') {
      this.sendEncryptedEnvelope(peer, { kind: 'pong', ts: Date.now() });
      return;
    }

    if (envelope.kind === 'push_register') {
      const reqId = typeof envelope.reqId === 'string' ? envelope.reqId : '';
      if (envelope.pushCallbackUrl === null) {
        this.deviceStore.updateDevicePush(peer.device.deviceId, null, null);
        this.sendEncryptedEnvelope(peer, {
          kind: 'http_res',
          reqId,
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ok: true, pushEnabled: false })
        });
        return;
      }
      const validUrl = validatePushCallbackUrl(envelope.pushCallbackUrl, Boolean(this.options.allowLoopbackPushHttp));
      const validKey = typeof envelope.pushKeyBase64 === 'string' && Buffer.from(envelope.pushKeyBase64, 'base64').length === 32
        ? envelope.pushKeyBase64
        : undefined;
      if (!validUrl || !validKey) {
        this.sendEncryptedEnvelope(peer, {
          kind: 'error',
          reqId,
          code: 400,
          message: 'Invalid pushCallbackUrl or 32-byte pushKeyBase64'
        });
        return;
      }
      this.deviceStore.updateDevicePush(peer.device.deviceId, validUrl, validKey);
      this.sendEncryptedEnvelope(peer, {
        kind: 'http_res',
        reqId,
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true, pushEnabled: true })
      });
      return;
    }

    if (envelope.kind === 'acp') {
      const msg = envelope.message;
      if (msg && typeof msg === 'object' && typeof msg.method === 'string') {
        const auth = authorizeRemoteAcp(freshDevice.role, msg.method);
        const params = msg.params;
        const suppliedMcp = params && typeof params === 'object' && 'mcpServers' in params ? params.mcpServers : undefined;
        const includesLaunchConfig = suppliedMcp !== undefined && (!Array.isArray(suppliedMcp) || suppliedMcp.length > 0);
        if (!auth.allowed || includesLaunchConfig) {
          if ('id' in msg && (typeof msg.id === 'string' || typeof msg.id === 'number')) {
            this.sendEncryptedEnvelope(peer, {
              kind: 'acp',
              message: {
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: ACP_ERROR_CODES.AUTH_REQUIRED,
                  message: auth.reason || 'Paired devices use the host’s configured MCP servers.'
                }
              }
            });
          }
          return;
        }
      }
      peer.acpTransport.receiveFrame(msg);
      return;
    }

    if (envelope.kind === 'http_req') {
      await this.dispatchRemoteHttp(peer, freshDevice, envelope);
    } else if (envelope.kind === 'http_stream_ack') {
      peer.http.get(envelope.reqId)?.acknowledge?.(envelope.seq);
    } else if (envelope.kind === 'http_abort') {
      peer.http.get(envelope.reqId)?.controller.abort();
    }
  }

  private async dispatchRemoteHttp(
    peer: ActiveTunnelPeer,
    device: PairedDeviceRecord,
    req: RemoteHttpRequestPayload
  ): Promise<void> {
    if (!isRemoteHttpId(req.reqId) || peer.http.has(req.reqId)) return;
    const respond = (status: number, body: string, headers: Record<string, string>): void => {
      const response: RemoteHttpResponsePayload = {
        kind: 'http_res', reqId: req.reqId, status, headers, body
      };
      if (Buffer.byteLength(JSON.stringify(response), 'utf8') > MAX_RELAY_FRAME_BYTES - 64) {
        this.sendEncryptedEnvelope(peer, {
          kind: 'http_res', reqId: req.reqId, status: 413, headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: 'This response requires an HTTP stream.' })
        });
      } else {
        this.sendEncryptedEnvelope(peer, response);
      }
    };
    const fail = (status: number, error: string): void => {
      respond(status, JSON.stringify({ error }), { 'content-type': 'application/json' });
    };
    if (typeof req.method !== 'string' || typeof req.path !== 'string' || req.path.length > 8192
      || (req.body !== undefined && typeof req.body !== 'string')) {
      fail(400, 'Invalid remote HTTP request.');
      return;
    }
    if (req.body !== undefined && Buffer.byteLength(req.body, 'utf8') > MAX_REMOTE_HTTP_REQUEST_BYTES) {
      fail(413, 'Remote HTTP request is too large.');
      return;
    }
    const method = req.method.trim().toUpperCase();
    const decision = authorizeRemoteHttp(device.role, method, req.path);
    if (!decision.allowed) {
      fail(decision.status ?? 403, decision.reason ?? 'Forbidden');
      return;
    }
    const scopedPath = scopeRemoteEventPath(device.role, req.path);
    if (scopedPath === null) {
      fail(403, 'Requested event scopes are outside the device’s permissions.');
      return;
    }
    if (!this.skybridgeWorkspace || !peer.allowedWorkspaces.has(this.skybridgeWorkspace)) {
      fail(403, 'Skybridge is outside this device’s paired workspace.');
      return;
    }
    if (peer.http.size >= MAX_HTTP_OPERATIONS) {
      fail(429, 'Too many active remote HTTP requests.');
      return;
    }

    const headers = filterRemoteRequestHeaders(req.headers);
    headers['x-causyne-device-id'] = device.deviceId;
    const operation: RemoteHttpOperation = { controller: new AbortController() };
    peer.http.set(req.reqId, operation);
    const { signal } = operation.controller;
    const body = method === 'GET' ? undefined : req.body;
    try {
      if (this.options.httpDispatcher) {
        const response = await this.options.httpDispatcher({
          method, path: scopedPath, headers, body, deviceId: device.deviceId, role: device.role
        });
        if (!signal.aborted) respond(response.status, response.body, filterRemoteResponseHeaders(response.headers ?? {}));
        return;
      }

      if (!this.options.skybridgePort || !this.options.skybridgeToken) {
        fail(503, 'Local Skybridge server is not attached.');
        return;
      }
      if (!req.stream && (req.path.split('?', 1)[0] === '/api/v2/events' || /\/stream(?:\?|$)/.test(req.path))) {
        fail(400, 'This route requires an HTTP stream.');
        return;
      }
      headers.authorization = `Bearer ${this.options.skybridgeToken}`;
      const response = await openSkybridgeResponse({
        port: this.options.skybridgePort, method, path: scopedPath, headers, body, signal
      });
      if (req.stream) {
        await sendRemoteHttpStream(response, req.reqId, operation, (frame) => this.sendEncryptedEnvelope(peer, frame));
      } else {
        const result = await readSkybridgeBody(response);
        respond(response.statusCode ?? 502, result, filterRemoteResponseHeaders(response.headers));
      }
    } catch (error: unknown) {
      if (!signal.aborted) {
        if (error instanceof RemoteHttpResponseTooLargeError) fail(413, 'This response requires an HTTP stream.');
        else fail(502, 'Local Skybridge request failed.');
      }
    } finally {
      peer.http.delete(req.reqId);
    }
  }

  async notifyOfflineDevices(event: RemotePushPayload): Promise<void> {
    const workspace = this.skybridgeWorkspace;
    if (!workspace || this.closed) return;
    const approval = event.type === 'approval_required' || event.type === 'decision_required';
    for (const device of this.deviceStore.listDevices(false)) {
      if (this.closed) return;
      if (!device.pushCallbackUrl || !device.pushKeyBase64 || (approval && device.role === 'viewer')) continue;
      if (this.connectedDeviceIds().has(device.deviceId)) continue;
      if (!device.allowedWorkspaces.some((root) => physicalPath(root) === workspace)) continue;
      await this.pushNotifier.notifyDevice(device, event);
    }
  }

  revokeDevice(deviceId: string): boolean {
    const revoked = this.deviceStore.revokeDevice(deviceId);
    for (const peer of [...this.peers.values()]) {
      if (peer.device.deviceId === deviceId) {
        this.teardownPeer(peer.connId);
      }
    }
    this.syncRelayChannels();
    return revoked;
  }

  private teardownPeer(connId: string, closeLink = true): void {
    const peer = this.peers.get(connId);
    if (!peer) return;
    this.peers.delete(connId);
    for (const operation of peer.http.values()) operation.controller.abort();
    peer.http.clear();
    void peer.acpServer.stop().catch(() => {});
    peer.acpTransport.disconnect(new Error('remote peer disconnected'));
    if (closeLink) {
      try {
        peer.closeLink();
      } catch {
        // ignore close errors
      }
    }
    this.options.onDeviceDisconnected?.(peer.device.deviceId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopDeviceWatch?.();
    this.stopDeviceWatch = undefined;
    this.pairingManager.clearAll();
    for (const connId of [...this.peers.keys()]) {
      this.teardownPeer(connId);
    }
    for (const connection of this.lanConnections) connection.close();
    for (const client of this.relayClients.values()) {
      client.close();
    }
    this.relayClients.clear();
    const server = this.lanServer;
    this.lanServer = null;
    this.boundLanAddress = null;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}

/**
 * Lightweight Noise_IK remote client helper (used for cross-host tests,
 * CLI-to-CLI encrypted pairing, and wire parity verification with Android).
 */
export class CausyneRemoteClient {
  private readonly keyPair: X25519KeyPair;
  private readonly hostPublicKey: Buffer;
  private transport: NoiseTransportCipher | null = null;
  private socket: WebSocket | null = null;
  private readonly pendingHttp = new Map<string, { resolve: (res: RemoteHttpResponsePayload) => void; reject: (err: Error) => void }>();
  private readonly pendingStreams = new Map<string, PendingHttpStream>();
  readonly acpTransport: FrameAcpTransport;

  constructor(options: { clientKeyPair: X25519KeyPair; hostPublicKey: Buffer }) {
    this.keyPair = options.clientKeyPair;
    this.hostPublicKey = Buffer.from(options.hostPublicKey);
    this.acpTransport = new FrameAcpTransport({
      sendFrame: (jsonLine) => {
        const parsed = JSON.parse(jsonLine) as Record<string, unknown>;
        this.sendEnvelope({ kind: 'acp', message: parsed });
      }
    });
  }

  async connect(
    wsUrl: string,
    payload1: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    this.socket = ws;

    const handshake = startNoiseIKInitiator(
      this.keyPair,
      this.hostPublicKey,
      Buffer.from(JSON.stringify(payload1), 'utf8')
    );

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error): void => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      ws.addEventListener('open', () => {
        ws.send(handshake.frame1);
      });

      ws.addEventListener('error', () => fail(new Error('Remote WebSocket connection failed')));
      ws.addEventListener('close', () => {
        fail(new Error('Remote WebSocket closed before handshake completed'));
        this.failPendingHttp(new Error('Remote connection closed'));
        this.acpTransport.disconnect(new Error('Remote connection closed'));
      });

      ws.addEventListener('message', (event) => {
        const data = event.data;
        const buf = data instanceof ArrayBuffer
          ? Buffer.from(data)
          : (ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : null);
        if (!buf || buf.length === 0) return;

        if (!this.transport) {
          try {
            const { payload, transport } = handshake.finish(buf);
            this.transport = transport;
            const ack = payload.length > 0 ? JSON.parse(payload.toString('utf8')) as Record<string, unknown> : {};
            settled = true;
            resolve(ack);
          } catch (err: unknown) {
            fail(err instanceof Error ? err : new Error(String(err)));
            ws.close();
          }
          return;
        }

        try {
          const plain = this.transport.decryptFrame(buf);
          const env = JSON.parse(plain.toString('utf8')) as RemoteTunnelEnvelope;
          if (env.kind === 'http_res') {
            const stream = this.pendingStreams.get(env.reqId);
            if (stream) stream.receive(env);
            const pending = this.pendingHttp.get(env.reqId);
            if (pending) {
              this.pendingHttp.delete(env.reqId);
              pending.resolve(env);
            }
          } else if (env.kind === 'error' && env.reqId) {
            this.pendingStreams.get(env.reqId)?.fail(new Error(env.message));
            const pending = this.pendingHttp.get(env.reqId);
            if (pending) {
              this.pendingHttp.delete(env.reqId);
              pending.reject(new Error(env.message));
            }
          } else if (env.kind === 'http_stream_start' || env.kind === 'http_stream_chunk' || env.kind === 'http_stream_end') {
            this.pendingStreams.get(env.reqId)?.receive(env);
          } else if (env.kind === 'acp') {
            this.acpTransport.receiveFrame(env.message);
          }
        } catch {
          ws.close();
        }
      });
    });
  }

  sendEnvelope(envelope: RemoteTunnelEnvelope): void {
    if (!this.transport || !this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error('Remote client is not connected');
    }
    const frame = this.transport.encryptFrame(JSON.stringify(envelope));
    this.socket.send(frame);
  }

  requestHttp(method: string, reqPath: string, body?: string, headers?: Record<string, string>): Promise<RemoteHttpResponsePayload> {
    if (this.pendingStreams.size + this.pendingHttp.size >= MAX_HTTP_OPERATIONS) {
      return Promise.reject(new Error('Too many active remote HTTP requests'));
    }
    const reqId = `req_${crypto.randomBytes(6).toString('hex')}`;
    return new Promise<RemoteHttpResponsePayload>((resolve, reject) => {
      this.pendingHttp.set(reqId, { resolve, reject });
      try {
        this.sendEnvelope({
          kind: 'http_req',
          reqId,
          method,
          path: reqPath,
          ...(headers ? { headers } : {}),
          ...(body !== undefined ? { body } : {})
        });
      } catch (err: unknown) {
        this.pendingHttp.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  requestHttpStream(method: string, reqPath: string, options: {
    body?: string | undefined;
    headers?: Record<string, string> | undefined;
    signal?: AbortSignal | undefined;
  } = {}): Promise<RemoteHttpStreamResponse> {
    if (options.signal?.aborted) return Promise.reject(new Error('Remote HTTP stream cancelled'));
    if (this.pendingStreams.size + this.pendingHttp.size >= MAX_HTTP_OPERATIONS) {
      return Promise.reject(new Error('Too many active remote HTTP requests'));
    }
    const reqId = `req_${crypto.randomBytes(6).toString('hex')}`;
    return new Promise<RemoteHttpStreamResponse>((resolve, reject) => {
      let controller: ReadableStreamDefaultController<Uint8Array>;
      let started = false;
      let nextSeq = 1;
      let pendingAck: number | undefined;
      const clear = (): void => {
        this.pendingStreams.delete(reqId);
        options.signal?.removeEventListener('abort', cancel);
      };
      const fail = (error: Error): void => {
        clear();
        if (started) controller.error(error);
        else reject(error);
      };
      const notifyAbort = (): void => {
        try { this.sendEnvelope({ kind: 'http_abort', reqId }); } catch { /* transport closed */ }
      };
      const cancel = (): void => {
        notifyAbort();
        fail(new Error('Remote HTTP stream cancelled'));
      };
      const body = new ReadableStream<Uint8Array>({
        start(streamController) { controller = streamController; },
        pull: () => {
          if (pendingAck === undefined) return;
          const seq = pendingAck;
          pendingAck = undefined;
          try {
            this.sendEnvelope({ kind: 'http_stream_ack', reqId, seq });
          } catch {
            fail(new Error('Remote HTTP acknowledgement failed'));
          }
        },
        cancel: () => {
          clear();
          notifyAbort();
        }
      });
      this.pendingStreams.set(reqId, {
        fail,
        receive: (frame) => {
          if (frame.kind === 'http_stream_start' && !started) {
            started = true;
            resolve({ status: frame.status, headers: frame.headers, body });
          } else if (frame.kind === 'http_res' && !started) {
            clear();
            if (frame.body) controller.enqueue(Buffer.from(frame.body, 'utf8'));
            controller.close();
            resolve({ status: frame.status, headers: frame.headers, body });
          } else if (frame.kind === 'http_stream_chunk' && started && frame.seq === nextSeq && pendingAck === undefined
            && typeof frame.data === 'string' && frame.data.length <= Math.ceil(REMOTE_HTTP_CHUNK_BYTES / 3) * 4) {
            const data = Buffer.from(frame.data, 'base64');
            if (data.length > 0 && data.length <= REMOTE_HTTP_CHUNK_BYTES && data.toString('base64') === frame.data) {
              pendingAck = nextSeq++;
              controller.enqueue(data);
              return;
            }
            notifyAbort();
            fail(new Error('Invalid remote HTTP stream chunk'));
          } else if (frame.kind === 'http_stream_end' && started) {
            clear();
            if (frame.error) controller.error(new Error(frame.error));
            else controller.close();
          } else {
            notifyAbort();
            fail(new Error('Unexpected remote HTTP stream frame'));
          }
        }
      });
      options.signal?.addEventListener('abort', cancel, { once: true });
      try {
        this.sendEnvelope({ kind: 'http_req', reqId, method, path: reqPath, headers: options.headers, body: options.body, stream: true });
      } catch (error: unknown) {
        fail(error instanceof Error ? error : new Error('Remote HTTP request failed'));
      }
    });
  }

  private failPendingHttp(error: Error): void {
    for (const request of this.pendingHttp.values()) request.reject(error);
    this.pendingHttp.clear();
    for (const stream of this.pendingStreams.values()) stream.fail(error);
  }

  close(): void {
    this.failPendingHttp(new Error('Remote connection closed'));
    this.acpTransport.disconnect(new Error('client closed'));
    try {
      this.socket?.close(1000, 'client_closed');
    } catch {
      // ignore close errors
    }
    this.socket = null;
    this.transport = null;
  }
}

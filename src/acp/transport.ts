/**
 * Causyne Agent — ACP Transport Abstraction
 *
 * Decouples JSON-RPC 2.0 ACP clients and servers from stdio subprocesses so
 * ACP works seamlessly over:
 *   1. Local stdio child processes (StdioAcpTransport)
 *   2. In-process linked transports for embedded orchestration & tests (InMemoryAcpTransport)
 *   3. Framed remote transports such as Noise_IK E2EE LAN/Relay tunnels (FrameAcpTransport)
 */

import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { redactProviderSecrets } from '../providers/byokHttp.js';
import { resolveWindowsSpawnTarget } from '../utils/winSpawn.js';

export const DEFAULT_MAX_ACP_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_CHARS = 4000;

/**
 * Environment variable keys scrubbed case-insensitively before spawning
 * external ACP peer processes. Preserves user provider API keys and peer
 * credentials per ACP capability policy, while preventing leakage of
 * Causyne vault, gateway, relay, pairing, and internal dev secrets.
 */
const SCRUBBED_ENV_KEYS = new Set([
  'causyne_vault_key',
  'causyne_dev_secret',
  'causyne_dev_token',
  'causyne_skybridge_token',
  'causyne_gateway_token',
  'causyne_gateway_secret',
  'causyne_remote_token',
  'causyne_remote_secret',
  'causyne_relay_token',
  'causyne_relay_secret',
  'causyne_pairing_token',
  'causyne_pairing_secret',
  'causyne_push_secret',
  'causyne_fcm_service_account',
  'causyne_internal_token'
]);

export function scrubGatewayEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const lower = key.trim().toLowerCase();
    if (SCRUBBED_ENV_KEYS.has(lower)) continue;
    if (lower.startsWith('causyne_remote_') && (lower.endsWith('_key') || lower.endsWith('_secret') || lower.endsWith('_token'))) {
      continue;
    }
    if (lower.startsWith('causyne_relay_') && (lower.endsWith('_key') || lower.endsWith('_secret') || lower.endsWith('_token'))) {
      continue;
    }
    scrubbed[key] = value;
  }
  return scrubbed;
}

export interface AcpTransport {
  readonly connected: boolean;
  readonly exitCode?: number | null;
  readonly stderrTail?: string;
  clearStderrTail?(): void;
  start?(): void | Promise<void>;
  send(message: unknown): void;
  onMessage(handler: (message: unknown) => void): () => void;
  onClose(handler: (error?: Error) => void): () => void;
  onStderr?(handler: (chunk: string) => void): () => void;
  close(): Promise<void>;
}

export interface StdioAcpTransportOptions {
  command: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  maxFrameBytes?: number;
}

export class StdioAcpTransport implements AcpTransport {
  private readonly options: StdioAcpTransportOptions;
  private readonly maxFrameBytes: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private decoder = new StringDecoder('utf8');
  private buffer = '';
  private closed = false;
  private _stderrTail = '';
  private readonly messageHandlers = new Set<(message: unknown) => void>();
  private readonly closeHandlers = new Set<(error?: Error) => void>();
  private readonly stderrHandlers = new Set<(chunk: string) => void>();

  constructor(options: StdioAcpTransportOptions) {
    this.options = options;
    this.maxFrameBytes = typeof options.maxFrameBytes === 'number' && Number.isFinite(options.maxFrameBytes)
      ? Math.max(65_536, Math.round(options.maxFrameBytes))
      : DEFAULT_MAX_ACP_FRAME_BYTES;
  }

  get connected(): boolean {
    return Boolean(this.child && !this.closed && this.child.exitCode === null && this.child.signalCode === null);
  }

  get exitCode(): number | null {
    return this.child ? this.child.exitCode : null;
  }

  get stderrTail(): string {
    return this._stderrTail;
  }

  clearStderrTail(): void {
    this._stderrTail = '';
  }

  start(): void {
    if (this.closed) throw new Error('ACP stdio transport is closed');
    if (this.child) throw new Error('ACP stdio transport already started');

    const childEnv = scrubGatewayEnv(this.options.env ?? process.env);
    const isPosix = process.platform !== 'win32';
    const spawnTarget = resolveWindowsSpawnTarget(this.options.command, this.options.args ?? [], { env: childEnv });
    const child = spawn(spawnTarget.command, spawnTarget.args, {
      cwd: this.options.cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: isPosix,
      windowsHide: true
    });
    this.child = child;

    child.stdin.on('error', (error) => {
      if (!this.closed) this.emitClose(error);
    });

    child.stdout.on('data', (chunk: Buffer | string) => {
      if (this.closed) return;
      const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
      this.buffer += text;
      this.drainBuffer();
      if (Buffer.byteLength(this.buffer, 'utf8') > this.maxFrameBytes) {
        this.buffer = '';
        this.emitClose(new Error('agent output frame exceeded maximum size'));
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this._stderrTail = `${this._stderrTail}${chunk}`.slice(-MAX_STDERR_CHARS);
      for (const handler of [...this.stderrHandlers]) {
        try {
          handler(chunk);
        } catch {
          // Listener failure must never crash transport I/O
        }
      }
    });

    child.on('error', (error) => {
      this.emitClose(new Error(`agent process failed: ${error.message}`));
    });

    child.on('close', (code, exitSignal) => {
      const cleanTail = redactProviderSecrets(this._stderrTail).trim();
      const detail = cleanTail || `exit code ${code ?? 'null'}${exitSignal ? ` signal ${exitSignal}` : ''}`;
      this.emitClose(new Error(`agent process exited: ${detail}`));
    });
  }

  send(message: unknown): void {
    if (!this.child || this.closed) {
      throw new Error('ACP stdio transport is not connected');
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  onMessage(handler: (message: unknown) => void): () => void {
    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  onClose(handler: (error?: Error) => void): () => void {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  onStderr(handler: (chunk: string) => void): () => void {
    this.stderrHandlers.add(handler);
    return () => {
      this.stderrHandlers.delete(handler);
    };
  }

  private drainBuffer(): void {
    let idx = this.buffer.indexOf('\n');
    while (idx >= 0 && !this.closed) {
      const rawLine = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (Buffer.byteLength(rawLine, 'utf8') > this.maxFrameBytes) {
        this.buffer = '';
        this.emitClose(new Error('agent output frame exceeded maximum size'));
        return;
      }
      const cleaned = rawLine.replace(/^\uFEFF/, '').trim();
      if (cleaned) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(cleaned);
        } catch {
          idx = this.buffer.indexOf('\n');
          continue;
        }
        for (const handler of [...this.messageHandlers]) {
          try {
            handler(parsed);
          } catch {
            // Isolate consumer errors
          }
        }
      }
      idx = this.buffer.indexOf('\n');
    }
  }

  private emitClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const handler of [...this.closeHandlers]) {
      try {
        handler(error);
      } catch {
        // Isolate consumer errors
      }
    }
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.buffer = '';
    this.emitClose(new Error('transport closed'));
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const terminateTree = (sig: 'SIGTERM' | 'SIGKILL'): void => {
        const pid = child.pid;
        if (process.platform === 'win32' && pid) {
          try {
            spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 2000, windowsHide: true });
            return;
          } catch { /* fallback to child.kill */ }
        } else if (process.platform !== 'win32' && pid) {
          try {
            process.kill(-pid, sig);
            return;
          } catch { /* fallback to direct child.kill */ }
        }
        try { child.kill(sig); } catch { /* ignore */ }
      };
      const timer = setTimeout(() => {
        terminateTree('SIGKILL');
        done();
      }, 250);
      if (typeof timer.unref === 'function') timer.unref();
      child.once('exit', done);
      try {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      } catch {
        // ignore stream destroy errors
      }
      try {
        terminateTree('SIGTERM');
      } catch {
        done();
      }
    });
  }
}

export class FrameAcpTransport implements AcpTransport {
  private readonly sendFn: (jsonLine: string) => void;
  private readonly closeFn?: (() => void | Promise<void>) | undefined;
  private readonly maxFrameBytes: number;
  private _connected = true;
  private readonly messageHandlers = new Set<(message: unknown) => void>();
  private readonly closeHandlers = new Set<(error?: Error) => void>();

  constructor(options: {
    sendFrame: (jsonLine: string) => void;
    onCloseTransport?: () => void | Promise<void>;
    maxFrameBytes?: number;
  }) {
    this.sendFn = options.sendFrame;
    this.closeFn = options.onCloseTransport;
    this.maxFrameBytes = typeof options.maxFrameBytes === 'number' && Number.isFinite(options.maxFrameBytes)
      ? Math.max(65_536, Math.round(options.maxFrameBytes))
      : DEFAULT_MAX_ACP_FRAME_BYTES;
  }

  get connected(): boolean {
    return this._connected;
  }

  send(message: unknown): void {
    if (!this._connected) throw new Error('ACP frame transport is closed');
    const serialized = JSON.stringify(message);
    if (Buffer.byteLength(serialized, 'utf8') > this.maxFrameBytes) {
      throw new Error('ACP outbound frame exceeds maximum size');
    }
    this.sendFn(serialized);
  }

  /** Deliver an inbound JSON string or already-parsed object from the underlying link. */
  receiveFrame(frame: string | Record<string, unknown>): void {
    if (!this._connected) return;
    let parsed: unknown;
    if (typeof frame === 'string') {
      if (Buffer.byteLength(frame, 'utf8') > this.maxFrameBytes) {
        void this.disconnect(new Error('ACP inbound frame exceeds maximum size'));
        return;
      }
      try {
        parsed = JSON.parse(frame);
      } catch {
        return;
      }
    } else {
      parsed = frame;
    }
    for (const handler of [...this.messageHandlers]) {
      try {
        handler(parsed);
      } catch {
        // Isolate consumer errors
      }
    }
  }

  /** Notify listeners that the underlying link has closed. */
  disconnect(error?: Error): void {
    if (!this._connected) return;
    this._connected = false;
    for (const handler of [...this.closeHandlers]) {
      try {
        handler(error);
      } catch {
        // Isolate consumer errors
      }
    }
  }

  onMessage(handler: (message: unknown) => void): () => void {
    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  onClose(handler: (error?: Error) => void): () => void {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  async close(): Promise<void> {
    if (!this._connected) return;
    this.disconnect(new Error('transport closed'));
    if (this.closeFn) {
      await this.closeFn();
    }
  }
}

/**
 * Create a linked in-memory pair of ACP transports so AcpClient and AcpServer
 * can communicate bidirectionally without spawning a subprocess.
 */
export function createLinkedAcpTransports(): { clientTransport: FrameAcpTransport; serverTransport: FrameAcpTransport } {
  let serverSide!: FrameAcpTransport;
  let clientSide!: FrameAcpTransport;

  clientSide = new FrameAcpTransport({
    sendFrame: (jsonLine) => {
      queueMicrotask(() => serverSide.receiveFrame(jsonLine));
    },
    onCloseTransport: () => {
      serverSide.disconnect(new Error('peer closed transport'));
    }
  });

  serverSide = new FrameAcpTransport({
    sendFrame: (jsonLine) => {
      queueMicrotask(() => clientSide.receiveFrame(jsonLine));
    },
    onCloseTransport: () => {
      clientSide.disconnect(new Error('peer closed transport'));
    }
  });

  return { clientTransport: clientSide, serverTransport: serverSide };
}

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
export function scrubGatewayEnv(baseEnv = process.env) {
    const scrubbed = {};
    for (const [key, value] of Object.entries(baseEnv)) {
        if (value === undefined)
            continue;
        const lower = key.trim().toLowerCase();
        if (SCRUBBED_ENV_KEYS.has(lower))
            continue;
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
export class StdioAcpTransport {
    options;
    maxFrameBytes;
    child = null;
    decoder = new StringDecoder('utf8');
    buffer = '';
    closed = false;
    _stderrTail = '';
    messageHandlers = new Set();
    closeHandlers = new Set();
    stderrHandlers = new Set();
    constructor(options) {
        this.options = options;
        this.maxFrameBytes = typeof options.maxFrameBytes === 'number' && Number.isFinite(options.maxFrameBytes)
            ? Math.max(65_536, Math.round(options.maxFrameBytes))
            : DEFAULT_MAX_ACP_FRAME_BYTES;
    }
    get connected() {
        return Boolean(this.child && !this.closed && this.child.exitCode === null && this.child.signalCode === null);
    }
    get exitCode() {
        return this.child ? this.child.exitCode : null;
    }
    get stderrTail() {
        return this._stderrTail;
    }
    clearStderrTail() {
        this._stderrTail = '';
    }
    start() {
        if (this.closed)
            throw new Error('ACP stdio transport is closed');
        if (this.child)
            throw new Error('ACP stdio transport already started');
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
            if (!this.closed)
                this.emitClose(error);
        });
        child.stdout.on('data', (chunk) => {
            if (this.closed)
                return;
            const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
            this.buffer += text;
            this.drainBuffer();
            if (Buffer.byteLength(this.buffer, 'utf8') > this.maxFrameBytes) {
                this.buffer = '';
                this.emitClose(new Error('agent output frame exceeded maximum size'));
            }
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
            this._stderrTail = `${this._stderrTail}${chunk}`.slice(-MAX_STDERR_CHARS);
            for (const handler of [...this.stderrHandlers]) {
                try {
                    handler(chunk);
                }
                catch {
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
    send(message) {
        if (!this.child || this.closed) {
            throw new Error('ACP stdio transport is not connected');
        }
        this.child.stdin.write(`${JSON.stringify(message)}\n`);
    }
    onMessage(handler) {
        this.messageHandlers.add(handler);
        return () => {
            this.messageHandlers.delete(handler);
        };
    }
    onClose(handler) {
        this.closeHandlers.add(handler);
        return () => {
            this.closeHandlers.delete(handler);
        };
    }
    onStderr(handler) {
        this.stderrHandlers.add(handler);
        return () => {
            this.stderrHandlers.delete(handler);
        };
    }
    drainBuffer() {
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
                let parsed;
                try {
                    parsed = JSON.parse(cleaned);
                }
                catch {
                    idx = this.buffer.indexOf('\n');
                    continue;
                }
                for (const handler of [...this.messageHandlers]) {
                    try {
                        handler(parsed);
                    }
                    catch {
                        // Isolate consumer errors
                    }
                }
            }
            idx = this.buffer.indexOf('\n');
        }
    }
    emitClose(error) {
        if (this.closed)
            return;
        this.closed = true;
        for (const handler of [...this.closeHandlers]) {
            try {
                handler(error);
            }
            catch {
                // Isolate consumer errors
            }
        }
    }
    async close() {
        const child = this.child;
        this.child = null;
        this.buffer = '';
        this.emitClose(new Error('transport closed'));
        if (!child || child.exitCode !== null || child.signalCode !== null)
            return;
        await new Promise((resolve) => {
            let settled = false;
            const done = () => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                resolve();
            };
            const terminateTree = (sig) => {
                const pid = child.pid;
                if (process.platform === 'win32' && pid) {
                    try {
                        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 2000, windowsHide: true });
                        return;
                    }
                    catch { /* fallback to child.kill */ }
                }
                else if (process.platform !== 'win32' && pid) {
                    try {
                        process.kill(-pid, sig);
                        return;
                    }
                    catch { /* fallback to direct child.kill */ }
                }
                try {
                    child.kill(sig);
                }
                catch { /* ignore */ }
            };
            const timer = setTimeout(() => {
                terminateTree('SIGKILL');
                done();
            }, 250);
            if (typeof timer.unref === 'function')
                timer.unref();
            child.once('exit', done);
            try {
                child.stdin.destroy();
                child.stdout.destroy();
                child.stderr.destroy();
            }
            catch {
                // ignore stream destroy errors
            }
            try {
                terminateTree('SIGTERM');
            }
            catch {
                done();
            }
        });
    }
}
export class FrameAcpTransport {
    sendFn;
    closeFn;
    maxFrameBytes;
    _connected = true;
    messageHandlers = new Set();
    closeHandlers = new Set();
    constructor(options) {
        this.sendFn = options.sendFrame;
        this.closeFn = options.onCloseTransport;
        this.maxFrameBytes = typeof options.maxFrameBytes === 'number' && Number.isFinite(options.maxFrameBytes)
            ? Math.max(65_536, Math.round(options.maxFrameBytes))
            : DEFAULT_MAX_ACP_FRAME_BYTES;
    }
    get connected() {
        return this._connected;
    }
    send(message) {
        if (!this._connected)
            throw new Error('ACP frame transport is closed');
        const serialized = JSON.stringify(message);
        if (Buffer.byteLength(serialized, 'utf8') > this.maxFrameBytes) {
            throw new Error('ACP outbound frame exceeds maximum size');
        }
        this.sendFn(serialized);
    }
    /** Deliver an inbound JSON string or already-parsed object from the underlying link. */
    receiveFrame(frame) {
        if (!this._connected)
            return;
        let parsed;
        if (typeof frame === 'string') {
            if (Buffer.byteLength(frame, 'utf8') > this.maxFrameBytes) {
                void this.disconnect(new Error('ACP inbound frame exceeds maximum size'));
                return;
            }
            try {
                parsed = JSON.parse(frame);
            }
            catch {
                return;
            }
        }
        else {
            parsed = frame;
        }
        for (const handler of [...this.messageHandlers]) {
            try {
                handler(parsed);
            }
            catch {
                // Isolate consumer errors
            }
        }
    }
    /** Notify listeners that the underlying link has closed. */
    disconnect(error) {
        if (!this._connected)
            return;
        this._connected = false;
        for (const handler of [...this.closeHandlers]) {
            try {
                handler(error);
            }
            catch {
                // Isolate consumer errors
            }
        }
    }
    onMessage(handler) {
        this.messageHandlers.add(handler);
        return () => {
            this.messageHandlers.delete(handler);
        };
    }
    onClose(handler) {
        this.closeHandlers.add(handler);
        return () => {
            this.closeHandlers.delete(handler);
        };
    }
    async close() {
        if (!this._connected)
            return;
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
export function createLinkedAcpTransports() {
    let serverSide;
    let clientSide;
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

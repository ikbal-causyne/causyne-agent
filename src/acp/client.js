import { spawn, spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isPhysicalPathAllowed } from '../agent/workspaceBoundary.js';
import { isCredentialPath } from '../sandbox.js';
import { redactProviderSecrets } from '../providers/byokHttp.js';
import { isAcpAuthDetail, isAcpQuotaDetail } from './resilience.js';
import { resolveWindowsSpawnTarget } from '../utils/winSpawn.js';
import { scrubGatewayEnv } from './transport.js';
import { ACP_ERROR_CODES, ACP_METHODS, ACP_PROTOCOL_VERSION, extractAcpSessionModels, extractAcpSessionVariants, isJsonRpcRequest, isJsonRpcResponse, isJsonRpcNotification, normalizeAcpMcpServers } from './protocol.js';
/**
 * Narrow echo filter that suppresses duplicate `user_message_chunk` updates
 * immediately after sending a prompt or steering message, while preserving
 * legitimate historical transcript replays during `session/load`.
 */
export class AcpPromptEchoFilter {
    expected = null;
    matchedPrefix = 0;
    expect(text) {
        const normalized = text.trim();
        this.expected = normalized.length > 0 ? normalized : null;
        this.matchedPrefix = 0;
    }
    clear() {
        this.expected = null;
        this.matchedPrefix = 0;
    }
    shouldSuppress(update) {
        if (!this.expected || update.sessionUpdate !== 'user_message_chunk') {
            if (update.sessionUpdate !== 'user_message_chunk')
                this.clear();
            return false;
        }
        const content = update.content;
        if (!content || content.type !== 'text' || typeof content.text !== 'string')
            return false;
        const chunk = content.text;
        const remaining = this.expected.slice(this.matchedPrefix);
        const trimmedChunk = this.matchedPrefix === 0 ? chunk.trimStart() : chunk;
        if (remaining.startsWith(trimmedChunk)) {
            this.matchedPrefix += trimmedChunk.length;
            if (this.matchedPrefix >= this.expected.length) {
                this.clear();
            }
            return true;
        }
        this.clear();
        return false;
    }
}
function createAbortError(message = 'ACP operation aborted by user') {
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
}
const MAX_STDERR_CHARS = 4000;
const MAX_UPDATE_CHARS = 200_000;
const MAX_HOST_FILE_BYTES = 4 * 1024 * 1024;
const MAX_JSONRPC_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_TRACKED_SESSIONS = 128;
const MAX_OPEN_TOOL_CALLS = 512;
const MAX_ABANDONED_RPCS = 64;
const ACTIVE_TOOL_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export class AcpClient {
    options;
    child = null;
    transport = null;
    transportUnsubs = [];
    buffer = '';
    draining = false;
    stderrTail = '';
    pending = new Map();
    abandonedRpcIds = new Map();
    lateResponseWaiters = new Set();
    pendingPermissions = new Map();
    openToolCalls = new Map();
    activePrompts = new Map();
    loadingSessions = new Set();
    knownSessions = new Set();
    activePermissionRequestsBySession = new Map();
    nextId = 1;
    closed = false;
    exitError = null;
    initResult = null;
    sessionModels = new Map();
    latestSessionModels = {
        availableModels: [],
        modelLabels: {},
        usesConfigOption: false
    };
    sessionVariants = new Map();
    latestSessionVariants = null;
    constructor(options) {
        this.options = options;
    }
    get command() {
        return this.options.command || 'remote-acp';
    }
    get isConnected() {
        if (this.closed || this.exitError)
            return false;
        if (this.transport)
            return this.transport.connected;
        return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null);
    }
    get abandonedCount() {
        return this.abandonedRpcIds.size;
    }
    get agentInfo() {
        return this.initResult?.agentInfo;
    }
    get agentCapabilities() {
        return this.initResult?.agentCapabilities;
    }
    get authMethods() {
        return this.initResult?.authMethods;
    }
    get discoveredModels() {
        return [...this.latestSessionModels.availableModels];
    }
    get currentModelId() {
        return this.latestSessionModels.currentModelId;
    }
    get modelLabels() {
        return { ...this.latestSessionModels.modelLabels };
    }
    getSessionModels(sessionId) {
        if (sessionId && this.sessionModels.has(sessionId)) {
            const state = this.sessionModels.get(sessionId);
            return {
                currentModelId: state.currentModelId,
                availableModels: [...state.availableModels],
                modelLabels: { ...state.modelLabels },
                usesConfigOption: state.usesConfigOption,
                configOptionId: state.configOptionId
            };
        }
        if (sessionId !== undefined)
            return { availableModels: [], modelLabels: {}, usesConfigOption: false };
        return {
            currentModelId: this.latestSessionModels.currentModelId,
            availableModels: [...this.latestSessionModels.availableModels],
            modelLabels: { ...this.latestSessionModels.modelLabels },
            usesConfigOption: this.latestSessionModels.usesConfigOption,
            configOptionId: this.latestSessionModels.configOptionId
        };
    }
    getSessionVariants(sessionId) {
        const src = sessionId ? (this.sessionVariants.get(sessionId) ?? null) : this.latestSessionVariants;
        if (!src)
            return null;
        return {
            configOptionId: src.configOptionId,
            ...(src.currentValue ? { currentValue: src.currentValue } : {}),
            options: src.options.map((o) => ({ ...o }))
        };
    }
    recordSessionModels(sessionId, payload) {
        const extractedVariant = extractAcpSessionVariants(payload);
        if (extractedVariant) {
            const existingVar = this.sessionVariants.get(sessionId);
            const mergedVar = {
                configOptionId: extractedVariant.configOptionId || existingVar?.configOptionId || 'thought_level',
                ...(extractedVariant.currentValue
                    ? { currentValue: extractedVariant.currentValue }
                    : (existingVar?.currentValue ? { currentValue: existingVar.currentValue } : {})),
                options: extractedVariant.options.length > 0
                    ? extractedVariant.options
                    : (existingVar?.options ?? [])
            };
            if (!this.sessionVariants.has(sessionId) && this.sessionVariants.size >= MAX_TRACKED_SESSIONS) {
                const oldest = this.sessionVariants.keys().next().value;
                if (oldest !== undefined)
                    this.sessionVariants.delete(oldest);
            }
            this.sessionVariants.set(sessionId, mergedVar);
            this.latestSessionVariants = mergedVar;
        }
        const extracted = extractAcpSessionModels(payload);
        if (extracted.availableModels.length === 0 && !extracted.currentModelId && !extracted.usesConfigOption) {
            return;
        }
        const existing = this.sessionModels.get(sessionId);
        const merged = {
            currentModelId: extracted.currentModelId ?? existing?.currentModelId,
            availableModels: extracted.availableModels.length > 0
                ? extracted.availableModels
                : (existing?.availableModels ?? []),
            modelLabels: { ...(existing?.modelLabels ?? {}), ...extracted.modelLabels },
            usesConfigOption: extracted.usesConfigOption || Boolean(existing?.usesConfigOption),
            configOptionId: extracted.configOptionId ?? existing?.configOptionId
        };
        for (const id of Object.keys(merged.modelLabels)) {
            if (!merged.availableModels.includes(id))
                delete merged.modelLabels[id];
        }
        if (!this.sessionModels.has(sessionId) && this.sessionModels.size >= MAX_TRACKED_SESSIONS) {
            const oldest = this.sessionModels.keys().next().value;
            if (oldest !== undefined)
                this.sessionModels.delete(oldest);
        }
        this.sessionModels.set(sessionId, merged);
        this.latestSessionModels = merged;
    }
    async start(signal) {
        if (signal?.aborted)
            throw createAbortError();
        if (this.closed)
            throw new Error('ACP client is closed');
        if (this.child || this.transport)
            throw new Error('client already started');
        if (this.options.transport) {
            const transport = this.options.transport;
            this.transport = transport;
            const unsubMsg = transport.onMessage((message) => {
                if (this.closed || this.exitError)
                    return;
                const msgParams = message && typeof message === 'object' && 'params' in message
                    ? message.params
                    : undefined;
                const msgSessionId = msgParams && typeof msgParams === 'object' && 'sessionId' in msgParams && typeof msgParams.sessionId === 'string'
                    ? msgParams.sessionId
                    : undefined;
                this.notifyPendingActivity(msgSessionId);
                try {
                    this.handleParsedMessage(message);
                }
                catch (error) {
                    this.failAll(error instanceof Error ? error : new Error(String(error)));
                }
            });
            const unsubClose = transport.onClose((error) => {
                const err = error ?? new Error('ACP transport closed');
                this.failAll(err);
            });
            this.transportUnsubs.push(unsubMsg, unsubClose);
            if (transport.onStderr) {
                const unsubStderr = transport.onStderr((chunk) => {
                    this.stderrTail = `${this.stderrTail}${chunk}`.slice(-MAX_STDERR_CHARS);
                    this.notifyPendingActivity();
                });
                this.transportUnsubs.push(unsubStderr);
            }
            if (transport.start) {
                await transport.start();
            }
        }
        else {
            const command = this.options.command;
            if (!command || typeof command !== 'string' || !command.trim()) {
                throw new Error('ACP client requires either command or transport');
            }
            const args = this.options.args ?? [];
            const childEnv = scrubGatewayEnv(this.options.env ? { ...this.options.env } : { ...process.env });
            const isPosix = process.platform !== 'win32';
            const spawnTarget = resolveWindowsSpawnTarget(command, args, { env: childEnv });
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
                    this.failAll(error);
            });
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', (chunk) => {
                if (this.closed || this.exitError)
                    return;
                this.buffer += chunk;
                this.notifyPendingActivity();
                void this.drain();
                if (Buffer.byteLength(this.buffer, 'utf8') > MAX_JSONRPC_BUFFER_BYTES) {
                    this.buffer = '';
                    this.failAll(new Error('agent output frame exceeded maximum size'));
                }
            });
            child.stderr.setEncoding('utf8');
            child.stderr.on('data', (chunk) => {
                this.stderrTail = `${this.stderrTail}${chunk}`.slice(-MAX_STDERR_CHARS);
                this.notifyPendingActivity();
            });
            child.on('error', (error) => this.failAll(new Error(`agent process failed: ${error.message}`)));
            child.on('close', (code, exitSignal) => {
                const cleanTail = redactProviderSecrets(this.stderrTail).trim();
                const detail = cleanTail || `exit code ${code ?? 'null'}${exitSignal ? ` signal ${exitSignal}` : ''}`;
                this.failAll(new Error(`agent process exited: ${detail}`));
            });
        }
        const hasFsRead = this.options.allowHostTools !== false && Boolean(this.options.fsReadHandler || this.options.cwd);
        const hasFsWrite = this.options.allowHostTools !== false && Boolean(this.options.fsWriteHandler || this.options.cwd);
        const meta = { session: { notices: true } };
        if (this.options.decisionHandler) {
            meta.causyne = { decisions: true };
        }
        const params = {
            protocolVersion: ACP_PROTOCOL_VERSION,
            clientCapabilities: {
                fs: { readTextFile: hasFsRead, writeTextFile: hasFsWrite },
                terminal: false,
                _meta: meta
            },
            clientInfo: { name: 'Causyne Agent', version: this.options.clientVersion ?? '0.0.0' }
        };
        try {
            const result = await this.request(ACP_METHODS.INITIALIZE, params, 60_000, signal);
            if (!result || result.protocolVersion !== ACP_PROTOCOL_VERSION) {
                throw new Error('ACP peer negotiated an unsupported protocol version');
            }
            if (result.agentCapabilities !== undefined && (result.agentCapabilities === null || typeof result.agentCapabilities !== 'object' || Array.isArray(result.agentCapabilities))) {
                throw new Error('ACP peer returned malformed agent capabilities');
            }
            this.initResult = result;
            return result;
        }
        catch (err) {
            await this.close().catch(() => { });
            throw err;
        }
    }
    async newSession(cwd, mcpServers = [], signal) {
        if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
            throw new Error('newSession requires a valid cwd');
        }
        const result = await this.request(ACP_METHODS.NEW_SESSION, {
            cwd,
            mcpServers: normalizeAcpMcpServers(mcpServers)
        }, 60_000, signal);
        if (!result || typeof result.sessionId !== 'string' || !result.sessionId.trim() || result.sessionId.includes('\0')) {
            throw new Error('agent did not return a session id');
        }
        this.trackKnownSession(result.sessionId);
        this.recordSessionModels(result.sessionId, result);
        return result.sessionId;
    }
    trackKnownSession(sessionId) {
        if (!this.knownSessions.has(sessionId) && this.knownSessions.size >= MAX_TRACKED_SESSIONS) {
            const oldest = this.knownSessions.keys().next().value;
            if (oldest !== undefined)
                this.knownSessions.delete(oldest);
        }
        this.knownSessions.add(sessionId);
    }
    get activePermissionRequests() {
        let total = 0;
        for (const count of this.activePermissionRequestsBySession.values())
            total += count;
        return total;
    }
    incrementPermissionRequest(sessionId) {
        this.activePermissionRequestsBySession.set(sessionId, (this.activePermissionRequestsBySession.get(sessionId) ?? 0) + 1);
    }
    decrementPermissionRequest(sessionId) {
        const next = (this.activePermissionRequestsBySession.get(sessionId) ?? 0) - 1;
        if (next <= 0)
            this.activePermissionRequestsBySession.delete(sessionId);
        else
            this.activePermissionRequestsBySession.set(sessionId, next);
    }
    hasActivePermissionRequest(sessionId) {
        if (!sessionId)
            return this.activePermissionRequestsBySession.size > 0;
        return (this.activePermissionRequestsBySession.get(sessionId) ?? 0) > 0;
    }
    async authenticate(methodId, params = {}, signal) {
        if (typeof methodId !== 'string' || !methodId.trim()) {
            throw new Error('authenticate requires a non-empty methodId');
        }
        return await this.request(ACP_METHODS.AUTHENTICATE, {
            methodId: methodId.trim(),
            params
        }, 30_000, signal);
    }
    async setSessionModel(sessionId, modelId, signal) {
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0') || typeof modelId !== 'string' || !modelId.trim() || modelId.includes('\0')) {
            throw new Error('setSessionModel requires non-empty sessionId and modelId');
        }
        const state = this.getSessionModels(sessionId);
        const applyCurrent = (res) => {
            this.recordSessionModels(sessionId, res);
            const updated = this.sessionModels.get(sessionId);
            if (updated) {
                updated.currentModelId = modelId;
                this.latestSessionModels = updated;
            }
        };
        const isMethodFallbackError = (err) => {
            const code = typeof err === 'object' && err !== null && 'code' in err
                ? err.code
                : undefined;
            if (code === ACP_ERROR_CODES.METHOD_NOT_FOUND)
                return true;
            if (code === ACP_ERROR_CODES.INVALID_PARAMS
                || code === ACP_ERROR_CODES.AUTH_REQUIRED
                || code === ACP_ERROR_CODES.RESOURCE_NOT_FOUND) {
                return false;
            }
            const msg = err instanceof Error ? err.message : String(err);
            return /method not found|unknown method|unsupported method|not implemented/i.test(msg);
        };
        if (state.usesConfigOption) {
            try {
                const res = await this.request(ACP_METHODS.SET_CONFIG_OPTION, {
                    sessionId,
                    configId: state.configOptionId || 'model',
                    value: modelId
                }, 20_000, signal);
                applyCurrent(res);
                return;
            }
            catch (err) {
                if (signal?.aborted || (err instanceof Error && err.name === 'AbortError') || !isMethodFallbackError(err)) {
                    throw err;
                }
                const res = await this.request(ACP_METHODS.SET_MODEL, {
                    sessionId,
                    modelId
                }, 20_000, signal);
                applyCurrent(res);
                return;
            }
        }
        try {
            const res = await this.request(ACP_METHODS.SET_MODEL, {
                sessionId,
                modelId
            }, 20_000, signal);
            applyCurrent(res);
            return;
        }
        catch (err) {
            if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
                throw err;
            }
            if (this.getSessionModels(sessionId).usesConfigOption) {
                const res = await this.request(ACP_METHODS.SET_CONFIG_OPTION, {
                    sessionId,
                    configId: this.getSessionModels(sessionId).configOptionId || 'model',
                    value: modelId
                }, 20_000, signal);
                applyCurrent(res);
                return;
            }
            throw err;
        }
    }
    async setSessionConfigOption(sessionId, configId, value, signal) {
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0')
            || typeof configId !== 'string' || !configId.trim() || configId.includes('\0')
            || typeof value !== 'string' || !value.trim() || value.includes('\0')) {
            throw new Error('setSessionConfigOption requires non-empty sessionId, configId, and value');
        }
        const res = await this.request(ACP_METHODS.SET_CONFIG_OPTION, {
            sessionId,
            configId: configId.trim(),
            value: value.trim()
        }, 20_000, signal);
        this.recordSessionModels(sessionId, res);
        const tracked = this.sessionVariants.get(sessionId);
        if (tracked && tracked.configOptionId === configId.trim()) {
            tracked.currentValue = value.trim();
            this.latestSessionVariants = tracked;
        }
    }
    async setSessionMode(sessionId, modeId, signal) {
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0') || typeof modeId !== 'string' || !modeId.trim() || modeId.includes('\0')) {
            throw new Error('setSessionMode requires non-empty sessionId and modeId');
        }
        await this.request(ACP_METHODS.SET_MODE, {
            sessionId,
            modeId
        }, 30_000, signal);
    }
    async loadSession(sessionId, cwd, signal, mcpServers) {
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0')) {
            throw new Error('loadSession requires a non-empty sessionId');
        }
        if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0'))) {
            throw new Error('loadSession requires a valid cwd');
        }
        const payload = {
            sessionId,
            cwd: cwd || this.options.cwd
        };
        if (mcpServers !== undefined) {
            payload.mcpServers = normalizeAcpMcpServers(mcpServers);
        }
        this.loadingSessions.add(sessionId);
        try {
            const res = await this.request(ACP_METHODS.LOAD, payload, 30_000, signal);
            this.trackKnownSession(sessionId);
            this.recordSessionModels(sessionId, res);
            return res;
        }
        finally {
            this.loadingSessions.delete(sessionId);
        }
    }
    async resumeSession(sessionId, cwd, mcpServers, signal) {
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0')) {
            throw new Error('resumeSession requires a non-empty sessionId');
        }
        if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0'))) {
            throw new Error('resumeSession requires a valid cwd');
        }
        const payload = {
            sessionId,
            cwd: cwd || this.options.cwd
        };
        if (mcpServers !== undefined) {
            payload.mcpServers = normalizeAcpMcpServers(mcpServers);
        }
        const res = await this.request(ACP_METHODS.RESUME, payload, 30_000, signal);
        this.trackKnownSession(sessionId);
        this.recordSessionModels(sessionId, res);
        return res;
    }
    /**
     * Prefer `session/resume` when advertised by the peer (avoids full transcript
     * replay on reconnect and supports live attach), falling back to `session/load`.
     */
    async loadOrResumeSession(sessionId, cwd, mcpServers, signal) {
        const supportsResume = Boolean(this.initResult?.agentCapabilities?.sessionCapabilities?.resume);
        if (supportsResume) {
            try {
                return await this.resumeSession(sessionId, cwd, mcpServers, signal);
            }
            catch (err) {
                const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
                if (code !== ACP_ERROR_CODES.METHOD_NOT_FOUND)
                    throw err;
            }
        }
        return this.loadSession(sessionId, cwd, signal, mcpServers);
    }
    async listSessions(params = {}, signal) {
        if (params.cwd !== undefined && (typeof params.cwd !== 'string' || !params.cwd.trim() || params.cwd.includes('\0'))) {
            throw new Error('listSessions requires a valid cwd');
        }
        const payload = {};
        if (params.cwd !== undefined)
            payload.cwd = params.cwd;
        if (params.cursor !== undefined)
            payload.cursor = params.cursor;
        if (params.includePersisted !== undefined)
            payload.includePersisted = params.includePersisted;
        return this.request(ACP_METHODS.LIST, payload, 30_000, signal);
    }
    async forkSession(sessionId, cwd, signal) {
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0')) {
            throw new Error('forkSession requires a non-empty sessionId');
        }
        if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0'))) {
            throw new Error('forkSession requires a valid cwd');
        }
        const payload = { sessionId };
        if (cwd !== undefined)
            payload.cwd = cwd;
        const res = await this.request(ACP_METHODS.FORK, payload, 30_000, signal);
        if (res && typeof res.sessionId === 'string' && res.sessionId.trim()) {
            this.trackKnownSession(res.sessionId);
            this.recordSessionModels(res.sessionId, res);
        }
        return res;
    }
    async closeSession(sessionId, signal) {
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0')) {
            throw new Error('closeSession requires a non-empty sessionId');
        }
        await this.request(ACP_METHODS.CLOSE, { sessionId }, 30_000, signal);
        this.knownSessions.delete(sessionId);
        this.loadingSessions.delete(sessionId);
        this.activePermissionRequestsBySession.delete(sessionId);
        this.sessionModels.delete(sessionId);
        this.sessionVariants.delete(sessionId);
        this.clearOpenToolCalls(sessionId);
    }
    async deleteSession(sessionId, signal) {
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0')) {
            throw new Error('deleteSession requires a non-empty sessionId');
        }
        const res = await this.request(ACP_METHODS.DELETE, { sessionId }, 30_000, signal);
        this.knownSessions.delete(sessionId);
        this.loadingSessions.delete(sessionId);
        this.activePermissionRequestsBySession.delete(sessionId);
        this.sessionModels.delete(sessionId);
        this.sessionVariants.delete(sessionId);
        this.clearOpenToolCalls(sessionId);
        return res;
    }
    async steerSession(sessionId, text, signal) {
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0')) {
            throw new Error('steerSession requires a non-empty sessionId');
        }
        if (typeof text !== 'string' || !text.trim()) {
            throw new Error('steerSession requires non-empty text');
        }
        return this.request(ACP_METHODS.STEERING, {
            sessionId,
            text: text.trim()
        }, 15_000, signal);
    }
    /**
     * Wait briefly for any timed-out abandoned RPC response to arrive before
     * dispatching a subsequent prompt on the same connection.
     */
    async waitForAbandonedDrain(timeoutMs = 250) {
        if (this.abandonedRpcIds.size === 0)
            return true;
        const boundedMs = Math.max(0, Math.min(5_000, Math.round(timeoutMs)));
        if (boundedMs === 0)
            return this.abandonedRpcIds.size === 0;
        return new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done)
                    return;
                done = true;
                clearTimeout(timer);
                this.lateResponseWaiters.delete(onDrained);
                resolve(this.abandonedRpcIds.size === 0);
            };
            const onDrained = () => {
                if (this.abandonedRpcIds.size === 0)
                    finish();
            };
            const timer = setTimeout(finish, boundedMs);
            if (typeof timer.unref === 'function')
                timer.unref();
            this.lateResponseWaiters.add(onDrained);
        });
    }
    /**
     * Synthesize terminal failed updates for any open tool calls belonging to
     * `sessionId` when a prompt aborts or fails mid-flight, clearing open trackers.
     */
    settleUnfinishedActivity(sessionId, reason = 'Turn interrupted before tool completed') {
        const prefix = `${sessionId}\u0000`;
        const settled = [];
        for (const key of [...this.openToolCalls.keys()]) {
            if (!key.startsWith(prefix))
                continue;
            const toolCallId = key.slice(prefix.length);
            this.openToolCalls.delete(key);
            const update = {
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: 'failed',
                content: [{ type: 'content', content: { type: 'text', text: reason } }]
            };
            settled.push(update);
            for (const listener of [...this.updateListeners]) {
                try {
                    listener(sessionId, update);
                }
                catch { /* isolate listener error */ }
            }
            try {
                this.options.onUpdate?.(sessionId, update);
            }
            catch { /* isolate consumer error */ }
        }
        return settled;
    }
    cancelPendingPermissions(sessionId) {
        for (const [rpcId, entry] of [...this.pendingPermissions.entries()]) {
            if (sessionId && entry.sessionId !== sessionId)
                continue;
            this.pendingPermissions.delete(rpcId);
            entry.cancel();
        }
    }
    isSessionPromptActive(sessionId) {
        return this.activePrompts.has(sessionId);
    }
    getSessionPromptGeneration(sessionId) {
        const gen = this.activePrompts.get(sessionId);
        return typeof gen === 'number' ? gen : null;
    }
    async prompt(sessionId, input, signal) {
        if (signal?.aborted)
            throw createAbortError();
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0'))
            throw new Error('ACP prompt requires a valid session ID');
        if (this.options.allowConcurrentPrompts) {
            if (this.activePrompts.has(sessionId)) {
                throw new Error('ACP session already has an active prompt');
            }
        }
        else if (this.activePrompts.size > 0) {
            throw new Error('ACP client already has an active prompt');
        }
        if (this.abandonedRpcIds.size > 0) {
            await this.waitForAbandonedDrain(250);
        }
        const generation = ++this.promptGeneration;
        this.activePrompts.set(sessionId, generation);
        // Diagnostic text from an earlier turn must not cancel this prompt.
        if (this.activePrompts.size <= 1) {
            this.stderrTail = '';
            this.transport?.clearStderrTail?.();
        }
        const blocks = typeof input === 'string' ? [{ type: 'text', text: input }] : input;
        let collected = '';
        const collector = (update) => {
            if (signal?.aborted)
                return;
            this.notifyPendingActivity(sessionId);
            // handleParsedMessage already notifies options.onUpdate for this session.
            if (update.sessionUpdate === 'agent_message_chunk' &&
                update.content !== null &&
                typeof update.content === 'object' &&
                update.content.type === 'text' &&
                typeof update.content.text === 'string') {
                collected = `${collected}${update.content.text}`.slice(0, MAX_UPDATE_CHARS);
            }
        };
        const listener = (sessionIdFromEvent, update) => {
            if (signal?.aborted)
                return;
            this.notifyPendingActivity(sessionIdFromEvent);
            if (sessionIdFromEvent === sessionId)
                collector(update);
        };
        this.updateListeners.add(listener);
        const onAbort = () => {
            this.cancelPendingPermissions(sessionId);
            try {
                this.notifyCancel(sessionId);
            }
            catch {
                // ignore cancel write failure
            }
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        let completedCleanly = false;
        try {
            const rawPromptTimeout = this.options.promptTimeoutMs;
            const promptTimeoutMs = typeof rawPromptTimeout === 'number' && Number.isFinite(rawPromptTimeout) && rawPromptTimeout > 0
                ? Math.max(10, Math.min(3_600_000, Math.round(rawPromptTimeout)))
                : 15 * 60 * 1000;
            const rawInactivityTimeout = this.options.inactivityTimeoutMs;
            const inactivityTimeoutMs = typeof rawInactivityTimeout === 'number' && Number.isFinite(rawInactivityTimeout) && rawInactivityTimeout > 0
                ? Math.max(10, Math.min(3_600_000, Math.round(rawInactivityTimeout)))
                : 300_000;
            const response = await this.request(ACP_METHODS.PROMPT, {
                sessionId,
                prompt: blocks
            }, promptTimeoutMs, signal, {
                sessionId,
                inactivityTimeoutMs,
                ...(typeof this.options.extendWhileActive === 'boolean' ? { extendWhileActive: this.options.extendWhileActive } : {})
            });
            const rawStopReason = typeof response?.stopReason === 'string'
                ? String(response.stopReason).trim().toLowerCase()
                : '';
            const normalizedStopReason = rawStopReason === 'end_turn' || rawStopReason === 'completed' || rawStopReason === 'stop' || rawStopReason === 'done' || rawStopReason === 'tool_use'
                ? 'end_turn'
                : rawStopReason === 'max_tokens' || rawStopReason === 'length'
                    ? 'max_tokens'
                    : rawStopReason === 'max_turn_requests'
                        ? 'max_turn_requests'
                        : rawStopReason === 'refusal' || rawStopReason === 'content_filter'
                            ? 'refusal'
                            : rawStopReason === 'cancelled' || rawStopReason === 'canceled' || rawStopReason === 'aborted'
                                ? 'cancelled'
                                : null;
            if (!response || !normalizedStopReason) {
                throw new Error('ACP peer returned an invalid prompt stop reason');
            }
            completedCleanly = true;
            return {
                stopReason: normalizedStopReason,
                ...(response?.usage ? { usage: response.usage } : {}),
                text: collected
            };
        }
        finally {
            signal?.removeEventListener('abort', onAbort);
            this.updateListeners.delete(listener);
            this.cancelPendingPermissions(sessionId);
            if (this.activePrompts.get(sessionId) === generation) {
                this.activePrompts.delete(sessionId);
            }
            if (!completedCleanly && this.options.settleOnAbort === true) {
                this.settleUnfinishedActivity(sessionId);
            }
            else {
                this.clearOpenToolCalls(sessionId);
            }
        }
    }
    /**
     * Track peer-native tool calls that are still running.
     *
     * A peer executing a long native command (build, install, decompile) may send
     * no session updates until the command finishes. That silence is work, not a
     * stall, so the inactivity guard re-arms while such a call is open. The hard
     * prompt timeout still bounds the whole turn.
     */
    trackToolCall(sessionId, update) {
        const record = update;
        if (record.sessionUpdate !== 'tool_call' && record.sessionUpdate !== 'tool_call_update')
            return;
        if (typeof record.toolCallId !== 'string' || !record.toolCallId)
            return;
        const key = `${sessionId}\u0000${record.toolCallId}`;
        const status = typeof record.status === 'string' ? record.status : '';
        if (status === 'completed' || status === 'failed' || status === 'cancelled') {
            this.openToolCalls.delete(key);
        }
        else if (record.sessionUpdate === 'tool_call' || status === 'pending' || status === 'in_progress' || status === 'running') {
            if (!this.openToolCalls.has(key) && this.openToolCalls.size >= MAX_OPEN_TOOL_CALLS) {
                const oldest = this.openToolCalls.keys().next().value;
                if (oldest !== undefined)
                    this.openToolCalls.delete(oldest);
            }
            // Refresh timestamp on every live progress update so long tool calls remain tracked.
            this.openToolCalls.set(key, Date.now());
        }
    }
    clearOpenToolCalls(sessionId) {
        const prefix = `${sessionId}\u0000`;
        for (const key of this.openToolCalls.keys()) {
            if (key.startsWith(prefix))
                this.openToolCalls.delete(key);
        }
    }
    hasOpenToolCall(sessionId, maxSilenceMs = ACTIVE_TOOL_TIMEOUT_MS) {
        if (!sessionId || this.closed)
            return false;
        if (this.transport) {
            if (!this.transport.connected)
                return false;
        }
        else if (!this.child || this.child.exitCode !== null) {
            return false;
        }
        const prefix = `${sessionId}\u0000`;
        const now = Date.now();
        for (const [key, startedAt] of this.openToolCalls.entries()) {
            if (key.startsWith(prefix) && now - startedAt < maxSilenceMs)
                return true;
        }
        return false;
    }
    notifyCancel(sessionId) {
        this.write({
            jsonrpc: '2.0',
            method: ACP_METHODS.CANCEL,
            params: { sessionId }
        });
    }
    async close() {
        if (this.closed)
            return;
        this.cancelPendingPermissions();
        this.closed = true;
        const child = this.child;
        const transport = this.transport;
        this.child = null;
        this.transport = null;
        for (const unsub of this.transportUnsubs) {
            try {
                unsub();
            }
            catch { /* ignore */ }
        }
        this.transportUnsubs = [];
        this.buffer = '';
        this.openToolCalls.clear();
        this.activePrompts.clear();
        this.loadingSessions.clear();
        this.knownSessions.clear();
        this.activePermissionRequestsBySession.clear();
        this.abandonedRpcIds.clear();
        for (const waiter of [...this.lateResponseWaiters])
            waiter();
        this.lateResponseWaiters.clear();
        this.updateListeners.clear();
        this.failAll(new Error('client closed'));
        if (transport) {
            await transport.close().catch(() => { });
        }
        if (!child)
            return;
        if (child.exitCode !== null || child.signalCode !== null)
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
    _promptGeneration = 0;
    get promptGeneration() {
        return this._promptGeneration;
    }
    set promptGeneration(val) {
        this._promptGeneration = val;
        if (this.activePrompts.size === 1) {
            const onlyKey = this.activePrompts.keys().next().value;
            if (onlyKey !== undefined)
                this.activePrompts.set(onlyKey, val);
        }
    }
    get promptActive() {
        const first = this.activePrompts.keys().next().value;
        return first ?? null;
    }
    set promptActive(val) {
        this.activePrompts.clear();
        if (typeof val === 'string' && val.length > 0) {
            this.activePrompts.set(val, this._promptGeneration);
        }
    }
    updateListeners = new Set();
    write(message) {
        if (this.closed || this.exitError)
            return;
        if (this.transport) {
            try {
                this.transport.send(message);
            }
            catch (error) {
                this.failAll(error instanceof Error ? error : new Error(String(error)));
            }
            return;
        }
        if (!this.child)
            return;
        try {
            this.child.stdin.write(`${JSON.stringify(message)}\n`);
        }
        catch (error) {
            this.failAll(error instanceof Error ? error : new Error(String(error)));
        }
    }
    drain() {
        if (this.draining)
            return;
        this.draining = true;
        try {
            let index = this.buffer.indexOf('\n');
            while (index >= 0 && !this.closed && !this.exitError) {
                const rawLine = this.buffer.slice(0, index);
                if (Buffer.byteLength(rawLine, 'utf8') > MAX_JSONRPC_BUFFER_BYTES) {
                    this.buffer = '';
                    this.failAll(new Error('agent output frame exceeded maximum size'));
                    break;
                }
                const line = rawLine.replace(/^\uFEFF/, '').trim();
                this.buffer = this.buffer.slice(index + 1);
                if (line) {
                    try {
                        this.handleLine(line);
                    }
                    catch (error) {
                        this.failAll(error instanceof Error ? error : new Error(String(error)));
                    }
                }
                index = this.buffer.indexOf('\n');
            }
        }
        finally {
            this.draining = false;
        }
    }
    handleLine(line) {
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch {
            return;
        }
        this.handleParsedMessage(parsed);
    }
    handleParsedMessage(parsed) {
        if (isJsonRpcResponse(parsed)) {
            this.settle(parsed);
            return;
        }
        if (isJsonRpcRequest(parsed)) {
            // Dispatch server requests concurrently so waiting on HITL permission or
            // host I/O never head-of-line blocks subsequent updates or responses.
            void this.handleServerRequest(parsed).catch(() => { });
            return;
        }
        if (!isJsonRpcNotification(parsed))
            return;
        const method = parsed.method;
        if (method === ACP_METHODS.UPDATE) {
            const params = parsed.params;
            if (params &&
                typeof params.sessionId === 'string' &&
                params.update !== null &&
                typeof params.update === 'object' &&
                !Array.isArray(params.update)) {
                const isAllowedConcurrent = this.options.allowConcurrentPrompts === true && this.knownSessions.has(params.sessionId);
                const isTrackedSession = this.activePrompts.has(params.sessionId)
                    || this.loadingSessions.has(params.sessionId)
                    || isAllowedConcurrent;
                if (this.activePrompts.size > 0 && !isTrackedSession)
                    return;
                this.recordSessionModels(params.sessionId, params.update);
                this.trackToolCall(params.sessionId, params.update);
                for (const listener of [...this.updateListeners]) {
                    listener(params.sessionId, params.update);
                }
                this.options.onUpdate?.(params.sessionId, params.update);
            }
        }
    }
    async handleServerRequest(request) {
        const reqSessionId = typeof request.params?.sessionId === 'string'
            ? request.params.sessionId
            : '';
        if ((request.method === ACP_METHODS.READ_TEXT_FILE || request.method === ACP_METHODS.WRITE_TEXT_FILE)
            && (!reqSessionId || !this.isSessionPromptActive(reqSessionId))) {
            this.write({ jsonrpc: '2.0', id: request.id, error: { code: ACP_ERROR_CODES.INVALID_REQUEST, message: 'Host file request does not belong to the active session' } });
            return;
        }
        if (this.options.allowHostTools === false
            && (request.method === ACP_METHODS.READ_TEXT_FILE || request.method === ACP_METHODS.WRITE_TEXT_FILE)) {
            this.write({ jsonrpc: '2.0', id: request.id,
                error: { code: ACP_ERROR_CODES.INVALID_REQUEST, message: 'Use the advertised Causyne tools for host file access.' } });
            return;
        }
        if (request.method === ACP_METHODS.REQUEST_DECISION) {
            const handler = this.options.decisionHandler;
            const generation = reqSessionId ? this.getSessionPromptGeneration(reqSessionId) : null;
            if (!handler || !reqSessionId || generation === null) {
                this.write({
                    jsonrpc: '2.0',
                    id: request.id,
                    result: { cancelled: true }
                });
                return;
            }
            this.incrementPermissionRequest(reqSessionId);
            let responded = false;
            const replyDecision = (result) => {
                if (responded)
                    return;
                responded = true;
                this.pendingPermissions.delete(request.id);
                this.write({ jsonrpc: '2.0', id: request.id, result });
            };
            this.pendingPermissions.set(request.id, {
                sessionId: reqSessionId,
                generation,
                cancel: () => replyDecision({ cancelled: true })
            });
            try {
                const decision = request.params;
                const rawResult = await handler(decision);
                const stillValid = !this.closed && !this.exitError && this.getSessionPromptGeneration(reqSessionId) === generation;
                if (stillValid && rawResult && typeof rawResult === 'object' && !rawResult.cancelled && typeof rawResult.optionId === 'string') {
                    replyDecision({
                        optionId: rawResult.optionId,
                        ...(typeof rawResult.label === 'string' ? { label: rawResult.label } : {})
                    });
                }
                else {
                    replyDecision({ cancelled: true });
                }
            }
            catch {
                replyDecision({ cancelled: true });
            }
            finally {
                this.pendingPermissions.delete(request.id);
                this.decrementPermissionRequest(reqSessionId);
                this.notifyPendingActivity(reqSessionId);
            }
            return;
        }
        if (request.method === ACP_METHODS.REQUEST_PERMISSION) {
            const handler = this.options.permissionHandler;
            const generation = reqSessionId ? this.getSessionPromptGeneration(reqSessionId) : null;
            if (!handler || !reqSessionId || generation === null) {
                this.write({
                    jsonrpc: '2.0',
                    id: request.id,
                    result: { outcome: { outcome: 'cancelled' } }
                });
                return;
            }
            this.incrementPermissionRequest(reqSessionId);
            let responded = false;
            const replyPermission = (outcome) => {
                if (responded)
                    return;
                responded = true;
                this.pendingPermissions.delete(request.id);
                this.write({ jsonrpc: '2.0', id: request.id, result: { outcome } });
            };
            this.pendingPermissions.set(request.id, {
                sessionId: reqSessionId,
                generation,
                cancel: () => replyPermission({ outcome: 'cancelled' })
            });
            try {
                const permission = request.params;
                const rawOptions = Array.isArray(permission.options) ? permission.options : [];
                if (!permission.toolCall || typeof permission.toolCall.toolCallId !== 'string' || !permission.toolCall.toolCallId.trim() || !rawOptions.length) {
                    throw new Error('Invalid peer permission request');
                }
                const normalizePermKind = (rawKind) => {
                    const k = typeof rawKind === 'string' ? rawKind.trim().toLowerCase() : '';
                    if (k === 'allow_once' || k === 'allow' || k === 'allow_session' || k === 'accept' || k === 'approve')
                        return 'allow_once';
                    if (k === 'allow_always' || k === 'always' || k === 'always_allow')
                        return 'allow_always';
                    if (k === 'reject_once' || k === 'reject' || k === 'deny' || k === 'cancel')
                        return 'reject_once';
                    if (k === 'reject_always' || k === 'always_deny' || k === 'always_reject')
                        return 'reject_always';
                    return null;
                };
                const normalizedOptions = rawOptions.map((option) => {
                    const mappedKind = normalizePermKind(option?.kind);
                    return option && mappedKind ? { ...option, kind: mappedKind } : null;
                });
                const optionIds = new Set(rawOptions.map(option => option?.optionId));
                if (optionIds.size !== rawOptions.length
                    || normalizedOptions.some((option) => !option || typeof option.optionId !== 'string' || !option.optionId.trim() || typeof option.name !== 'string')) {
                    throw new Error('Invalid peer permission choices');
                }
                const normalizedPermission = {
                    ...permission,
                    options: normalizedOptions.filter((o) => Boolean(o))
                };
                const rawOutcome = await handler(normalizedPermission);
                const validOutcome = this.getSessionPromptGeneration(reqSessionId) === generation && !this.closed && !this.exitError && rawOutcome && typeof rawOutcome === 'object' && rawOutcome.outcome === 'selected' && typeof rawOutcome.optionId === 'string' && optionIds.has(rawOutcome.optionId)
                    ? { outcome: 'selected', optionId: rawOutcome.optionId }
                    : { outcome: 'cancelled' };
                replyPermission(validOutcome);
            }
            catch {
                replyPermission({ outcome: 'cancelled' });
            }
            finally {
                this.pendingPermissions.delete(request.id);
                this.decrementPermissionRequest(reqSessionId);
                this.notifyPendingActivity(reqSessionId);
            }
            return;
        }
        if (request.method === ACP_METHODS.READ_TEXT_FILE) {
            const params = request.params;
            const targetPath = params?.path;
            const generation = this.getSessionPromptGeneration(reqSessionId);
            if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
                this.write({
                    jsonrpc: '2.0',
                    id: request.id,
                    error: { code: ACP_ERROR_CODES.INVALID_PARAMS, message: 'Missing file path' }
                });
                return;
            }
            if ([params?.line, params?.limit].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 1)) || (params?.limit !== undefined && !Number.isSafeInteger((params.line ?? 1) + (params.limit - 1)))) {
                this.write({ jsonrpc: '2.0', id: request.id, error: { code: ACP_ERROR_CODES.INVALID_PARAMS, message: 'Invalid file line range' } });
                return;
            }
            try {
                let content;
                if (this.options.fsReadHandler) {
                    const readOpts = {};
                    if (params?.line !== undefined)
                        readOpts.line = params.line;
                    if (params?.limit !== undefined)
                        readOpts.limit = params.limit;
                    content = await this.options.fsReadHandler(targetPath, readOpts);
                }
                else {
                    if (targetPath.includes('\0')) {
                        throw new Error('File path contains invalid NUL byte');
                    }
                    const resolved = path.resolve(this.options.cwd, targetPath);
                    if (!isPhysicalPathAllowed(resolved, [this.options.cwd], false)) {
                        throw new Error('File path is outside the allowed workspace');
                    }
                    if (isCredentialPath(resolved)) {
                        throw new Error('Reading credential files via ACP host bridge is prohibited');
                    }
                    const stat = await fs.lstat(resolved);
                    if (stat.isSymbolicLink() || !stat.isFile()) {
                        throw new Error('Refusing to read symlink or non-regular file');
                    }
                    if (stat.size > MAX_HOST_FILE_BYTES) {
                        throw new Error(`File exceeds maximum readable size (${MAX_HOST_FILE_BYTES} bytes)`);
                    }
                    const rawContent = await fs.readFile(resolved, 'utf8');
                    if (typeof params?.line === 'number' || typeof params?.limit === 'number') {
                        const lines = rawContent.split(/\r?\n/);
                        const start = typeof params?.line === 'number' && Number.isFinite(params.line)
                            ? Math.max(0, Math.floor(params.line) - 1)
                            : 0;
                        const count = typeof params?.limit === 'number' && Number.isFinite(params.limit) && params.limit > 0
                            ? Math.floor(params.limit)
                            : lines.length;
                        content = lines.slice(start, start + count).join('\n');
                    }
                    else {
                        content = rawContent;
                    }
                }
                if (typeof content !== 'string') {
                    throw new Error('Host file read returned non-text content');
                }
                if (Buffer.byteLength(content, 'utf8') > MAX_HOST_FILE_BYTES) {
                    throw new Error(`File exceeds maximum readable size (${MAX_HOST_FILE_BYTES} bytes)`);
                }
                if (this.closed || this.exitError || generation === null || this.getSessionPromptGeneration(reqSessionId) !== generation) {
                    throw new Error('Host file read belongs to a retired prompt');
                }
                this.write({
                    jsonrpc: '2.0',
                    id: request.id,
                    result: { content }
                });
            }
            catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                this.write({
                    jsonrpc: '2.0',
                    id: request.id,
                    error: { code: ACP_ERROR_CODES.RESOURCE_NOT_FOUND, message: `Could not read file: ${msg}` }
                });
            }
            return;
        }
        if (request.method === ACP_METHODS.WRITE_TEXT_FILE) {
            const params = request.params;
            const targetPath = params?.path;
            const content = params?.content;
            const generation = this.getSessionPromptGeneration(reqSessionId);
            const assertActive = () => {
                if (this.closed || this.exitError || generation === null || this.getSessionPromptGeneration(reqSessionId) !== generation) {
                    throw new Error('Host file write belongs to a retired prompt');
                }
            };
            if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0') || typeof content !== 'string') {
                this.write({
                    jsonrpc: '2.0',
                    id: request.id,
                    error: { code: ACP_ERROR_CODES.INVALID_PARAMS, message: 'Missing file path or content' }
                });
                return;
            }
            try {
                if (Buffer.byteLength(content, 'utf8') > MAX_HOST_FILE_BYTES) {
                    throw new Error(`File content exceeds maximum writable size (${MAX_HOST_FILE_BYTES} bytes)`);
                }
                if (this.options.fsWriteHandler) {
                    await this.options.fsWriteHandler(targetPath, content);
                }
                else {
                    if (targetPath.includes('\0')) {
                        throw new Error('File path contains invalid NUL byte');
                    }
                    const resolved = path.resolve(this.options.cwd, targetPath);
                    if (!isPhysicalPathAllowed(resolved, [this.options.cwd], false)) {
                        throw new Error('File path is outside the allowed workspace');
                    }
                    if (isCredentialPath(resolved)) {
                        throw new Error('Writing credential files via ACP host bridge is prohibited');
                    }
                    try {
                        const existing = await fs.lstat(resolved);
                        if (existing.isSymbolicLink() || !existing.isFile()) {
                            throw new Error('Refusing to overwrite symlink or non-regular file');
                        }
                    }
                    catch (statErr) {
                        const code = typeof statErr === 'object' && statErr !== null && 'code' in statErr ? String(statErr.code) : '';
                        if (code !== 'ENOENT')
                            throw statErr;
                    }
                    assertActive();
                    await fs.mkdir(path.dirname(resolved), { recursive: true });
                    assertActive();
                    await fs.writeFile(resolved, content, 'utf8');
                }
                assertActive();
                this.write({
                    jsonrpc: '2.0',
                    id: request.id,
                    result: {}
                });
            }
            catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                this.write({
                    jsonrpc: '2.0',
                    id: request.id,
                    error: { code: ACP_ERROR_CODES.INTERNAL_ERROR, message: `Could not write file: ${msg}` }
                });
            }
            return;
        }
        this.write({
            jsonrpc: '2.0',
            id: request.id,
            error: { code: ACP_ERROR_CODES.METHOD_NOT_FOUND, message: `Unsupported client method: ${request.method}` }
        });
    }
    recordAbandonedRpc(id) {
        if (this.abandonedRpcIds.size >= MAX_ABANDONED_RPCS) {
            const oldest = this.abandonedRpcIds.keys().next().value;
            if (oldest !== undefined)
                this.abandonedRpcIds.delete(oldest);
        }
        this.abandonedRpcIds.set(id, Date.now());
    }
    settle(response) {
        if (response.id === null || response.id === undefined)
            return;
        if (this.abandonedRpcIds.has(response.id)) {
            this.abandonedRpcIds.delete(response.id);
            for (const waiter of [...this.lateResponseWaiters])
                waiter();
            return;
        }
        const pending = this.pending.get(response.id);
        if (!pending)
            return;
        clearTimeout(pending.timer);
        if (pending.inactivityTimer)
            clearTimeout(pending.inactivityTimer);
        if (pending.snifferInterval)
            clearInterval(pending.snifferInterval);
        pending.cleanup?.();
        this.pending.delete(response.id);
        if (response.error) {
            let detail = redactProviderSecrets(String(response.error.message || 'Unknown ACP error')).trim();
            const rawData = response.error.data;
            if (rawData !== undefined && rawData !== null) {
                const dataText = typeof rawData === 'string'
                    ? rawData.trim()
                    : (typeof rawData === 'object' && 'details' in rawData && typeof rawData.details === 'string'
                        ? rawData.details.trim()
                        : (typeof rawData === 'object' && 'message' in rawData && typeof rawData.message === 'string'
                            ? rawData.message.trim()
                            : (() => { try {
                                return JSON.stringify(rawData);
                            }
                            catch {
                                return '';
                            } })()));
                const cleanData = redactProviderSecrets(dataText).slice(0, 600).trim();
                if (cleanData && !detail.includes(cleanData)) {
                    detail = `${detail} (${cleanData})`;
                }
            }
            const isGenericInternal = response.error.code === ACP_ERROR_CODES.INTERNAL_ERROR || /^internal error$/i.test(String(response.error.message || '').trim());
            if (isGenericInternal && this.stderrTail.trim()) {
                const tailLines = redactProviderSecrets(this.stderrTail).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
                const stderrSummary = tailLines.slice(-4).join(' | ').slice(0, 500);
                if (stderrSummary && !detail.includes(stderrSummary)) {
                    detail = `${detail} — stderr: ${stderrSummary}`;
                }
            }
            const err = new Error(`${pending.method} failed: ${detail}`);
            err.code = response.error.code;
            err.data = response.error.data;
            pending.reject(err);
            return;
        }
        pending.resolve(response.result);
    }
    notifyPendingActivity(sessionId) {
        for (const pending of this.pending.values()) {
            if (sessionId && pending.sessionId && pending.sessionId !== sessionId)
                continue;
            pending.notifyActivity?.();
        }
    }
    inspectPeerDiagnostics(sessionId, sinceEpochMs, terminalOnly = false) {
        if (this.exitError) {
            return redactProviderSecrets(this.exitError.message);
        }
        if (this.transport) {
            if (!this.transport.connected || (this.transport.exitCode !== undefined && this.transport.exitCode !== null)) {
                const tail = redactProviderSecrets(this.stderrTail || this.transport.stderrTail || '').trim();
                const detail = tail || (this.transport.exitCode !== undefined && this.transport.exitCode !== null
                    ? `exit code ${this.transport.exitCode}`
                    : 'transport disconnected');
                return `agent process exited: ${detail}`;
            }
        }
        else if (this.child && this.child.exitCode !== null) {
            const detail = redactProviderSecrets(this.stderrTail).trim() || `exit code ${this.child.exitCode}`;
            return `agent process exited: ${detail}`;
        }
        if (this.stderrTail) {
            const diagnostic = /ai_apicallerror|ai_retryerror|rate limit|cannot connect to api|socket connection was closed|socket hang up|econnreset|premature close|stream closed/i;
            const lines = this.stderrTail.split('\n').reverse();
            const match = lines.find((line) => {
                const isTerminal = isAcpQuotaDetail(line) || isAcpAuthDetail(line);
                return isTerminal || (!terminalOnly && diagnostic.test(line));
            });
            if (match)
                return redactProviderSecrets(match).trim();
        }
        // A shared log may contain recoverable or stale errors. Only inspect it
        // for diagnostics after the normal prompt deadline, never to cancel live work.
        if (terminalOnly)
            return null;
        const cmd = (this.options.command || '').toLowerCase();
        const isOpencode = cmd.includes('opencode')
            || (this.options.args && this.options.args.some(a => String(a).toLowerCase().includes('opencode')));
        if (isOpencode) {
            const opencodeErr = this.inspectOpencodeLog(sessionId, sinceEpochMs);
            if (opencodeErr)
                return opencodeErr;
        }
        return null;
    }
    lastOpencodeLogSignature = '';
    lastOpencodeLogResult = null;
    inspectOpencodeLog(sessionId, sinceEpochMs) {
        try {
            const home = os.homedir();
            if (!home)
                return null;
            const xdgData = typeof process.env.XDG_DATA_HOME === 'string' && process.env.XDG_DATA_HOME.trim()
                ? process.env.XDG_DATA_HOME.trim()
                : path.join(home, '.local', 'share');
            const logPath = path.join(xdgData, 'opencode', 'log', 'opencode.log');
            if (!fsSync.existsSync(logPath))
                return null;
            const stat = fsSync.lstatSync(logPath);
            if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0)
                return null;
            const sig = `${logPath}|${stat.mtimeMs}|${stat.size}|${sessionId || ''}|${sinceEpochMs ?? ''}`;
            if (sig === this.lastOpencodeLogSignature) {
                return this.lastOpencodeLogResult;
            }
            const readBytes = Math.min(stat.size, 65536);
            const buffer = Buffer.alloc(readBytes);
            const fd = fsSync.openSync(logPath, 'r');
            try {
                fsSync.readSync(fd, buffer, 0, readBytes, stat.size - readBytes);
            }
            finally {
                fsSync.closeSync(fd);
            }
            const text = buffer.toString('utf8');
            const lines = text.split('\n').filter(Boolean);
            let found = null;
            for (let i = lines.length - 1; i >= Math.max(0, lines.length - 60); i--) {
                const line = lines[i];
                if (!line)
                    continue;
                if (sessionId && !line.includes(sessionId))
                    continue;
                // Ignore normal stream cancellations triggered by session/cancel after <tool_call> detection
                if (/\berror=Aborted\b|\bAbortError\b|\bMessageAbortedError\b/i.test(line)) {
                    continue;
                }
                if (sinceEpochMs !== undefined) {
                    const tsMatch = line.match(/timestamp=([^\s]+)/);
                    if (tsMatch?.[1]) {
                        const lineEpochMs = Date.parse(tsMatch[1]);
                        if (Number.isFinite(lineEpochMs) && lineEpochMs < sinceEpochMs - 250) {
                            continue;
                        }
                    }
                }
                if (line.includes('level=ERROR') || line.includes('AI_APICallError') || line.includes('Free usage limit reached') || line.includes('AI_RetryError')) {
                    const match = line.match(/error\.error="([^"]+)"/) || line.match(/message="([^"]+)"/);
                    if (match && match[1]) {
                        found = redactProviderSecrets(match[1].replace(/\\n/g, ' ')).trim();
                    }
                    else {
                        found = redactProviderSecrets(line).trim();
                    }
                    break;
                }
            }
            this.lastOpencodeLogSignature = sig;
            this.lastOpencodeLogResult = found;
            return found;
        }
        catch {
            // ignore log inspection errors
        }
        return null;
    }
    request(method, params, timeoutMs, signal, options) {
        if (signal?.aborted)
            return Promise.reject(createAbortError());
        if ((!this.child && !this.transport) || this.closed)
            return Promise.reject(new Error('agent process is not running'));
        if (this.exitError)
            return Promise.reject(this.exitError);
        const id = this.nextId++;
        const requestStartMs = Date.now();
        let lastActivityMs = requestStartMs;
        const shouldExtend = typeof options?.extendWhileActive === 'boolean'
            ? options.extendWhileActive
            : timeoutMs >= 30_000;
        const isLongRunningPrompt = Boolean(options?.sessionId && options?.inactivityTimeoutMs && shouldExtend);
        const hardWallCapMs = isLongRunningPrompt
            ? (timeoutMs >= 30_000 ? Math.max(timeoutMs * 4, ACTIVE_TOOL_TIMEOUT_MS) : Math.max(timeoutMs * 4, timeoutMs))
            : timeoutMs;
        return new Promise((resolve, reject) => {
            let settled = false;
            let timer;
            let inactivityTimer;
            let snifferInterval;
            const cleanup = () => {
                signal?.removeEventListener('abort', onAbort);
                if (inactivityTimer) {
                    clearTimeout(inactivityTimer);
                    inactivityTimer = undefined;
                }
                if (snifferInterval) {
                    clearInterval(snifferInterval);
                    snifferInterval = undefined;
                }
            };
            const settleResolve = (value) => {
                if (settled)
                    return;
                settled = true;
                if (timer)
                    clearTimeout(timer);
                cleanup();
                this.pending.delete(id);
                resolve(value);
            };
            const settleReject = (error) => {
                if (settled)
                    return;
                settled = true;
                if (timer)
                    clearTimeout(timer);
                cleanup();
                this.pending.delete(id);
                reject(error);
            };
            const onAbort = () => {
                this.recordAbandonedRpc(id);
                if (options?.sessionId && !this.options.allowConcurrentPrompts)
                    this.exitError ??= createAbortError();
                settleReject(createAbortError());
            };
            const armWallTimer = (delayMs) => {
                const handle = setTimeout(() => {
                    if (settled)
                        return;
                    const now = Date.now();
                    const elapsedMs = now - requestStartMs;
                    const inactWindow = options?.inactivityTimeoutMs ?? 120_000;
                    const hasRecentActivity = (now - lastActivityMs) < inactWindow;
                    const stillMakingProgress = isLongRunningPrompt
                        && elapsedMs < hardWallCapMs
                        && (hasRecentActivity || this.hasActivePermissionRequest(options?.sessionId) || this.hasOpenToolCall(options?.sessionId, ACTIVE_TOOL_TIMEOUT_MS))
                        && !this.inspectPeerDiagnostics(options?.sessionId, requestStartMs, true);
                    if (stillMakingProgress) {
                        const minStep = timeoutMs >= 30_000 ? 5_000 : 25;
                        const remaining = Math.max(minStep, Math.min(inactWindow, hardWallCapMs - elapsedMs));
                        timer = armWallTimer(remaining);
                        const entry = this.pending.get(id);
                        if (entry)
                            entry.timer = timer;
                        return;
                    }
                    this.recordAbandonedRpc(id);
                    if (options?.sessionId)
                        this.notifyCancel(options.sessionId);
                    const diag = this.inspectPeerDiagnostics(options?.sessionId, requestStartMs);
                    if (options?.sessionId && !this.options.allowConcurrentPrompts)
                        this.exitError ??= new Error(`${method} timed out; peer must reconnect`);
                    if (diag) {
                        settleReject(new Error(`ACP Peer Agent (${this.command}) Error: ${diag}`));
                    }
                    else {
                        settleReject(new Error(`${method} timed out after ${Math.round(elapsedMs)}ms`));
                    }
                }, delayMs);
                if (typeof handle.unref === 'function')
                    handle.unref();
                return handle;
            };
            const initialTimer = armWallTimer(timeoutMs);
            timer = initialTimer;
            const resetInactivity = () => {
                if (settled)
                    return;
                lastActivityMs = Date.now();
                const timeoutMsInact = options?.inactivityTimeoutMs;
                if (!timeoutMsInact)
                    return;
                if (inactivityTimer)
                    clearTimeout(inactivityTimer);
                inactivityTimer = setTimeout(() => {
                    if (settled)
                        return;
                    if (this.hasActivePermissionRequest(options?.sessionId)) {
                        resetInactivity();
                        return;
                    }
                    if (this.hasOpenToolCall(options?.sessionId, ACTIVE_TOOL_TIMEOUT_MS) && !this.inspectPeerDiagnostics(options?.sessionId, requestStartMs, true)) {
                        resetInactivity();
                        return;
                    }
                    this.recordAbandonedRpc(id);
                    if (options?.sessionId)
                        this.notifyCancel(options.sessionId);
                    const diag = this.inspectPeerDiagnostics(options?.sessionId, requestStartMs);
                    if (!this.options.allowConcurrentPrompts)
                        this.exitError ??= new Error(`${method} stalled; peer must reconnect`);
                    if (diag) {
                        settleReject(new Error(`ACP Peer Agent (${this.command}) Error: ${diag}`));
                    }
                    else {
                        settleReject(new Error(`${method} stalled: no activity from peer in ${Math.round(timeoutMsInact / 1000)}s`));
                    }
                }, timeoutMsInact);
                if (typeof inactivityTimer.unref === 'function')
                    inactivityTimer.unref();
                const entry = this.pending.get(id);
                if (entry)
                    entry.inactivityTimer = inactivityTimer;
            };
            const sid = options?.sessionId;
            if (sid) {
                snifferInterval = setInterval(() => {
                    if (settled)
                        return;
                    const fatalDiag = this.inspectPeerDiagnostics(sid, requestStartMs, true);
                    if (fatalDiag) {
                        try {
                            this.notifyCancel(sid);
                        }
                        catch { /* ignore */ }
                        this.failAll(new Error(`ACP Peer Agent (${this.command}) Error: ${fatalDiag}`));
                    }
                }, 1500);
                if (typeof snifferInterval.unref === 'function')
                    snifferInterval.unref();
            }
            resetInactivity();
            signal?.addEventListener('abort', onAbort, { once: true });
            this.pending.set(id, {
                resolve: settleResolve,
                reject: settleReject,
                timer: initialTimer,
                inactivityTimer,
                snifferInterval,
                method,
                ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
                cleanup,
                notifyActivity: resetInactivity
            });
            this.write({ jsonrpc: '2.0', id, method, params });
        });
    }
    failAll(error) {
        this.exitError ??= error;
        for (const [id, pending] of this.pending) {
            clearTimeout(pending.timer);
            if (pending.inactivityTimer)
                clearTimeout(pending.inactivityTimer);
            if (pending.snifferInterval)
                clearInterval(pending.snifferInterval);
            pending.cleanup?.();
            pending.reject(error);
            this.pending.delete(id);
        }
    }
}

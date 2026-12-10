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
import { ACP_ERROR_CODES, ACP_METHODS, ACP_PROTOCOL_VERSION, extractAcpSessionModels, extractAcpSessionVariants, isJsonRpcRequest, isJsonRpcResponse, isJsonRpcNotification, normalizeAcpMcpServers } from './protocol.js';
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
export class AcpClient {
    options;
    child = null;
    buffer = '';
    draining = false;
    stderrTail = '';
    pending = new Map();
    openToolCalls = new Map();
    activePermissionRequests = 0;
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
        return this.options.command;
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
        if (this.child)
            throw new Error('client already started');
        const args = this.options.args ?? [];
        const childEnv = this.options.env ? { ...this.options.env } : { ...process.env };
        delete childEnv.CAUSYNE_VAULT_KEY;
        delete childEnv.CAUSYNE_DEV_SECRET;
        delete childEnv.CAUSYNE_DEV_TOKEN;
        const isPosix = process.platform !== 'win32';
        const spawnTarget = resolveWindowsSpawnTarget(this.options.command, args, { env: childEnv });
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
        const hasFsRead = this.options.allowHostTools !== false && Boolean(this.options.fsReadHandler || this.options.cwd);
        const hasFsWrite = this.options.allowHostTools !== false && Boolean(this.options.fsWriteHandler || this.options.cwd);
        const params = {
            protocolVersion: ACP_PROTOCOL_VERSION,
            clientCapabilities: {
                fs: { readTextFile: hasFsRead, writeTextFile: hasFsWrite },
                terminal: false,
                _meta: { session: { notices: true } }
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
        this.recordSessionModels(result.sessionId, result);
        return result.sessionId;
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
                if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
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
    async loadSession(sessionId, cwd, signal) {
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0')) {
            throw new Error('loadSession requires a non-empty sessionId');
        }
        if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0'))) {
            throw new Error('loadSession requires a valid cwd');
        }
        const res = await this.request(ACP_METHODS.LOAD, {
            sessionId,
            cwd: cwd || this.options.cwd
        }, 30_000, signal);
        this.recordSessionModels(sessionId, res);
        return res;
    }
    async prompt(sessionId, input, signal) {
        if (signal?.aborted)
            throw createAbortError();
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0'))
            throw new Error('ACP prompt requires a valid session ID');
        if (this.promptActive)
            throw new Error('ACP client already has an active prompt');
        this.promptActive = sessionId;
        this.promptGeneration++;
        // Diagnostic text from an earlier turn must not cancel this prompt.
        this.stderrTail = '';
        const blocks = typeof input === 'string' ? [{ type: 'text', text: input }] : input;
        let collected = '';
        const collector = (update) => {
            if (signal?.aborted)
                return;
            this.notifyPendingActivity();
            // handleLine already notifies options.onUpdate for this session. Calling
            // it again here duplicated every live chunk and file-action frame.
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
            this.notifyPendingActivity();
            if (sessionIdFromEvent === sessionId)
                collector(update);
        };
        this.updateListeners.add(listener);
        const onAbort = () => {
            try {
                this.notifyCancel(sessionId);
            }
            catch {
                // ignore cancel write failure
            }
        };
        signal?.addEventListener('abort', onAbort, { once: true });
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
            return {
                stopReason: normalizedStopReason,
                ...(response?.usage ? { usage: response.usage } : {}),
                text: collected
            };
        }
        finally {
            signal?.removeEventListener('abort', onAbort);
            this.updateListeners.delete(listener);
            this.promptActive = null;
            this.clearOpenToolCalls(sessionId);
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
    hasOpenToolCall(sessionId, maxSilenceMs = 10 * 60 * 1000) {
        if (!sessionId || !this.child || this.child.exitCode !== null || this.closed)
            return false;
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
        this.closed = true;
        const child = this.child;
        this.child = null;
        this.buffer = '';
        this.openToolCalls.clear();
        this.updateListeners.clear();
        this.failAll(new Error('client closed'));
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
    promptActive = null;
    promptGeneration = 0;
    updateListeners = new Set();
    write(message) {
        if (!this.child || this.closed || this.exitError)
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
                if (this.promptActive && params.sessionId !== this.promptActive)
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
        if ((request.method === ACP_METHODS.READ_TEXT_FILE || request.method === ACP_METHODS.WRITE_TEXT_FILE)
            && (!this.promptActive || request.params?.sessionId !== this.promptActive)) {
            this.write({ jsonrpc: '2.0', id: request.id, error: { code: ACP_ERROR_CODES.INVALID_REQUEST, message: 'Host file request does not belong to the active session' } });
            return;
        }
        if (this.options.allowHostTools === false
            && (request.method === ACP_METHODS.READ_TEXT_FILE || request.method === ACP_METHODS.WRITE_TEXT_FILE)) {
            this.write({ jsonrpc: '2.0', id: request.id,
                error: { code: ACP_ERROR_CODES.INVALID_REQUEST, message: 'Use the advertised Causyne tools for host file access.' } });
            return;
        }
        if (request.method === ACP_METHODS.REQUEST_PERMISSION) {
            const handler = this.options.permissionHandler;
            if (!handler || !this.promptActive || request.params?.sessionId !== this.promptActive) {
                this.write({
                    jsonrpc: '2.0',
                    id: request.id,
                    result: { outcome: { outcome: 'cancelled' } }
                });
                return;
            }
            this.activePermissionRequests++;
            try {
                const permission = request.params;
                const activePrompt = this.promptActive;
                const generation = this.promptGeneration;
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
                const validOutcome = activePrompt !== null && this.promptActive === activePrompt && this.promptGeneration === generation && !this.closed && !this.exitError && rawOutcome && typeof rawOutcome === 'object' && rawOutcome.outcome === 'selected' && typeof rawOutcome.optionId === 'string' && optionIds.has(rawOutcome.optionId)
                    ? { outcome: 'selected', optionId: rawOutcome.optionId }
                    : { outcome: 'cancelled' };
                this.write({ jsonrpc: '2.0', id: request.id, result: { outcome: validOutcome } });
            }
            catch {
                this.write({ jsonrpc: '2.0', id: request.id, result: { outcome: { outcome: 'cancelled' } } });
            }
            finally {
                this.activePermissionRequests = Math.max(0, this.activePermissionRequests - 1);
                this.notifyPendingActivity();
            }
            return;
        }
        if (request.method === ACP_METHODS.READ_TEXT_FILE) {
            const params = request.params;
            const targetPath = params?.path;
            const generation = this.promptGeneration;
            const activePrompt = this.promptActive;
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
                if (this.closed || this.exitError || this.promptActive !== activePrompt || this.promptGeneration !== generation) {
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
            const generation = this.promptGeneration;
            const activePrompt = this.promptActive;
            const assertActive = () => {
                if (this.closed || this.exitError || this.promptActive !== activePrompt || this.promptGeneration !== generation) {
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
    settle(response) {
        if (response.id === null || response.id === undefined)
            return;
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
    notifyPendingActivity() {
        for (const pending of this.pending.values()) {
            pending.notifyActivity?.();
        }
    }
    inspectPeerDiagnostics(sessionId, sinceEpochMs, terminalOnly = false) {
        if (this.exitError) {
            return redactProviderSecrets(this.exitError.message);
        }
        if (this.child && this.child.exitCode !== null) {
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
        if (!this.child || this.closed)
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
            ? (timeoutMs >= 30_000 ? Math.max(timeoutMs * 4, 30 * 60 * 1000) : Math.max(timeoutMs * 4, timeoutMs))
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
                if (options?.sessionId)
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
                        && (hasRecentActivity || this.activePermissionRequests > 0 || this.hasOpenToolCall(options?.sessionId))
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
                    if (options?.sessionId)
                        this.notifyCancel(options.sessionId);
                    const diag = this.inspectPeerDiagnostics(options?.sessionId, requestStartMs);
                    if (options?.sessionId)
                        this.exitError ??= new Error(`${method} timed out; peer must reconnect`);
                    if (diag) {
                        settleReject(new Error(`ACP Peer Agent (${this.options.command}) Error: ${diag}`));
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
                    if (this.activePermissionRequests > 0) {
                        resetInactivity();
                        return;
                    }
                    const maxToolSilenceMs = Math.min(10 * 60 * 1000, Math.max(timeoutMsInact * 3, 300_000));
                    if (this.hasOpenToolCall(options?.sessionId, maxToolSilenceMs) && !this.inspectPeerDiagnostics(options?.sessionId, requestStartMs, true)) {
                        resetInactivity();
                        return;
                    }
                    if (options?.sessionId)
                        this.notifyCancel(options.sessionId);
                    const diag = this.inspectPeerDiagnostics(options?.sessionId, requestStartMs);
                    this.exitError ??= new Error(`${method} stalled; peer must reconnect`);
                    if (diag) {
                        settleReject(new Error(`ACP Peer Agent (${this.options.command}) Error: ${diag}`));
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
                        this.failAll(new Error(`ACP Peer Agent (${this.options.command}) Error: ${fatalDiag}`));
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

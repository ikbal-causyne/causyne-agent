/**
 * Authenticated loopback-only Direct Core SSE Bridge for Causyne Game.
 *
 * Mirrors Causyne Web GUI (Skybridge): Causyne Game operates as a thin visual
 * shell directly over Causyne Agent's warm in-process core (`AgentLoop`,
 * `mcpRegistry`, `sessionJournal`, and `src/licensing/` entitlement gate).
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1` on an ephemeral port (never wildcard/LAN).
 * - Requires a 256-bit random Bearer token verified via `crypto.timingSafeEqual`.
 * - Enforces exact loopback `Host` header to defeat DNS rebinding.
 * - Validates every workspace root via `fs.realpathSync` + `isBlockedWorkspaceRoot`.
 * - Accepts stdio-only session-scoped MCP servers validated via `McpClient.validateDefinition`.
 * - Zero hidden daemons: starts with `launchGameStudio()` and shuts down with `stopGameStudio()`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http, {} from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_PEER_PRESETS } from '../acp/agentCatalog.js';
import { AgentLoop } from '../agentLoop.js';
import { realpathNative } from '../agent/workspaceBoundary.js';
import { createApprovalScope } from '../approvalGrants.js';
import { loadConfig } from '../config.js';
import { getAvailableProvidersOverview, getCachedModels, getCuratedModels, getLiveAntigravityModels, getModelVariantsForPeer, normalizeProviderKey } from '../dynamicCatalogue.js';
import { LICENSE_ENFORCEMENT_ENABLED } from '../licensing/policy.js';
import { McpClient } from '../mcp/mcpClient.js';
import { registerSessionMcpServers, unregisterSessionMcpServers } from '../mcp/mcpRegistry.js';
import { DEFAULT_MODEL_BY_PROVIDER, MODEL_CATALOGUE, PEER_MODEL_CATALOGUE } from '../modelCatalogue.js';
import { resolveModelVariants } from '../modelVariants.js';
import { isAcpProvider } from '../providers/acp.js';
import { isBlockedWorkspaceRoot } from '../sandboxPolicy.js';
import { createSession, getSession } from '../sessionJournal.js';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_PROMPT_BYTES = 2 * 1024 * 1024;
const MAX_SESSION_MCP_SERVERS = 16;
const HEARTBEAT_INTERVAL_MS = 15_000;
const DECISION_TIMEOUT_MS = 5 * 60_000;
const FORBIDDEN_ENV_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
class BridgeRequestError extends Error {
    status;
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}
function readPackageVersion() {
    try {
        const here = path.dirname(fileURLToPath(import.meta.url));
        const pkgPath = path.resolve(here, '..', '..', 'package.json');
        const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));
        return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.0.0';
    }
    catch {
        return '0.0.0';
    }
}
function sendJson(res, status, payload) {
    if (res.writableEnded)
        return;
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
    });
    res.end(body);
}
function sendSse(res, event, data) {
    if (res.writableEnded || res.destroyed)
        return;
    try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
    catch {
        // Client disconnected.
    }
}
function isAuthorized(req, expectedToken) {
    const raw = req.headers.authorization;
    if (typeof raw !== 'string' || !/^Bearer /i.test(raw))
        return false;
    const provided = raw.slice('Bearer '.length).trim();
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expectedToken, 'utf8');
    if (a.length !== b.length || a.length === 0)
        return false;
    return crypto.timingSafeEqual(a, b);
}
function isAllowedHost(req, port) {
    const host = String(req.headers.host || '').trim().toLowerCase();
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}
async function readJsonBody(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        total += buf.byteLength;
        if (total > MAX_BODY_BYTES) {
            throw new BridgeRequestError('Request body too large', 413);
        }
        chunks.push(buf);
    }
    const raw = Buffer.concat(chunks, total).toString('utf8').trim();
    if (!raw)
        return {};
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        throw new BridgeRequestError('Invalid JSON request body', 400);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new BridgeRequestError('Request body must be a JSON object', 400);
    }
    return parsed;
}
function resolveSafeWorkspace(rawCwd) {
    if (typeof rawCwd !== 'string' || !rawCwd.trim() || rawCwd.includes('\0')) {
        throw new BridgeRequestError('cwd is required', 400);
    }
    let resolved;
    try {
        resolved = realpathNative(path.resolve(rawCwd.trim()));
        if (!fs.statSync(resolved).isDirectory())
            throw new Error('not a directory');
    }
    catch {
        throw new BridgeRequestError('cwd is not an accessible directory', 400);
    }
    if (isBlockedWorkspaceRoot(resolved)) {
        throw new BridgeRequestError('cwd points to a blocked system directory', 403);
    }
    return resolved;
}
function parseStdioMcpServers(raw, cwd) {
    if (raw === undefined || raw === null)
        return [];
    if (!Array.isArray(raw)) {
        throw new BridgeRequestError('mcpServers must be an array', 400);
    }
    if (raw.length > MAX_SESSION_MCP_SERVERS) {
        throw new BridgeRequestError(`Maximum ${MAX_SESSION_MCP_SERVERS} MCP servers exceeded`, 400);
    }
    const defs = [];
    const names = new Set();
    for (const entry of raw) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new BridgeRequestError('Each MCP server must be an object', 400);
        }
        const item = entry;
        if (item.enabled !== undefined && typeof item.enabled !== 'boolean') {
            throw new BridgeRequestError('MCP server enabled must be a boolean', 400);
        }
        // A disabled draft has no runtime effect and need not be executable.
        if (item.enabled === false)
            continue;
        const rawType = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
        if ((item.type !== undefined && typeof item.type !== 'string') || (rawType && rawType !== 'stdio') || (item.url !== undefined && item.url !== null)) {
            throw new BridgeRequestError('Only stdio MCP servers are accepted by Causyne Core Bridge', 400);
        }
        if (typeof item.name !== 'string' || !item.name.trim()) {
            throw new BridgeRequestError('MCP server requires a non-empty name', 400);
        }
        if (typeof item.command !== 'string' || !item.command.trim()) {
            throw new BridgeRequestError('MCP server requires a non-empty command', 400);
        }
        if (item.args !== undefined && (!Array.isArray(item.args) || !item.args.every((a) => typeof a === 'string'))) {
            throw new BridgeRequestError('MCP server requires string[] args', 400);
        }
        let env;
        if (item.env !== undefined) {
            const mapped = Object.create(null);
            const addEnv = (name, value) => {
                if (!name || /[=\0]/.test(name) || value.includes('\0')) {
                    throw new BridgeRequestError('Invalid MCP environment variable name or value', 400);
                }
                if (!FORBIDDEN_ENV_KEYS.has(name))
                    mapped[name] = value;
            };
            if (Array.isArray(item.env)) {
                for (const pair of item.env) {
                    if (!pair || typeof pair !== 'object' || Array.isArray(pair)) {
                        throw new BridgeRequestError('MCP env array entries must be { name, value }', 400);
                    }
                    const rec = pair;
                    if (typeof rec.name !== 'string' || !rec.name || typeof rec.value !== 'string') {
                        throw new BridgeRequestError('MCP env entries require string name and value', 400);
                    }
                    addEnv(rec.name, rec.value);
                }
            }
            else if (typeof item.env === 'object' && item.env !== null) {
                for (const [k, v] of Object.entries(item.env)) {
                    if (typeof v !== 'string') {
                        throw new BridgeRequestError('MCP env values must be strings', 400);
                    }
                    addEnv(k, v);
                }
            }
            else {
                throw new BridgeRequestError('Invalid MCP env shape', 400);
            }
            if (Object.keys(mapped).length > 0)
                env = { ...mapped };
        }
        const def = {
            name: item.name.trim(),
            command: item.command.trim(),
            args: Array.isArray(item.args) ? [...item.args] : [],
            cwd,
            ...(env ? { env } : {})
        };
        const problem = McpClient.validateDefinition(def);
        if (problem) {
            throw new BridgeRequestError(`Invalid MCP server "${def.name}": ${problem}`, 400);
        }
        if (names.has(def.name)) {
            throw new BridgeRequestError(`Duplicate MCP server name "${def.name}"`, 400);
        }
        names.add(def.name);
        defs.push(def);
    }
    return defs;
}
function buildModelsPayload(version) {
    const config = loadConfig();
    const provider = typeof config.provider === 'string' && config.provider.trim()
        ? config.provider.trim()
        : 'deepseek';
    const norm = provider.toLowerCase();
    const acp = isAcpProvider(provider);
    const prefixedPeer = norm.startsWith('acp/') || norm.startsWith('acp:');
    const explicitModel = typeof config.model === 'string' ? config.model.trim() : '';
    const peerKey = !acp ? '' : prefixedPeer ? (norm.slice(4).split('/')[0] || 'opencode')
        : norm !== 'acp' ? norm
            : typeof config.peer === 'string' && config.peer
                ? config.peer.toLowerCase()
                : explicitModel && explicitModel !== 'acp' && Object.hasOwn(BUILTIN_PEER_PRESETS, explicitModel.toLowerCase())
                    ? explicitModel.toLowerCase() : 'opencode';
    const catalogueProvider = acp ? `acp/${peerKey}` : normalizeProviderKey(provider);
    const exactDefault = acp ? catalogueProvider : norm;
    const defaultModel = Object.hasOwn(DEFAULT_MODEL_BY_PROVIDER, exactDefault)
        ? DEFAULT_MODEL_BY_PROVIDER[exactDefault]
        : Object.hasOwn(DEFAULT_MODEL_BY_PROVIDER, catalogueProvider)
            ? DEFAULT_MODEL_BY_PROVIDER[catalogueProvider]
            : undefined;
    const configuredModel = explicitModel && !(acp && (explicitModel === 'acp' || explicitModel === peerKey))
        ? explicitModel : (defaultModel || (acp ? peerKey : ''));
    const overview = getAvailableProvidersOverview(config);
    const seen = new Set();
    const modelIds = [];
    const add = (id) => {
        const clean = id.trim();
        if (!clean || seen.has(clean))
            return;
        seen.add(clean);
        modelIds.push(clean);
    };
    if (configuredModel)
        add(configuredModel);
    if (acp) {
        const peerMatch = overview.acp.find((p) => p.providerKey.toLowerCase() === catalogueProvider || p.id.toLowerCase() === peerKey);
        if (peerMatch)
            for (const m of peerMatch.models)
                add(m);
        if (Object.hasOwn(PEER_MODEL_CATALOGUE, peerKey)) {
            for (const m of PEER_MODEL_CATALOGUE[peerKey] ?? [])
                add(m);
        }
    }
    else {
        // Pi and Antigravity are native local providers, advertised in the peer
        // overview even though their runtime is not an ACP provider.
        const local = catalogueProvider === 'pi' || catalogueProvider === 'antigravity';
        const advertised = local
            ? overview.acp.find((p) => p.providerKey.toLowerCase() === catalogueProvider)
            : overview.byok.find((p) => p.id.toLowerCase() === catalogueProvider);
        if (advertised)
            for (const m of advertised.models)
                add(m);
        // Some API providers (e.g. DashScope and Muse) have no overview entry.
        // The shared catalogue uses display labels and canonical cache keys.
        if (!advertised || advertised.models.length === 0) {
            for (const m of getCachedModels(catalogueProvider, config) ?? [])
                add(m);
            for (const m of getCuratedModels(catalogueProvider))
                add(m);
        }
        if (Object.hasOwn(MODEL_CATALOGUE, norm)) {
            for (const m of MODEL_CATALOGUE[norm] ?? [])
                add(m);
        }
        if (catalogueProvider !== norm && Object.hasOwn(MODEL_CATALOGUE, catalogueProvider)) {
            for (const m of MODEL_CATALOGUE[catalogueProvider] ?? [])
                add(m);
        }
    }
    const liveAgyModels = (norm.includes('antigravity') || norm === 'agy')
        ? getLiveAntigravityModels(config)
        : undefined;
    const models = modelIds.slice(0, 40).map((id) => {
        const peerModelVariants = acp ? getModelVariantsForPeer(catalogueProvider, id, config) : undefined;
        const spec = resolveModelVariants({
            provider: catalogueProvider,
            model: id,
            currentVariant: typeof config.reasoningEffort === 'string' ? config.reasoningEffort : null,
            peerModelVariants,
            availableAgyModels: liveAgyModels && liveAgyModels.length > 0 ? liveAgyModels : undefined
        });
        const reasoningLevels = spec.supported ? spec.options.map((o) => o.id) : [];
        return {
            id,
            label: id,
            ...(reasoningLevels.length > 0 ? { reasoningLevels } : {}),
            ...(spec.defaultVariant ? { defaultReasoning: spec.defaultVariant } : {})
        };
    });
    return {
        ok: true,
        agent: 'causyne',
        version,
        provider,
        currentModel: configuredModel || modelIds[0] || undefined,
        models
    };
}
const MODELS_CACHE_TTL_MS = 30_000;
export async function startCausyneCoreBridge() {
    const token = crypto.randomBytes(32).toString('hex');
    const version = readPackageVersion();
    const sessions = new Map();
    const activeTurns = new Map();
    let boundPort = 0;
    let cachedModels = null;
    const getModelsPayload = (forceRefresh) => {
        const now = Date.now();
        if (!forceRefresh && cachedModels && now < cachedModels.expiresAt) {
            return cachedModels.payload;
        }
        const payload = buildModelsPayload(version);
        cachedModels = { payload, expiresAt: now + MODELS_CACHE_TTL_MS };
        return payload;
    };
    const server = http.createServer((req, res) => {
        void (async () => {
            if (!isAllowedHost(req, boundPort)) {
                sendJson(res, 403, { ok: false, error: 'Invalid Host header' });
                return;
            }
            if (!isAuthorized(req, token)) {
                sendJson(res, 401, { ok: false, error: 'Unauthorized' });
                return;
            }
            const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
            const pathname = parsedUrl.pathname;
            if (req.method === 'GET' && pathname === '/v1/health') {
                sendJson(res, 200, {
                    ok: true,
                    agent: 'causyne',
                    version,
                    mode: 'direct-core',
                    licensingEnforced: LICENSE_ENFORCEMENT_ENABLED,
                    activeTurns: activeTurns.size
                });
                return;
            }
            if (req.method === 'GET' && pathname === '/v1/models') {
                const forceRefresh = parsedUrl.searchParams.get('refresh') === '1';
                sendJson(res, 200, getModelsPayload(forceRefresh));
                return;
            }
            if (req.method === 'POST' && pathname === '/v1/cancel') {
                const body = await readJsonBody(req);
                const turnId = typeof body.turnId === 'string' ? body.turnId.trim() : '';
                const active = turnId ? activeTurns.get(turnId) : undefined;
                if (!active) {
                    sendJson(res, 200, { ok: true, cancelled: false });
                    return;
                }
                active.aborted = true;
                for (const pending of active.pendingDecisions.values()) {
                    clearTimeout(pending.timer);
                    pending.resolve(null);
                }
                active.pendingDecisions.clear();
                try {
                    active.loop?.abort();
                }
                catch { /* best-effort */ }
                sendJson(res, 200, { ok: true, cancelled: true });
                return;
            }
            if (req.method === 'POST' && pathname === '/v1/decision') {
                const body = await readJsonBody(req);
                const turnId = typeof body.turnId === 'string' ? body.turnId.trim() : '';
                const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
                if (typeof body.approved !== 'boolean') {
                    sendJson(res, 400, { ok: false, error: 'approved must be a boolean' });
                    return;
                }
                const approved = body.approved;
                const active = turnId ? activeTurns.get(turnId) : undefined;
                const pending = active?.pendingDecisions.get(requestId);
                if (!active || !pending) {
                    sendJson(res, 404, { ok: false, error: 'No pending decision found' });
                    return;
                }
                active.pendingDecisions.delete(requestId);
                clearTimeout(pending.timer);
                pending.resolve(approved
                    ? { optionId: 'allow_once', label: 'Allow once' }
                    : { optionId: 'reject_once', label: 'Deny' });
                sendJson(res, 200, { ok: true });
                return;
            }
            if (req.method === 'POST' && pathname === '/v1/turn') {
                const body = await readJsonBody(req);
                const cwd = resolveSafeWorkspace(body.cwd);
                const prompt = typeof body.prompt === 'string' ? body.prompt : '';
                if (!prompt.trim() || Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
                    sendJson(res, 400, { ok: false, error: 'prompt must be non-empty and under 2 MiB' });
                    return;
                }
                for (const key of ['instructions', 'model', 'reasoning']) {
                    if (body[key] !== undefined && body[key] !== null && typeof body[key] !== 'string') {
                        throw new BridgeRequestError(`${key} must be a string`, 400);
                    }
                }
                const instructions = typeof body.instructions === 'string' && body.instructions.trim()
                    ? body.instructions.trim()
                    : undefined;
                const model = typeof body.model === 'string' && body.model.trim() && body.model.trim() !== 'default'
                    ? body.model.trim()
                    : undefined;
                const reasoning = typeof body.reasoning === 'string' && body.reasoning.trim() && body.reasoning.trim() !== 'default'
                    ? body.reasoning.trim()
                    : undefined;
                if (body.permissionMode !== undefined && body.permissionMode !== null && typeof body.permissionMode !== 'string') {
                    throw new BridgeRequestError('permissionMode must be a string', 400);
                }
                const permissionMode = typeof body.permissionMode === 'string' ? body.permissionMode.trim().toLowerCase() : 'auto';
                const requestedThreadId = typeof body.threadId === 'string' && body.threadId.trim()
                    ? body.threadId.trim()
                    : undefined;
                const mcpDefs = parseStdioMcpServers(body.mcpServers, cwd);
                let sessionState = requestedThreadId ? sessions.get(requestedThreadId) : undefined;
                if (sessionState && path.relative(sessionState.cwd, cwd) !== '') {
                    sendJson(res, 409, { ok: false, error: 'Thread belongs to a different workspace' });
                    return;
                }
                if (!sessionState) {
                    const existingRecord = requestedThreadId ? getSession(requestedThreadId) : null;
                    if (existingRecord?.workspace) {
                        let originalWorkspace = path.resolve(existingRecord.workspace);
                        try {
                            originalWorkspace = realpathNative(originalWorkspace);
                        }
                        catch { /* compare stored path */ }
                        if (path.relative(originalWorkspace, cwd) !== '') {
                            sendJson(res, 409, { ok: false, error: 'Thread belongs to a different workspace' });
                            return;
                        }
                    }
                    const record = existingRecord ?? createSession(cwd, prompt.slice(0, 80), false);
                    sessionState = {
                        id: record.id,
                        cwd,
                        approvalScope: createApprovalScope()
                    };
                    sessions.set(sessionState.id, sessionState);
                }
                // A session's memory is loaded once per AgentLoop. Overlapping turns
                // would read stale history and race when persisting their messages.
                for (const active of activeTurns.values()) {
                    if (active.sessionId === sessionState.id) {
                        sendJson(res, 409, { ok: false, error: 'A turn is already running for this thread' });
                        return;
                    }
                }
                const turnId = `core-${crypto.randomUUID()}`;
                const turn = {
                    turnId,
                    sessionId: sessionState.id,
                    loop: null,
                    aborted: false,
                    pendingDecisions: new Map()
                };
                activeTurns.set(turnId, turn);
                const mcpRegistrationKey = `${sessionState.id}:${turnId}`;
                if (mcpDefs.length > 0) {
                    registerSessionMcpServers(mcpRegistrationKey, mcpDefs);
                }
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream; charset=utf-8',
                    'Cache-Control': 'no-cache, no-transform',
                    'Connection': 'keep-alive',
                    'X-Content-Type-Options': 'nosniff'
                });
                res.flushHeaders?.();
                sendSse(res, 'thread', { threadId: sessionState.id, turnId });
                sendSse(res, 'status', { phase: 'thinking', label: 'Causyne Agent' });
                const heartbeat = setInterval(() => {
                    if (!res.writableEnded && !res.destroyed) {
                        try {
                            res.write(': keepalive\n\n');
                        }
                        catch { /* ignore */ }
                    }
                }, HEARTBEAT_INTERVAL_MS);
                heartbeat.unref?.();
                const onClientClose = () => {
                    if (turn.aborted)
                        return;
                    turn.aborted = true;
                    for (const pending of turn.pendingDecisions.values()) {
                        clearTimeout(pending.timer);
                        pending.resolve(null);
                    }
                    turn.pendingDecisions.clear();
                    try {
                        turn.loop?.abort();
                    }
                    catch { /* ignore */ }
                };
                res.once('close', onClientClose);
                let lastAssistantStreamKey = '';
                let lastAssistantText = '';
                let anonymousMessageId = '';
                let anonymousMessageSequence = 0;
                let lastReasoningText = '';
                let reasoningSegment = 0;
                let failed = false;
                let lastErrorMessage = '';
                const toolApprovals = new Map();
                const sink = {
                    readyState: 1,
                    send: (rawPayload) => {
                        if (turn.aborted || res.writableEnded)
                            return;
                        let event;
                        try {
                            event = JSON.parse(rawPayload);
                        }
                        catch {
                            return;
                        }
                        if (!event || typeof event !== 'object' || typeof event.type !== 'string')
                            return;
                        switch (event.type) {
                            case 'agent_message': {
                                const text = String(event.content ?? '');
                                const key = typeof event.streamId === 'number' || typeof event.streamId === 'string'
                                    ? String(event.streamId)
                                    : '';
                                if (key)
                                    anonymousMessageId = '';
                                const id = key || (anonymousMessageId ||= `msg-${turnId}-${++anonymousMessageSequence}`);
                                const sameStream = id === lastAssistantStreamKey;
                                const delta = sameStream && text.startsWith(lastAssistantText)
                                    ? text.slice(lastAssistantText.length)
                                    : text;
                                lastAssistantStreamKey = id;
                                lastAssistantText = text;
                                if (delta)
                                    sendSse(res, 'message_delta', { id, delta });
                                if (event.streaming !== true) {
                                    if (text)
                                        sendSse(res, 'message_complete', { id, text });
                                    lastAssistantText = '';
                                    lastAssistantStreamKey = '';
                                    anonymousMessageId = '';
                                }
                                return;
                            }
                            case 'agent_reasoning': {
                                const text = String(event.content ?? '');
                                const delta = text.startsWith(lastReasoningText) ? text.slice(lastReasoningText.length) : text;
                                lastReasoningText = event.streaming === true ? text : '';
                                const id = `reason-${turnId}-${reasoningSegment}`;
                                if (delta)
                                    sendSse(res, 'reasoning_delta', { id, delta });
                                if (event.streaming !== true) {
                                    if (text)
                                        sendSse(res, 'reasoning_complete', { id, text });
                                    reasoningSegment++;
                                }
                                return;
                            }
                            case 'agent_activity':
                            case 'status':
                            case 'budget_warning':
                            case 'notice': {
                                const label = String((event.type === 'agent_activity' ? event.activity : event.message) ?? '').trim();
                                if (label || (event.type === 'status' && event.message === '')) {
                                    sendSse(res, 'status', { phase: 'thinking', label });
                                }
                                return;
                            }
                            case 'approval_request': {
                                const id = typeof event.toolCallId === 'string' ? event.toolCallId : '';
                                if (!id.trim())
                                    return;
                                const tool = typeof event.tool === 'string' ? event.tool : 'tool';
                                const risk = typeof event.risk === 'string' ? event.risk : 'unknown';
                                const args = JSON.stringify(event.args ?? {});
                                toolApprovals.set(id, {
                                    title: `Allow ${tool}?`,
                                    detail: `Risk: ${risk}. Arguments: ${args.length > 1050 ? args.slice(0, 1050) + ' (truncated)' : args}`
                                });
                                return;
                            }
                            case 'step_start': {
                                const callId = String(event.toolCallId ?? `tool-${crypto.randomUUID().slice(0, 8)}`);
                                const tool = String(event.tool ?? 'tool');
                                sendSse(res, 'tool_start', {
                                    callId,
                                    tool,
                                    args: event.args && typeof event.args === 'object' ? event.args : {}
                                });
                                return;
                            }
                            case 'step_complete':
                            case 'step_end':
                            case 'step_error': {
                                const callId = String(event.toolCallId ?? `tool-${crypto.randomUUID().slice(0, 8)}`);
                                const tool = String(event.tool ?? 'tool');
                                const ok = event.type !== 'step_error' && event.success !== false;
                                sendSse(res, 'tool_end', {
                                    callId,
                                    tool,
                                    status: ok ? 'completed' : 'failed',
                                    result: event.result ?? event.output,
                                    error: event.error ? String(event.error) : undefined,
                                    args: event.args && typeof event.args === 'object' ? event.args : undefined
                                });
                                return;
                            }
                            case 'agent_plan':
                            case 'plan_update': {
                                if (Array.isArray(event.plan)) {
                                    sendSse(res, 'plan', { entries: event.plan });
                                }
                                return;
                            }
                            case 'usage_update':
                            case 'usage':
                            case 'token_usage': {
                                const inputTokens = typeof event.inputTokens === 'number' ? event.inputTokens : undefined;
                                const outputTokens = typeof event.outputTokens === 'number' ? event.outputTokens : undefined;
                                const totalTokens = typeof event.totalTokens === 'number'
                                    ? event.totalTokens
                                    : inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined;
                                sendSse(res, 'usage', {
                                    inputTokens,
                                    outputTokens,
                                    totalTokens
                                });
                                return;
                            }
                            case 'error': {
                                failed = true;
                                lastErrorMessage = String(event.message ?? 'Causyne Core execution failed');
                                sendSse(res, 'error', { message: lastErrorMessage });
                                return;
                            }
                            default:
                                return;
                        }
                    }
                };
                const peerMcpServers = mcpDefs
                    .filter((def) => typeof def.command === 'string' && def.command.length > 0)
                    .map((def) => ({
                    name: def.name,
                    command: def.command,
                    args: Array.isArray(def.args) ? [...def.args] : [],
                    env: Object.entries(def.env ?? {}).map(([name, value]) => ({ name, value }))
                }));
                try {
                    const loop = new AgentLoop(sink, turnId, prompt, {
                        workspaceRoot: cwd,
                        memorySessionId: sessionState.id,
                        approvalScope: sessionState.approvalScope,
                        ...(model ? { model } : {}),
                        ...(reasoning ? { variant: reasoning } : {}),
                        ...(instructions ? { hostSystemInstructions: instructions } : {}),
                        ...(peerMcpServers.length > 0 ? { peerMcpServers } : {})
                    });
                    const autonomy = permissionMode === 'auto' ? 'C' : (permissionMode === 'ask' ? 'A' : 'B');
                    try {
                        loop.setAutonomyMode(autonomy);
                    }
                    catch { /* keep configured mode */ }
                    loop.waitForDecision = (request) => {
                        if (turn.aborted || res.writableEnded)
                            return Promise.resolve(null);
                        const rec = (request && typeof request === 'object' ? request : {});
                        const requestId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : crypto.randomUUID();
                        // Do not overwrite a pending approval or leave its promise orphaned.
                        if (turn.pendingDecisions.has(requestId))
                            return Promise.resolve(null);
                        const title = typeof rec.question === 'string' ? rec.question.slice(0, 300) : 'Approval required';
                        const detail = typeof rec.detail === 'string' ? rec.detail.slice(0, 1200) : '';
                        const kind = typeof rec.kind === 'string' ? rec.kind : 'other';
                        return new Promise((resolve) => {
                            const timer = setTimeout(() => {
                                turn.pendingDecisions.delete(requestId);
                                resolve(null);
                            }, DECISION_TIMEOUT_MS);
                            timer.unref?.();
                            turn.pendingDecisions.set(requestId, { resolve, timer });
                            sendSse(res, 'approval_request', { turnId, requestId, kind, title, detail });
                        });
                    };
                    // Native tool approvals use AgentLoop's own pending-approval lifecycle.
                    // Surface the request in Game and relay only a real user decision.
                    const nativeWaitForApproval = loop.waitForApproval.bind(loop);
                    loop.waitForApproval = async (toolCallId) => {
                        const details = toolApprovals.get(toolCallId);
                        toolApprovals.delete(toolCallId);
                        if (turn.aborted || res.writableEnded || !details)
                            return false;
                        const requestId = `tool-approval-${toolCallId.trim()}`;
                        if (turn.pendingDecisions.has(requestId))
                            return false;
                        const native = nativeWaitForApproval(toolCallId);
                        const decision = loop.waitForDecision({
                            id: requestId, kind: 'tool', question: details.title, detail: details.detail
                        });
                        const first = await Promise.race([
                            native.then(approved => ({ source: 'native', approved })),
                            decision.then((answer) => ({ source: 'bridge', approved: answer?.optionId === 'allow_once' }))
                        ]);
                        if (first.source === 'bridge') {
                            loop.handleApprovalResponse(toolCallId, first.approved);
                            return native;
                        }
                        const pending = turn.pendingDecisions.get(requestId);
                        if (pending) {
                            turn.pendingDecisions.delete(requestId);
                            clearTimeout(pending.timer);
                            pending.resolve(null);
                        }
                        return first.approved;
                    };
                    turn.loop = loop;
                    await loop.run();
                    if (!turn.aborted) {
                        sendSse(res, 'done', {
                            ok: !failed,
                            stopReason: failed ? 'error' : 'end_turn',
                            ...(failed && lastErrorMessage ? { error: lastErrorMessage } : {})
                        });
                    }
                }
                catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    if (!turn.aborted) {
                        sendSse(res, 'error', { message: msg });
                        sendSse(res, 'done', { ok: false, stopReason: 'error', error: msg });
                    }
                }
                finally {
                    clearInterval(heartbeat);
                    res.off('close', onClientClose);
                    for (const pending of turn.pendingDecisions.values()) {
                        clearTimeout(pending.timer);
                        pending.resolve(null);
                    }
                    turn.pendingDecisions.clear();
                    turn.loop = null;
                    activeTurns.delete(turnId);
                    await unregisterSessionMcpServers(mcpRegistrationKey).catch(() => { });
                    if (!res.writableEnded)
                        res.end();
                }
                return;
            }
            sendJson(res, 404, { ok: false, error: 'Not found' });
        })().catch((err) => {
            const status = typeof err?.status === 'number'
                ? err.status
                : 500;
            const safeError = status === 413
                ? 'Request body too large'
                : status === 400
                    ? (err instanceof BridgeRequestError ? err.message : 'Invalid JSON request body')
                    : status === 403
                        ? 'Forbidden'
                        : status === 404
                            ? 'Not found'
                            : 'Internal bridge error';
            sendJson(res, status, {
                ok: false,
                error: safeError
            });
        });
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            const addr = server.address();
            if (!addr || typeof addr !== 'object') {
                reject(new Error('Failed to bind Causyne Core Bridge on 127.0.0.1'));
                return;
            }
            boundPort = addr.port;
            resolve();
        });
    });
    const warmupTimer = setTimeout(() => {
        try {
            getModelsPayload(false);
        }
        catch { /* best-effort warmup */ }
    }, 50);
    warmupTimer.unref();
    let closing;
    const origin = `http://127.0.0.1:${boundPort}`;
    return {
        url: origin,
        origin,
        port: boundPort,
        token,
        close: () => {
            if (closing)
                return closing;
            clearTimeout(warmupTimer);
            for (const turn of activeTurns.values()) {
                turn.aborted = true;
                for (const pending of turn.pendingDecisions.values()) {
                    clearTimeout(pending.timer);
                    pending.resolve(null);
                }
                turn.pendingDecisions.clear();
                try {
                    turn.loop?.abort();
                }
                catch { /* ignore */ }
            }
            activeTurns.clear();
            closing = new Promise((resolve) => {
                server.close(() => resolve());
                server.closeAllConnections?.();
            });
            return closing;
        }
    };
}

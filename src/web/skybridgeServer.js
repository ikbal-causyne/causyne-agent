import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createApprovalScope } from '../approvalGrants.js';
import { physicalPath } from '../agent/workspaceBoundary.js';
import { auditLog } from '../auditLog.js';
import { getEnterpriseGovernanceControls } from '../enterprisePolicy.js';
import { getPackageVersion } from '../version.js';
import { redactProviderSecrets } from '../providers/byokHttp.js';
import { closeAll as closeAllMcpServers } from '../mcp/mcpRegistry.js';
import { lspSessionManager } from '../lsp/lspClient.js';
import { backgroundTaskManager } from '../backgroundTasks.js';
import { BrowserCapabilityError, closeCausyneBrowser } from '../browser/causyneBrowser.js';
import { ptyTerminalManager } from '../tools/ptyTerminal.js';
import { renderSkybridgeHtml, getCausyneFaviconSvg } from './skybridgeUi.js';
import { SAFE_SESSION_ID_RE, applySecurityHeaders, isAllowedSkybridgeHost, isAllowedSkybridgeOrigin, sendJson, timingSafeBearerMatch } from './server/security.js';
import { serveStaticAsset } from './server/staticAssets.js';
import { startWorkspacePreviewServer } from './server/workspacePreviewServer.js';
import { extractSessionFileEvidence, extractSessionTouchedFiles, normalizeWorkspaceRelCandidate } from './server/sessionTranscript.js';
import { attachRunStream, createDefaultLoopFactory, createRunFramePusher } from './server/activeRuns.js';
import { SkybridgeEventBus } from './server/eventBus.js';
import { IdempotencyLedger } from './server/idempotencyLedger.js';
import { WorkspaceRegistry } from './server/workspaceRegistry.js';
import { handleCoreRoutes } from './server/routesCore.js';
import { handleSettingsRoutes } from './server/routesSettings.js';
import { handleWorkspaceRoutes } from './server/routesWorkspace.js';
import { handleBrowserRoutes } from './server/routesBrowser.js';
import { handleTerminalRoutes } from './server/routesTerminal.js';
import { handleChatRoutes } from './server/routesChat.js';
export { extractSessionFileEvidence, extractSessionTouchedFiles, isAllowedSkybridgeHost, isAllowedSkybridgeOrigin };
export async function startSkybridgeServer(options = {}) {
    const rawRoot = options.workspaceRoot || process.cwd();
    const resolvedRoot = physicalPath(rawRoot);
    if (!resolvedRoot || !fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
        throw new Error(`Invalid Skybridge workspace directory: ${rawRoot}`);
    }
    const workspaceRegistry = new WorkspaceRegistry(resolvedRoot, options.allowedWorkspaces ?? []);
    const workspaceRoot = workspaceRegistry.defaultWorkspaceRoot;
    const token = options.token || crypto.randomBytes(32).toString('base64url');
    const requestedPort = typeof options.port === 'number'
        && Number.isInteger(options.port)
        && options.port >= 0
        && options.port <= 65535
        ? options.port
        : 0;
    const extraOrigins = options.allowedOrigins ?? [];
    const version = getPackageVersion();
    const hasCustomFactory = typeof options.loopFactory === 'function';
    let boundPort = requestedPort;
    let taskCounter = 0;
    // Per-session standing approval scopes (in-memory only; never shared across chats or inherited by forks).
    const sessionApprovalScopes = new Map();
    const getSessionApprovalScope = (sessionId) => {
        const key = sessionId && SAFE_SESSION_ID_RE.test(sessionId) ? sessionId : '';
        if (!key)
            return createApprovalScope();
        let scope = sessionApprovalScopes.get(key);
        if (!scope) {
            scope = createApprovalScope();
            sessionApprovalScopes.set(key, scope);
        }
        return scope;
    };
    const clearSessionApprovalScope = (sessionId) => {
        const scope = sessionApprovalScopes.get(sessionId);
        if (!scope)
            return 0;
        const count = scope.revokeAllAlways();
        sessionApprovalScopes.delete(sessionId);
        return count;
    };
    const eventBus = new SkybridgeEventBus(options.onEvent);
    const idempotencyLedger = new IdempotencyLedger({
        persistPath: options.idempotencyLedgerPath ?? null
    });
    const pushRunFrame = createRunFramePusher(eventBus);
    const loopFactory = options.loopFactory
        ?? createDefaultLoopFactory(getSessionApprovalScope, () => boundPort, token);
    const activeRuns = new Map();
    const recentSettledApprovals = new Map();
    const recentSettledDecisions = new Map();
    const sessionTouchedFilesMap = new Map();
    const browserStreamClients = new Set();
    let browserControlOwner = 'human';
    let browserAgentActivity = {
        active: false,
        tool: '',
        detail: '',
        updatedAt: 0
    };
    const windowBound = options.windowBound === true;
    // Node fires timers above 2^31-1 ms after ~1 ms, which would shut the GUI down instantly.
    const MAX_TIMER_MS = 2_147_483_647;
    const startupGraceMs = typeof options.startupGraceMs === 'number' && options.startupGraceMs >= 500
        ? Math.min(MAX_TIMER_MS, Math.round(options.startupGraceMs))
        : 60_000;
    const closeGraceMs = typeof options.closeGraceMs === 'number' && options.closeGraceMs >= 100
        ? Math.min(MAX_TIMER_MS, Math.round(options.closeGraceMs))
        : 3_500;
    const activeGuiClients = new Set();
    const guiClientStreams = new Map();
    let shutdownTimer = null;
    let closingPromise = null;
    const clearShutdownTimer = () => {
        if (shutdownTimer) {
            clearTimeout(shutdownTimer);
            shutdownTimer = null;
        }
    };
    let closeServerHandle = async () => { };
    const triggerAutoShutdown = (reason) => {
        clearShutdownTimer();
        auditLog.log({ event: 'skybridge_auto_shutdown', reason, port: boundPort });
        void closeServerHandle().finally(() => {
            try {
                void options.onAutoShutdown?.(reason);
            }
            catch {
                // ignore callback errors
            }
        });
    };
    const scheduleCloseIfEmpty = (delayMs, reason) => {
        if (!windowBound || closingPromise)
            return;
        clearShutdownTimer();
        if (activeGuiClients.size > 0)
            return;
        // Future opt-in background tasks or automations can plug in here;
        // by default, closing the GUI window stops everything cleanly (including running loops).
        shutdownTimer = setTimeout(() => {
            shutdownTimer = null;
            if (activeGuiClients.size === 0 && !closingPromise) {
                triggerAutoShutdown(reason);
            }
        }, delayMs);
        shutdownTimer.unref?.();
    };
    const previewServer = await startWorkspacePreviewServer({
        workspaceRoot,
        getStudioPort: () => boundPort,
        extraFrameAncestors: extraOrigins
    });
    auditLog.setContext({ workspace: workspaceRoot });
    const ctx = {
        workspaceRoot,
        workspaceRegistry,
        version,
        token,
        previewBaseUrl: previewServer.baseUrl,
        hasCustomFactory,
        entitlementClient: options.entitlementClient,
        loopFactory,
        eventBus,
        idempotencyLedger,
        getSessionApprovalScope,
        clearSessionApprovalScope,
        activeRuns,
        recentSettledApprovals,
        recentSettledDecisions,
        sessionTouchedFilesMap,
        browserStreamClients,
        getBoundPort: () => boundPort,
        nextTaskId: () => `web-${++taskCounter}-${Date.now()}`,
        findActiveRun: (sessionId) => {
            if (sessionId && activeRuns.has(sessionId))
                return activeRuns.get(sessionId) ?? null;
            if (!sessionId && activeRuns.size === 1)
                return activeRuns.values().next().value ?? null;
            return null;
        },
        pushRunFrame,
        attachRunStream,
        recordSessionTouchedFile: (sessionId, rawPath) => {
            if (!sessionId || !SAFE_SESSION_ID_RE.test(sessionId))
                return;
            const norm = normalizeWorkspaceRelCandidate(workspaceRoot, rawPath);
            if (!norm)
                return;
            let set = sessionTouchedFilesMap.get(sessionId);
            if (!set) {
                set = new Set();
                sessionTouchedFilesMap.set(sessionId, set);
            }
            set.add(norm);
        },
        getBrowserControlOwner: () => browserControlOwner,
        setBrowserControlOwner: (owner) => { browserControlOwner = owner; },
        getBrowserAgentActivity: () => browserAgentActivity,
        setBrowserAgentActivity: (activity) => { browserAgentActivity = activity; },
        broadcastBrowserNotice: (payload) => {
            eventBus.publish('browser', 'shared', payload);
            for (const send of browserStreamClients) {
                try {
                    send(payload);
                }
                catch { /* isolate client write errors */ }
            }
        },
        windowBound,
        registerGuiClient: (clientId) => {
            const id = clientId.trim() || `gui-${crypto.randomUUID()}`;
            activeGuiClients.add(id);
            guiClientStreams.set(id, (guiClientStreams.get(id) ?? 0) + 1);
            clearShutdownTimer();
            let released = false;
            return () => {
                if (released)
                    return;
                released = true;
                const remaining = (guiClientStreams.get(id) ?? 1) - 1;
                if (remaining > 0) {
                    guiClientStreams.set(id, remaining);
                    return;
                }
                guiClientStreams.delete(id);
                activeGuiClients.delete(id);
                if (activeGuiClients.size === 0) {
                    scheduleCloseIfEmpty(closeGraceMs, 'gui_window_closed');
                }
            };
        },
        markGuiClientClosing: (clientId) => {
            const id = clientId.trim();
            if (!id || !activeGuiClients.has(id))
                return;
            activeGuiClients.delete(id);
            guiClientStreams.delete(id);
            if (activeGuiClients.size === 0) {
                scheduleCloseIfEmpty(closeGraceMs, 'gui_window_closed');
            }
        },
        getGuiClientCount: () => activeGuiClients.size,
        requestShutdown: (reason) => {
            triggerAutoShutdown(reason || 'explicit_shutdown');
        }
    };
    const server = http.createServer(async (req, res) => {
        const hostHeader = req.headers.host;
        if (!isAllowedSkybridgeHost(hostHeader, boundPort)) {
            res.statusCode = 403;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ error: 'Forbidden Host header (DNS rebinding protection).' }));
            return;
        }
        const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
        const governance = getEnterpriseGovernanceControls(workspaceRoot);
        const originAllowed = isAllowedSkybridgeOrigin(originHeader, boundPort, extraOrigins, {
            allowRemoteOrigins: !governance.disableRemoteWebOrigins
        });
        applySecurityHeaders(res, originHeader, originAllowed);
        if (originHeader && !originAllowed) {
            sendJson(res, 403, { error: 'Origin not permitted by Causyne Skybridge.' });
            return;
        }
        if (req.method === 'OPTIONS') {
            res.statusCode = 204;
            res.end();
            return;
        }
        const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
        const pathname = parsedUrl.pathname;
        if (req.method === 'GET' && pathname === '/favicon.svg') {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
            res.setHeader('Cache-Control', 'public, max-age=3600');
            res.end(getCausyneFaviconSvg());
            return;
        }
        if (req.method === 'GET' && pathname === '/favicon.ico') {
            res.statusCode = 204;
            res.end();
            return;
        }
        if (req.method === 'GET' && pathname.startsWith('/assets/')) {
            if (serveStaticAsset(pathname, res))
                return;
            sendJson(res, 404, { error: 'Static asset not found.' });
            return;
        }
        if (req.method === 'GET' && pathname === '/') {
            const cspNonce = crypto.randomBytes(16).toString('base64url');
            res.statusCode = 200;
            res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self' 'nonce-${cspNonce}'; `
                + `style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; `
                + `media-src 'self' blob: ${previewServer.origin}; `
                + `frame-src http: https: blob:; object-src 'self' blob:; `
                + `connect-src 'self'; frame-ancestors 'none'`);
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(renderSkybridgeHtml({
                cspNonce,
                workspaceName: path.basename(workspaceRoot),
                version
            }));
            return;
        }
        if (!pathname.startsWith('/api/')) {
            sendJson(res, 404, { error: 'Not found.' });
            return;
        }
        if (!timingSafeBearerMatch(req.headers.authorization, token)) {
            sendJson(res, 401, { error: 'Unauthorized. Valid Skybridge Bearer token required.' });
            return;
        }
        try {
            if (await handleCoreRoutes(req, res, parsedUrl, ctx))
                return;
            if (await handleSettingsRoutes(req, res, parsedUrl, ctx))
                return;
            if (await handleWorkspaceRoutes(req, res, parsedUrl, ctx))
                return;
            if (await handleBrowserRoutes(req, res, parsedUrl, ctx))
                return;
            if (await handleTerminalRoutes(req, res, parsedUrl, ctx))
                return;
            if (await handleChatRoutes(req, res, parsedUrl, ctx))
                return;
            sendJson(res, 404, { error: 'Unknown Skybridge API endpoint.' });
        }
        catch (err) {
            const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
            const status = code === 'ENOENT' ? 404 : 400;
            const rawDetail = redactProviderSecrets(err instanceof Error ? err.message : String(err))
                .replace(/[\r\n]+/g, ' ')
                .trim()
                .slice(0, 300);
            auditLog.log({
                event: 'skybridge_request_error',
                path: pathname,
                status,
                detail: rawDetail
            });
            let response = {
                error: status === 404
                    ? 'Requested workspace resource was not found.'
                    : 'Skybridge request could not be processed.'
            };
            if (err instanceof BrowserCapabilityError) {
                response = {
                    error: err.requiresConsent
                        ? 'Browser access requires your approval.'
                        : 'Browser capability is currently unavailable.',
                    requiresConsent: err.requiresConsent,
                    code: 'BROWSER_CAPABILITY_UNAVAILABLE'
                };
            }
            if (!res.headersSent)
                sendJson(res, status, response);
            else if (!res.writableEnded)
                res.end();
        }
    });
    server.requestTimeout = 0;
    server.timeout = 0;
    server.headersTimeout = 60_000;
    server.keepAliveTimeout = 65_000;
    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(requestedPort, '127.0.0.1', () => {
                server.off('error', reject);
                const addr = server.address();
                boundPort = addr?.port ?? requestedPort;
                resolve();
            });
        });
    }
    catch (err) {
        await previewServer.close().catch(() => { });
        throw err;
    }
    const origin = `http://127.0.0.1:${boundPort}`;
    const url = `${origin}/#token=${token}`;
    auditLog.log({ event: 'skybridge_started', port: boundPort, workspaceRoot, windowBound });
    closeServerHandle = async () => {
        if (closingPromise)
            return closingPromise;
        closingPromise = (async () => {
            clearShutdownTimer();
            activeGuiClients.clear();
            guiClientStreams.clear();
            const providerCloseTasks = [];
            for (const run of activeRuns.values()) {
                run.userStopped = true;
                run.loop.abort?.();
                const maybeLlm = run.loop.llm;
                if (maybeLlm && typeof maybeLlm.close === 'function') {
                    providerCloseTasks.push(Promise.resolve().then(() => maybeLlm.close?.()));
                }
                for (const doneCb of [...run.doneSubscribers]) {
                    try {
                        doneCb();
                    }
                    catch { /* ignore */ }
                }
            }
            activeRuns.clear();
            sessionApprovalScopes.clear();
            eventBus.closeAll();
            await Promise.race([
                Promise.allSettled([
                    ...providerCloseTasks,
                    Promise.resolve().then(() => previewServer.close()),
                    Promise.resolve().then(() => closeCausyneBrowser()),
                    Promise.resolve().then(() => closeAllMcpServers()),
                    Promise.resolve().then(() => lspSessionManager.shutdownAll()),
                    Promise.resolve().then(() => backgroundTaskManager.stopAll()),
                    Promise.resolve().then(() => ptyTerminalManager.closeAll())
                ]),
                new Promise((resolve) => {
                    const timer = setTimeout(resolve, 2500);
                    timer.unref?.();
                })
            ]);
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(() => resolve()));
        })();
        return closingPromise;
    };
    if (windowBound) {
        scheduleCloseIfEmpty(startupGraceMs, 'gui_startup_timeout');
    }
    return {
        url,
        origin,
        port: boundPort,
        token,
        workspaceRoot,
        previewBaseUrl: previewServer.baseUrl,
        close: closeServerHandle
    };
}

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '../../infra/atomicWriter.js';
import { createSession, deleteSession, forkSession, getSession, listSessions, renameSession, rewindSession } from '../../sessionJournal.js';
import { collectWorkingTreeDiff } from '../../diffReview.js';
import { auditLog } from '../../auditLog.js';
import { redactProviderSecrets } from '../../providers/byokHttp.js';
import { isIgnoredByCausyneIgnore } from '../../ignoreRules.js';
import { listCommands, parseCommand, runCommand } from '../../commands.js';
import { isWithinPhysicalPath, physicalPath } from '../../agent/workspaceBoundary.js';
import { isCheckpointInWorkspace, listGroups, listWorkspaceCheckpoints, redoLast, revertWorkspaceFile, undoLast, undoTask } from '../../checkpoints.js';
import { listCompiledSkills } from '../../skillsManager.js';
import { serverStatus } from '../../mcp/mcpRegistry.js';
import { listAllPeers } from '../../acp/peerProfiles.js';
import { listWorktrees } from '../../worktreeManager.js';
import { backgroundTaskManager } from '../../backgroundTasks.js';
import { causyneBrowser } from '../../browser/causyneBrowser.js';
import { SAFE_SESSION_ID_RE, readJsonBody, sendJson } from './security.js';
import { parseAfterSeq } from './eventBus.js';
import { extractIdempotencyKey, hashIdempotencyPayload } from './idempotencyLedger.js';
import { MAX_MEDIA_STREAM_BYTES, buildContentDisposition, isStreamableMediaExtension, parseByteRangeHeader } from './mediaTypes.js';
import { probeMediaFileMetadata } from './mediaProbe.js';
import { assertVerifiedWorkspaceTarget, listOpenWithApplications, moveWorkspaceTargetToTrash, openWorkspaceTargetInDefaultApp, openWorkspaceTargetWithApp, revealWorkspaceTargetInOS, validateWorkspaceEntryName } from './nativeFileActions.js';
import { DEFAULT_SEARCH_EXCLUDES, MAX_FILE_READ_BYTES, MAX_FILE_WRITE_BYTES, MAX_RAW_FILE_BYTES, buildSynthesizedWriteHunk, fileVersionTag, formatByteSize, inferSafeMimeType, listWorkspaceDirectory, listWorkspaceEntries, looksLikeBinaryBuffer, packLocalHtmlPreview, readLastGitCommitDiffForFile, resolveWorkspaceRelativePath, searchWorkspaceEntries, workspaceMatchesSession } from './workspaceFiles.js';
import { deleteSessionFeedback, getSessionFeedback, pruneSessionFeedbackAfter, setMessageFeedback } from './messageFeedback.js';
import { extractSessionDisplayMessages, extractSessionFileEvidence, extractSessionTouchedFiles, parseSessionIdRoute, parseSessionStreamRoute, parseSessionSubRoute } from './sessionTranscript.js';
export async function handleWorkspaceRoutes(req, res, parsedUrl, ctx) {
    const pathname = parsedUrl.pathname;
    const { workspaceRoot } = ctx;
    if (req.method === 'GET' && pathname === '/api/sessions') {
        const all = listSessions();
        const scoped = all.filter((row) => workspaceMatchesSession(row.workspace, workspaceRoot));
        sendJson(res, 200, {
            ok: true,
            sessions: scoped.slice(0, 50).map((row) => {
                const run = ctx.activeRuns.get(row.id);
                const isRunning = Boolean(run && (run.status === 'running' || run.status === 'awaiting_client'));
                return {
                    id: row.id,
                    title: row.title,
                    createdAt: row.createdAt,
                    updatedAt: row.updatedAt,
                    messageCount: row.messageCount,
                    running: isRunning,
                    awaitingClient: Boolean(run && run.status === 'awaiting_client')
                };
            })
        });
        return true;
    }
    const sessionStreamId = parseSessionStreamRoute(pathname);
    if (req.method === 'GET' && sessionStreamId) {
        const run = ctx.activeRuns.get(sessionStreamId);
        if (!run || (run.status !== 'running' && run.status !== 'awaiting_client')) {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store');
            res.end(`${JSON.stringify({ type: 'idle', sessionId: sessionStreamId })}\n`);
            return true;
        }
        const afterSeq = parseAfterSeq(parsedUrl.searchParams.get('afterSeq'), req.headers['last-event-id']);
        ctx.attachRunStream(req, res, run, true, afterSeq);
        return true;
    }
    const approvalsSessionId = parseSessionSubRoute(pathname, 'approvals');
    if (approvalsSessionId && (req.method === 'GET' || req.method === 'DELETE')) {
        const existing = getSession(approvalsSessionId);
        if (!existing || !workspaceMatchesSession(existing.workspace, workspaceRoot)) {
            sendJson(res, 404, { error: 'Session not found in this workspace.' });
            return true;
        }
        const scope = ctx.getSessionApprovalScope(existing.id);
        if (req.method === 'GET') {
            const activeRun = ctx.activeRuns.get(existing.id);
            sendJson(res, 200, {
                ok: true,
                sessionId: existing.id,
                standingApprovals: scope.listAlwaysAllowed(),
                pendingApprovals: activeRun ? [...activeRun.pendingApprovals.values()] : [],
                pendingDecisions: activeRun ? [...activeRun.pendingDecisions.values()] : []
            });
            return true;
        }
        const toolParam = (parsedUrl.searchParams.get('tool') || '').trim();
        let revokedCount = 0;
        if (toolParam) {
            revokedCount = scope.revokeAlways(toolParam) ? 1 : 0;
        }
        else {
            revokedCount = scope.revokeAllAlways();
        }
        auditLog.log({
            event: 'skybridge_approval_revoked',
            sessionId: existing.id,
            tool: toolParam || '*',
            revokedCount
        });
        ctx.eventBus.publish('approval', existing.id, {
            type: 'standing_approvals_changed',
            sessionId: existing.id,
            standingApprovals: scope.listAlwaysAllowed(),
            revokedCount
        });
        sendJson(res, 200, {
            ok: true,
            sessionId: existing.id,
            revokedCount,
            standingApprovals: scope.listAlwaysAllowed()
        });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/sessions') {
        const body = await readJsonBody(req);
        const rawTitle = typeof body.title === 'string' ? body.title.trim().slice(0, 80) : '';
        const idemKey = extractIdempotencyKey(req.headers['idempotency-key'], body.clientRequestId);
        const idemHash = idemKey ? hashIdempotencyPayload({ title: rawTitle || 'Untitled' }) : '';
        if (idemKey) {
            const lookup = ctx.idempotencyLedger.begin('POST /api/sessions', idemKey, idemHash);
            if (lookup.kind === 'conflict') {
                sendJson(res, 409, { ok: false, code: 'IDEMPOTENCY_KEY_CONFLICT', error: 'Idempotency key conflict.' });
                return true;
            }
            if (lookup.kind === 'in_flight') {
                sendJson(res, 409, { ok: false, code: 'REQUEST_IN_FLIGHT', error: 'Duplicate request in flight.' });
                return true;
            }
            if (lookup.kind === 'replay') {
                sendJson(res, lookup.status, { ...lookup.body, replayed: true });
                return true;
            }
        }
        const created = createSession(workspaceRoot, rawTitle || 'Untitled', false);
        const responseBody = {
            ok: true,
            session: {
                id: created.id,
                title: created.title,
                createdAt: created.createdAt,
                updatedAt: created.updatedAt,
                messageCount: 0,
                messages: []
            }
        };
        if (idemKey)
            ctx.idempotencyLedger.commit('POST /api/sessions', idemKey, idemHash, 201, responseBody);
        ctx.eventBus.publish('workspace', created.id, {
            type: 'session_created',
            sessionId: created.id,
            title: created.title
        });
        sendJson(res, 201, responseBody);
        return true;
    }
    const forkSessionId = parseSessionSubRoute(pathname, 'fork');
    if (req.method === 'POST' && forkSessionId) {
        const existing = getSession(forkSessionId);
        if (!existing || !workspaceMatchesSession(existing.workspace, workspaceRoot)) {
            sendJson(res, 404, { error: 'Session not found in this workspace.' });
            return true;
        }
        const body = await readJsonBody(req);
        let upToMessageIndex;
        if (body.upToMessageIndex !== undefined && body.upToMessageIndex !== null) {
            if (typeof body.upToMessageIndex !== 'number' || !Number.isInteger(body.upToMessageIndex) || body.upToMessageIndex < 0) {
                sendJson(res, 400, { error: 'upToMessageIndex must be a non-negative integer.' });
                return true;
            }
            if (existing.messages.length > 0) {
                upToMessageIndex = Math.min(body.upToMessageIndex, existing.messages.length - 1);
            }
        }
        const rawTitle = typeof body.title === 'string' ? body.title.trim().slice(0, 80) : '';
        const idemKey = extractIdempotencyKey(req.headers['idempotency-key'], body.clientRequestId);
        const idemHash = idemKey
            ? hashIdempotencyPayload({ sourceId: existing.id, title: rawTitle, upToMessageIndex: upToMessageIndex ?? null })
            : '';
        if (idemKey) {
            const lookup = ctx.idempotencyLedger.begin(`POST /api/sessions/${existing.id}/fork`, idemKey, idemHash);
            if (lookup.kind === 'conflict') {
                sendJson(res, 409, { ok: false, code: 'IDEMPOTENCY_KEY_CONFLICT', error: 'Idempotency key conflict.' });
                return true;
            }
            if (lookup.kind === 'in_flight') {
                sendJson(res, 409, { ok: false, code: 'REQUEST_IN_FLIGHT', error: 'Duplicate fork request in flight.' });
                return true;
            }
            if (lookup.kind === 'replay') {
                sendJson(res, lookup.status, { ...lookup.body, replayed: true });
                return true;
            }
        }
        const forked = forkSession(existing.id, {
            workspace: workspaceRoot,
            makeActive: false,
            ...(rawTitle ? { title: rawTitle } : {}),
            ...(upToMessageIndex !== undefined ? { upToMessageIndex } : {})
        });
        if (!forked) {
            if (idemKey)
                ctx.idempotencyLedger.abort(`POST /api/sessions/${existing.id}/fork`, idemKey);
            sendJson(res, 500, { error: 'Could not fork session.' });
            return true;
        }
        auditLog.log({
            event: 'skybridge_session_fork',
            sessionId: forked.id,
            sourceSessionId: existing.id,
            messageCount: forked.messages.length
        });
        const responseBody = {
            ok: true,
            forkedFrom: existing.id,
            session: {
                id: forked.id,
                title: forked.title,
                createdAt: forked.createdAt,
                updatedAt: forked.updatedAt,
                messageCount: forked.messages.length,
                messages: extractSessionDisplayMessages(forked.messages, workspaceRoot),
                touchedFiles: extractSessionTouchedFiles(forked.messages, workspaceRoot)
            }
        };
        if (idemKey) {
            ctx.idempotencyLedger.commit(`POST /api/sessions/${existing.id}/fork`, idemKey, idemHash, 201, responseBody);
        }
        ctx.eventBus.publish('workspace', forked.id, {
            type: 'session_forked',
            sessionId: forked.id,
            forkedFrom: existing.id,
            title: forked.title
        });
        sendJson(res, 201, responseBody);
        return true;
    }
    const rewindSessionId = parseSessionSubRoute(pathname, 'rewind');
    if (req.method === 'POST' && rewindSessionId) {
        const existing = getSession(rewindSessionId);
        if (!existing || !workspaceMatchesSession(existing.workspace, workspaceRoot)) {
            sendJson(res, 404, { error: 'Session not found in this workspace.' });
            return true;
        }
        const body = await readJsonBody(req);
        const dryRun = body.dryRun === true;
        const full = body.full !== false;
        const rawScope = typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : 'conversation';
        if (rawScope !== 'conversation' && rawScope !== 'both') {
            sendJson(res, 400, { error: 'scope must be "conversation" or "both".' });
            return true;
        }
        const scope = rawScope;
        let keepCount = null;
        if (typeof body.beforeMessageIndex === 'number' && Number.isInteger(body.beforeMessageIndex)) {
            if (body.beforeMessageIndex < 0 || body.beforeMessageIndex >= existing.messages.length) {
                sendJson(res, 400, { error: 'beforeMessageIndex is out of range for this session.' });
                return true;
            }
            keepCount = body.beforeMessageIndex;
        }
        else if (typeof body.upToMessageIndex === 'number' && Number.isInteger(body.upToMessageIndex)) {
            if (body.upToMessageIndex < 0 || body.upToMessageIndex >= existing.messages.length) {
                sendJson(res, 400, { error: 'upToMessageIndex is out of range for this session.' });
                return true;
            }
            keepCount = body.upToMessageIndex + 1;
        }
        else if (typeof body.keepMessageCount === 'number' && Number.isInteger(body.keepMessageCount)) {
            if (body.keepMessageCount < 0 || body.keepMessageCount > existing.messages.length) {
                sendJson(res, 400, { error: 'keepMessageCount is out of range for this session.' });
                return true;
            }
            keepCount = body.keepMessageCount;
        }
        if (keepCount === null) {
            sendJson(res, 400, { error: 'One of beforeMessageIndex, upToMessageIndex, or keepMessageCount is required.' });
            return true;
        }
        const explicitTaskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
        if (explicitTaskId) {
            if (!SAFE_TASK_ID_RE.test(explicitTaskId)) {
                sendJson(res, 400, { error: 'Invalid checkpoint taskId.' });
                return true;
            }
            if (!isCheckpointInWorkspace(explicitTaskId, workspaceRoot)) {
                sendJson(res, 404, { error: 'Checkpoint not found in this workspace.' });
                return true;
            }
        }
        if (!dryRun) {
            const sessionRun = ctx.activeRuns.get(existing.id);
            if (sessionRun && (sessionRun.status === 'running' || sessionRun.status === 'awaiting_client')) {
                sendJson(res, 409, { error: 'Stop the active response before rewinding this conversation.' });
                return true;
            }
            if (scope === 'both' && hasActiveWorkspaceRun(ctx)) {
                sendJson(res, 409, { error: 'Wait for active workspace tasks to finish before restoring files.' });
                return true;
            }
        }
        const keptMessages = existing.messages.slice(0, keepCount);
        const removedMessages = existing.messages.slice(keepCount);
        const removedTurns = removedMessages.filter((m) => m.role === 'user').length;
        const firstRemovedUser = removedMessages.find((m) => m.role === 'user');
        const previewPrompt = extractPromptText(firstRemovedUser);
        const matchedTaskIds = matchSessionCheckpointsForRewind(workspaceRoot, existing.id, keptMessages, removedMessages, explicitTaskId || undefined);
        const previewMap = new Map();
        for (const cpTaskId of matchedTaskIds) {
            const dry = undoTask(cpTaskId, { dryRun: true, scope: 'code', full, workspaceRoot });
            if (dry && dry.ok) {
                for (const item of normalizeUndoResults(workspaceRoot, dry.results)) {
                    previewMap.set(item.path, item.action);
                }
            }
        }
        const filePreview = [...previewMap.entries()].map(([p, action]) => ({ path: p, action }));
        if (dryRun) {
            sendJson(res, 200, {
                ok: true,
                dryRun: true,
                sessionId: existing.id,
                keepCount,
                removedCount: removedMessages.length,
                removedTurns,
                rewoundPrompt: previewPrompt,
                checkpointTaskIds: matchedTaskIds,
                filePreview
            });
            return true;
        }
        const fileResults = [];
        if (scope === 'both' && matchedTaskIds.length > 0) {
            for (const cpTaskId of matchedTaskIds) {
                const applied = undoTask(cpTaskId, { dryRun: false, scope: 'code', full, workspaceRoot });
                if (applied && applied.ok) {
                    fileResults.push(...normalizeUndoResults(workspaceRoot, applied.results));
                }
            }
        }
        const rewound = rewindSession(existing.id, keepCount);
        if (!rewound) {
            sendJson(res, 500, { error: 'Could not rewind session.' });
            return true;
        }
        const feedbackMap = pruneSessionFeedbackAfter(existing.id, keepCount - 1);
        const remainingTouched = extractSessionTouchedFiles(rewound.session.messages, workspaceRoot);
        if (remainingTouched.length > 0) {
            ctx.sessionTouchedFilesMap.set(existing.id, new Set(remainingTouched));
        }
        else {
            ctx.sessionTouchedFilesMap.delete(existing.id);
        }
        auditLog.log({
            event: 'skybridge_session_rewind',
            sessionId: existing.id,
            keepCount,
            removedCount: rewound.removedCount,
            scope,
            restoredFiles: fileResults.length
        });
        const displayMessages = extractSessionDisplayMessages(rewound.session.messages, workspaceRoot).map((msg) => {
            const keyIndex = typeof msg.sourceMessageIndex === 'number' ? msg.sourceMessageIndex : msg.displayIndex;
            const rating = keyIndex !== undefined ? feedbackMap[keyIndex] : undefined;
            return rating ? { ...msg, feedback: rating } : msg;
        });
        sendJson(res, 200, {
            ok: true,
            dryRun: false,
            sessionId: existing.id,
            keepCount,
            removedCount: rewound.removedCount,
            removedTurns,
            rewoundPrompt: rewound.rewoundPrompt,
            scope,
            fileResults,
            checkpoints: listWorkspaceCheckpoints(workspaceRoot, 25),
            session: {
                id: rewound.session.id,
                title: rewound.session.title,
                createdAt: rewound.session.createdAt,
                updatedAt: rewound.session.updatedAt,
                messageCount: rewound.session.messages.length,
                messages: displayMessages,
                touchedFiles: remainingTouched
            }
        });
        return true;
    }
    const feedbackSessionId = parseSessionSubRoute(pathname, 'feedback');
    if (req.method === 'POST' && feedbackSessionId) {
        const existing = getSession(feedbackSessionId);
        if (!existing || !workspaceMatchesSession(existing.workspace, workspaceRoot)) {
            sendJson(res, 404, { error: 'Session not found in this workspace.' });
            return true;
        }
        const body = await readJsonBody(req);
        const messageIndex = body.messageIndex;
        if (typeof messageIndex !== 'number' || !Number.isInteger(messageIndex) || messageIndex < 0 || messageIndex > 10000) {
            sendJson(res, 400, { error: 'messageIndex must be a non-negative integer.' });
            return true;
        }
        if (existing.messages.length > 0 && messageIndex >= existing.messages.length) {
            sendJson(res, 400, { error: 'messageIndex is out of range for this session.' });
            return true;
        }
        let nextRating;
        if (body.rating === 'up' || body.rating === 'down') {
            nextRating = body.rating;
        }
        else if (body.rating === null || body.rating === '') {
            nextRating = null;
        }
        else {
            sendJson(res, 400, { error: 'rating must be "up", "down", or null.' });
            return true;
        }
        const feedback = setMessageFeedback(existing.id, messageIndex, nextRating);
        auditLog.log({
            event: 'skybridge_message_feedback',
            sessionId: existing.id,
            messageIndex,
            rating: nextRating ?? 'cleared'
        });
        sendJson(res, 200, {
            ok: true,
            sessionId: existing.id,
            messageIndex,
            rating: nextRating,
            feedback
        });
        return true;
    }
    const sessionIdParam = parseSessionIdRoute(pathname);
    if (sessionIdParam) {
        const existing = getSession(sessionIdParam);
        if (!existing || !workspaceMatchesSession(existing.workspace, workspaceRoot)) {
            sendJson(res, 404, { error: 'Session not found in this workspace.' });
            return true;
        }
        if (req.method === 'GET') {
            const persistedTouched = extractSessionTouchedFiles(existing.messages, workspaceRoot);
            const liveTouched = [...(ctx.sessionTouchedFilesMap.get(existing.id) ?? [])];
            const touchedFiles = [...new Set([...persistedTouched, ...liveTouched])].sort();
            const activeRun = ctx.activeRuns.get(existing.id);
            const isRunning = Boolean(activeRun && (activeRun.status === 'running' || activeRun.status === 'awaiting_client'));
            const feedbackMap = getSessionFeedback(existing.id);
            const messages = extractSessionDisplayMessages(existing.messages, workspaceRoot).map((msg) => {
                const keyIndex = typeof msg.sourceMessageIndex === 'number' ? msg.sourceMessageIndex : msg.displayIndex;
                const rating = keyIndex !== undefined ? feedbackMap[keyIndex] : undefined;
                return rating ? { ...msg, feedback: rating } : msg;
            });
            sendJson(res, 200, {
                ok: true,
                session: {
                    id: existing.id,
                    title: existing.title,
                    createdAt: existing.createdAt,
                    updatedAt: existing.updatedAt,
                    messageCount: existing.messages.length,
                    messages,
                    touchedFiles,
                    standingApprovals: ctx.getSessionApprovalScope(existing.id).listAlwaysAllowed(),
                    running: isRunning,
                    awaitingClient: Boolean(activeRun && activeRun.status === 'awaiting_client'),
                    activeRun: isRunning && activeRun ? {
                        taskId: activeRun.taskId,
                        status: activeRun.status,
                        prompt: activeRun.prompt,
                        startedAt: activeRun.startedAt,
                        latestSeq: activeRun.nextSeq - 1,
                        oldestAvailableSeq: activeRun.oldestBufferedSeq,
                        pendingApprovals: [...activeRun.pendingApprovals.values()],
                        pendingDecisions: [...activeRun.pendingDecisions.values()]
                    } : null
                }
            });
            return true;
        }
        if (req.method === 'PATCH') {
            const body = await readJsonBody(req);
            const nextTitle = typeof body.title === 'string' ? body.title.trim().slice(0, 80) : '';
            if (!nextTitle) {
                sendJson(res, 400, { error: 'A non-empty session title is required.' });
                return true;
            }
            const updated = renameSession(existing.id, nextTitle);
            if (!updated) {
                sendJson(res, 400, { error: 'Could not rename session.' });
                return true;
            }
            ctx.eventBus.publish('workspace', existing.id, {
                type: 'session_renamed',
                sessionId: existing.id,
                title: nextTitle
            });
            sendJson(res, 200, { ok: true, id: existing.id, title: nextTitle });
            return true;
        }
        if (req.method === 'DELETE') {
            const removed = deleteSession(existing.id);
            if (removed) {
                deleteSessionFeedback(existing.id);
                ctx.clearSessionApprovalScope(existing.id);
                ctx.eventBus.publish('workspace', existing.id, {
                    type: 'session_deleted',
                    sessionId: existing.id
                });
            }
            sendJson(res, removed ? 200 : 404, { ok: removed, id: existing.id });
            return true;
        }
    }
    if (req.method === 'GET' && pathname === '/api/files') {
        const dir = parsedUrl.searchParams.get('dir') || '';
        const q = parsedUrl.searchParams.get('q') || '';
        const showHidden = parsedUrl.searchParams.get('showHidden') === '1';
        if (!q.trim()) {
            const result = listWorkspaceDirectory(workspaceRoot, dir, { showHidden });
            sendJson(res, 200, {
                ok: true,
                dir: result.dir,
                parentDir: result.parentDir,
                entries: result.entries,
                truncated: result.truncated,
                hiddenCount: result.hiddenCount
            });
            return true;
        }
        const entries = listWorkspaceEntries(workspaceRoot, dir, q, { showHidden });
        const parentDir = dir ? path.posix.dirname(dir.replace(/\\/g, '/')) : '';
        sendJson(res, 200, {
            ok: true,
            dir,
            parentDir: parentDir === '.' ? '' : parentDir,
            entries,
            truncated: false,
            hiddenCount: 0
        });
        return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/search') {
        const q = (parsedUrl.searchParams.get('q') || '').trim();
        if (!q) {
            sendJson(res, 200, { ok: true, query: '', matches: [], truncated: false, incomplete: false });
            return true;
        }
        const showHidden = parsedUrl.searchParams.get('showHidden') === '1';
        const respectGitignore = parsedUrl.searchParams.get('respectGitignore') !== '0';
        const hasCustomExclude = parsedUrl.searchParams.has('exclude');
        const excludeParams = parsedUrl.searchParams.getAll('exclude');
        const excludePaths = hasCustomExclude
            ? excludeParams.flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean)
            : [...DEFAULT_SEARCH_EXCLUDES];
        const result = searchWorkspaceEntries(workspaceRoot, {
            query: q,
            showHidden,
            respectGitignore,
            excludePaths
        });
        sendJson(res, 200, { ok: true, ...result });
        return true;
    }
    if (req.method === 'GET' && pathname === '/api/file/stat') {
        const rel = parsedUrl.searchParams.get('path') || '';
        const abs = resolveWorkspaceRelativePath(workspaceRoot, rel);
        if (!abs) {
            sendJson(res, 403, { error: 'Path is outside the locked workspace boundary.' });
            return true;
        }
        if (isIgnoredByCausyneIgnore(abs, workspaceRoot, false)) {
            sendJson(res, 403, { error: 'File path is blocked by .causyneignore.' });
            return true;
        }
        try {
            const stat = fs.lstatSync(abs);
            if (stat.isSymbolicLink() || !stat.isFile()) {
                sendJson(res, 200, { ok: true, exists: false, isFile: false, path: rel });
                return true;
            }
            const normRel = path.relative(workspaceRoot, abs).split(path.sep).join('/');
            sendJson(res, 200, {
                ok: true,
                exists: true,
                isFile: true,
                path: normRel,
                size: stat.size,
                mtimeMs: Math.trunc(stat.mtimeMs),
                version: fileVersionTag(stat),
                mimeType: inferSafeMimeType(normRel)
            });
        }
        catch {
            sendJson(res, 200, { ok: true, exists: false, isFile: false, path: rel });
        }
        return true;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/file/raw') {
        const rel = parsedUrl.searchParams.get('path') || '';
        const abs = resolveWorkspaceRelativePath(workspaceRoot, rel);
        if (!abs) {
            sendJson(res, 403, { error: 'Path is outside the locked workspace boundary.' });
            return true;
        }
        if (isIgnoredByCausyneIgnore(abs, workspaceRoot, false)) {
            sendJson(res, 403, { error: 'File path is blocked by .causyneignore.' });
            return true;
        }
        const stat = fs.lstatSync(abs);
        if (stat.isSymbolicLink() || !stat.isFile()) {
            sendJson(res, 403, { error: 'Only regular workspace files can be streamed.' });
            return true;
        }
        const isDownload = parsedUrl.searchParams.get('download') === '1';
        const isMedia = isStreamableMediaExtension(abs);
        const maxAllowedBytes = (isDownload || isMedia) ? MAX_MEDIA_STREAM_BYTES : MAX_RAW_FILE_BYTES;
        if (stat.size > maxAllowedBytes) {
            sendJson(res, 413, { error: `File exceeds ${formatByteSize(maxAllowedBytes)} raw preview limit.` });
            return true;
        }
        const normRel = path.relative(workspaceRoot, abs).split(path.sep).join('/');
        const mimeType = inferSafeMimeType(normRel);
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('X-File-Version', fileVersionTag(stat));
        res.setHeader('X-File-Size', String(stat.size));
        if (isDownload) {
            res.setHeader('Content-Disposition', buildContentDisposition('attachment', path.basename(abs)));
        }
        const rangeResult = parseByteRangeHeader(req.headers.range, stat.size);
        if (rangeResult.kind === 'unsatisfiable') {
            res.statusCode = 416;
            res.setHeader('Content-Range', `bytes */${stat.size}`);
            res.end();
            return true;
        }
        let streamOpts;
        if (rangeResult.kind === 'valid') {
            res.statusCode = 206;
            res.setHeader('Content-Range', `bytes ${rangeResult.start}-${rangeResult.end}/${stat.size}`);
            res.setHeader('Content-Length', String(rangeResult.length));
            streamOpts = { start: rangeResult.start, end: rangeResult.end };
        }
        else {
            res.statusCode = 200;
            res.setHeader('Content-Length', String(stat.size));
        }
        if (req.method === 'HEAD') {
            res.end();
            return true;
        }
        const stream = streamOpts
            ? fs.createReadStream(abs, streamOpts)
            : fs.createReadStream(abs);
        res.on('close', () => {
            if (!stream.destroyed)
                stream.destroy();
        });
        stream.on('error', () => {
            if (!res.headersSent)
                res.statusCode = 500;
            if (!res.writableEnded)
                res.end();
        });
        stream.pipe(res);
        return true;
    }
    if (req.method === 'GET' && pathname === '/api/file') {
        const rel = parsedUrl.searchParams.get('path') || '';
        const abs = resolveWorkspaceRelativePath(workspaceRoot, rel);
        if (!abs) {
            sendJson(res, 403, { error: 'Path is outside the locked workspace boundary.' });
            return true;
        }
        if (isIgnoredByCausyneIgnore(abs, workspaceRoot, false)) {
            sendJson(res, 403, { error: 'File path is blocked by .causyneignore.' });
            return true;
        }
        const stat = fs.lstatSync(abs);
        if (stat.isSymbolicLink() || !stat.isFile()) {
            sendJson(res, 403, { error: 'Only regular workspace files can be read.' });
            return true;
        }
        const normRel = path.relative(workspaceRoot, abs).split(path.sep).join('/');
        const mimeType = inferSafeMimeType(normRel);
        if (stat.size > MAX_FILE_READ_BYTES) {
            sendJson(res, 413, {
                ok: false,
                code: 'too-large',
                path: normRel,
                size: stat.size,
                limit: MAX_FILE_READ_BYTES,
                mimeType,
                error: `File exceeds ${formatByteSize(MAX_FILE_READ_BYTES)} text preview limit.`
            });
            return true;
        }
        const rawBuf = fs.readFileSync(abs);
        if (looksLikeBinaryBuffer(rawBuf)) {
            sendJson(res, 415, {
                ok: false,
                code: 'not-text',
                path: normRel,
                size: stat.size,
                mtimeMs: Math.trunc(stat.mtimeMs),
                version: fileVersionTag(stat),
                mimeType,
                error: 'Binary file cannot be read as UTF-8 text.'
            });
            return true;
        }
        const fullText = rawBuf.toString('utf8');
        const rawOffset = Number(parsedUrl.searchParams.get('offset') || '');
        const rawLimit = Number(parsedUrl.searchParams.get('limit') || '');
        const hasPaging = Number.isInteger(rawOffset) && rawOffset >= 1 && Number.isInteger(rawLimit) && rawLimit >= 1;
        let content = fullText;
        let offset = 1;
        let lineCount = 0;
        let totalLines = 0;
        let eof = true;
        if (hasPaging) {
            const allLines = fullText.split('\n');
            totalLines = allLines.length;
            offset = rawOffset;
            const limit = Math.min(10_000, Math.max(1, rawLimit));
            const slice = allLines.slice(offset - 1, offset - 1 + limit);
            content = slice.join('\n');
            lineCount = slice.length;
            eof = offset - 1 + limit >= totalLines;
        }
        else {
            totalLines = fullText ? fullText.split('\n').length : 0;
            lineCount = totalLines;
        }
        sendJson(res, 200, {
            ok: true,
            path: normRel,
            size: stat.size,
            mtimeMs: Math.trunc(stat.mtimeMs),
            version: fileVersionTag(stat),
            mimeType,
            offset,
            lines: lineCount,
            totalLines,
            eof,
            content
        });
        return true;
    }
    if (req.method === 'GET' && pathname === '/api/file/pack-html') {
        const rel = parsedUrl.searchParams.get('path') || '';
        const packed = packLocalHtmlPreview(workspaceRoot, rel);
        sendJson(res, 200, {
            ok: true,
            path: rel,
            packedAssets: packed.packedAssets,
            totalBytes: packed.totalBytes,
            html: packed.html
        });
        return true;
    }
    if (req.method === 'GET' && pathname === '/api/file/media-meta') {
        const rel = parsedUrl.searchParams.get('path') || '';
        const verified = assertVerifiedWorkspaceTarget(workspaceRoot, rel);
        if (!verified.ok) {
            sendJson(res, verified.status, { error: verified.error });
            return true;
        }
        if (!verified.stat.isFile()) {
            sendJson(res, 400, { error: 'Media inspection requires a regular file.' });
            return true;
        }
        const meta = await probeMediaFileMetadata(verified.absPath, verified.stat);
        const normRel = path.relative(workspaceRoot, verified.absPath).split(path.sep).join('/');
        sendJson(res, 200, { ok: true, path: normRel, ...meta });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/file/reveal') {
        const body = await readJsonBody(req);
        const rel = typeof body.path === 'string' ? body.path : '';
        const verified = assertVerifiedWorkspaceTarget(workspaceRoot, rel);
        if (!verified.ok) {
            sendJson(res, verified.status, { error: verified.error });
            return true;
        }
        const outcome = await revealWorkspaceTargetInOS(verified.absPath, verified.stat.isDirectory());
        if (!outcome.ok) {
            sendJson(res, 400, { error: outcome.error });
            return true;
        }
        auditLog.log({ event: 'skybridge_file_reveal', path: rel });
        sendJson(res, 200, { ok: true, path: path.relative(workspaceRoot, verified.absPath).split(path.sep).join('/') });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/file/open-external') {
        const body = await readJsonBody(req);
        const rel = typeof body.path === 'string' ? body.path : '';
        const verified = assertVerifiedWorkspaceTarget(workspaceRoot, rel);
        if (!verified.ok) {
            sendJson(res, verified.status, { error: verified.error });
            return true;
        }
        const outcome = await openWorkspaceTargetInDefaultApp(verified.absPath, verified.stat.isDirectory());
        if (!outcome.ok) {
            sendJson(res, outcome.status ?? 400, { error: outcome.error });
            return true;
        }
        auditLog.log({ event: 'skybridge_file_open_external', path: rel });
        sendJson(res, 200, { ok: true, path: path.relative(workspaceRoot, verified.absPath).split(path.sep).join('/') });
        return true;
    }
    if (req.method === 'GET' && pathname === '/api/file/open-with') {
        const rel = parsedUrl.searchParams.get('path') || '';
        const verified = assertVerifiedWorkspaceTarget(workspaceRoot, rel);
        if (!verified.ok) {
            sendJson(res, verified.status, { error: verified.error });
            return true;
        }
        const apps = await listOpenWithApplications(verified.absPath);
        sendJson(res, 200, {
            ok: true,
            path: path.relative(workspaceRoot, verified.absPath).split(path.sep).join('/'),
            apps: apps.map((a) => ({ id: a.id, name: a.name, isDefault: Boolean(a.isDefault) }))
        });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/file/open-with') {
        const body = await readJsonBody(req);
        const rel = typeof body.path === 'string' ? body.path : '';
        const appId = typeof body.appId === 'string' ? body.appId : '';
        const verified = assertVerifiedWorkspaceTarget(workspaceRoot, rel);
        if (!verified.ok) {
            sendJson(res, verified.status, { error: verified.error });
            return true;
        }
        const outcome = await openWorkspaceTargetWithApp(verified.absPath, verified.stat.isDirectory(), appId);
        if (!outcome.ok) {
            sendJson(res, outcome.status ?? 400, { error: outcome.error });
            return true;
        }
        auditLog.log({ event: 'skybridge_file_open_with', path: rel, appId });
        sendJson(res, 200, { ok: true, path: path.relative(workspaceRoot, verified.absPath).split(path.sep).join('/'), appId });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/file/rename') {
        const body = await readJsonBody(req);
        const rel = typeof body.path === 'string' ? body.path : '';
        const rawNewName = typeof body.newName === 'string' ? body.newName : '';
        const verified = assertVerifiedWorkspaceTarget(workspaceRoot, rel);
        if (!verified.ok) {
            sendJson(res, verified.status, { error: verified.error });
            return true;
        }
        const physRoot = physicalPath(workspaceRoot);
        if (!physRoot || physicalPath(verified.absPath) === physRoot) {
            sendJson(res, 403, { error: 'Cannot rename the workspace root directory.' });
            return true;
        }
        const nameCheck = validateWorkspaceEntryName(rawNewName);
        if (!nameCheck.ok) {
            sendJson(res, 400, { error: nameCheck.error });
            return true;
        }
        const destAbs = path.join(path.dirname(verified.absPath), nameCheck.name);
        if (!isWithinPhysicalPath(destAbs, physRoot) || isIgnoredByCausyneIgnore(destAbs, workspaceRoot, false)) {
            sendJson(res, 403, { error: 'Destination path is not permitted in this workspace.' });
            return true;
        }
        const sameCaseInsensitive = destAbs.toLowerCase() === verified.absPath.toLowerCase();
        if (destAbs !== verified.absPath && !sameCaseInsensitive && fs.existsSync(destAbs)) {
            sendJson(res, 409, { error: `An item named "${nameCheck.name}" already exists.` });
            return true;
        }
        if (destAbs !== verified.absPath) {
            fs.renameSync(verified.absPath, destAbs);
        }
        const oldPath = path.relative(workspaceRoot, verified.absPath).split(path.sep).join('/');
        const newPath = path.relative(workspaceRoot, destAbs).split(path.sep).join('/');
        auditLog.log({ event: 'skybridge_file_rename', oldPath, newPath });
        sendJson(res, 200, { ok: true, oldPath, newPath });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/file/copy') {
        const body = await readJsonBody(req);
        const sourceRel = typeof body.sourcePath === 'string' ? body.sourcePath : '';
        const targetDirRel = typeof body.targetDir === 'string' ? body.targetDir.trim() : '';
        const mode = body.mode === 'move' ? 'move' : body.mode === 'duplicate' ? 'duplicate' : 'copy';
        const source = assertVerifiedWorkspaceTarget(workspaceRoot, sourceRel);
        if (!source.ok) {
            sendJson(res, source.status, { error: source.error });
            return true;
        }
        const physRoot = physicalPath(workspaceRoot);
        if (!physRoot || physicalPath(source.absPath) === physRoot) {
            sendJson(res, 403, { error: 'Cannot copy or move the workspace root directory.' });
            return true;
        }
        let destDirAbs;
        if (mode === 'duplicate') {
            destDirAbs = path.dirname(source.absPath);
        }
        else if (!targetDirRel) {
            destDirAbs = physRoot;
        }
        else {
            const targetDir = assertVerifiedWorkspaceTarget(workspaceRoot, targetDirRel);
            if (!targetDir.ok) {
                sendJson(res, targetDir.status, { error: targetDir.error });
                return true;
            }
            destDirAbs = targetDir.stat.isDirectory() ? targetDir.absPath : path.dirname(targetDir.absPath);
        }
        if (source.stat.isDirectory()) {
            const srcPhys = physicalPath(source.absPath);
            const dstPhys = physicalPath(destDirAbs);
            if (!srcPhys || !dstPhys || dstPhys === srcPhys || dstPhys.startsWith(`${srcPhys}${path.sep}`)) {
                sendJson(res, 400, { error: 'Cannot copy or move a folder inside itself.' });
                return true;
            }
        }
        const baseName = path.basename(source.absPath);
        const ext = source.stat.isDirectory() ? '' : path.extname(baseName);
        const stem = ext ? baseName.slice(0, -ext.length) : baseName;
        let candidateName = baseName;
        let destAbs = path.join(destDirAbs, candidateName);
        if (mode === 'move') {
            if (destAbs !== source.absPath && fs.existsSync(destAbs)) {
                sendJson(res, 409, { error: `An item named "${baseName}" already exists in the destination.` });
                return true;
            }
        }
        else {
            let attempt = 0;
            while ((mode === 'duplicate' && attempt === 0) || fs.existsSync(destAbs)) {
                attempt += 1;
                if (attempt > 99) {
                    sendJson(res, 409, { error: 'Too many copies already exist in the destination folder.' });
                    return true;
                }
                candidateName = attempt === 1 ? `${stem} copy${ext}` : `${stem} copy ${attempt}${ext}`;
                destAbs = path.join(destDirAbs, candidateName);
            }
        }
        if (!isWithinPhysicalPath(destAbs, physRoot) || isIgnoredByCausyneIgnore(destAbs, workspaceRoot, false)) {
            sendJson(res, 403, { error: 'Destination path is not permitted in this workspace.' });
            return true;
        }
        if (mode === 'move') {
            if (destAbs !== source.absPath)
                fs.renameSync(source.absPath, destAbs);
        }
        else if (source.stat.isFile()) {
            fs.copyFileSync(source.absPath, destAbs);
        }
        else {
            const copyLimits = { entries: 0, bytes: 0 };
            const copyTreeBounded = (srcDir, dstDir) => {
                fs.mkdirSync(dstDir, { recursive: true });
                for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
                    copyLimits.entries += 1;
                    if (copyLimits.entries > 500) {
                        throw new Error('Folder copy limit exceeded (max 500 entries).');
                    }
                    const srcChild = path.join(srcDir, entry.name);
                    const dstChild = path.join(dstDir, entry.name);
                    const st = fs.lstatSync(srcChild);
                    if (st.isSymbolicLink())
                        continue;
                    if (st.isDirectory()) {
                        copyTreeBounded(srcChild, dstChild);
                    }
                    else if (st.isFile()) {
                        copyLimits.bytes += st.size;
                        if (copyLimits.bytes > 512 * 1024 * 1024) {
                            throw new Error('Folder copy size limit exceeded (max 512 MiB).');
                        }
                        fs.copyFileSync(srcChild, dstChild);
                    }
                }
            };
            copyTreeBounded(source.absPath, destAbs);
        }
        const oldPath = path.relative(workspaceRoot, source.absPath).split(path.sep).join('/');
        const newPath = path.relative(workspaceRoot, destAbs).split(path.sep).join('/');
        auditLog.log({ event: 'skybridge_file_copy_move', mode, oldPath, newPath });
        sendJson(res, 200, { ok: true, mode, oldPath, newPath });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/file/delete') {
        const body = await readJsonBody(req);
        const rel = typeof body.path === 'string' ? body.path : '';
        const mode = body.mode === 'permanent' ? 'permanent' : 'trash';
        const confirmPermanent = body.confirmPermanent === true;
        const verified = assertVerifiedWorkspaceTarget(workspaceRoot, rel);
        if (!verified.ok) {
            sendJson(res, verified.status, { error: verified.error });
            return true;
        }
        const physRoot = physicalPath(workspaceRoot);
        if (!physRoot || physicalPath(verified.absPath) === physRoot) {
            sendJson(res, 403, { error: 'Cannot delete the workspace root directory.' });
            return true;
        }
        const normRel = path.relative(workspaceRoot, verified.absPath).split(path.sep).join('/');
        if (mode === 'trash') {
            const outcome = await moveWorkspaceTargetToTrash(verified.absPath, verified.stat.isDirectory());
            if (!outcome.ok) {
                sendJson(res, 422, { ok: false, code: 'trash-unavailable', error: outcome.error });
                return true;
            }
            auditLog.log({ event: 'skybridge_file_trash', path: normRel });
            sendJson(res, 200, { ok: true, path: normRel, trashed: true });
            return true;
        }
        if (!confirmPermanent) {
            sendJson(res, 400, { error: 'Permanent deletion requires explicit confirmation.' });
            return true;
        }
        fs.rmSync(verified.absPath, { recursive: verified.stat.isDirectory(), force: false });
        auditLog.log({ event: 'skybridge_file_delete_permanent', path: normRel });
        sendJson(res, 200, { ok: true, path: normRel, trashed: false });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/file') {
        const body = await readJsonBody(req, MAX_FILE_WRITE_BYTES);
        const rel = typeof body.path === 'string' ? body.path : '';
        const content = typeof body.content === 'string' ? body.content : null;
        if (!rel || content === null) {
            sendJson(res, 400, { error: 'Both `path` and string `content` are required.' });
            return true;
        }
        const abs = resolveWorkspaceRelativePath(workspaceRoot, rel);
        if (!abs) {
            sendJson(res, 403, { error: 'Refusing write outside locked workspace boundary.' });
            return true;
        }
        const relNormalized = path.relative(workspaceRoot, abs).split(path.sep).join('/');
        if (isIgnoredByCausyneIgnore(abs, workspaceRoot, false)) {
            sendJson(res, 403, { error: 'File path is blocked by .causyneignore.' });
            return true;
        }
        const byteCount = Buffer.byteLength(content, 'utf8');
        if (byteCount > MAX_FILE_WRITE_BYTES) {
            sendJson(res, 413, { error: 'File content exceeds maximum write limit.' });
            return true;
        }
        atomicWriteFileSync(abs, content);
        if (typeof body.sessionId === 'string') {
            ctx.recordSessionTouchedFile(body.sessionId.trim(), relNormalized);
        }
        auditLog.log({ event: 'skybridge_file_write', path: relNormalized, bytes: byteCount });
        sendJson(res, 200, { ok: true, path: relNormalized, bytes: byteCount });
        return true;
    }
    if (req.method === 'GET' && pathname === '/api/diff') {
        handleDiffRequest(res, parsedUrl, ctx);
        return true;
    }
    if (req.method === 'GET' && pathname === '/api/commands') {
        const commands = listCommands('terminal').map((cmd) => ({
            name: cmd.name,
            aliases: cmd.aliases ?? [],
            usage: cmd.usage,
            description: cmd.description
        }));
        sendJson(res, 200, { ok: true, commands });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/command') {
        const body = await readJsonBody(req);
        let cmdName = '';
        let cmdArgv = [];
        if (typeof body.input === 'string' && body.input.trim()) {
            const rawLine = body.input.trim().startsWith('/') ? body.input.trim() : `/${body.input.trim()}`;
            const parsed = parseCommand(rawLine);
            if (!parsed) {
                sendJson(res, 400, { error: 'Invalid CLI slash command syntax.' });
                return true;
            }
            cmdName = parsed.name;
            cmdArgv = parsed.argv;
        }
        else if (typeof body.name === 'string' && body.name.trim()) {
            cmdName = body.name.trim().toLowerCase();
            cmdArgv = Array.isArray(body.argv) ? body.argv.map((x) => String(x ?? '')) : [];
        }
        else {
            sendJson(res, 400, { error: 'Command input or name is required.' });
            return true;
        }
        if (cmdName === 'exit' || cmdName === 'quit') {
            sendJson(res, 200, {
                ok: true,
                command: cmdName,
                title: 'Exit',
                output: 'Press Ctrl+C in the terminal running `causyne web` to stop the local Skybridge server cleanly.'
            });
            return true;
        }
        // Never mutate process-global process.chdir() inside multi-client HTTP request handlers.
        const result = await runCommand(cmdName, cmdArgv, {
            surface: 'terminal',
            workspaceRoot,
            cwd: workspaceRoot,
            allowChdir: false,
            loop: { workspaceRoot }
        });
        auditLog.log({ event: 'skybridge_cli_command', command: cmdName, ok: Boolean(result.ok) });
        sendJson(res, 200, {
            ok: Boolean(result.ok),
            command: cmdName,
            title: typeof result.title === 'string' ? result.title : `/${cmdName}`,
            effect: typeof result.effect === 'string' ? result.effect : null,
            output: redactProviderSecrets(String(result.output || ''))
        });
        return true;
    }
    if (req.method === 'GET' && pathname === '/api/cli/overview') {
        const checkpoints = listGroups(12).map((g) => ({
            id: g.taskId,
            createdAt: g.ts,
            label: g.prompt || g.taskId,
            fileCount: Array.isArray(g.fileEntries) ? g.fileEntries.length : 0
        }));
        const skills = listCompiledSkills();
        const mcpServers = serverStatus().map((s) => ({
            name: s.name,
            connected: Boolean(s.connected),
            granted: Boolean(s.granted),
            toolsCount: typeof s.toolsCount === 'number' ? s.toolsCount : 0
        }));
        const peers = listAllPeers().map((p) => ({
            name: p.id,
            label: p.label,
            command: p.command
        }));
        const tasks = backgroundTaskManager.list().slice(0, 20).map((t) => ({
            id: t.taskId,
            label: t.label,
            command: t.command,
            status: t.status,
            startedAt: t.startedAt
        }));
        let worktrees = [];
        try {
            worktrees = listWorktrees(workspaceRoot).map((w) => ({
                path: w.path,
                branch: w.branch || 'detached',
                managed: Boolean(w.managed)
            }));
        }
        catch {
            worktrees = [];
        }
        sendJson(res, 200, {
            ok: true,
            commandsCount: listCommands('terminal').length,
            skillsCount: skills.length,
            checkpoints,
            mcpServers,
            peers,
            tasks,
            worktrees,
            browserActive: causyneBrowser({ workspace: workspaceRoot }).isActive(),
            browserControlOwner: ctx.getBrowserControlOwner()
        });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/diff/revert') {
        const body = await readJsonBody(req);
        const rawPath = typeof body.path === 'string' ? body.path.trim() : '';
        const dryRun = body.dryRun === true;
        if (!rawPath) {
            sendJson(res, 400, { ok: false, error: 'A workspace-relative file path is required.' });
            return true;
        }
        if (!dryRun && hasActiveWorkspaceRun(ctx)) {
            sendJson(res, 409, { ok: false, error: 'Stop the active task before reverting workspace files.' });
            return true;
        }
        const reverted = revertWorkspaceFile(workspaceRoot, rawPath, { dryRun });
        const checkpoints = listWorkspaceCheckpoints(workspaceRoot, 25);
        if (!reverted.ok) {
            sendJson(res, 400, {
                ok: false,
                error: reverted.error || 'Could not revert this file.',
                path: rawPath,
                checkpoints
            });
            return true;
        }
        if (!dryRun) {
            auditLog.log({
                event: 'skybridge_diff_revert',
                path: reverted.path,
                action: reverted.action,
                source: reverted.source,
                revertTaskId: reverted.revertTaskId || null
            });
        }
        sendJson(res, 200, {
            ok: true,
            dryRun,
            path: reverted.path,
            action: reverted.action,
            source: reverted.source,
            revertTaskId: reverted.revertTaskId || null,
            checkpoints
        });
        return true;
    }
    if (req.method === 'GET' && pathname === '/api/checkpoints') {
        const rawLimit = Number.parseInt(parsedUrl.searchParams.get('limit') || '25', 10);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, rawLimit)) : 25;
        const state = listWorkspaceCheckpoints(workspaceRoot, limit);
        sendJson(res, 200, {
            ok: true,
            ...state,
            running: hasActiveWorkspaceRun(ctx)
        });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/checkpoints/undo') {
        const body = await readJsonBody(req);
        const dryRun = body.dryRun === true;
        const full = body.full !== false;
        const rawScope = typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : 'code';
        if (rawScope !== 'code' && rawScope !== 'both' && rawScope !== 'conversation') {
            sendJson(res, 400, { error: 'scope must be "code", "both", or "conversation".' });
            return true;
        }
        const scope = rawScope;
        const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
        if (!dryRun && hasActiveWorkspaceRun(ctx)) {
            sendJson(res, 409, { error: 'Stop the active task before undoing workspace checkpoints.' });
            return true;
        }
        if (taskId) {
            if (!SAFE_TASK_ID_RE.test(taskId)) {
                sendJson(res, 400, { error: 'Invalid checkpoint taskId.' });
                return true;
            }
            if (!isCheckpointInWorkspace(taskId, workspaceRoot)) {
                sendJson(res, 404, { error: 'Checkpoint not found in this workspace.' });
                return true;
            }
        }
        const result = taskId
            ? undoTask(taskId, { dryRun, scope, full, workspaceRoot })
            : undoLast({ workspaceRoot, dryRun, scope, full });
        const checkpoints = listWorkspaceCheckpoints(workspaceRoot, 25);
        if (!result || !result.ok) {
            sendJson(res, 400, {
                ok: false,
                error: result?.error || 'Nothing to undo in this workspace.',
                checkpoints
            });
            return true;
        }
        let driftPreview = normalizeDriftEntries(workspaceRoot, result.drift);
        let toolFileCount = normalizeUndoResults(workspaceRoot, result.results).length;
        if (dryRun && full && scope !== 'conversation' && result.taskId) {
            const toolOnly = undoTask(result.taskId, { dryRun: true, scope, full: false, workspaceRoot });
            if (toolOnly && toolOnly.ok) {
                toolFileCount = normalizeUndoResults(workspaceRoot, toolOnly.results).length;
                driftPreview = normalizeDriftEntries(workspaceRoot, toolOnly.drift);
            }
        }
        const normalizedResults = normalizeUndoResults(workspaceRoot, result.results);
        if (!dryRun) {
            auditLog.log({
                event: 'skybridge_checkpoint_undo',
                taskId: result.taskId || taskId || null,
                undoTaskId: result.undoTaskId || null,
                scope,
                full,
                restoredFiles: normalizedResults.length,
                historyRestored: Boolean(result.historyRestored)
            });
        }
        sendJson(res, 200, {
            ok: true,
            dryRun: Boolean(result.dryRun),
            full,
            taskId: result.taskId || null,
            undoTaskId: result.undoTaskId || null,
            scope: result.scope || scope,
            historyAvailable: Boolean(result.historyAvailable),
            historyRestored: Boolean(result.historyRestored),
            toolFileCount,
            results: normalizedResults,
            drift: driftPreview,
            checkpoints
        });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/checkpoints/redo') {
        const body = await readJsonBody(req);
        const dryRun = body.dryRun === true;
        const full = body.full !== false;
        const rawScope = typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : 'code';
        if (rawScope !== 'code' && rawScope !== 'both' && rawScope !== 'conversation') {
            sendJson(res, 400, { error: 'scope must be "code", "both", or "conversation".' });
            return true;
        }
        const scope = rawScope;
        if (!dryRun && hasActiveWorkspaceRun(ctx)) {
            sendJson(res, 409, { error: 'Stop the active task before redoing workspace checkpoints.' });
            return true;
        }
        const result = redoLast({ workspaceRoot, dryRun, scope, full });
        const checkpoints = listWorkspaceCheckpoints(workspaceRoot, 25);
        if (!result || !result.ok) {
            sendJson(res, 400, {
                ok: false,
                error: result?.error || 'Nothing to redo in this workspace.',
                checkpoints
            });
            return true;
        }
        const normalizedResults = normalizeUndoResults(workspaceRoot, result.results);
        const normalizedDrift = normalizeDriftEntries(workspaceRoot, result.drift);
        if (!dryRun) {
            auditLog.log({
                event: 'skybridge_checkpoint_redo',
                redoneTaskId: result.redoneTaskId || null,
                scope,
                full,
                restoredFiles: normalizedResults.length,
                historyRestored: Boolean(result.historyRestored)
            });
        }
        sendJson(res, 200, {
            ok: true,
            dryRun: Boolean(result.dryRun),
            full,
            redoneTaskId: result.redoneTaskId || null,
            scope: result.scope || scope,
            historyAvailable: Boolean(result.historyAvailable),
            historyRestored: Boolean(result.historyRestored),
            results: normalizedResults,
            drift: normalizedDrift,
            checkpoints
        });
        return true;
    }
    return false;
}
const SAFE_TASK_ID_RE = /^[a-zA-Z0-9._:-]{1,120}$/;
function hasActiveWorkspaceRun(ctx) {
    for (const run of ctx.activeRuns.values()) {
        if (run.status === 'running' || run.status === 'awaiting_client')
            return true;
    }
    return false;
}
function normalizeCheckpointPath(workspaceRoot, rawPath) {
    const ws = physicalPath(workspaceRoot) || path.resolve(workspaceRoot);
    const resolved = physicalPath(rawPath) || path.resolve(rawPath);
    if (resolved === ws)
        return '.';
    if (isWithinPhysicalPath(resolved, ws)) {
        return path.relative(ws, resolved).replace(/\\/g, '/');
    }
    return path.basename(resolved);
}
function normalizeUndoResults(workspaceRoot, rawResults) {
    if (!Array.isArray(rawResults))
        return [];
    const out = [];
    for (const entry of rawResults) {
        if (!entry || typeof entry !== 'object')
            continue;
        const rec = entry;
        if (typeof rec.path !== 'string' || typeof rec.action !== 'string')
            continue;
        out.push({
            path: normalizeCheckpointPath(workspaceRoot, rec.path),
            action: rec.action
        });
        if (out.length >= 100)
            break;
    }
    return out;
}
function normalizeDriftEntries(workspaceRoot, rawDrift) {
    if (!Array.isArray(rawDrift))
        return [];
    const out = [];
    for (const entry of rawDrift) {
        if (!entry || typeof entry !== 'object')
            continue;
        const rec = entry;
        if (typeof rec.root !== 'string' || !Array.isArray(rec.files))
            continue;
        const files = rec.files
            .filter((f) => typeof f === 'string' && f.length > 0)
            .slice(0, 50)
            .map((f) => normalizeCheckpointPath(workspaceRoot, path.isAbsolute(f) ? f : path.join(rec.root, f)));
        if (files.length > 0) {
            out.push({ root: normalizeCheckpointPath(workspaceRoot, rec.root), files });
        }
    }
    return out;
}
function extractPromptText(message) {
    if (!message)
        return null;
    if (typeof message.content === 'string') {
        const trimmed = message.content.trim();
        return trimmed || null;
    }
    if (Array.isArray(message.content)) {
        const parts = [];
        for (const block of message.content) {
            if (block && typeof block === 'object' && typeof block.text === 'string') {
                parts.push(String(block.text));
            }
        }
        const joined = parts.join('\n').trim();
        return joined || null;
    }
    return null;
}
function promptMatchesCheckpoint(cpPrompt, messagePrompt) {
    if (!cpPrompt || !messagePrompt)
        return false;
    const a = cpPrompt.replace(/\s+/g, ' ').trim();
    const b = messagePrompt.replace(/\s+/g, ' ').trim();
    if (!a || !b)
        return false;
    const aPrefix = a.slice(0, 120);
    const bPrefix = b.slice(0, 120);
    if (aPrefix === bPrefix)
        return true;
    const needle = b.slice(0, 64);
    return needle.length >= 8 && a.includes(needle);
}
function matchSessionCheckpointsForRewind(workspaceRoot, sessionId, keptMessages, removedMessages, explicitTaskId) {
    if (explicitTaskId)
        return [explicitTaskId];
    const removedPrompts = removedMessages
        .filter((m) => m.role === 'user')
        .map((m) => extractPromptText(m))
        .filter((p) => Boolean(p));
    if (removedPrompts.length === 0)
        return [];
    const keptPrompts = keptMessages
        .filter((m) => m.role === 'user')
        .map((m) => extractPromptText(m))
        .filter((p) => Boolean(p));
    const state = listWorkspaceCheckpoints(workspaceRoot, 50);
    const sessionScoped = state.undoable.filter((cp) => cp.sessionId === sessionId);
    const candidates = sessionScoped.length > 0 ? sessionScoped : state.undoable;
    const remainingRemoved = removedPrompts.slice();
    const matched = [];
    for (const cp of candidates) {
        if (remainingRemoved.length === 0)
            break;
        const matchIdx = remainingRemoved.findIndex((p) => promptMatchesCheckpoint(cp.prompt, p));
        if (matchIdx !== -1) {
            matched.push(cp.taskId);
            remainingRemoved.splice(matchIdx, 1);
            continue;
        }
        const hitsKept = keptPrompts.some((p) => promptMatchesCheckpoint(cp.prompt, p));
        if (hitsKept)
            break;
        if (sessionScoped.length === 0)
            break;
    }
    return matched;
}
function handleDiffRequest(res, parsedUrl, ctx) {
    const { workspaceRoot } = ctx;
    const staged = parsedUrl.searchParams.get('staged') === '1';
    const rawSessionId = (parsedUrl.searchParams.get('sessionId') || '').trim();
    const sessionId = SAFE_SESSION_ID_RE.test(rawSessionId) ? rawSessionId : '';
    const rawScope = (parsedUrl.searchParams.get('scope') || '').trim().toLowerCase();
    const scope = rawScope === 'session' && sessionId ? 'session' : 'workspace';
    const sessionEvidenceMap = new Map();
    if (sessionId) {
        const sess = getSession(sessionId);
        if (sess && workspaceMatchesSession(sess.workspace, workspaceRoot)) {
            for (const [p, ev] of extractSessionFileEvidence(sess.messages, workspaceRoot)) {
                sessionEvidenceMap.set(p, ev);
            }
        }
        for (const p of ctx.sessionTouchedFilesMap.get(sessionId) ?? []) {
            if (!sessionEvidenceMap.has(p)) {
                sessionEvidenceMap.set(p, {
                    path: p,
                    status: 'modified',
                    additions: 0,
                    deletions: 0,
                    hunks: []
                });
            }
        }
    }
    const buildNonGitSessionEntry = (rel, ev, isGit) => {
        const abs = resolveWorkspaceRelativePath(workspaceRoot, rel);
        let existsOnDisk = false;
        let diskSize = 0;
        let diskHunks = [];
        let diskAdditions = 0;
        let diskDeletions = 0;
        let fromLastCommit = false;
        if (abs) {
            try {
                const st = fs.lstatSync(abs);
                if (!st.isSymbolicLink() && st.isFile()) {
                    existsOnDisk = true;
                    diskSize = st.size;
                    if (isGit && (!ev || ev.hunks.length === 0)) {
                        const commitDiff = readLastGitCommitDiffForFile(workspaceRoot, rel);
                        if (commitDiff) {
                            diskHunks = commitDiff.hunks;
                            diskAdditions = commitDiff.additions;
                            diskDeletions = commitDiff.deletions;
                            fromLastCommit = true;
                        }
                    }
                    if (diskHunks.length === 0 && st.size > 0 && st.size <= 48 * 1024 && (!ev || ev.hunks.length === 0)) {
                        const buf = fs.readFileSync(abs);
                        if (!buf.includes(0)) {
                            const synth = buildSynthesizedWriteHunk(buf.toString('utf8'));
                            diskHunks = synth.hunks;
                            diskAdditions = synth.additions;
                        }
                    }
                }
            }
            catch {
                existsOnDisk = false;
            }
        }
        const hunks = ev && ev.hunks.length > 0 ? ev.hunks : diskHunks;
        const additions = ev && ev.additions > 0 ? ev.additions : diskAdditions;
        const deletions = ev && ev.deletions > 0 ? ev.deletions : diskDeletions;
        const status = fromLastCommit && diskDeletions > 0
            ? 'modified'
            : (ev?.status ?? (existsOnDisk ? 'modified' : 'added'));
        let note;
        if (existsOnDisk) {
            if (fromLastCommit) {
                note = 'Latest committed diff on disk';
            }
            else if (hunks.length === 0) {
                note = diskSize > 0
                    ? `On disk (${formatByteSize(diskSize)}) · ${isGit ? 'committed or binary asset' : 'workspace file'}`
                    : (isGit ? 'Clean on disk' : 'Touched in this conversation');
            }
        }
        else {
            const sizeLabel = ev?.bytesWritten ? ` (${formatByteSize(ev.bytesWritten)})` : '';
            note = `Written in this chat${sizeLabel} · no longer on disk`;
        }
        return {
            path: rel,
            status,
            additions,
            deletions,
            inGitDiff: false,
            existsOnDisk,
            note,
            hunks
        };
    };
    try {
        const report = collectWorkingTreeDiff(workspaceRoot, { staged });
        const mappedWorkspaceFiles = report.files.slice(0, 60).map((f) => {
            const abs = resolveWorkspaceRelativePath(workspaceRoot, f.displayPath);
            let existsOnDisk = f.status !== 'deleted';
            let note;
            if (abs && f.hunks.length === 0 && f.status !== 'deleted') {
                try {
                    const st = fs.lstatSync(abs);
                    existsOnDisk = st.isFile();
                    if (existsOnDisk)
                        note = `Binary or large asset (${formatByteSize(st.size)})`;
                }
                catch {
                    existsOnDisk = false;
                }
            }
            return {
                path: f.displayPath,
                status: f.status,
                additions: f.additions,
                deletions: f.deletions,
                inGitDiff: true,
                existsOnDisk,
                note,
                hunks: f.hunks.slice(0, 20).map((h) => ({
                    header: h.header,
                    lines: h.lines.slice(0, 200)
                }))
            };
        });
        const matchedSessionGitFiles = mappedWorkspaceFiles.filter((f) => sessionEvidenceMap.has(f.path));
        const matchedPaths = new Set(matchedSessionGitFiles.map((f) => f.path));
        const extraSessionFiles = [...sessionEvidenceMap.keys()]
            .sort()
            .filter((rel) => !matchedPaths.has(rel))
            .map((rel) => buildNonGitSessionEntry(rel, sessionEvidenceMap.get(rel), true));
        const sessionFiles = [...matchedSessionGitFiles, ...extraSessionFiles];
        const returnedFiles = scope === 'session' ? sessionFiles : mappedWorkspaceFiles;
        const totalAdditions = scope === 'session'
            ? returnedFiles.reduce((sum, f) => sum + f.additions, 0)
            : report.totalAdditions;
        const totalDeletions = scope === 'session'
            ? returnedFiles.reduce((sum, f) => sum + f.deletions, 0)
            : report.totalDeletions;
        sendJson(res, 200, {
            ok: true,
            isGitRepo: true,
            scope,
            sessionId: sessionId || null,
            staged: report.staged,
            workspaceFileCount: mappedWorkspaceFiles.length,
            sessionFileCount: sessionFiles.length,
            totalAdditions,
            totalDeletions,
            truncated: report.truncated,
            files: returnedFiles
        });
    }
    catch {
        const fallbackSessionFiles = [...sessionEvidenceMap.keys()]
            .sort()
            .map((rel) => buildNonGitSessionEntry(rel, sessionEvidenceMap.get(rel), false));
        sendJson(res, 200, {
            ok: true,
            isGitRepo: false,
            scope,
            sessionId: sessionId || null,
            staged,
            workspaceFileCount: 0,
            sessionFileCount: fallbackSessionFiles.length,
            totalAdditions: fallbackSessionFiles.reduce((sum, f) => sum + f.additions, 0),
            totalDeletions: fallbackSessionFiles.reduce((sum, f) => sum + f.deletions, 0),
            truncated: false,
            files: scope === 'session' ? fallbackSessionFiles : []
        });
    }
}

import fs from 'node:fs';
import path from 'node:path';
import { createSession, getSession, saveSessionMessages } from '../../sessionJournal.js';
import { auditLog } from '../../auditLog.js';
import { redactProviderSecrets } from '../../providers/byokHttp.js';
import { DAILY_LIMIT_SUPPORT_MESSAGE, EntitlementAccessError } from '../../licensing/entitlements.js';
import { getSessionPermissionPreset, normalizePermissionPreset, presetToAutonomyMode, setSessionPermissionPreset } from '../../permissionPresets.js';
import { SAFE_MODEL_RE, SAFE_PROVIDER_RE, SAFE_SESSION_ID_RE, readJsonBody, sendJson } from './security.js';
import { extractIdempotencyKey, hashIdempotencyPayload } from './idempotencyLedger.js';
import { buildWorkspacePromptWithAttachments, workspaceMatchesSession } from './workspaceFiles.js';
import { extractSessionDisplayMessages, extractSessionFileEvidence, MUTATING_FILE_TOOLS, normalizeWorkspaceRelCandidate } from './sessionTranscript.js';
export function buildSessionResumePrompt(messages, workspaceRoot, fallbackObjective) {
    // Find latest [UNFINISHED_TASK_CHECKPOINT] system note (if any) and latest substantive user objective
    let latestCheckpoint = '';
    let latestUserObjective = '';
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (!m || typeof m.content !== 'string')
            continue;
        const text = m.content.trim();
        if (!latestCheckpoint && m.role === 'system' && text.startsWith('[UNFINISHED_TASK_CHECKPOINT]')) {
            latestCheckpoint = text;
        }
        if (!latestUserObjective && m.role === 'user' && text && !/^continue from where you stopped/i.test(text)) {
            latestUserObjective = text;
        }
        if (latestCheckpoint && latestUserObjective)
            break;
    }
    const objective = (latestUserObjective || fallbackObjective || '').trim().slice(0, 600);
    const evidence = extractSessionFileEvidence(messages, workspaceRoot);
    const existingOnDisk = [];
    for (const rel of evidence.keys()) {
        if (existingOnDisk.length >= 24)
            break;
        const abs = path.resolve(workspaceRoot, rel);
        try {
            if (fs.existsSync(abs))
                existingOnDisk.push(rel);
        }
        catch {
            // ignore stat errors
        }
    }
    const lines = [
        'Continue from where you stopped on the current task. Do NOT restart from scratch or redo already-completed steps.'
    ];
    if (objective) {
        lines.push(`Original task objective: ${objective}`);
    }
    if (existingOnDisk.length > 0) {
        lines.push(`Workspace files already present on disk from prior steps (${existingOnDisk.length}): ${existingOnDisk.join(', ')}`);
    }
    if (latestCheckpoint) {
        lines.push(`Saved checkpoint context:\n${latestCheckpoint.slice(0, 1400)}`);
    }
    lines.push('Instructions: Inspect current disk/process state only where needed to confirm what already finished, skip completed work, and execute only the remaining unfinished steps through verified completion.');
    return lines.join('\n\n');
}
export async function handleChatRoutes(req, res, parsedUrl, ctx) {
    const pathname = parsedUrl.pathname;
    const { workspaceRoot } = ctx;
    const remoteActor = req.headers['x-causyne-device-id'];
    const remoteDeviceId = typeof remoteActor === 'string' && /^dev_[a-f0-9]{16}$/.test(remoteActor) ? remoteActor : null;
    if (req.method === 'POST' && pathname === '/api/approve') {
        const body = await readJsonBody(req);
        const toolCallId = typeof body.toolCallId === 'string' ? body.toolCallId.trim() : '';
        const sessionId = typeof body.sessionId === 'string' && SAFE_SESSION_ID_RE.test(body.sessionId.trim())
            ? body.sessionId.trim()
            : '';
        const approved = body.approved === true;
        const remember = !remoteDeviceId && body.remember === true;
        const actorDeviceId = remoteDeviceId ?? (typeof body.actorDeviceId === 'string' && body.actorDeviceId.trim()
            ? body.actorDeviceId.trim().slice(0, 64)
            : 'local-web');
        if (remoteDeviceId && !sessionId) {
            sendJson(res, 400, { error: 'Remote approval requires a session ID.' });
            return true;
        }
        const targetRun = ctx.findActiveRun(sessionId || null);
        const alreadySettled = targetRun?.settledApprovals.get(toolCallId)
            ?? ctx.recentSettledApprovals.get(toolCallId);
        if (alreadySettled) {
            sendJson(res, 409, {
                ok: false,
                alreadySettled: true,
                error: 'Approval request was already settled.',
                outcome: alreadySettled
            });
            return true;
        }
        const pendingSnapshot = targetRun?.pendingApprovals.get(toolCallId);
        if (!pendingSnapshot || !targetRun?.loop.resolveApproval) {
            sendJson(res, 400, { error: 'No active pending approval matches that toolCallId.' });
            return true;
        }
        targetRun.pendingApprovals.delete(toolCallId);
        const effectiveTool = pendingSnapshot.tool;
        const remembered = Boolean(approved && remember && effectiveTool);
        if (remembered) {
            if (targetRun.loop.grantAlways) {
                targetRun.loop.grantAlways(effectiveTool);
            }
            else if (targetRun.sessionId) {
                ctx.getSessionApprovalScope(targetRun.sessionId).grantAlways(effectiveTool);
            }
            auditLog.log({
                event: 'skybridge_approval_grant_always',
                sessionId: targetRun.sessionId,
                tool: effectiveTool,
                actorDeviceId
            });
        }
        const settledRecord = {
            toolCallId,
            approved,
            remembered,
            tool: effectiveTool,
            actorDeviceId,
            settledAt: Date.now()
        };
        if (targetRun.settledApprovals.size >= 64) {
            const oldest = targetRun.settledApprovals.keys().next().value;
            if (oldest)
                targetRun.settledApprovals.delete(oldest);
        }
        targetRun.settledApprovals.set(toolCallId, settledRecord);
        if (ctx.recentSettledApprovals.size >= 256) {
            const oldestRecent = ctx.recentSettledApprovals.keys().next().value;
            if (oldestRecent)
                ctx.recentSettledApprovals.delete(oldestRecent);
        }
        ctx.recentSettledApprovals.set(toolCallId, settledRecord);
        if (targetRun.pendingApprovals.size === 0 && targetRun.pendingDecisions.size === 0) {
            targetRun.status = 'running';
        }
        targetRun.loop.resolveApproval(toolCallId, approved);
        ctx.pushRunFrame(targetRun, JSON.stringify({
            type: 'approval_resolved',
            sessionId: targetRun.sessionId,
            toolCallId,
            approved,
            remembered,
            tool: effectiveTool,
            actorDeviceId,
            ts: settledRecord.settledAt
        }));
        sendJson(res, 200, { ok: true, toolCallId, approved, remembered, actorDeviceId });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/decision') {
        const body = await readJsonBody(req);
        const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
        const sessionId = typeof body.sessionId === 'string' && SAFE_SESSION_ID_RE.test(body.sessionId.trim())
            ? body.sessionId.trim()
            : '';
        const actorDeviceId = remoteDeviceId ?? (typeof body.actorDeviceId === 'string' && body.actorDeviceId.trim()
            ? body.actorDeviceId.trim().slice(0, 64)
            : 'local-web');
        if (remoteDeviceId && !sessionId) {
            sendJson(res, 400, { error: 'Remote decision requires a session ID.' });
            return true;
        }
        const label = typeof body.label === 'string' ? body.label.trim().slice(0, 600) : '';
        const optionId = typeof body.optionId === 'string' ? body.optionId.trim().slice(0, 120) : null;
        const selectedOptionIds = Array.isArray(body.selectedOptionIds)
            ? body.selectedOptionIds
                .filter((v) => typeof v === 'string' && v.trim().length > 0)
                .map((v) => v.trim().slice(0, 120))
                .slice(0, 12)
            : undefined;
        const custom = body.custom === true;
        const skipped = body.skipped === true;
        const answers = Array.isArray(body.answers)
            ? body.answers
                .filter((a) => Boolean(a && typeof a === 'object'))
                .slice(0, 4)
                .map((a) => ({
                questionId: typeof a.questionId === 'string' ? a.questionId.trim().slice(0, 64) : '',
                question: typeof a.question === 'string' ? a.question.trim().slice(0, 500) : '',
                optionId: typeof a.optionId === 'string' ? a.optionId.trim().slice(0, 120) : null,
                selectedOptionIds: Array.isArray(a.selectedOptionIds)
                    ? a.selectedOptionIds.filter((s) => typeof s === 'string').slice(0, 6)
                    : [],
                label: typeof a.label === 'string' ? a.label.trim().slice(0, 400) : '',
                custom: a.custom === true,
                skipped: a.skipped === true
            }))
            : undefined;
        const targetRun = ctx.findActiveRun(sessionId || null);
        const alreadySettled = targetRun?.settledDecisions.get(requestId)
            ?? ctx.recentSettledDecisions.get(requestId);
        if (alreadySettled) {
            sendJson(res, 409, {
                ok: false,
                alreadySettled: true,
                error: 'Decision request was already settled.',
                outcome: alreadySettled
            });
            return true;
        }
        if (!targetRun?.loop.resolveDecision || !targetRun.pendingDecisions.has(requestId)) {
            sendJson(res, 400, { error: 'No active pending decision matches that requestId.' });
            return true;
        }
        targetRun.pendingDecisions.delete(requestId);
        const isSkipped = skipped || !label;
        const settledRecord = {
            requestId,
            label,
            skipped: isSkipped,
            actorDeviceId,
            settledAt: Date.now()
        };
        if (targetRun.settledDecisions.size >= 64) {
            const oldest = targetRun.settledDecisions.keys().next().value;
            if (oldest)
                targetRun.settledDecisions.delete(oldest);
        }
        targetRun.settledDecisions.set(requestId, settledRecord);
        if (ctx.recentSettledDecisions.size >= 256) {
            const oldestRecent = ctx.recentSettledDecisions.keys().next().value;
            if (oldestRecent)
                ctx.recentSettledDecisions.delete(oldestRecent);
        }
        ctx.recentSettledDecisions.set(requestId, settledRecord);
        if (targetRun.pendingApprovals.size === 0 && targetRun.pendingDecisions.size === 0) {
            targetRun.status = 'running';
        }
        targetRun.loop.resolveDecision(requestId, !isSkipped
            ? {
                optionId,
                ...(selectedOptionIds ? { selectedOptionIds } : {}),
                label,
                custom,
                ...(answers ? { answers } : {})
            }
            : null);
        ctx.pushRunFrame(targetRun, JSON.stringify({
            type: 'decision_resolved',
            sessionId: targetRun.sessionId,
            requestId,
            label,
            skipped: isSkipped,
            actorDeviceId,
            ts: settledRecord.settledAt
        }));
        sendJson(res, 200, { ok: true, requestId, label, skipped: isSkipped, actorDeviceId });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/stop') {
        let stopSessionId = '';
        try {
            const body = await readJsonBody(req);
            if (typeof body.sessionId === 'string' && SAFE_SESSION_ID_RE.test(body.sessionId.trim())) {
                stopSessionId = body.sessionId.trim();
            }
        }
        catch {
            // Empty body is valid for /api/stop.
        }
        if (remoteDeviceId && !stopSessionId) {
            sendJson(res, 400, { error: 'Remote stop requires a session ID.' });
            return true;
        }
        if (stopSessionId) {
            const run = ctx.activeRuns.get(stopSessionId);
            if (run) {
                run.userStopped = true;
                run.loop.abort?.();
            }
        }
        else {
            for (const run of ctx.activeRuns.values()) {
                run.userStopped = true;
                run.loop.abort?.();
            }
        }
        sendJson(res, 200, { ok: true });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/chat/steer') {
        const body = await readJsonBody(req);
        const sessionId = typeof body.sessionId === 'string' && SAFE_SESSION_ID_RE.test(body.sessionId.trim())
            ? body.sessionId.trim()
            : '';
        if (remoteDeviceId && !sessionId) {
            sendJson(res, 400, { error: 'Remote steering requires a session ID.' });
            return true;
        }
        const message = typeof body.message === 'string' ? body.message.trim().slice(0, 4000) : '';
        if (!message) {
            sendJson(res, 400, { error: 'Steering message is required.' });
            return true;
        }
        const targetRun = ctx.findActiveRun(sessionId || null);
        if (!targetRun || (targetRun.status !== 'running' && targetRun.status !== 'awaiting_client')) {
            sendJson(res, 409, { ok: false, error: 'No active task is running for this session.' });
            return true;
        }
        if (typeof targetRun.loop.injectSteering !== 'function') {
            sendJson(res, 501, { ok: false, error: 'Active run does not support live steering.' });
            return true;
        }
        const queued = targetRun.loop.injectSteering(message);
        if (!queued) {
            sendJson(res, 400, { ok: false, error: 'Steering message could not be queued.' });
            return true;
        }
        const actorDeviceId = remoteDeviceId ?? (typeof body.actorDeviceId === 'string' && body.actorDeviceId.trim()
            ? body.actorDeviceId.trim().slice(0, 64)
            : 'local-web');
        const preview = message.length > 160 ? `${message.slice(0, 157)}...` : message;
        ctx.pushRunFrame(targetRun, JSON.stringify({
            type: 'notice',
            sessionId: targetRun.sessionId,
            message: `Steering queued: ${preview}`,
            actorDeviceId,
            ts: Date.now()
        }));
        auditLog.log({
            event: 'skybridge_chat_steered',
            sessionId: targetRun.sessionId,
            actorDeviceId,
            length: message.length
        });
        sendJson(res, 200, { ok: true, steered: true, sessionId: targetRun.sessionId });
        return true;
    }
    if (req.method === 'POST' && pathname === '/api/chat') {
        const body = await readJsonBody(req);
        const isResumeRequest = body.resume === true;
        const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        const prompt = rawPrompt || (isResumeRequest ? 'Continue from where you stopped.' : '');
        const requestedSessionId = typeof body.sessionId === 'string' && SAFE_SESSION_ID_RE.test(body.sessionId.trim())
            ? body.sessionId.trim()
            : '';
        const explicitPreset = remoteDeviceId ? null
            : normalizePermissionPreset(body.permissionPreset) ?? normalizePermissionPreset(body.mode);
        const resolvedPreset = explicitPreset ?? getSessionPermissionPreset(requestedSessionId || null);
        const mode = presetToAutonomyMode(resolvedPreset);
        const providerOverride = typeof body.provider === 'string' && SAFE_PROVIDER_RE.test(body.provider.trim())
            ? body.provider.trim()
            : undefined;
        const modelOverride = typeof body.model === 'string' && SAFE_MODEL_RE.test(body.model.trim())
            ? body.model.trim()
            : undefined;
        if (!prompt) {
            sendJson(res, 400, { error: 'Prompt text is required.' });
            return true;
        }
        const idemKey = extractIdempotencyKey(req.headers['idempotency-key'], body.clientRequestId);
        const idemHash = idemKey
            ? hashIdempotencyPayload({
                sessionId: requestedSessionId,
                prompt,
                provider: providerOverride ?? '',
                model: modelOverride ?? ''
            })
            : '';
        if (idemKey) {
            const lookup = ctx.idempotencyLedger.begin('POST /api/chat', idemKey, idemHash);
            if (lookup.kind === 'conflict') {
                sendJson(res, 409, {
                    ok: false,
                    code: 'IDEMPOTENCY_KEY_CONFLICT',
                    error: 'Idempotency key was already used with a different chat payload.'
                });
                return true;
            }
            if (lookup.kind === 'replay') {
                const replaySessionId = typeof lookup.body.sessionId === 'string' ? lookup.body.sessionId : '';
                const liveRun = replaySessionId ? ctx.activeRuns.get(replaySessionId) : null;
                if (liveRun && (liveRun.status === 'running' || liveRun.status === 'awaiting_client')) {
                    ctx.attachRunStream(req, res, liveRun, true);
                    return true;
                }
                sendJson(res, lookup.status, { ...lookup.body, replayed: true });
                return true;
            }
            if (lookup.kind === 'in_flight') {
                sendJson(res, 409, {
                    ok: false,
                    code: 'REQUEST_IN_FLIGHT',
                    error: 'Matching chat request is currently starting.'
                });
                return true;
            }
        }
        let boundSession = requestedSessionId ? getSession(requestedSessionId) : null;
        if (boundSession && !workspaceMatchesSession(boundSession.workspace, workspaceRoot)) {
            boundSession = null;
        }
        if (!boundSession) {
            boundSession = createSession(workspaceRoot, prompt.slice(0, 60), false);
        }
        if (boundSession && explicitPreset) {
            setSessionPermissionPreset(boundSession.id, resolvedPreset);
        }
        const runKey = boundSession?.id || '__ephemeral__';
        const existingRun = ctx.activeRuns.get(runKey);
        if (existingRun && (existingRun.status === 'running' || existingRun.status === 'awaiting_client')) {
            if (idemKey)
                ctx.idempotencyLedger.abort('POST /api/chat', idemKey);
            sendJson(res, 409, {
                error: 'This conversation already has a task running. Stop it or wait for completion.'
            });
            return true;
        }
        const sanitizedComments = [];
        const mergedRawAttachments = Array.isArray(body.attachments) ? [...body.attachments] : [];
        if (Array.isArray(body.inlineComments)) {
            for (const rawItem of body.inlineComments.slice(0, 8)) {
                if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem))
                    continue;
                const item = rawItem;
                const rawKind = String(item.kind || 'code');
                const kind = rawKind === 'element' || rawKind === 'diff' || rawKind === 'text' ? rawKind : 'code';
                const rawPath = typeof item.path === 'string' ? item.path.trim().slice(0, 320) : '';
                const normPath = rawPath ? (normalizeWorkspaceRelCandidate(workspaceRoot, rawPath) || '') : '';
                const snippet = typeof item.snippet === 'string' ? item.snippet.trim().slice(0, 1200) : '';
                if (!snippet && !normPath)
                    continue;
                const comment = typeof item.comment === 'string' ? item.comment.trim().slice(0, 600) : '';
                const startLine = typeof item.startLine === 'number' && Number.isInteger(item.startLine) && item.startLine > 0 ? item.startLine : undefined;
                const endLine = typeof item.endLine === 'number' && Number.isInteger(item.endLine) && item.endLine > 0 ? item.endLine : undefined;
                const selector = typeof item.selector === 'string' ? item.selector.trim().slice(0, 180) : '';
                const tag = typeof item.tag === 'string' ? item.tag.trim().slice(0, 32) : '';
                const styles = {};
                if (item.styles && typeof item.styles === 'object' && !Array.isArray(item.styles)) {
                    for (const [sk, sv] of Object.entries(item.styles).slice(0, 8)) {
                        if (typeof sv === 'string' && sv.trim())
                            styles[sk.slice(0, 32)] = sv.trim().slice(0, 80);
                    }
                }
                if (normPath && !mergedRawAttachments.includes(normPath)) {
                    mergedRawAttachments.push(normPath);
                }
                sanitizedComments.push({
                    kind,
                    path: normPath,
                    ...(startLine ? { startLine } : {}),
                    ...(endLine ? { endLine } : {}),
                    snippet,
                    ...(comment ? { comment } : {}),
                    ...(selector ? { selector } : {}),
                    ...(tag ? { tag } : {}),
                    ...(Object.keys(styles).length > 0 ? { styles } : {})
                });
            }
        }
        const { effectivePrompt: baseEffectivePrompt, attachedPaths } = buildWorkspacePromptWithAttachments(workspaceRoot, isResumeRequest && boundSession && boundSession.messages.length > 0
            ? buildSessionResumePrompt(boundSession.messages, workspaceRoot, rawPrompt)
            : prompt, mergedRawAttachments);
        let effectivePrompt = baseEffectivePrompt;
        if (sanitizedComments.length > 0) {
            const blocks = sanitizedComments.map((c, idx) => {
                const lines = [];
                const loc = c.path
                    ? `${c.path}${c.startLine ? ` (Lines ${c.startLine}${c.endLine && c.endLine !== c.startLine ? `-${c.endLine}` : ''})` : ''}`
                    : 'Open Studio selection';
                if (c.kind === 'element') {
                    lines.push(`${idx + 1}. Visual Preview Element in ${loc}`);
                    if (c.selector || c.tag)
                        lines.push(`   Target element: <${c.tag || 'element'}> selector="${c.selector || ''}"`);
                    if (c.styles && Object.keys(c.styles).length > 0) {
                        lines.push(`   Computed styles: ${Object.entries(c.styles).map(([k, v]) => `${k}=${v}`).join(', ')}`);
                    }
                    if (c.snippet)
                        lines.push(`   HTML snippet: ${c.snippet}`);
                }
                else {
                    lines.push(`${idx + 1}. Highlighted ${c.kind} in ${loc}`);
                    if (c.snippet)
                        lines.push(`   Exact selected snippet:\n   \`\`\`\n   ${c.snippet}\n   \`\`\``);
                }
                if (c.comment)
                    lines.push(`   User comment / requested change: ${c.comment}`);
                return lines.join('\n');
            });
            effectivePrompt += `\n\n[Interactive Studio Selection & Inline Comments (Full attached file contents are provided above so you have complete context of the entire file. Apply the requested edits directly to the real workspace file or answer specifically about this exact selection within the full file.):\n${blocks.join('\n\n')}\n]`;
        }
        if (body.browserContext && typeof body.browserContext === 'object' && !Array.isArray(body.browserContext)) {
            const bc = body.browserContext;
            const engine = bc.engine === 'frame' ? 'embed' : (bc.engine === 'agent' ? 'live' : '');
            const url = typeof bc.url === 'string' ? bc.url.trim().slice(0, 1000) : '';
            const title = typeof bc.title === 'string' ? bc.title.trim().slice(0, 200) : '';
            if (engine === 'embed' && url && /^https?:\/\//i.test(url)) {
                effectivePrompt += `\n\n[Studio Browser Panel Context (untrusted page metadata): User currently has "${title || url}" (${url}) open in Embed iframe mode. To inspect or interact with this page directly, open it in the shared live browser with browser_act (or browser_navigate) using url="${url}".]`;
            }
        }
        const taskId = ctx.nextTaskId();
        let collectedAssistantText = '';
        let runRef = null;
        const emitFrame = (raw) => {
            const clean = raw.replace(/\r?\n/g, ' ');
            try {
                const parsed = JSON.parse(clean);
                if (parsed.type === 'agent_chunk' && typeof parsed.delta === 'string') {
                    collectedAssistantText += parsed.delta;
                }
                else if (parsed.type === 'agent_message' && typeof parsed.content === 'string' && !collectedAssistantText) {
                    collectedAssistantText = parsed.content;
                }
                if (runRef && parsed.type === 'approval_request') {
                    runRef.status = 'awaiting_client';
                    const rawObj = parsed;
                    const toolCallId = typeof rawObj.toolCallId === 'string' && rawObj.toolCallId.trim()
                        ? rawObj.toolCallId.trim()
                        : (typeof rawObj.id === 'string' ? rawObj.id.trim() : '');
                    if (toolCallId) {
                        runRef.pendingApprovals.set(toolCallId, {
                            toolCallId,
                            sessionId: runRef.sessionId,
                            tool: typeof rawObj.tool === 'string' ? rawObj.tool : (typeof rawObj.toolName === 'string' ? rawObj.toolName : 'tool'),
                            ...(rawObj.args && typeof rawObj.args === 'object' && !Array.isArray(rawObj.args)
                                ? { args: rawObj.args }
                                : {}),
                            ...(typeof rawObj.detail === 'string' ? { detail: rawObj.detail } : {}),
                            ...(typeof rawObj.risk === 'string' ? { risk: rawObj.risk } : {}),
                            createdAt: Date.now()
                        });
                    }
                }
                else if (runRef && parsed.type === 'decision_request') {
                    runRef.status = 'awaiting_client';
                    const rawObj = parsed;
                    const reqObj = rawObj.request && typeof rawObj.request === 'object' && !Array.isArray(rawObj.request)
                        ? rawObj.request
                        : rawObj;
                    const requestId = typeof reqObj.id === 'string' && reqObj.id.trim()
                        ? reqObj.id.trim()
                        : (typeof rawObj.requestId === 'string' ? rawObj.requestId.trim() : '');
                    if (requestId) {
                        runRef.pendingDecisions.set(requestId, {
                            requestId,
                            sessionId: runRef.sessionId,
                            ...(typeof reqObj.title === 'string' ? { title: reqObj.title } : {}),
                            ...(typeof reqObj.prompt === 'string' ? { prompt: reqObj.prompt } : {}),
                            payload: reqObj,
                            createdAt: Date.now()
                        });
                    }
                }
                const toolLower = typeof parsed.tool === 'string' ? parsed.tool.toLowerCase() : '';
                const actionLower = typeof parsed.actionName === 'string' ? parsed.actionName.toLowerCase() : '';
                let outgoingFrame = clean;
                if (parsed.type === 'code_progress' && typeof parsed.path === 'string') {
                    const normPath = normalizeWorkspaceRelCandidate(workspaceRoot, parsed.path);
                    if (normPath && normPath !== parsed.path) {
                        parsed.path = normPath;
                        outgoingFrame = JSON.stringify(parsed);
                    }
                }
                if (boundSession?.id) {
                    if (parsed.type === 'code_progress' && typeof parsed.path === 'string') {
                        ctx.recordSessionTouchedFile(boundSession.id, parsed.path);
                    }
                    else if ((parsed.type === 'step_start' || parsed.type === 'tool_start' || parsed.type === 'step_complete' || parsed.type === 'tool_result')
                        && MUTATING_FILE_TOOLS.has(toolLower)
                        && parsed.args) {
                        for (const key of ['path', 'Path', 'filePath', 'FilePath', 'file_path', 'AbsolutePath', 'TargetFile', 'targetFile', 'filename', 'file', 'destination']) {
                            ctx.recordSessionTouchedFile(boundSession.id, parsed.args[key]);
                        }
                    }
                    else if (parsed.type === 'notice' && MUTATING_FILE_TOOLS.has(actionLower) && parsed.detail) {
                        ctx.recordSessionTouchedFile(boundSession.id, parsed.detail);
                    }
                }
                const isBrowserTool = toolLower.includes('browser');
                const isComputerTool = toolLower.includes('computer_use') || toolLower.includes('desktop_act');
                if ((parsed.type === 'step_start' || parsed.type === 'tool_start') && (isBrowserTool || isComputerTool)) {
                    if (isBrowserTool)
                        ctx.setBrowserControlOwner('agent');
                    const detail = isBrowserTool && Array.isArray(parsed.args?.actions) && parsed.args.actions[0]
                        ? String(parsed.args.actions[0].type || 'browser.act')
                        : String(parsed.args?.action || parsed.tool || '');
                    ctx.setBrowserAgentActivity({
                        active: true,
                        tool: parsed.tool || 'browser.act',
                        detail: detail.slice(0, 80),
                        updatedAt: Date.now()
                    });
                    ctx.broadcastBrowserNotice({
                        type: 'agent_activity',
                        controlOwner: ctx.getBrowserControlOwner(),
                        agentActivity: ctx.getBrowserAgentActivity()
                    });
                }
                else if ((parsed.type === 'step_complete' || parsed.type === 'step_error' || parsed.type === 'tool_complete' || parsed.type === 'tool_result')
                    && (isBrowserTool || isComputerTool)) {
                    ctx.setBrowserAgentActivity({ active: false, tool: '', detail: '', updatedAt: Date.now() });
                    ctx.broadcastBrowserNotice({
                        type: 'agent_activity',
                        controlOwner: ctx.getBrowserControlOwner(),
                        agentActivity: ctx.getBrowserAgentActivity()
                    });
                }
                if (runRef)
                    ctx.pushRunFrame(runRef, outgoingFrame);
                return;
            }
            catch {
                // pass raw frame through untouched
            }
            if (runRef)
                ctx.pushRunFrame(runRef, clean);
        };
        const sessionApprovalScope = ctx.getSessionApprovalScope(boundSession?.id);
        const wrappedSink = { readyState: 1, send: emitFrame };
        const loop = ctx.loopFactory(wrappedSink, taskId, effectivePrompt, {
            workspaceRoot,
            mode,
            permissionPreset: resolvedPreset,
            sessionId: boundSession?.id,
            provider: providerOverride,
            model: modelOverride,
            approvalScope: sessionApprovalScope
        });
        const run = {
            key: runKey,
            sessionId: boundSession?.id || null,
            taskId,
            prompt,
            startedAt: Date.now(),
            status: 'running',
            userStopped: false,
            loop,
            nextSeq: 1,
            oldestBufferedSeq: 0,
            frames: [],
            bufferedBytes: 0,
            pendingApprovals: new Map(),
            settledApprovals: new Map(),
            pendingDecisions: new Map(),
            settledDecisions: new Map(),
            subscribers: new Set(),
            doneSubscribers: new Set()
        };
        runRef = run;
        ctx.activeRuns.set(runKey, run);
        if (idemKey) {
            ctx.idempotencyLedger.commit('POST /api/chat', idemKey, idemHash, 200, {
                ok: true,
                duplicate: true,
                sessionId: boundSession?.id || null,
                taskId
            });
        }
        if (boundSession) {
            ctx.pushRunFrame(run, JSON.stringify({
                type: 'session_bound',
                sessionId: boundSession.id,
                title: boundSession.title,
                attachments: attachedPaths
            }));
        }
        ctx.attachRunStream(req, res, run, true);
        void (async () => {
            try {
                await loop.run();
                if (boundSession && ctx.hasCustomFactory && collectedAssistantText.trim()) {
                    const latest = getSession(boundSession.id);
                    if (latest) {
                        const nextMessages = [
                            ...latest.messages,
                            { role: 'user', content: prompt },
                            { role: 'assistant', content: collectedAssistantText.trim() }
                        ];
                        saveSessionMessages(boundSession.id, nextMessages);
                    }
                }
                const refreshed = boundSession ? getSession(boundSession.id) : null;
                const displayList = refreshed ? extractSessionDisplayMessages(refreshed.messages, workspaceRoot) : [];
                const lastAssistant = [...displayList].reverse().find((m) => m.role === 'assistant');
                const lastUser = [...displayList].reverse().find((m) => m.role === 'user');
                const indexFields = {
                    ...(lastAssistant && typeof lastAssistant.displayIndex === 'number'
                        ? { displayIndex: lastAssistant.displayIndex }
                        : {}),
                    ...(lastAssistant && typeof lastAssistant.sourceMessageIndex === 'number'
                        ? { sourceMessageIndex: lastAssistant.sourceMessageIndex }
                        : {}),
                    ...(lastUser && typeof lastUser.sourceMessageIndex === 'number'
                        ? { userSourceMessageIndex: lastUser.sourceMessageIndex }
                        : {})
                };
                if (run.userStopped) {
                    run.status = 'stopped';
                    ctx.pushRunFrame(run, JSON.stringify({
                        type: 'stopped',
                        taskId,
                        sessionId: boundSession?.id || null,
                        title: refreshed?.title || boundSession?.title || null,
                        resumable: Boolean(refreshed && refreshed.messages.length > 0),
                        ...indexFields,
                        userStopped: true
                    }));
                }
                else {
                    run.status = 'completed';
                    ctx.pushRunFrame(run, JSON.stringify({
                        type: 'done',
                        taskId,
                        sessionId: boundSession?.id || null,
                        title: refreshed?.title || boundSession?.title || null,
                        ...indexFields
                    }));
                }
            }
            catch (err) {
                run.status = run.userStopped ? 'stopped' : 'errored';
                if (run.userStopped) {
                    ctx.pushRunFrame(run, JSON.stringify({
                        type: 'stopped',
                        taskId,
                        sessionId: boundSession?.id || null,
                        userStopped: true
                    }));
                }
                else if (err instanceof EntitlementAccessError && err.code === 'DAILY_LIMIT_REACHED') {
                    ctx.pushRunFrame(run, JSON.stringify({
                        type: 'error',
                        code: 'DAILY_LIMIT_REACHED',
                        message: err.message || DAILY_LIMIT_SUPPORT_MESSAGE
                    }));
                }
                else {
                    const refreshedOnErr = boundSession ? getSession(boundSession.id) : null;
                    auditLog.log({
                        event: 'skybridge_chat_error',
                        taskId,
                        detail: redactProviderSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300)
                    });
                    ctx.pushRunFrame(run, JSON.stringify({
                        type: 'error',
                        resumable: Boolean(refreshedOnErr && refreshedOnErr.messages.length > 0),
                        message: 'Task failed. Inspect local audit log or run `/doctor --report` for sanitized details.'
                    }));
                }
            }
            finally {
                if (ctx.getBrowserAgentActivity().active) {
                    ctx.setBrowserAgentActivity({ active: false, tool: '', detail: '', updatedAt: Date.now() });
                    ctx.broadcastBrowserNotice({
                        type: 'agent_activity',
                        controlOwner: ctx.getBrowserControlOwner(),
                        agentActivity: ctx.getBrowserAgentActivity()
                    });
                }
                for (const doneCb of [...run.doneSubscribers]) {
                    try {
                        doneCb();
                    }
                    catch { /* ignore */ }
                }
                run.subscribers.clear();
                run.doneSubscribers.clear();
                if (ctx.activeRuns.get(runKey) === run) {
                    ctx.activeRuns.delete(runKey);
                }
            }
        })();
        return true;
    }
    return false;
}

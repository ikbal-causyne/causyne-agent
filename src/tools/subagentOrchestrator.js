import crypto from 'node:crypto';
import { TokenTracker } from '../tokenTracker.js';
import { BUILTIN_SPECIALIST_PROFILES, listAgentProfiles, loadAgentProfile, resolveBuiltinSpecialistProfile } from '../agentProfiles.js';
import { resolveRoute } from '../modelRouter.js';
import { completeSubagentJournal, failSubagentJournal, startSubagentJournal } from '../subagentJournal.js';
import { createWorktree, inspectWorktreeDiff, removeWorktree } from '../worktreeManager.js';
import { canonicalizeToolName } from './toolSelfRepair.js';
import { getErrorMessage, resolveToolWorkspaceRoots, sanitizeToolError, sanitizeToolText } from './toolPathSafety.js';
const activeSubagents = new Map();
const MAX_CONCURRENT_SUBAGENTS = 4;
const SUBAGENT_TOOL_NAME = 'agent.subagent_orchestrate';
const NORMALIZED_SUBAGENT_TOOL_NAME = 'agent_subagent_orchestrate';
const MAX_RETAINED_SUBAGENTS = 32;
const DEFAULT_TOOL_SCOPE = ['fs_read', 'fs_find', 'fs_search', 'fs_list', 'code_search_ripgrep', 'code_search_ast', 'code_lsp'];
function childTransport(parentLoop, subagentId, name) {
    return {
        get readyState() {
            return parentLoop && parentLoop.eventSink ? parentLoop.eventSink.readyState : 3;
        },
        send(raw) {
            if (!parentLoop || typeof parentLoop.emitEvent !== 'function')
                return;
            let frame;
            try {
                frame = JSON.parse(raw);
            }
            catch {
                return;
            }
            if (!frame || typeof frame !== 'object' || Array.isArray(frame))
                return;
            parentLoop.emitEvent({ ...frame, subagentId, subagentName: name });
        }
    };
}
/**
 * Extract a provider-valid, deeply cloned prefix of completed turns from a
 * parent loop's message history for cache-friendly subagent seeding.
 *
 * Drops system messages (the child builds its own system message), excludes
 * any dangling assistant `tool_calls` turn whose matching `tool` replies have
 * not all arrived yet (including the active delegation turn itself), and keeps
 * complete tool-call/result groups together within `maxMessages`.
 */
export function buildSafeParentPrefix(rawMessages, maxMessages = 24) {
    if (!Array.isArray(rawMessages) || rawMessages.length === 0 || maxMessages <= 0)
        return [];
    const groups = [];
    let i = 0;
    while (i < rawMessages.length) {
        const msg = rawMessages[i];
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
            i++;
            continue;
        }
        const rec = msg;
        const role = typeof rec.role === 'string' ? rec.role : '';
        if (role === 'system' || role === 'tool') {
            // Never copy system messages or orphaned tool outputs without a parent assistant tool_calls turn.
            i++;
            continue;
        }
        if (role === 'assistant' && Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0) {
            const expectedIds = new Set();
            for (const tc of rec.tool_calls) {
                if (tc && typeof tc === 'object' && typeof tc.id === 'string') {
                    expectedIds.add(tc.id);
                }
            }
            const group = [rec];
            const matchedIds = new Set();
            let j = i + 1;
            while (j < rawMessages.length) {
                const next = rawMessages[j];
                if (!next || typeof next !== 'object' || Array.isArray(next))
                    break;
                const nextRec = next;
                if (nextRec.role !== 'tool')
                    break;
                group.push(nextRec);
                if (typeof nextRec.tool_call_id === 'string')
                    matchedIds.add(nextRec.tool_call_id);
                j++;
            }
            const complete = expectedIds.size > 0
                ? [...expectedIds].every((id) => matchedIds.has(id))
                : group.length > 1;
            if (complete) {
                groups.push(group);
            }
            i = j;
            continue;
        }
        groups.push([rec]);
        i++;
    }
    const selected = [];
    let count = 0;
    for (let g = groups.length - 1; g >= 0; g--) {
        const grp = groups[g];
        if (count + grp.length > maxMessages && selected.length > 0)
            break;
        selected.push(grp);
        count += grp.length;
    }
    selected.reverse();
    const flattened = selected.flat();
    try {
        return structuredClone(flattened);
    }
    catch {
        try {
            return JSON.parse(JSON.stringify(flattened));
        }
        catch {
            return [];
        }
    }
}
async function executeSubagent(record, parentLoop, parentSignal) {
    const { AgentLoop } = await import('../agentLoop.js');
    const transport = childTransport(parentLoop, record.subagentId, record.name);
    const childOptions = {
        ephemeralSession: true,
        memorySessionId: record.subagentId,
        ...(record.worktreePath
            ? { workspaceRoot: record.worktreePath }
            : (record.workspaceRoot ? { workspaceRoot: record.workspaceRoot } : {}))
    };
    if (parentLoop?.providerOverride)
        childOptions.provider = parentLoop.providerOverride;
    if (parentLoop?.modelOverride)
        childOptions.model = parentLoop.modelOverride;
    let routedToUtilityModel = false;
    if (record.routeClass === 'utility' && parentLoop?.config) {
        const routeInput = {
            ...parentLoop.config,
            ...(parentLoop.providerOverride ? { provider: parentLoop.providerOverride } : {}),
            ...(parentLoop.modelOverride ? { model: parentLoop.modelOverride } : {})
        };
        const route = resolveRoute(routeInput, 'utility');
        if (route.routed && route.model) {
            childOptions.model = route.model;
            if (route.provider && !childOptions.provider)
                childOptions.provider = route.provider;
            routedToUtilityModel = true;
        }
    }
    const shouldInheritPrefix = record.inheritParentPrefix === true && !routedToUtilityModel;
    if (shouldInheritPrefix && typeof parentLoop?.hostSystemInstructions === 'string' && parentLoop.hostSystemInstructions.trim()) {
        childOptions.hostSystemInstructions = parentLoop.hostSystemInstructions;
    }
    const child = new AgentLoop(transport, record.subagentId, record.prompt, childOptions);
    if (parentLoop?.autonomyOverride)
        child.autonomyOverride = parentLoop.autonomyOverride;
    // Non-interactive approval boundary: a delegated subagent must never hang waiting for a TTY prompt.
    child.nonInteractive = true;
    child.waitForApproval = async () => false;
    child.waitForDecision = async () => null;
    child.maxStepsCeiling = record.maxSteps;
    child.taskTokenLimit = record.maxTokens;
    child.maxSteps = Math.min(child.maxSteps || 25, record.maxSteps);
    child.maxCircuitBreaker = child.maxSteps;
    child.messages = shouldInheritPrefix ? buildSafeParentPrefix(parentLoop?.messages, 24) : [];
    child.toolScope = new Set(record.toolScope.filter((n) => n !== SUBAGENT_TOOL_NAME && n !== NORMALIZED_SUBAGENT_TOOL_NAME));
    child.currentTaskPrompt = record.prompt;
    child.subagentDepth = record.depth;
    record.loop = child;
    record.startedAtMs = Date.now();
    record.journalStarted = startSubagentJournal(record);
    const onParentAbort = () => {
        try {
            child.abort();
        }
        catch { /* ignore */ }
    };
    if (parentSignal) {
        if (parentSignal.aborted) {
            onParentAbort();
        }
        else {
            parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
    }
    try {
        await child.run();
    }
    catch (error) {
        if (record.journalStarted) {
            failSubagentJournal(record.subagentId, getErrorMessage(error));
        }
        if (record.worktreeId && record.workspaceRoot) {
            try {
                removeWorktree(record.workspaceRoot, record.worktreeId, { force: true, deleteBranch: true });
            }
            catch { /* ignore best-effort worktree cleanup */ }
        }
        throw error;
    }
    finally {
        if (parentSignal) {
            parentSignal.removeEventListener('abort', onParentAbort);
        }
        try {
            await child.llm?.close?.();
        }
        catch { /* ignore */ }
    }
    const messages = Array.isArray(child.messages) ? child.messages : [];
    const finalAssistant = [...messages].reverse()
        .find((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.trim());
    const toolCalls = messages.filter((m) => m.role === 'tool');
    const failures = toolCalls.filter((m) => {
        try {
            return JSON.parse(String(m.content)).success === false;
        }
        catch {
            return false;
        }
    });
    let worktreeSummary;
    if (record.worktreeId && record.workspaceRoot) {
        try {
            const diff = inspectWorktreeDiff(record.workspaceRoot, record.worktreeId);
            worktreeSummary = {
                id: diff.id,
                branch: diff.branch,
                path: diff.path,
                changedFiles: diff.changedFiles
            };
        }
        catch {
            worktreeSummary = {
                id: record.worktreeId,
                branch: record.worktreeBranch ?? null,
                path: record.worktreePath ?? '',
                changedFiles: []
            };
        }
    }
    const result = {
        subagentId: record.subagentId,
        name: record.name,
        stepsCompleted: child.stepsCompleted,
        toolCallsMade: toolCalls.length,
        toolFailures: failures.length,
        elapsedMs: Date.now() - (record.startedAtMs ?? Date.now()),
        summary: finalAssistant && typeof finalAssistant.content === 'string' ? finalAssistant.content : null,
        stoppedEarly: child.stepsCompleted >= child.maxSteps,
        ...(worktreeSummary ? { worktree: worktreeSummary } : {})
    };
    if (record.journalStarted)
        completeSubagentJournal(record.subagentId, messages, result);
    return result;
}
export const subagentOrchestrator = {
    schema: {
        name: SUBAGENT_TOOL_NAME,
        description: 'Delegate a bounded sub-task to an independent agent loop with its own context, step budget and restricted tool scope. Use it to parallelise genuinely independent work (research several files, audit separate modules). The subagent runs a real agent loop and returns its actual result; it cannot delegate further.',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['spawn', 'wait', 'list', 'list_profiles', 'kill', 'delegate_and_wait'],
                    description: 'spawn (start in the background), wait (join one or more background subagents until completion or timeout), list (show active subagents), list_profiles (show static user-defined agent profiles), kill (stop one), or delegate_and_wait (run and return the result).'
                },
                name: { type: 'string', description: 'A short name for the subagent, e.g. Audit_Worker.' },
                prompt: { type: 'string', description: 'The complete instruction for the subagent. It has no memory of this conversation, so it must be self-contained.' },
                profile: { type: 'string', description: 'Optional profile name: user-defined from ~/.causyne/agents/<name>.json, or built-in specialist (explore, review, research). Its tool and budget limits cannot be widened by the call.' },
                subagentId: { type: 'string', description: 'Target subagent for kill or wait.' },
                subagentIds: { type: 'array', items: { type: 'string' }, description: 'Multiple target subagent IDs to join in a single wait call.' },
                timeoutMs: { type: 'integer', description: 'Optional max wait time in milliseconds for the wait action (default 120000).' },
                toolScope: { type: 'array', items: { type: 'string' }, description: 'Catalogue tool names the subagent may use. Defaults to read-only inspection tools. It can never receive the delegation tool itself.' },
                maxSteps: { type: 'integer', description: 'Hard step ceiling for the subagent. Defaults to 25.' },
                maxTokens: { type: 'integer', description: 'Hard per-task token ceiling for the subagent. Defaults to 50000.' },
                depth: { type: 'integer', description: 'Hierarchy depth. 0 = master, 1 = worker. Subagents cannot spawn subagents.' },
                isolateWorktree: { type: 'boolean', description: 'When true, run the subagent inside an isolated git worktree so parallel edits cannot collide with the primary workspace.' },
                routeClass: { type: 'string', enum: ['primary', 'utility'], description: 'Model tier routing hint. Use utility for fast read-only search/review specialists when the active provider publishes a utility tier.' },
                inheritParentPrefix: { type: 'boolean', description: 'When true (and staying on the parent model), seed the subagent with the parent conversation prefix to maximize provider prompt-cache hits.' }
            },
            required: ['action']
        }
    },
    async execute(args = {}, context = {}) {
        try {
            const action = args?.action;
            const parentLoop = context?.parentLoop || null;
            if (action === 'list') {
                const list = [...activeSubagents.values()].map((worker) => ({
                    subagentId: worker.subagentId,
                    name: worker.name,
                    status: worker.status,
                    depth: worker.depth,
                    toolScope: worker.toolScope,
                    startTime: worker.startTime,
                    stepsCompleted: worker.loop ? worker.loop.stepsCompleted : 0,
                    ...(worker.worktreeId ? { worktreeId: worker.worktreeId } : {}),
                    ...(worker.worktreeBranch ? { worktreeBranch: worker.worktreeBranch } : {}),
                    ...(worker.worktreePath ? { worktreePath: worker.worktreePath } : {}),
                    summary: worker.summary,
                    error: worker.error
                }));
                return {
                    success: true,
                    output: JSON.stringify({
                        active_workers: list.filter((w) => w.status === 'running').length,
                        max_concurrent_allowed: MAX_CONCURRENT_SUBAGENTS,
                        workers: list
                    }, null, 2)
                };
            }
            if (action === 'wait') {
                const requestedIds = Array.isArray(args.subagentIds) && args.subagentIds.length > 0
                    ? args.subagentIds.filter((id) => typeof id === 'string' && id.trim().length > 0)
                    : (typeof args.subagentId === 'string' && args.subagentId.trim()
                        ? [args.subagentId.trim()]
                        : [...activeSubagents.keys()]);
                if (requestedIds.length === 0) {
                    return { success: true, output: JSON.stringify({ timedOut: false, workers: [] }, null, 2) };
                }
                const targets = requestedIds
                    .map((id) => activeSubagents.get(id) || [...activeSubagents.values()].find((w) => w.name === id))
                    .filter((w) => Boolean(w));
                if (targets.length === 0) {
                    return { success: false, error: `No matching subagents found for: ${requestedIds.join(', ')}` };
                }
                const waitMs = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
                    ? Math.max(100, Math.min(300_000, Math.floor(args.timeoutMs)))
                    : 120_000;
                const pending = targets
                    .filter((w) => w.status === 'running' && w.completionPromise)
                    .map((w) => w.completionPromise.catch(() => { }));
                let timedOut = false;
                if (pending.length > 0) {
                    let timer;
                    await Promise.race([
                        Promise.all(pending),
                        new Promise((resolve) => {
                            timer = setTimeout(() => { timedOut = true; resolve(); }, waitMs);
                        })
                    ]);
                    if (timer)
                        clearTimeout(timer);
                }
                const workers = targets.map((worker) => ({
                    subagentId: worker.subagentId,
                    name: worker.name,
                    status: worker.status,
                    ...(worker.worktreeId ? { worktreeId: worker.worktreeId } : {}),
                    ...(worker.worktreeBranch ? { worktreeBranch: worker.worktreeBranch } : {}),
                    ...(worker.worktreePath ? { worktreePath: worker.worktreePath } : {}),
                    summary: worker.summary,
                    error: worker.error
                }));
                return {
                    success: true,
                    output: JSON.stringify({ timedOut, workers }, null, 2)
                };
            }
            if (action === 'list_profiles') {
                const { profiles, problems } = listAgentProfiles();
                const userNames = new Set(profiles.map((p) => p.name.toLowerCase()));
                const builtinExtras = Object.values(BUILTIN_SPECIALIST_PROFILES)
                    .filter((bp) => !userNames.has(bp.name.toLowerCase()))
                    .map((bp) => ({
                    name: bp.name,
                    description: bp.description,
                    toolScope: bp.toolScope,
                    maxSteps: bp.maxSteps,
                    maxTokens: bp.maxTokens,
                    routeClass: bp.routeClass,
                    builtin: true
                }));
                return {
                    success: true,
                    output: JSON.stringify({
                        profiles: [
                            ...profiles.map((profile) => ({
                                name: profile.name,
                                description: profile.description,
                                toolScope: profile.toolScope,
                                maxSteps: profile.maxSteps,
                                maxTokens: profile.maxTokens,
                                ...(profile.routeClass ? { routeClass: profile.routeClass } : {})
                            })),
                            ...builtinExtras
                        ],
                        problems
                    }, null, 2)
                };
            }
            if (action === 'kill') {
                const id = args.subagentId || args.name;
                if (!id)
                    return { success: false, error: 'subagentId or name is required to stop a subagent.' };
                for (const [key, worker] of activeSubagents.entries()) {
                    if (key === id || worker.name === id) {
                        try {
                            if (worker.loop)
                                worker.loop.abort();
                        }
                        catch { /* ignore */ }
                        if (worker.worktreeId && worker.workspaceRoot) {
                            try {
                                removeWorktree(worker.workspaceRoot, worker.worktreeId, { force: true, deleteBranch: true });
                            }
                            catch { /* ignore */ }
                        }
                        if (worker.journalStarted) {
                            try {
                                failSubagentJournal(worker.subagentId, 'Stopped by kill action');
                            }
                            catch { /* ignore */ }
                        }
                        worker.status = 'killed';
                        worker.loop = null;
                        activeSubagents.delete(key);
                        return { success: true, output: `Subagent ${sanitizeToolText(key, 64)} (${sanitizeToolText(worker.name, 64)}) stopped.` };
                    }
                }
                return { success: false, error: `Subagent ${id} not found.` };
            }
            if (action !== 'spawn' && action !== 'delegate_and_wait') {
                return { success: false, error: `Unknown action: ${String(action ?? '')}` };
            }
            let profile = null;
            if (args.profile !== undefined) {
                const loaded = loadAgentProfile(args.profile);
                if (loaded.ok) {
                    profile = loaded.profile;
                }
                else {
                    const builtin = resolveBuiltinSpecialistProfile(args.profile);
                    if (builtin) {
                        profile = builtin;
                    }
                    else {
                        return { success: false, error: `Agent profile ${JSON.stringify(args.profile)}: ${loaded.error}` };
                    }
                }
            }
            const requestedPrompt = args.prompt;
            const prompt = profile
                ? `${profile.instructions}\n\nDelegated task:\n${String(requestedPrompt || '')}`
                : requestedPrompt;
            if (typeof prompt !== 'string' || !prompt.trim())
                return { success: false, error: 'A prompt is required to delegate a task.' };
            if (prompt.length > 200_000)
                return { success: false, error: 'Delegated prompt exceeds 200000 characters.' };
            const depth = args.depth !== undefined ? args.depth : 1;
            if (!Number.isInteger(depth) || depth < 0 || depth > 1) {
                return {
                    success: false,
                    error: `Subagent hierarchy depth violation: depth ${String(depth)} exceeds the 2-tier boundary (master -> worker). Subagents cannot delegate further.`
                };
            }
            if (parentLoop && parentLoop.subagentDepth !== undefined) {
                return { success: false, error: 'A subagent cannot delegate to another subagent.' };
            }
            const running = [...activeSubagents.values()].filter((w) => w.status === 'running').length;
            if (running >= MAX_CONCURRENT_SUBAGENTS) {
                return {
                    success: false,
                    error: `Subagent concurrency limit reached (${MAX_CONCURRENT_SUBAGENTS} running). Stop one, or wait for it to finish.`
                };
            }
            const name = args.name || profile?.name || `Worker_${crypto.randomBytes(3).toString('hex')}`;
            const subagentId = `sub_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
            let requestedScope = Array.isArray(args.toolScope) && args.toolScope.length > 0
                ? args.toolScope
                : profile?.toolScope || DEFAULT_TOOL_SCOPE;
            const normalizeScopeTool = (raw) => canonicalizeToolName(String(raw).replace(/\./g, '_'));
            if (profile) {
                const ceiling = new Set(profile.toolScope.map(normalizeScopeTool));
                requestedScope = requestedScope
                    .map(normalizeScopeTool)
                    .filter((tool) => ceiling.has(tool));
                if (requestedScope.length === 0) {
                    return { success: false, error: `Agent profile ${profile.name} permits none of the requested tools.` };
                }
            }
            else {
                requestedScope = requestedScope.map(normalizeScopeTool);
            }
            requestedScope = [...new Set(requestedScope)];
            const { TOOL_DEFINITIONS } = await import('./registry.js');
            const catalogue = new Set(TOOL_DEFINITIONS.map((t) => t.name));
            const unknown = requestedScope.filter((n) => !catalogue.has(n) && n !== SUBAGENT_TOOL_NAME);
            if (unknown.length > 0) {
                return { success: false, error: `Unknown tools in toolScope: ${unknown.join(', ')}.` };
            }
            const requestedMaxSteps = typeof args.maxSteps === 'number' && Number.isInteger(args.maxSteps)
                ? Math.max(1, Math.min(args.maxSteps, 100))
                : profile?.maxSteps || 25;
            const requestedMaxTokens = typeof args.maxTokens === 'number' && Number.isInteger(args.maxTokens)
                ? Math.max(1_000, Math.min(args.maxTokens, 200_000))
                : profile?.maxTokens || 50_000;
            const scope = resolveToolWorkspaceRoots(context);
            const workspaceRoot = scope.primaryRoot || process.cwd();
            let worktreeId;
            let worktreeBranch;
            let worktreePath;
            if (args.isolateWorktree === true) {
                const wt = createWorktree(workspaceRoot, { name });
                worktreeId = wt.id;
                worktreeBranch = wt.branch;
                worktreePath = wt.path;
            }
            const resolvedRouteClass = args.routeClass === 'utility' || args.routeClass === 'primary'
                ? args.routeClass
                : (profile?.routeClass === 'utility' || profile?.routeClass === 'primary' ? profile.routeClass : undefined);
            const record = {
                subagentId,
                name,
                prompt,
                toolScope: requestedScope,
                depth,
                maxSteps: Math.min(requestedMaxSteps, profile?.maxSteps || 100),
                maxTokens: Math.min(requestedMaxTokens, profile?.maxTokens || 200_000),
                profile: profile?.name || null,
                routeClass: resolvedRouteClass,
                inheritParentPrefix: args.inheritParentPrefix === true,
                status: 'running',
                startTime: new Date().toISOString(),
                workspaceRoot,
                worktreeId,
                worktreeBranch,
                worktreePath,
                summary: null,
                error: null,
                loop: null
            };
            const tracker = new TokenTracker();
            const estimated = Math.ceil(prompt.length / 4) + 1500;
            const check = await tracker.trackUsage(estimated, 0);
            if (!check.allowed) {
                return {
                    success: false,
                    error: `Token budget block: ${check.reason || 'the budget threshold would be exceeded by this subagent.'}`
                };
            }
            activeSubagents.set(subagentId, record);
            const pruneCompleted = () => {
                if (activeSubagents.size <= MAX_RETAINED_SUBAGENTS)
                    return;
                for (const [k, v] of activeSubagents.entries()) {
                    if (activeSubagents.size <= MAX_RETAINED_SUBAGENTS)
                        break;
                    if (v.status !== 'running')
                        activeSubagents.delete(k);
                }
            };
            const work = executeSubagent(record, parentLoop, context?.signal)
                .then((result) => {
                record.status = 'completed';
                record.summary = result.summary;
                record.loop = null;
                pruneCompleted();
                return result;
            })
                .catch((error) => {
                record.status = 'failed';
                record.error = sanitizeToolError(error);
                record.loop = null;
                pruneCompleted();
                throw error;
            });
            record.completionPromise = work;
            if (action === 'delegate_and_wait') {
                try {
                    const result = await work;
                    activeSubagents.delete(subagentId);
                    if (!result.summary) {
                        return {
                            success: false,
                            error: `Subagent [${name}] finished without producing a result after ${result.stepsCompleted} steps.`,
                            output: JSON.stringify(result, null, 2)
                        };
                    }
                    return { success: true, output: JSON.stringify(result, null, 2) };
                }
                catch (error) {
                    activeSubagents.delete(subagentId);
                    return { success: false, error: `Subagent [${name}] failed: ${getErrorMessage(error)}` };
                }
            }
            work
                .then((result) => {
                if (parentLoop && typeof parentLoop.emitEvent === 'function') {
                    parentLoop.emitEvent({
                        type: 'notice', subagentId, subagentName: name,
                        message: `Subagent [${name}] finished in ${result.stepsCompleted} steps.`
                    });
                }
            })
                .catch((error) => {
                if (parentLoop && typeof parentLoop.emitEvent === 'function') {
                    parentLoop.emitEvent({
                        type: 'notice', tone: 'error', subagentId, subagentName: name,
                        message: `Subagent [${name}] failed: ${getErrorMessage(error)}`
                    });
                }
            });
            return {
                success: true,
                output: JSON.stringify({
                    subagentId,
                    name,
                    status: 'running',
                    toolScope: requestedScope,
                    maxSteps: record.maxSteps,
                    ...(worktreeId ? { worktreeId } : {}),
                    ...(worktreeBranch ? { worktreeBranch } : {}),
                    ...(worktreePath ? { worktreePath } : {}),
                    message: `Subagent [${name}] is running. Call action "wait" with subagentId/subagentIds to join when done, or "list" to inspect status.`
                }, null, 2)
            };
        }
        catch (e) {
            return { success: false, error: sanitizeToolError(e) };
        }
    }
};

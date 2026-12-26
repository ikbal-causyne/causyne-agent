import { spillToolResult, buildDecayPointer } from './outputStore.js';
import { processToolOutputWithStore, renderSpillDocument } from './tools/toolOutputStore.js';
/** Archive large arguments only after a matching tool observation exists. */
export function pruneExecutedToolArguments(messages, options = {}) {
    const completed = new Set(messages.filter(message => message.role === 'tool').map(message => message.tool_call_id));
    const recoveryPaths = [];
    let pruned = 0, reclaimedChars = 0, spillFailures = 0;
    for (let index = 0; index < messages.length; index++) {
        const message = messages[index];
        if (message?.role !== 'assistant')
            continue;
        for (const call of message.tool_calls || []) {
            const original = call.function?.arguments;
            if (typeof original !== 'string' || !call.id || !completed.has(call.id))
                continue;
            let args;
            try {
                const parsed = JSON.parse(original);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
                    continue;
                args = parsed;
            }
            catch {
                continue;
            }
            if (typeof args._causyne_archived_args === 'string') {
                recoveryPaths.push(args._causyne_archived_args);
                continue;
            }
            if (original.length <= (options.threshold ?? 2500))
                continue;
            const stored = processToolOutputWithStore(options.taskId ?? 'history', `arguments-${call.id}`, renderSpillDocument(args, { taskId: options.taskId ?? 'history', step: index, tool: call.function?.name ?? 'tool' }));
            if (!stored.diskPath) {
                spillFailures++;
                continue;
            }
            const compact = {
                _causyne_archived_args: stored.diskPath,
                note: 'Historical executed call; complete parameters are archived. Do not replay this placeholder. Read the current target file or archived parameters if needed.'
            };
            for (const key of ['path', 'file_path', 'target', 'action']) {
                if (typeof args[key] === 'string' && args[key].length <= 500)
                    compact[key] = args[key];
            }
            const replacement = JSON.stringify(compact);
            if (replacement.length >= original.length || !call.function)
                continue;
            call.function.arguments = replacement;
            recoveryPaths.push(stored.diskPath);
            pruned++;
            reclaimedChars += original.length - replacement.length;
        }
    }
    return { pruned, reclaimedChars, spillFailures, recoveryPaths };
}
/**
 * Shorten a single oversized observation only after preserving the complete
 * result. Recent observations need this path too: the last-four policy does
 * not make a 60 KB result safe to resend in full on every model call.
 */
export function shortenOversizedToolObservations(messages, options = {}) {
    const explicitThreshold = options.threshold !== undefined ? Math.max(1, options.threshold) : undefined;
    const fsReadThreshold = options.fsReadThreshold !== undefined ? Math.max(1, options.fsReadThreshold) : 2500;
    const preserveRecent = Math.max(0, options.preserveRecent ?? 0);
    const skipRecoveryReads = options.skipRecoveryReads === true;
    const thresholdFor = (toolName) => {
        if (explicitThreshold !== undefined)
            return explicitThreshold;
        if (toolName === 'fs_read_skill')
            return 16000;
        if (toolName === 'fs_read')
            return fsReadThreshold;
        if (toolName === 'tool_search')
            return 8000;
        return 2500;
    };
    const protectedIndices = new Set();
    if (preserveRecent > 0) {
        let remaining = preserveRecent;
        for (let i = messages.length - 1; i >= 0 && remaining > 0; i--) {
            if (messages[i]?.role === 'tool') {
                protectedIndices.add(i);
                remaining--;
            }
        }
    }
    let pruned = 0;
    let reclaimedChars = 0;
    let spillFailures = 0;
    for (let index = 0; index < messages.length; index++) {
        if (protectedIndices.has(index))
            continue;
        const message = messages[index];
        if (!message || message.role !== 'tool' || typeof message.content !== 'string')
            continue;
        if (skipRecoveryReads && message.isRecoveryRead === true)
            continue;
        const original = message.content;
        const threshold = thresholdFor(message.name);
        if (original.length <= threshold || original.startsWith(MARKER))
            continue;
        // Do not truncate an observation a second time when ToolOutputStore has
        // already persisted the complete payload and added its recovery notice.
        if (message.spillPath && original.includes('Causyne ToolOutputStore:') && original.length <= Math.max(threshold + 1000, 4000)) {
            continue;
        }
        let spillPath = message.spillPath;
        if (!spillPath) {
            const spill = spillToolResult(original, {
                taskId: options.taskId ?? 'history', step: index, tool: message.name ?? 'tool'
            });
            if (!spill || typeof spill.path !== 'string') {
                spillFailures++;
                continue;
            }
            spillPath = spill.path;
        }
        const headLen = Math.min(3000, Math.max(200, Math.floor(threshold * 0.45)));
        const tailLen = Math.min(1500, Math.max(200, Math.floor(threshold * 0.35)));
        let shortened;
        try {
            const parsed = JSON.parse(original);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const record = { ...parsed };
                const rawOut = typeof record.output === 'string' ? record.output
                    : typeof record.log === 'string' ? record.log
                        : null;
                const fieldKey = typeof record.output === 'string' ? 'output'
                    : typeof record.log === 'string' ? 'log'
                        : null;
                if (rawOut && fieldKey && rawOut.length > headLen + tailLen) {
                    const outHead = rawOut.slice(0, headLen);
                    const outTail = rawOut.slice(-tailLen);
                    const outOmitted = rawOut.length - outHead.length - outTail.length;
                    record[fieldKey] = `${outHead}\n[${outOmitted} middle characters omitted from active context.${buildDecayPointer({ path: spillPath })}]\n${outTail}`;
                    shortened = JSON.stringify(record);
                }
                else {
                    const head = original.slice(0, headLen);
                    const tail = original.slice(-tailLen);
                    const omitted = original.length - head.length - tail.length;
                    shortened = `${head}\n[${omitted} middle characters omitted from active context.${buildDecayPointer({ path: spillPath })}]\n${tail}`;
                }
            }
            else {
                const head = original.slice(0, headLen);
                const tail = original.slice(-tailLen);
                const omitted = original.length - head.length - tail.length;
                shortened = `${head}\n[${omitted} middle characters omitted from active context.${buildDecayPointer({ path: spillPath })}]\n${tail}`;
            }
        }
        catch {
            const head = original.slice(0, headLen);
            const tail = original.slice(-tailLen);
            const omitted = original.length - head.length - tail.length;
            shortened = `${head}\n[${omitted} middle characters omitted from active context.${buildDecayPointer({ path: spillPath })}]\n${tail}`;
        }
        if (shortened.length >= original.length)
            continue;
        message.content = shortened;
        if (spillPath)
            message.spillPath = spillPath;
        pruned++;
        reclaimedChars += original.length - shortened.length;
    }
    return { pruned, reclaimedChars, spillFailures };
}
/** Keep a small recovery index when old messages leave the active window. */
export function buildRecoverableDroppedSummary(dropped, baseSummary, maxPointers = 8) {
    const paths = new Map();
    for (const message of dropped) {
        for (const call of message.role === 'assistant' ? message.tool_calls ?? [] : []) {
            try {
                const args = typeof call.function?.arguments === 'string' ? JSON.parse(call.function.arguments) : null;
                if (args && typeof args === 'object' && '_causyne_archived_args' in args
                    && typeof args._causyne_archived_args === 'string') {
                    paths.set(args._causyne_archived_args, `${call.function?.name ?? 'tool'} arguments (outcome unverified): ${args._causyne_archived_args}`);
                }
            }
            catch { /* Unarchived or malformed historical arguments have no recovery pointer. */ }
        }
        // A later compaction may remove an earlier compaction summary. Carry its
        // recovery index forward so repeated compaction does not orphan files.
        if (message.role === 'user' && typeof message.content === 'string'
            && message.content.startsWith('[COMPACTED CONTEXT SUMMARY — ')) {
            for (const line of message.content.split('\n')) {
                const prior = /^([^\n]+ \((?:reported success|reported failure|outcome unverified)\): ((?:\/|[A-Za-z]:[\\/]|\\\\)[^\n]+))$/.exec(line);
                if (prior?.[2])
                    paths.set(prior[2], line);
            }
        }
        if (message.role !== 'tool' || !message.spillPath)
            continue;
        const verdict = typeof message.content === 'string' && message.content.startsWith(MARKER)
            ? (/^\[decayed\] [^:]+: (reported success|reported failure|outcome unverified)/.exec(message.content)?.[1]
                ?? 'outcome unverified')
            : typeof message.content === 'string' ? verdictFor(message.content) : 'outcome unverified';
        paths.set(message.spillPath, `${message.name ?? 'tool'} (${verdict}): ${message.spillPath}`);
    }
    if (paths.size === 0)
        return baseSummary;
    const limit = Number.isFinite(maxPointers) ? Math.max(0, Math.floor(maxPointers)) : 8;
    const recent = limit === 0 ? [] : [...paths.values()].slice(-limit);
    const omitted = paths.size - recent.length;
    const index = `Recoverable prior tool output (${paths.size} saved; local files expire after retention):\n`
        + recent.join('\n')
        + (omitted > 0 ? `\n${omitted} older saved outputs omitted from this summary.` : '');
    return baseSummary ? `${baseSummary}\n${index}` : index;
}
const MARKER = '[decayed]';
function verdictFor(content) {
    try {
        const value = JSON.parse(content);
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            const record = value;
            if (record.success === true)
                return 'reported success';
            if (record.success === false)
                return 'reported failure';
        }
    }
    catch {
        const prefixMatch = /^\s*\{\s*"success"\s*:\s*(true|false)\b/.exec(content);
        if (prefixMatch?.[1] === 'true')
            return 'reported success';
        if (prefixMatch?.[1] === 'false')
            return 'reported failure';
    }
    return 'outcome unverified';
}
function buildCallInfoMap(messages) {
    const map = new Map();
    for (const msg of messages) {
        if (msg.role !== 'assistant')
            continue;
        for (const call of msg.tool_calls || []) {
            if (!call.id || !call.function?.name)
                continue;
            const toolName = call.function.name;
            let target;
            const isInspection = /^(?:fs_read|read_file|view_file|cat|head|tail|grep|fs_list|dir_list|fs_search)$/i.test(toolName);
            if (typeof call.function.arguments === 'string') {
                try {
                    const args = JSON.parse(call.function.arguments);
                    if (args && typeof args === 'object') {
                        const rawTarget = args.path || args.file_path || args.AbsolutePath || args.target;
                        if (typeof rawTarget === 'string' && rawTarget.trim()) {
                            target = rawTarget.trim();
                        }
                    }
                }
                catch { /* ignore parse error */ }
            }
            map.set(call.id, { toolName, target, isInspection });
        }
    }
    return map;
}
/**
 * Preserve recent observations verbatim. Older large observations are replaced
 * only after the complete text is saved to the private output store.
 *
 * Additionally enforces the ClosedWindow pattern (SWE-agent arXiv:2405.15793):
 * Earlier inspections of the same target file within the window are compacted
 * to a lightweight pointer since the latest inspection is already in context.
 */
export function pruneStaleToolObservations(messages, options = {}) {
    const keepRecent = Math.max(0, options.keepRecent ?? 4);
    const minChars = Math.max(1, options.minChars ?? 600);
    const callInfoMap = buildCallInfoMap(messages);
    const seenTargets = new Set();
    let seen = 0;
    let pruned = 0;
    let reclaimedChars = 0;
    let spillFailures = 0;
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (!message || message.role !== 'tool')
            continue;
        seen++;
        if (typeof message.content !== 'string')
            continue;
        const original = message.content;
        if (original.startsWith(MARKER))
            continue;
        const callInfo = message.tool_call_id ? callInfoMap.get(message.tool_call_id) : undefined;
        const target = callInfo?.target;
        const isDuplicateInspection = Boolean(callInfo?.isInspection && target && seenTargets.has(target));
        if (callInfo?.isInspection && target) {
            seenTargets.add(target);
        }
        if (seen <= keepRecent && !isDuplicateInspection)
            continue;
        const effectiveMinChars = message.name === 'memory_recall'
            ? Math.max(minChars, 4000)
            : minChars;
        if (original.length < effectiveMinChars)
            continue;
        let spillPath = message.spillPath;
        if (!spillPath) {
            const spill = spillToolResult(original, {
                taskId: options.taskId ?? 'history',
                step: index,
                tool: message.name ?? 'tool'
            });
            if (!spill || typeof spill.path !== 'string') {
                spillFailures++;
                continue;
            }
            spillPath = spill.path;
        }
        const summary = isDuplicateInspection
            ? `${MARKER} ${message.name ?? 'tool'}: [Prior inspection of ${target} omitted; latest inspection is in active context.]`
                + buildDecayPointer({ path: spillPath })
            : `${MARKER} ${message.name ?? 'tool'}: ${verdictFor(original)}. `
                + `Earlier output (${original.length} characters) was cleared from context.`
                + buildDecayPointer({ path: spillPath });
        if (summary.length >= original.length)
            continue;
        message.content = summary;
        if (spillPath)
            message.spillPath = spillPath;
        pruned++;
        reclaimedChars += original.length - summary.length;
    }
    return { pruned, reclaimedChars, spillFailures };
}

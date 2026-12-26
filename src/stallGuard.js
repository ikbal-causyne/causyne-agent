import { createHash } from 'node:crypto';
import { isMutatingToolCall } from './decisionPolicy.js';
export const STALL_GUARD_REPEATABLE_TOOLS = new Set([
    'process_list',
    'sys_run_poll',
    'proc_term',
    'task_bg',
    'task.bg',
    'code_lsp',
    'code.lsp'
]);
export const FAILURE_TOLERANT_TOOL_NAMES = new Set([
    'sysRun',
    'sysRunBg',
    'terminal_persistent_shell',
    'grep_search',
    'fs_search',
    'code_searcher',
    'codebase_search',
    'web_search'
]);
export const IDEMPOTENT_TOOL_NAMES = new Set([
    'fs_read',
    'fs_list',
    'fs_find',
    'fs_search',
    'code_search_ast',
    'code_searcher',
    'codebase_search',
    'pdf_read',
    'clipboard_read',
    'read_native_skill',
    'desktop_open',
    'check_system_specs',
    'web_search',
    'web_fetch',
    'grep_search',
    'dir_list',
    'view_image',
    'vision_inspect_ui',
    'ax_snapshot',
    'browser_snapshot',
    'browser_console',
    'browser_get_dom',
    'read_browser_page',
    'deferred_mcp_search'
]);
export const MUTATING_TOOL_NAMES = new Set([
    'fs_write',
    'fs_edit',
    'MultiEdit',
    'apply_patch',
    'fs_delete',
    'fs_move',
    'archive_extract',
    'game_build_html5',
    'tool_forge',
    'plugins_factory',
    'create_skill',
    'manage_local_dependencies',
    'creative_batch',
    'blender_act',
    'godot_act'
]);
export const STALL_GUARD_IDENTICAL_CALL_THRESHOLD = 3;
export const STALL_GUARD_IDENTICAL_CALL_HALT = 5;
export const STALL_GUARD_MAX_CYCLE_PERIOD = 4;
export const STALL_GUARD_CYCLE_HISTORY = 64;
export const IDENTICAL_RESULT_STUB_MIN_CHARS = 512;
export const RESEARCH_INSPECTION_NUDGE_AFTER = 25;
function stableSortObject(value, seen = new WeakSet()) {
    if (value === null || typeof value !== 'object') {
        return typeof value === 'bigint' ? value.toString() : value;
    }
    if (seen.has(value)) {
        return '[Circular]';
    }
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            return value.map((item) => stableSortObject(item, seen));
        }
        const sorted = Object.create(null);
        for (const key of Object.keys(value).sort()) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype')
                continue;
            sorted[key] = stableSortObject(value[key], seen);
        }
        return { ...sorted };
    }
    finally {
        seen.delete(value);
    }
}
function safeJsonStringify(value) {
    try {
        return JSON.stringify(stableSortObject(value)) ?? '';
    }
    catch {
        return String(value);
    }
}
export function canonicalToolArgs(args) {
    if (!args || typeof args !== 'object') {
        return safeJsonStringify(args ?? {});
    }
    return safeJsonStringify(args);
}
export function buildToolCallSignature(toolName, args) {
    const canonical = canonicalToolArgs(args);
    const argsHash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
    return { toolName, argsHash };
}
export function computeResultHash(result) {
    if (result === null || result === undefined)
        return '';
    const str = typeof result === 'string' ? result : safeJsonStringify(result);
    return createHash('sha256').update(str).digest('hex').slice(0, 24);
}
function ordinal(n) {
    const v = n % 100;
    if (v >= 11 && v <= 13)
        return `${n}th`;
    switch (n % 10) {
        case 1: return `${n}st`;
        case 2: return `${n}nd`;
        case 3: return `${n}rd`;
        default: return `${n}th`;
    }
}
export class StallGuardController {
    config;
    _identicalStreakSig = null;
    _identicalStreakResultHash = '';
    _identicalStreakCount = 0;
    _identicalStreakFirstCallId = '';
    _callHistory = [];
    _exactFailureCounts = new Map();
    _distinctInspectionCount = 0;
    _researchNudgeEmitted = false;
    _haltDecision = null;
    constructor(config) {
        const posInt = (value, fallback) => typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
        const nonNegInt = (value, fallback) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
        this.config = {
            warningsEnabled: config?.warningsEnabled ?? true,
            hardStopEnabled: config?.hardStopEnabled ?? false,
            identicalCallWarnAfter: posInt(config?.identicalCallWarnAfter, STALL_GUARD_IDENTICAL_CALL_THRESHOLD),
            identicalCallHaltAfter: posInt(config?.identicalCallHaltAfter, STALL_GUARD_IDENTICAL_CALL_HALT),
            cycleWarnAfter: posInt(config?.cycleWarnAfter, STALL_GUARD_IDENTICAL_CALL_THRESHOLD),
            cycleHaltAfter: posInt(config?.cycleHaltAfter, STALL_GUARD_IDENTICAL_CALL_HALT),
            researchNudgeAfter: posInt(config?.researchNudgeAfter, RESEARCH_INSPECTION_NUDGE_AFTER),
            stubMinChars: nonNegInt(config?.stubMinChars, IDENTICAL_RESULT_STUB_MIN_CHARS)
        };
    }
    get haltDecision() {
        return this._haltDecision;
    }
    get distinctInspectionCount() {
        return this._distinctInspectionCount;
    }
    reset() {
        this._identicalStreakSig = null;
        this._identicalStreakResultHash = '';
        this._identicalStreakCount = 0;
        this._identicalStreakFirstCallId = '';
        this._callHistory = [];
        this._exactFailureCounts.clear();
        this._distinctInspectionCount = 0;
        this._researchNudgeEmitted = false;
        this._haltDecision = null;
    }
    isRepeatable(toolName, args = {}) {
        if (STALL_GUARD_REPEATABLE_TOOLS.has(toolName))
            return true;
        if (toolName.endsWith('_poll') || toolName.endsWith('_status') || toolName.endsWith('_get_result'))
            return true;
        if (toolName === 'sysRun' || toolName === 'sysRunBg') {
            const cmd = String(args.command ?? '').trim();
            if (/^(?:ps\s+aux|pgrep|lsof|netstat|ss\s+-)\b/i.test(cmd))
                return true;
        }
        return false;
    }
    isMutating(toolName, args = {}) {
        if (MUTATING_TOOL_NAMES.has(toolName))
            return true;
        return isMutatingToolCall(toolName, args);
    }
    isFailureTolerant(toolName) {
        return FAILURE_TOLERANT_TOOL_NAMES.has(toolName);
    }
    recordMutation() {
        this._exactFailureCounts.clear();
        this._distinctInspectionCount = 0;
        this._researchNudgeEmitted = false;
    }
    beforeCall(toolName, args = {}, context) {
        const signature = buildToolCallSignature(toolName, args);
        const sigKey = `${signature.toolName}:${signature.argsHash}`;
        if (this._haltDecision) {
            return this._haltDecision;
        }
        const failureCount = this._exactFailureCounts.get(sigKey) || 0;
        if (this.config.hardStopEnabled && failureCount >= this.config.identicalCallHaltAfter) {
            const decision = {
                action: 'halt',
                code: 'repeated_exact_failure_halt',
                message: `Halted: identical call to '${toolName}' failed ${failureCount} times with unchanged arguments. Change strategy or explain the blocker.`,
                toolName,
                count: failureCount,
                signature
            };
            this._haltDecision = decision;
            return decision;
        }
        const repeatable = this.isRepeatable(toolName, args);
        if (!repeatable && this._identicalStreakSig !== null) {
            const isStreakMatch = this._identicalStreakSig.toolName === signature.toolName
                && this._identicalStreakSig.argsHash === signature.argsHash;
            if (isStreakMatch && this.config.hardStopEnabled && this._identicalStreakCount >= this.config.identicalCallHaltAfter) {
                const decision = {
                    action: 'halt',
                    code: 'identical_call_limit_halt',
                    message: `Halted: tool '${toolName}' was invoked identically ${this._identicalStreakCount} times without progress.`,
                    toolName,
                    count: this._identicalStreakCount,
                    signature
                };
                this._haltDecision = decision;
                return decision;
            }
        }
        // Distinct inspections can be necessary for large codebases and research.
        // Count them for a progress nudge, but only stop on evidence of repetition
        // or an explicit task budget. Task intent alone is not evidence of a stall.
        return {
            action: 'allow',
            code: 'allow',
            message: '',
            toolName,
            count: 0,
            signature
        };
    }
    observeCall(toolName, args = {}, result, toolCallId = '', failed = false) {
        const signature = buildToolCallSignature(toolName, args);
        const sigKey = `${signature.toolName}:${signature.argsHash}`;
        const resultStr = typeof result === 'string' ? result : safeJsonStringify(result ?? {});
        const rHash = computeResultHash(resultStr);
        const repeatable = this.isRepeatable(toolName, args);
        const mutating = this.isMutating(toolName, args);
        if (mutating && !failed) {
            this.recordMutation();
        }
        else if (!mutating) {
            this._distinctInspectionCount++;
        }
        if (failed) {
            const count = (this._exactFailureCounts.get(sigKey) || 0) + 1;
            this._exactFailureCounts.set(sigKey, count);
            this._identicalStreakSig = null;
            this._identicalStreakResultHash = '';
            this._identicalStreakCount = 0;
            this._callHistory.push({ sig: signature, resultHash: `err:${rHash}`, repeatable: false });
            if (this._callHistory.length > STALL_GUARD_CYCLE_HISTORY) {
                this._callHistory.shift();
            }
            let notice = null;
            let decision = null;
            const cycle = this.detectIdenticalCycle();
            if (cycle) {
                const { period, laps } = cycle;
                if (this.config.warningsEnabled) {
                    notice = `[STALL GUARD: The last ${laps} rounds repeated the same failing cycle of ${period} tool calls (ending with '${toolName}'). Change arguments or strategy instead of repeating the loop.]`;
                }
                if (this.config.hardStopEnabled && laps >= this.config.identicalCallHaltAfter && !this._haltDecision) {
                    decision = {
                        action: 'halt',
                        code: 'identical_call_cycle_halt',
                        message: `Stopped ${toolName}: the same failing cycle of ${period} tool calls repeated ${laps} times in a row. Change strategy or report the blocker.`,
                        toolName,
                        count: laps,
                        signature
                    };
                    this._haltDecision = decision;
                }
            }
            else if (this.config.warningsEnabled && count >= this.config.identicalCallWarnAfter) {
                notice = `[STALL GUARD: Tool '${toolName}' with identical arguments failed ${count} times. Stop retrying unchanged; change arguments or adopt an alternative approach.]`;
            }
            return { notice, stub: null, ...(decision ? { decision } : {}) };
        }
        const matchesStreak = this._identicalStreakSig !== null
            && this._identicalStreakSig.toolName === signature.toolName
            && this._identicalStreakSig.argsHash === signature.argsHash
            && this._identicalStreakResultHash === rHash;
        if (matchesStreak) {
            this._identicalStreakCount++;
        }
        else {
            this._identicalStreakSig = signature;
            this._identicalStreakResultHash = rHash;
            this._identicalStreakCount = 1;
            this._identicalStreakFirstCallId = toolCallId || '';
        }
        const count = this._identicalStreakCount;
        let stub = null;
        let notice = null;
        let decision = null;
        if (count >= 2 && !failed && resultStr.length >= this.config.stubMinChars) {
            const argsPreview = canonicalToolArgs(args).slice(0, 100);
            const priorId = this._identicalStreakFirstCallId ? `prior call ${this._identicalStreakFirstCallId}` : 'previous call';
            stub = JSON.stringify({
                success: true,
                unchanged: true,
                stub: `[Duplicate result identical to ${priorId}: ${toolName}(${argsPreview})]`
            });
        }
        if (!repeatable && count >= this.config.identicalCallWarnAfter) {
            if (this.config.warningsEnabled) {
                notice = `[STALL GUARD: This is the ${ordinal(count)} consecutive identical call to '${toolName}' with identical arguments returning the unchanged result. Do not repeat it — change arguments, use a different tool, or proceed with what you have.]`;
            }
            if (this.config.hardStopEnabled && count >= this.config.identicalCallHaltAfter && !this._haltDecision) {
                decision = {
                    action: 'halt',
                    code: 'identical_call_streak_halt',
                    message: `Stopped ${toolName}: the same call with identical arguments returned the same result ${count} times in a row. Stop repeating it unchanged; use the result already provided or change strategy.`,
                    toolName,
                    count,
                    signature
                };
                this._haltDecision = decision;
            }
        }
        this._callHistory.push({ sig: signature, resultHash: rHash, repeatable });
        if (this._callHistory.length > STALL_GUARD_CYCLE_HISTORY) {
            this._callHistory.shift();
        }
        if (!notice && !decision) {
            const cycle = this.detectIdenticalCycle();
            if (cycle) {
                const { period, laps } = cycle;
                if (this.config.warningsEnabled) {
                    notice = `[STALL GUARD: The last ${laps} rounds repeated the same cycle of ${period} tool calls (ending with '${toolName}') with identical arguments and identical results. Do not repeat the batch — change arguments, synthesize findings, or proceed.]`;
                }
                if (this.config.hardStopEnabled && laps >= this.config.cycleHaltAfter && !this._haltDecision) {
                    decision = {
                        action: 'halt',
                        code: 'identical_cycle_halt',
                        message: `Stopped ${toolName}: repeating cycle of ${period} tool calls with identical arguments and results has run ${laps} times. Repeating the batch unchanged is not progress; use the results already provided or change strategy.`,
                        toolName,
                        count: laps,
                        period,
                        signature
                    };
                    this._haltDecision = decision;
                }
            }
        }
        if (this.config.warningsEnabled && !notice && !this._researchNudgeEmitted && this._distinctInspectionCount >= this.config.researchNudgeAfter) {
            this._researchNudgeEmitted = true;
            notice = `[RESEARCH PROGRESS NOTICE: You have performed ${this._distinctInspectionCount} consecutive inspection steps across the workspace. If sufficient context has been gathered, consider proceeding to implementation or updating the plan.]`;
        }
        return { notice, stub, decision };
    }
    detectIdenticalCycle() {
        const history = this._callHistory;
        for (let period = 2; period <= STALL_GUARD_MAX_CYCLE_PERIOD; period++) {
            if (history.length < period * this.config.cycleWarnAfter) {
                continue;
            }
            let laps = 1;
            while (true) {
                const base = history.length - period * (laps + 1);
                if (base < 0)
                    break;
                let lapEqual = true;
                for (let i = 0; i < period; i++) {
                    const past = history[base + i];
                    const curr = history[history.length - period + i];
                    if (!past || !curr || past.sig.toolName !== curr.sig.toolName || past.sig.argsHash !== curr.sig.argsHash || past.resultHash !== curr.resultHash) {
                        lapEqual = false;
                        break;
                    }
                }
                if (!lapEqual)
                    break;
                laps++;
            }
            if (laps >= this.config.cycleWarnAfter) {
                const tail = history.slice(history.length - period);
                if (tail.every(item => item.repeatable)) {
                    continue;
                }
                return { period, laps };
            }
        }
        return null;
    }
}

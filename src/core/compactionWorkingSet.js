/**
 * Causyne Agent — Prompt-Cache-Aware Compaction & Working-Set Outline Preservation
 *
 * Two coordinated optimizations for long multi-step coding sessions:
 *
 * 1. Provider Prompt-Cache Warmth Guard: avoids mutating historical messages
 *    in-place while a provider's prefix cache is still warm and context usage
 *    remains comfortably below the compaction ceiling (preventing needless
 *    10x–40x cold prefill bills).
 * 2. Working-Set Declaration Outline Preservation: when compaction collapses
 *    earlier `fs_read` tool outputs, preserves compact top-level declaration
 *    outlines with exact line numbers (`L42 export async function ...`) and
 *    staleness markers for files edited or touched after delegation, stopping
 *    post-compaction blind full-file re-reads.
 */
import { extractPatchTargetPaths } from '../tools/applyPatch.js';
const EDIT_TOOLS = new Set([
    'fs_write',
    'fs_edit',
    'MultiEdit',
    'apply_patch',
    'write_file',
    'writeFile',
    'edit_file',
    'replace_file_content',
    'multi_replace_file_content'
]);
const READ_TOOLS = new Set([
    'fs_read',
    'read_file',
    'readFile',
    'view_file'
]);
const DELEGATING_TOOLS = new Set([
    'agent_subagent_orchestrate',
    'peer_agent'
]);
const OUTLINE_MAX_ENTRIES = 20;
const OUTLINE_LINE_CHARS = 80;
const WORKING_SET_MAX_FILES = 16;
const WORKING_SET_MAX_CHARS = 12_000;
/**
 * Returns the conservative prompt-cache TTL (in milliseconds) for the active
 * provider and model family. Returns 0 for local models without billed prefix
 * caches.
 */
export function getProviderCacheTtlMs(providerName, modelId) {
    const provider = String(providerName || '').trim().toLowerCase();
    const model = String(modelId || '').trim().toLowerCase();
    if (provider === 'ollama' || provider === 'local')
        return 0;
    if (provider === 'deepseek' || model.includes('deepseek'))
        return 15 * 60_000;
    if (provider === 'anthropic' || model.includes('claude'))
        return 5 * 60_000;
    if (provider === 'openai' || model.startsWith('gpt-') || /^o[134](?:$|[-.])/.test(model))
        return 10 * 60_000;
    if (provider === 'gemini' || model.includes('gemini'))
        return 5 * 60_000;
    if (provider === 'openrouter')
        return 5 * 60_000;
    return 5 * 60_000;
}
/**
 * Returns true when in-place mutation of historical tool results should be
 * deferred to preserve a warm provider prompt-cache prefix.
 */
export function shouldDeferInPlacePruning(options) {
    const ttlMs = getProviderCacheTtlMs(options.providerName, options.modelId);
    if (ttlMs <= 0)
        return false;
    if (typeof options.lastModelTurnAtMs !== 'number' || options.lastModelTurnAtMs <= 0)
        return false;
    const nowMs = options.nowMs ?? Date.now();
    const elapsed = nowMs - options.lastModelTurnAtMs;
    if (elapsed < 0 || elapsed >= ttlMs)
        return false;
    // Once context approaches 85% of compaction ceiling, allow pruning immediately.
    return options.currentChars < Math.floor(options.compactionCeilingChars * 0.85);
}
const DECLARATION_PATTERNS = [
    // TypeScript / JavaScript
    /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\b|class\b|interface\b|type\s+\w|enum\b|namespace\b)/,
    /^export\s+(?:const|let|var)\b/,
    // Python
    /^(?:async\s+)?def\s+\w/,
    /^class\s+\w/,
    // Go
    /^func\s/,
    /^type\s+\w+\s+(?:struct|interface)\b/,
    // Rust
    /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\b/,
    // Java / Kotlin / Swift
    /^(?:public|private|protected|internal|open|final)?\s*(?:static\s+)?(?:class|interface|struct|enum|protocol|fun|func)\s+\w/,
    // Markdown headings
    /^#{1,3}\s+\S/
];
/**
 * Extracts a compact list of top-level declarations with exact line numbers
 * from file text (handling numbered `fs_read` output or raw source text).
 */
export function extractFileDeclarationOutline(content, startLineOffset = 1) {
    const rawLines = content.replace(/\r\n/g, '\n').split('\n');
    const entries = [];
    let overflow = 0;
    for (let i = 0; i < rawLines.length; i++) {
        const rawLine = rawLines[i] ?? '';
        // Support line-numbered output like "  42 | export function foo()" or "42: export function foo()"
        let lineNo = startLineOffset + i;
        let codeLine = rawLine;
        const numberedMatch = rawLine.match(/^\s*(\d+)(?:\s*\|\s*|:\s?|\t)(.*)$/);
        if (numberedMatch) {
            const parsedLine = Number.parseInt(numberedMatch[1] ?? '', 10);
            if (Number.isFinite(parsedLine) && parsedLine >= 1) {
                lineNo = parsedLine;
                codeLine = numberedMatch[2] ?? '';
            }
        }
        const trimmedLeft = codeLine.trimStart();
        // Top-level or lightly indented declarations only (avoid noisy nested blocks)
        const indent = codeLine.length - trimmedLeft.length;
        if (indent > 2)
            continue;
        if (!DECLARATION_PATTERNS.some((re) => re.test(trimmedLeft)))
            continue;
        if (entries.length >= OUTLINE_MAX_ENTRIES) {
            overflow++;
            continue;
        }
        const clean = trimmedLeft.trim().replace(/\s*\{$/, '');
        const clipped = clean.length > OUTLINE_LINE_CHARS ? `${clean.slice(0, OUTLINE_LINE_CHARS)}...` : clean;
        entries.push(`L${lineNo} ${clipped}`);
    }
    if (overflow > 0) {
        entries.push(`... +${overflow} more declarations`);
    }
    return {
        lines: rawLines.length,
        outline: entries.join('\n')
    };
}
function parseJsonObjectSafe(raw) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw;
    }
    if (typeof raw !== 'string')
        return null;
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    }
    catch {
        // ignore malformed args
    }
    return null;
}
function extractReadContentText(rawContent) {
    if (typeof rawContent !== 'string')
        return '';
    const trimmed = rawContent.trim();
    if (!trimmed)
        return '';
    if (trimmed.startsWith('{')) {
        const obj = parseJsonObjectSafe(trimmed);
        if (obj) {
            if (obj.success === false)
                return '';
            if (typeof obj.content === 'string')
                return obj.content;
            if (typeof obj.output === 'string')
                return obj.output;
        }
    }
    return rawContent;
}
/**
 * Builds a compact working-set outline section from messages being compacted
 * so the model retains line-accurate symbol anchors for previously read files
 * and knows which reads became stale after subsequent edits or delegations.
 */
export function buildCompactionWorkingSetBlock(droppedMessages, options = {}) {
    const maxChars = Math.max(1000, options.maxChars ?? WORKING_SET_MAX_CHARS);
    const callMetaById = new Map();
    const lastEditOrder = new Map();
    let lastDelegationOrder = -1;
    const reads = [];
    for (let order = 0; order < droppedMessages.length; order++) {
        const msg = droppedMessages[order];
        if (!msg)
            continue;
        if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
            for (const call of msg.tool_calls) {
                const fnName = call?.function?.name || '';
                const args = parseJsonObjectSafe(call?.function?.arguments);
                const target = typeof args?.path === 'string'
                    ? args.path
                    : (typeof args?.file_path === 'string' ? args.file_path : undefined);
                const rawStart = typeof args?.startLine === 'number'
                    ? args.startLine
                    : (typeof args?.offset === 'number' ? args.offset : 1);
                const startLine = Number.isFinite(rawStart) && rawStart >= 1 ? Math.floor(rawStart) : 1;
                if (call?.id) {
                    callMetaById.set(call.id, { toolName: fnName, path: target, startLine });
                }
                if (DELEGATING_TOOLS.has(fnName)) {
                    lastDelegationOrder = order;
                }
                if (EDIT_TOOLS.has(fnName)) {
                    if (target) {
                        lastEditOrder.set(target, order);
                    }
                    else if (fnName === 'apply_patch' && typeof args?.patch === 'string') {
                        for (const patchedPath of extractPatchTargetPaths(args.patch).paths) {
                            lastEditOrder.set(patchedPath, order);
                        }
                    }
                }
            }
            continue;
        }
        if (msg.role === 'tool') {
            const meta = msg.tool_call_id ? callMetaById.get(msg.tool_call_id) : undefined;
            const toolName = meta?.toolName || msg.name || '';
            if (!READ_TOOLS.has(toolName) || !meta?.path)
                continue;
            if (typeof msg.content === 'string' && msg.content.startsWith('[decayed]'))
                continue;
            const text = extractReadContentText(msg.content);
            if (!text || text.length < 40 || text.startsWith('[decayed]'))
                continue;
            reads.push({
                path: meta.path,
                content: text,
                startLine: meta.startLine,
                order
            });
        }
    }
    if (reads.length === 0)
        return '';
    // Keep only the newest read per file path, ordered most-recently-read first.
    const latestByPath = new Map();
    for (const read of reads) {
        latestByPath.set(read.path, read);
    }
    const ordered = [...latestByPath.values()]
        .sort((a, b) => b.order - a.order)
        .slice(0, WORKING_SET_MAX_FILES);
    const linesOut = ['### Working-Set File Outlines (Line Anchors From Compacted Reads)'];
    let totalChars = linesOut[0].length;
    for (const item of ordered) {
        const editedAfter = (lastEditOrder.get(item.path) ?? -1) > item.order;
        const delegatedAfter = lastDelegationOrder > item.order;
        const { lines, outline } = extractFileDeclarationOutline(item.content, item.startLine);
        const statusNote = editedAfter
            ? 'edited after read; re-read changed lines before editing'
            : delegatedAfter
                ? 'delegated subagent ran after read; re-verify before editing'
                : 'unchanged during compacted span; use ranged fs_read with line numbers if needed';
        const entryLines = [
            `- \`${item.path}\` (${lines} lines inspected; ${statusNote})`
        ];
        if (outline) {
            for (const ol of outline.split('\n')) {
                entryLines.push(`  ${ol}`);
            }
        }
        const block = entryLines.join('\n');
        if (totalChars + block.length + 1 > maxChars)
            break;
        linesOut.push(block);
        totalChars += block.length + 1;
    }
    return linesOut.length > 1 ? linesOut.join('\n') : '';
}
/**
 * Concise reading-efficiency guidance for constrained context windows.
 */
export function buildLeanContextGuidance(maxContextTokens) {
    const thresholdK = Math.max(16, Math.round((maxContextTokens * 0.78) / 1000));
    return [
        `Context efficiency note (~${thresholdK}k token compaction budget):`,
        '- Search first (`fs_search` / `code_search_ast`) to locate exact definitions and callers, then read targeted line ranges (100-250 lines) instead of full large files.',
        '- Avoid re-reading lines already visible in this session unless the file changed.',
        '- Prefer surgical `fs_edit` or `apply_patch` over full-file `fs_write`, and keep shell command output bounded while preserving exit codes.'
    ].join('\n');
}

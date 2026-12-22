/**
 * Causyne Agent — Truncated-Write & Partial-Rewrite Guard
 *
 * Prevents silent file corruption when a model hits its output token ceiling
 * or loses its stream connection mid-tool-call:
 *
 * 1. Refuses incomplete JSON prefixes on file-mutating tools (`fs_write`,
 *    `fs_edit`, `MultiEdit`, `apply_patch`) instead of auto-closing unclosed
 *    strings/braces and writing truncated code to disk.
 * 2. Refuses `fs_write` full-file overwrites that replace a substantial
 *    balanced file (>= 30 lines) with a much shorter (< 60%) fragment that
 *    leaves brackets open.
 */
export const FILE_MUTATING_TOOLS = new Set([
    'fs_write',
    'fs_edit',
    'MultiEdit',
    'apply_patch'
]);
export const TRUNCATED_REWRITE_MIN_EXISTING_LINES = 30;
export const TRUNCATED_REWRITE_MAX_SIZE_RATIO = 0.6;
export function isFileMutatingTool(toolName) {
    return FILE_MUTATING_TOOLS.has(toolName);
}
/**
 * Linear O(n) check returning true when `text` is a valid JSON prefix that
 * stops before closing a string, object, or array (characteristic of output
 * token cutoffs or dropped streams). Mismatched closing brackets return false
 * so ordinary malformed-JSON errors keep their standard diagnostics.
 */
export function isTruncatedJsonPrefix(text) {
    const s = text.trim();
    if (!s)
        return false;
    const first = s[0];
    if (first !== '{' && first !== '[' && first !== '"')
        return false;
    const stack = [];
    let inString = false;
    let escaped = false;
    for (let i = 0; i < s.length; i++) {
        const ch = s[i] ?? '';
        if (inString) {
            if (escaped)
                escaped = false;
            else if (ch === '\\')
                escaped = true;
            else if (ch === '"')
                inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
        }
        else if (ch === '{' || ch === '[') {
            stack.push(ch);
        }
        else if (ch === '}' || ch === ']') {
            const open = stack.pop();
            if (open === undefined)
                return false;
            if ((open === '{') !== (ch === '}'))
                return false;
        }
    }
    return inString || stack.length > 0;
}
/**
 * Linear O(n) extractor for a target file path inside partially-streamed JSON
 * arguments. Avoids backtracking regexes on arbitrary untrusted payloads.
 */
export function extractPathFromPartialJson(text) {
    const keys = ['"path"', '"file_path"', '"filepath"'];
    for (const key of keys) {
        let idx = text.indexOf(key);
        while (idx !== -1) {
            let cursor = idx + key.length;
            while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t' || text[cursor] === '\r' || text[cursor] === '\n')) {
                cursor++;
            }
            if (text[cursor] === ':') {
                cursor++;
                while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t' || text[cursor] === '\r' || text[cursor] === '\n')) {
                    cursor++;
                }
                if (text[cursor] === '"') {
                    const start = cursor;
                    cursor++;
                    let escaped = false;
                    while (cursor < text.length) {
                        const ch = text[cursor] ?? '';
                        if (escaped) {
                            escaped = false;
                        }
                        else if (ch === '\\') {
                            escaped = true;
                        }
                        else if (ch === '"') {
                            const slice = text.slice(start, cursor + 1);
                            try {
                                const parsed = JSON.parse(slice);
                                if (typeof parsed === 'string' && parsed.trim())
                                    return parsed.trim();
                            }
                            catch {
                                // Continue scanning
                            }
                            break;
                        }
                        cursor++;
                    }
                }
            }
            idx = text.indexOf(key, idx + key.length);
        }
    }
    return undefined;
}
export function formatTruncatedToolCallError(toolName, targetPath) {
    const cause = 'the model response likely hit its output token limit or the stream dropped mid-call';
    if (!isFileMutatingTool(toolName)) {
        return `Your ${toolName} call was cut off before its arguments finished (${cause}), so it was not executed. Re-issue it with complete arguments.`;
    }
    const target = targetPath ? `\`${targetPath}\`` : 'the target file';
    return [
        `Your ${toolName} call was cut off before its arguments completed (${cause}).`,
        `It was NOT applied: nothing was written, and ${target} is unchanged on disk.`,
        'Do not resend the same oversized payload. Make smaller targeted edits with `fs_edit` or `apply_patch` instead of rewriting the whole file in one call.'
    ].join(' ');
}
/**
 * Net count of unclosed `(`, `[`, and `{` delimiters. Compared strictly against
 * the file being replaced so files whose own string/comment literals skew the
 * count never trip the guard.
 */
export function netOpenBrackets(text) {
    let open = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '(' || ch === '[' || ch === '{')
            open++;
        else if (ch === ')' || ch === ']' || ch === '}')
            open--;
    }
    return open;
}
function countLines(text) {
    if (!text)
        return 0;
    let lines = 1;
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10)
            lines++;
    }
    return lines;
}
/**
 * Detects an `fs_write` overwrite that looks like a cut-off copy of an
 * existing file: all three conditions must hold simultaneously so legitimate
 * shorter refactors are never rejected.
 */
export function detectTruncatedRewrite(oldContent, newContent) {
    const oldLines = countLines(oldContent);
    if (oldLines < TRUNCATED_REWRITE_MIN_EXISTING_LINES)
        return null;
    if (newContent.length >= oldContent.length * TRUNCATED_REWRITE_MAX_SIZE_RATIO) {
        return null;
    }
    if (netOpenBrackets(oldContent) !== 0)
        return null;
    const openBrackets = netOpenBrackets(newContent);
    if (openBrackets <= 0)
        return null;
    const trimmed = newContent.trimEnd();
    const lastNl = trimmed.lastIndexOf('\n');
    const rawLastLine = (lastNl === -1 ? trimmed : trimmed.slice(lastNl + 1)).trim();
    const lastLine = rawLastLine.length > 120 ? `...${rawLastLine.slice(-120)}` : rawLastLine;
    return {
        oldLines,
        newLines: countLines(newContent),
        openBrackets,
        lastLine
    };
}
export function formatTruncatedRewriteError(targetPath, diag) {
    const plural = diag.openBrackets === 1 ? '' : 's';
    return [
        `Refused to overwrite \`${targetPath}\`: the replacement (${diag.newLines} lines) is much shorter than the current file (${diag.oldLines} lines) and ends with ${diag.openBrackets} unclosed bracket${plural} (last line: \`${diag.lastLine}\`), indicating a cut-off file rewrite.`,
        'Nothing was written; the file on disk is unchanged. Read the existing file and apply targeted edits with `fs_edit` or `apply_patch` instead.'
    ].join(' ');
}

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFileSync } from '../infra/atomicWriter.js';
import { normalizePathForCompare, stripWindowsExtendedPrefix } from '../agent/workspaceBoundary.js';
import { collectActivePostEditDiagnostics, formatDiagnosticsCompact } from '../lsp/lspClient.js';
import { checkFileStaleness, recordFileObserved } from './fileTracker.js';
function expandHome(value) {
    const trimmed = value.trim();
    if (trimmed === '~')
        return os.homedir();
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
        return path.join(os.homedir(), trimmed.slice(2));
    }
    return trimmed;
}
function insideRoot(root, target) {
    const rel = path.relative(normalizePathForCompare(root), normalizePathForCompare(target));
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
async function assertWithinEditScope(target, context) {
    if (!context || context.grantAllAccess === true)
        return;
    const configured = Array.isArray(context.workspacePaths)
        ? context.workspacePaths.filter((p) => typeof p === 'string' && p.trim().length > 0).map(p => p.trim())
        : [];
    const roots = configured.length > 0
        ? configured
        : [context.parentLoop?.workspaceRoot, context.workspaceRoot]
            .filter((p) => typeof p === 'string' && p.trim().length > 0)
            .map(p => p.trim());
    if (roots.length === 0)
        return;
    const realTarget = stripWindowsExtendedPrefix(await fs.realpath(target));
    for (const root of roots) {
        try {
            const realRoot = stripWindowsExtendedPrefix(await fs.realpath(path.resolve(expandHome(root))));
            if (insideRoot(realRoot, realTarget))
                return;
        }
        catch {
            continue;
        }
    }
    throw new Error(`Target resolves outside the selected workspace: ${target}`);
}
function findExactOffsets(haystack, needle) {
    const offsets = [];
    if (!needle)
        return offsets;
    let pos = 0;
    while (pos <= haystack.length - needle.length) {
        const idx = haystack.indexOf(needle, pos);
        if (idx === -1)
            break;
        offsets.push(idx);
        pos = idx + needle.length;
    }
    return offsets;
}
function lineNumberAtOffset(text, offset) {
    let line = 1;
    for (let i = 0; i < offset && i < text.length; i++) {
        if (text.charCodeAt(i) === 10)
            line++;
    }
    return line;
}
function closestLineHint(text, needle) {
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    const needleLines = needle.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
    if (needleLines.length === 0 || lines.length === 0)
        return '';
    const probeTokens = new Set();
    for (const nl of needleLines.slice(0, 6)) {
        for (const tok of nl.toLowerCase().split(/[^a-z0-9_]+/)) {
            if (tok.length >= 2)
                probeTokens.add(tok);
        }
    }
    const windowSize = Math.min(Math.max(1, needleLines.length), 8);
    const firstLineLower = needleLines[0].toLowerCase();
    let bestLine = -1;
    let bestScore = 0;
    for (let i = 0; i < lines.length; i++) {
        const candidate = lines[i].trim();
        if (!candidate)
            continue;
        let score = 0;
        const candLower = candidate.toLowerCase();
        if (candLower.includes(firstLineLower) || firstLineLower.includes(candLower)) {
            score += 5;
        }
        if (probeTokens.size > 0) {
            const seenWindow = new Set();
            const end = Math.min(lines.length, i + windowSize);
            for (let j = i; j < end; j++) {
                for (const tok of lines[j].toLowerCase().split(/[^a-z0-9_]+/)) {
                    if (probeTokens.has(tok) && !seenWindow.has(tok)) {
                        seenWindow.add(tok);
                        score += j === i ? 2 : 1;
                    }
                }
            }
        }
        if (score > bestScore) {
            bestScore = score;
            bestLine = i;
        }
    }
    if (bestLine === -1 || bestScore === 0)
        return '';
    const start = Math.max(0, bestLine - 2);
    const end = Math.min(lines.length - 1, bestLine + Math.min(4, windowSize + 1));
    const snippet = lines
        .slice(start, end + 1)
        .map((line, idx) => `  ${start + idx + 1}| ${line.slice(0, 140)}`)
        .join('\n');
    return ` Closest line ${bestLine + 1}:\n${snippet}`;
}
export function reindentReplacement(matchedLines, searchLines, replaceLines) {
    const firstNonEmptyIdx = searchLines.findIndex((l) => l.trim().length > 0);
    if (firstNonEmptyIdx === -1 || firstNonEmptyIdx >= matchedLines.length)
        return [...replaceLines];
    const fileIndent = (matchedLines[firstNonEmptyIdx].match(/^[ \t]*/) ?? [''])[0];
    const searchIndent = (searchLines[firstNonEmptyIdx].match(/^[ \t]*/) ?? [''])[0];
    if (fileIndent === searchIndent)
        return [...replaceLines];
    return replaceLines.map((line) => {
        if (!line.trim())
            return '';
        if (searchIndent.length === 0) {
            // Preserve relative inner indentation when the model omitted the outer block indent.
            return `${fileIndent}${line}`;
        }
        if (line.startsWith(searchIndent)) {
            return `${fileIndent}${line.slice(searchIndent.length)}`;
        }
        const lineIndent = (line.match(/^[ \t]*/) ?? [''])[0];
        if (lineIndent.length >= searchIndent.length) {
            return `${fileIndent}${line.slice(searchIndent.length)}`;
        }
        return `${fileIndent}${line.trimStart()}`;
    });
}
export function applyDeterministicEdit(content, search, replace, replaceAll, editIndex) {
    const fileEol = content.includes('\r\n') ? '\r\n' : '\n';
    // Tier 1: Exact literal match
    const exactOffsets = findExactOffsets(content, search);
    if (exactOffsets.length === 1) {
        const idx = exactOffsets[0];
        return {
            ok: true,
            nextContent: content.slice(0, idx) + replace + content.slice(idx + search.length),
            count: 1
        };
    }
    if (exactOffsets.length > 1) {
        if (replaceAll) {
            return {
                ok: true,
                nextContent: content.split(search).join(replace),
                count: exactOffsets.length
            };
        }
        const lines = exactOffsets.slice(0, 6).map((off) => lineNumberAtOffset(content, off));
        return {
            ok: false,
            error: `ATOMIC ROLLBACK: Edit index ${editIndex} is ambiguous — matched ${exactOffsets.length} locations (lines ${lines.join(', ')}). Include more surrounding context or pass replace_all: true.`
        };
    }
    // Tier 2: Line-ending normalized match (preserves file CRLF vs LF)
    const normContent = content.replace(/\r\n/g, '\n');
    const normSearch = search.replace(/\r\n/g, '\n');
    const normReplace = replace.replace(/\r\n/g, '\n');
    const eolOffsets = findExactOffsets(normContent, normSearch);
    if (eolOffsets.length === 1) {
        const idx = eolOffsets[0];
        const updated = normContent.slice(0, idx) + normReplace + normContent.slice(idx + normSearch.length);
        return {
            ok: true,
            nextContent: fileEol === '\r\n' ? updated.replace(/\n/g, '\r\n') : updated,
            count: 1
        };
    }
    if (eolOffsets.length > 1) {
        if (replaceAll) {
            const updated = normContent.split(normSearch).join(normReplace);
            return {
                ok: true,
                nextContent: fileEol === '\r\n' ? updated.replace(/\n/g, '\r\n') : updated,
                count: eolOffsets.length
            };
        }
        const lines = eolOffsets.slice(0, 6).map((off) => lineNumberAtOffset(normContent, off));
        return {
            ok: false,
            error: `ATOMIC ROLLBACK: Edit index ${editIndex} is ambiguous — matched ${eolOffsets.length} locations (lines ${lines.join(', ')}). Include more surrounding context or pass replace_all: true.`
        };
    }
    // Tier 3: Deterministic trimmed-line whitespace/indent-preserving match (never silently alters code tokens)
    const fileLines = normContent.split('\n');
    const searchLines = normSearch.split('\n');
    const replaceLines = normReplace.split('\n');
    const hasContentLine = searchLines.some((l) => l.trim().length > 0);
    if (hasContentLine && searchLines.length <= fileLines.length) {
        const lineMatches = [];
        for (let j = 0; j <= fileLines.length - searchLines.length; j++) {
            let allTrimEqual = true;
            for (let k = 0; k < searchLines.length; k++) {
                if (fileLines[j + k].trim() !== searchLines[k].trim()) {
                    allTrimEqual = false;
                    break;
                }
            }
            if (allTrimEqual)
                lineMatches.push(j);
        }
        if (lineMatches.length === 1) {
            const pos = lineMatches[0];
            const reindented = reindentReplacement(fileLines.slice(pos, pos + searchLines.length), searchLines, replaceLines);
            fileLines.splice(pos, searchLines.length, ...reindented);
            const updated = fileLines.join(fileEol);
            return { ok: true, nextContent: updated, count: 1 };
        }
        if (lineMatches.length > 1) {
            if (replaceAll) {
                // Apply from bottom to top so earlier line indices remain valid
                for (let m = lineMatches.length - 1; m >= 0; m--) {
                    const pos = lineMatches[m];
                    const reindented = reindentReplacement(fileLines.slice(pos, pos + searchLines.length), searchLines, replaceLines);
                    fileLines.splice(pos, searchLines.length, ...reindented);
                }
                return { ok: true, nextContent: fileLines.join(fileEol), count: lineMatches.length };
            }
            const lineNums = lineMatches.slice(0, 6).map((idx) => idx + 1);
            return {
                ok: false,
                error: `ATOMIC ROLLBACK: Edit index ${editIndex} is ambiguous across whitespace-trimmed lines (${lineMatches.length} matches at lines ${lineNums.join(', ')}). Include more context or pass replace_all: true.`
            };
        }
    }
    const hint = closestLineHint(normContent, normSearch);
    return {
        ok: false,
        error: `ATOMIC ROLLBACK: Edit index ${editIndex} failed — exact/whitespace-normalized match not found.${hint} Previous edits in this batch were rolled back.`
    };
}
export const fsEdit = {
    schema: {
        name: 'fs.edit',
        description: 'Atomic file edits (unique or replace_all).',
        parameters: {
            type: 'object',
            properties: {
                path: { type: 'string' },
                replace_all: { type: 'boolean' },
                edits: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            searchContent: { type: 'string' },
                            replaceContent: { type: 'string' }
                        },
                        required: ['searchContent', 'replaceContent']
                    }
                }
            },
            required: ['path', 'edits']
        }
    },
    async execute(args, context) {
        try {
            if (!args || typeof args !== 'object') {
                return { success: false, error: 'fs_edit requires an object with path and edits array.' };
            }
            if (typeof args.path !== 'string' || !args.path.trim()) {
                return { success: false, error: 'fs_edit requires a non-empty string path.' };
            }
            if (!Array.isArray(args.edits) || args.edits.length === 0) {
                return { success: false, error: 'fs_edit requires a non-empty edits array.' };
            }
            const expandedPath = expandHome(args.path);
            const baseRoot = context?.parentLoop?.workspaceRoot?.trim()
                || context?.workspaceRoot?.trim()
                || context?.workspacePaths?.find((p) => typeof p === 'string' && p.trim().length > 0)?.trim();
            const target = path.isAbsolute(expandedPath)
                ? path.resolve(expandedPath)
                : path.resolve(baseRoot ? path.resolve(expandHome(baseRoot)) : process.cwd(), expandedPath);
            const stat = await fs.lstat(target);
            if (stat.isSymbolicLink()) {
                return { success: false, error: `Refusing to edit symbolic link ${target}; edit a regular file in the selected workspace.` };
            }
            if (!stat.isFile()) {
                return { success: false, error: `Target is not a regular file: ${target}` };
            }
            await assertWithinEditScope(target, context);
            const staleness = checkFileStaleness(target, stat);
            if (staleness.stale && context?.strictFreshness === true) {
                return { success: false, error: staleness.warning || `File modified externally: ${args.path}` };
            }
            const originalMode = stat.mode & 0o777;
            const originalContent = await fs.readFile(target, 'utf8');
            let workingContent = originalContent;
            let replacements = 0;
            for (let i = 0; i < args.edits.length; i++) {
                const edit = args.edits[i];
                if (!edit || typeof edit.searchContent !== 'string' || edit.searchContent.length === 0 || typeof edit.replaceContent !== 'string') {
                    return {
                        success: false,
                        error: `ATOMIC ROLLBACK: Edit index ${i} is missing valid non-empty searchContent or replaceContent strings. Rollback complete.`
                    };
                }
                const replaceAll = edit.replace_all === true || edit.replaceAll === true || args.replace_all === true || args.replaceAll === true;
                const applied = applyDeterministicEdit(workingContent, edit.searchContent, edit.replaceContent, replaceAll, i);
                if (!applied.ok) {
                    return { success: false, error: applied.error };
                }
                workingContent = applied.nextContent;
                replacements += applied.count;
            }
            // Commit the transaction atomically, preserving original file permissions
            atomicWriteFileSync(target, workingContent, { encoding: 'utf8', mode: originalMode });
            recordFileObserved(target);
            const wsRoot = baseRoot ? path.resolve(expandHome(baseRoot)) : path.dirname(target);
            const diags = await collectActivePostEditDiagnostics(target, wsRoot, workingContent);
            const diagNote = diags.length > 0 ? `\n\n[LSP Diagnostics]\n${formatDiagnosticsCompact(diags, wsRoot)}` : '';
            const staleNote = staleness.stale && staleness.warning ? `\n[Notice: ${staleness.warning}]` : '';
            return { success: true, output: `Transaction Success: ${replacements} replacement(s) safely applied to ${args.path}${staleNote}${diagNote}` };
        }
        catch (e) {
            return { success: false, error: e instanceof Error ? e.message : String(e) };
        }
    }
};

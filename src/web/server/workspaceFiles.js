import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isPhysicalPathAllowed, normalizePathForCompare, physicalPath, toWorkspaceRelativePath } from '../../agent/workspaceBoundary.js';
import { isIgnoredByCausyneIgnore } from '../../ignoreRules.js';
import { parseUnifiedDiff } from '../../diffReview.js';
import { inferMediaMimeType } from './mediaTypes.js';
export const MAX_FILE_READ_BYTES = 2 * 1024 * 1024;
export const MAX_RAW_FILE_BYTES = 24 * 1024 * 1024;
export const MAX_FILE_WRITE_BYTES = 2 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 32 * 1024;
export const MAX_ATTACHMENTS = 6;
const MAX_LIST_ENTRIES = 1000;
const MAX_SEARCH_RESULTS = 512;
const MAX_SEARCH_SCANNED = 40_000;
const MAX_SEARCH_DEPTH = 16;
const VCS_SKIPPED_DIRS = new Set(['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']);
const SKIPPED_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.venv']);
const NATURAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export const DEFAULT_SEARCH_EXCLUDES = [
    '.git', '.hg', '.next', '.pnpm-store', '.svn', '.turbo', '.yarn',
    'build', 'coverage', 'dist', 'node_modules', '.venv',
    '.DS_Store', '.Spotlight-V100', '.Trashes', '.fseventsd',
    'Thumbs.db', 'desktop.ini', '$RECYCLE.BIN'
];
const MIME_BY_EXT = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.tsv': 'text/tab-separated-values; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.ts': 'text/plain; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8'
};
export function inferSafeMimeType(filePath) {
    const mediaMime = inferMediaMimeType(filePath);
    if (mediaMime)
        return mediaMime;
    const ext = path.extname(filePath).toLowerCase();
    return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}
export function fileVersionTag(stat) {
    return `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
}
export function looksLikeBinaryBuffer(buf) {
    const probeLen = Math.min(buf.length, 8192);
    let controlCount = 0;
    for (let i = 0; i < probeLen; i += 1) {
        const b = buf[i];
        if (b === 0)
            return true;
        if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) {
            controlCount += 1;
        }
    }
    return probeLen > 0 && controlCount / probeLen > 0.3;
}
export function normalizeExcludeRule(raw) {
    const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('/') || cleaned.startsWith('~'))
        return null;
    if (/^[a-zA-Z]:/.test(cleaned))
        return null;
    const segs = cleaned.split('/');
    if (segs.some((s) => !s || s === '.' || s === '..'))
        return null;
    return cleaned;
}
function loadRootGitignoreNames(workspaceRoot) {
    const out = new Set();
    const giPath = path.join(workspaceRoot, '.gitignore');
    try {
        const st = fs.lstatSync(giPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > 128 * 1024)
            return out;
        const raw = fs.readFileSync(giPath, 'utf8');
        for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!'))
                continue;
            if (/[*?[\]{}]/.test(trimmed))
                continue;
            const norm = trimmed.replace(/^\/+/, '').replace(/\/+$/, '');
            if (norm)
                out.add(norm);
        }
    }
    catch {
        // Ignore missing or unreadable .gitignore
    }
    return out;
}
function isPathExcluded(relPath, name, excludedSet) {
    if (excludedSet.has(name) || excludedSet.has(relPath))
        return true;
    for (const rule of excludedSet) {
        if (rule.includes('/') && (relPath === rule || relPath.startsWith(`${rule}/`))) {
            return true;
        }
    }
    return false;
}
export function formatByteSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0)
        return '0 B';
    if (bytes < 1024)
        return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024)
        return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
export function resolveWorkspaceRelativePath(workspaceRoot, rawRel) {
    if (typeof rawRel !== 'string' || rawRel.includes('\0'))
        return null;
    const cleaned = rawRel.trim();
    if (!cleaned)
        return null;
    // Normalize Windows backslashes, file:// URIs, and strictly in-workspace absolute paths
    // while refusing any path that escapes workspaceRoot or touches protected OS paths.
    const normalizedRel = toWorkspaceRelativePath(cleaned, workspaceRoot);
    if (normalizedRel) {
        const candidate = path.resolve(workspaceRoot, normalizedRel);
        return isPhysicalPathAllowed(candidate, [workspaceRoot], false) ? candidate : null;
    }
    if (path.isAbsolute(cleaned) || /^[A-Za-z]:[\\/]/.test(cleaned))
        return null;
    const posixCandidate = process.platform !== 'win32' && cleaned.includes('\\')
        ? cleaned.replace(/\\/g, '/')
        : cleaned;
    const candidate = path.resolve(workspaceRoot, posixCandidate);
    if (!isPhysicalPathAllowed(candidate, [workspaceRoot], false))
        return null;
    return candidate;
}
export function workspaceMatchesSession(sessionWorkspace, workspaceRoot) {
    if (!sessionWorkspace)
        return false;
    const resolvedSession = physicalPath(sessionWorkspace);
    const resolvedRoot = physicalPath(workspaceRoot) || workspaceRoot;
    const cmpRoot = normalizePathForCompare(resolvedRoot);
    if (resolvedSession && normalizePathForCompare(resolvedSession) === cmpRoot)
        return true;
    return normalizePathForCompare(sessionWorkspace) === normalizePathForCompare(workspaceRoot);
}
export function listWorkspaceDirectory(workspaceRoot, relDir, options = {}) {
    const targetDir = relDir ? resolveWorkspaceRelativePath(workspaceRoot, relDir) : workspaceRoot;
    if (!targetDir)
        throw new Error('Requested directory is outside the locked workspace.');
    const showHidden = options.showHidden === true;
    const entries = [];
    let truncated = false;
    let hiddenCount = 0;
    let dirents;
    try {
        dirents = fs.readdirSync(targetDir, { withFileTypes: true });
    }
    catch {
        dirents = [];
    }
    for (const d of dirents) {
        if (d.isSymbolicLink())
            continue;
        if (d.isDirectory() && VCS_SKIPPED_DIRS.has(d.name))
            continue;
        const isHidden = d.name.startsWith('.');
        if (isHidden && !showHidden) {
            hiddenCount += 1;
            continue;
        }
        const abs = path.join(targetDir, d.name);
        if (!isPhysicalPathAllowed(abs, [workspaceRoot], false))
            continue;
        if (isIgnoredByCausyneIgnore(abs, workspaceRoot, d.isDirectory()))
            continue;
        if (entries.length >= MAX_LIST_ENTRIES) {
            truncated = true;
            break;
        }
        const rel = path.relative(workspaceRoot, abs).split(path.sep).join('/');
        const isDir = d.isDirectory();
        let size = 0;
        let mtimeMs = 0;
        try {
            const st = fs.statSync(abs);
            if (!isDir)
                size = st.size;
            mtimeMs = Math.trunc(st.mtimeMs);
        }
        catch {
            size = 0;
        }
        entries.push({
            path: rel,
            name: d.name,
            type: isDir ? 'dir' : 'file',
            size,
            mtimeMs,
            hidden: isHidden
        });
    }
    entries.sort((a, b) => (a.type === b.type
        ? NATURAL_COLLATOR.compare(a.name, b.name)
        : (a.type === 'dir' ? -1 : 1)));
    const cleanDir = relDir ? path.relative(workspaceRoot, targetDir).split(path.sep).join('/') : '';
    const parentDir = cleanDir ? path.posix.dirname(cleanDir) : '';
    return {
        dir: cleanDir,
        parentDir: parentDir === '.' ? '' : parentDir,
        entries,
        truncated,
        hiddenCount
    };
}
export function listWorkspaceEntries(workspaceRoot, relDir, query = '', options = {}) {
    const q = query.trim();
    if (!q) {
        return listWorkspaceDirectory(workspaceRoot, relDir, options).entries;
    }
    const targetDir = relDir ? resolveWorkspaceRelativePath(workspaceRoot, relDir) : workspaceRoot;
    if (!targetDir)
        throw new Error('Requested directory is outside the locked workspace.');
    const needle = q.toLowerCase();
    const showHidden = options.showHidden === true;
    const entries = [];
    const scan = (dir, depth) => {
        if (entries.length >= MAX_LIST_ENTRIES)
            return;
        let dirents;
        try {
            dirents = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const d of dirents) {
            if (entries.length >= MAX_LIST_ENTRIES)
                break;
            if (d.isSymbolicLink())
                continue;
            if (d.isDirectory() && SKIPPED_DIRS.has(d.name))
                continue;
            const isHidden = d.name.startsWith('.');
            if (isHidden && !showHidden)
                continue;
            const abs = path.join(dir, d.name);
            if (!isPhysicalPathAllowed(abs, [workspaceRoot], false))
                continue;
            if (isIgnoredByCausyneIgnore(abs, workspaceRoot, d.isDirectory()))
                continue;
            const rel = path.relative(workspaceRoot, abs).split(path.sep).join('/');
            const isDir = d.isDirectory();
            let size = 0;
            if (!isDir) {
                try {
                    size = fs.statSync(abs).size;
                }
                catch {
                    size = 0;
                }
            }
            if (rel.toLowerCase().includes(needle)) {
                entries.push({ path: rel, name: d.name, type: isDir ? 'dir' : 'file', size, hidden: isHidden });
            }
            if (isDir && depth < 4) {
                scan(abs, depth + 1);
            }
        }
    };
    scan(targetDir, 0);
    entries.sort((a, b) => (a.type === b.type
        ? NATURAL_COLLATOR.compare(a.path, b.path)
        : (a.type === 'dir' ? -1 : 1)));
    return entries;
}
export function searchWorkspaceEntries(workspaceRoot, options) {
    const query = options.query.trim();
    if (!query) {
        return { query: '', matches: [], truncated: false, incomplete: false };
    }
    const needle = query.toLowerCase();
    const matchFullPath = needle.includes('/');
    const showHidden = options.showHidden === true;
    const respectGitignore = options.respectGitignore !== false;
    const excludedSet = new Set(VCS_SKIPPED_DIRS);
    const rawExcludes = options.excludePaths ?? DEFAULT_SEARCH_EXCLUDES;
    for (const raw of rawExcludes) {
        const norm = normalizeExcludeRule(raw);
        if (norm)
            excludedSet.add(norm);
    }
    if (respectGitignore) {
        for (const gi of loadRootGitignoreNames(workspaceRoot)) {
            excludedSet.add(gi);
        }
    }
    const foundMap = new Map();
    let scanned = 0;
    let incomplete = false;
    const walk = (dir, depth) => {
        if (scanned >= MAX_SEARCH_SCANNED) {
            incomplete = true;
            return;
        }
        let dirents;
        try {
            dirents = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            incomplete = true;
            return;
        }
        for (const d of dirents) {
            if (scanned >= MAX_SEARCH_SCANNED) {
                incomplete = true;
                return;
            }
            scanned += 1;
            if (d.isSymbolicLink())
                continue;
            if (d.name.startsWith('.') && !showHidden)
                continue;
            const abs = path.join(dir, d.name);
            if (!isPhysicalPathAllowed(abs, [workspaceRoot], false))
                continue;
            const isDir = d.isDirectory();
            if (isIgnoredByCausyneIgnore(abs, workspaceRoot, isDir))
                continue;
            const rel = path.relative(workspaceRoot, abs).split(path.sep).join('/');
            if (isPathExcluded(rel, d.name, excludedSet))
                continue;
            const haystack = matchFullPath ? rel.toLowerCase() : d.name.toLowerCase();
            if (haystack.includes(needle)) {
                let size = 0;
                if (!isDir) {
                    try {
                        size = fs.statSync(abs).size;
                    }
                    catch {
                        size = 0;
                    }
                }
                foundMap.set(rel, { path: rel, name: d.name, type: isDir ? 'dir' : 'file', size });
            }
            if (isDir && depth < MAX_SEARCH_DEPTH) {
                walk(abs, depth + 1);
            }
        }
    };
    walk(workspaceRoot, 0);
    const all = [...foundMap.values()];
    all.sort((a, b) => {
        const depthA = a.path.split('/').length;
        const depthB = b.path.split('/').length;
        if (depthA !== depthB)
            return depthA - depthB;
        return NATURAL_COLLATOR.compare(a.path, b.path);
    });
    const truncated = all.length > MAX_SEARCH_RESULTS;
    return {
        query,
        matches: truncated ? all.slice(0, MAX_SEARCH_RESULTS) : all,
        truncated,
        incomplete
    };
}
export function buildWorkspacePromptWithAttachments(workspaceRoot, prompt, rawAttachments) {
    if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) {
        return { effectivePrompt: prompt, attachedPaths: [] };
    }
    const attachedPaths = [];
    const sections = [];
    for (const raw of rawAttachments.slice(0, MAX_ATTACHMENTS)) {
        if (typeof raw !== 'string')
            continue;
        const abs = resolveWorkspaceRelativePath(workspaceRoot, raw);
        if (!abs)
            continue;
        if (isIgnoredByCausyneIgnore(abs, workspaceRoot, false))
            continue;
        try {
            const stat = fs.lstatSync(abs);
            if (stat.isSymbolicLink() || !stat.isFile())
                continue;
            const buf = fs.readFileSync(abs);
            if (buf.includes(0))
                continue;
            const sliced = buf.length > MAX_ATTACHMENT_BYTES ? buf.subarray(0, MAX_ATTACHMENT_BYTES) : buf;
            const rel = path.relative(workspaceRoot, abs).split(path.sep).join('/');
            const truncatedNote = buf.length > MAX_ATTACHMENT_BYTES ? '\n[truncated]' : '';
            attachedPaths.push(rel);
            sections.push(`--- Attached workspace file: ${rel} ---\n${sliced.toString('utf8')}${truncatedNote}`);
        }
        catch {
            // skip unreadable attachment
        }
    }
    if (sections.length === 0) {
        return { effectivePrompt: prompt, attachedPaths: [] };
    }
    return {
        effectivePrompt: `${sections.join('\n\n')}\n\n${prompt}`,
        attachedPaths
    };
}
export function buildSynthesizedWriteHunk(content) {
    const lines = content.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '')
        lines.pop();
    const capped = lines.slice(0, 140).map((ln) => `+${ln}`);
    if (lines.length > 140)
        capped.push(`+... (${lines.length - 140} more lines)`);
    return {
        additions: lines.length,
        hunks: capped.length > 0
            ? [{ header: `@@ -0,0 +1,${lines.length} @@`, lines: capped }]
            : []
    };
}
export function readLastGitCommitDiffForFile(workspaceRoot, relPath) {
    if (!relPath || relPath.startsWith('-') || relPath.includes('\0'))
        return null;
    try {
        const raw = execFileSync('git', ['log', '-n', '1', '--format=', '--unified=3', '--no-color', '-p', '--', relPath], {
            cwd: workspaceRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            maxBuffer: 256 * 1024,
            timeout: 3000,
            windowsHide: true
        });
        if (!raw || !raw.trim())
            return null;
        const parsed = parseUnifiedDiff(raw);
        const first = parsed[0];
        if (!first || first.hunks.length === 0)
            return null;
        return {
            additions: first.additions,
            deletions: first.deletions,
            hunks: first.hunks.slice(0, 12).map((h) => ({
                header: h.header,
                lines: h.lines.slice(0, 140)
            }))
        };
    }
    catch {
        return null;
    }
}
const MAX_PACK_ASSET_BYTES = 4 * 1024 * 1024;
const MAX_PACK_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_PACK_ASSETS = 64;
function extractAttributeValue(rawAttrs, attrName) {
    const lower = rawAttrs.toLowerCase();
    const target = attrName.toLowerCase();
    let idx = 0;
    while (idx < lower.length) {
        const pos = lower.indexOf(target, idx);
        if (pos === -1)
            return null;
        const prevCh = pos > 0 ? lower[pos - 1] : ' ';
        const validPrev = prevCh === ' ' || prevCh === '\t' || prevCh === '\n' || prevCh === '\r' || prevCh === '/';
        let after = pos + target.length;
        while (after < rawAttrs.length && (rawAttrs[after] === ' ' || rawAttrs[after] === '\t'))
            after++;
        if (validPrev && rawAttrs[after] === '=') {
            after++;
            while (after < rawAttrs.length && (rawAttrs[after] === ' ' || rawAttrs[after] === '\t'))
                after++;
            if (after >= rawAttrs.length)
                return null;
            const quote = rawAttrs[after];
            if (quote === '"' || quote === "'") {
                const end = rawAttrs.indexOf(quote, after + 1);
                return end === -1 ? null : rawAttrs.slice(after + 1, end).trim();
            }
            let end = after;
            while (end < rawAttrs.length && rawAttrs[end] !== ' ' && rawAttrs[end] !== '\t' && rawAttrs[end] !== '\n' && rawAttrs[end] !== '\r') {
                end++;
            }
            return rawAttrs.slice(after, end).trim();
        }
        idx = pos + target.length;
    }
    return null;
}
function isSafeRelativeAssetRef(ref) {
    if (!ref || ref.includes('\0'))
        return false;
    const trimmed = ref.trim();
    if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('#'))
        return false;
    // Reject any URI scheme (http:, https:, data:, javascript:, vbscript:, blob:, file:, etc.)
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
        return false;
    }
    return true;
}
function escapeInlineTagClose(content, tagName) {
    const needle = `</${tagName}`;
    let out = '';
    let i = 0;
    const lower = content.toLowerCase();
    while (i < content.length) {
        const found = lower.indexOf(needle, i);
        if (found === -1) {
            out += content.slice(i);
            break;
        }
        out += content.slice(i, found) + `<\\/${tagName}`;
        i = found + needle.length;
    }
    return out;
}
/**
 * Bounded zero-dependency static HTML preview bundler.
 * Inlines relative local `<link rel="stylesheet" href="...">` and `<script src="...">`
 * files strictly inside the workspace boundary so multi-file HTML projects preview cleanly
 * inside sandboxed iframes without spawning a local HTTP server.
 */
function findRawTagClose(lowerHtml, tagName, fromIndex) {
    const needle = `</${tagName}`;
    let idx = fromIndex;
    while (idx < lowerHtml.length) {
        const pos = lowerHtml.indexOf(needle, idx);
        if (pos === -1)
            return -1;
        let after = pos + needle.length;
        while (after < lowerHtml.length && (lowerHtml[after] === ' ' || lowerHtml[after] === '\t' || lowerHtml[after] === '\r' || lowerHtml[after] === '\n')) {
            after++;
        }
        if (after < lowerHtml.length && lowerHtml[after] === '>') {
            return after + 1;
        }
        idx = pos + needle.length;
    }
    return -1;
}
export function packLocalHtmlPreview(workspaceRoot, relHtmlPath) {
    const absHtml = resolveWorkspaceRelativePath(workspaceRoot, relHtmlPath);
    if (!absHtml)
        throw new Error('HTML preview path is outside the locked workspace.');
    if (isIgnoredByCausyneIgnore(absHtml, workspaceRoot, false)) {
        throw new Error('HTML preview path is excluded by workspace ignore rules.');
    }
    const htmlStat = fs.lstatSync(absHtml);
    if (htmlStat.isSymbolicLink() || !htmlStat.isFile()) {
        throw new Error('Only regular HTML workspace files can be previewed.');
    }
    if (htmlStat.size > MAX_PACK_ASSET_BYTES) {
        throw new Error('HTML file exceeds preview size cap.');
    }
    const rawHtml = fs.readFileSync(absHtml, 'utf8');
    if (rawHtml.includes('\0')) {
        throw new Error('Binary content cannot be previewed as HTML.');
    }
    const lowerHtml = rawHtml.toLowerCase();
    const baseDir = path.dirname(absHtml);
    let packedAssets = 0;
    let totalBytes = Buffer.byteLength(rawHtml, 'utf8');
    const outParts = [];
    let cursor = 0;
    while (cursor < rawHtml.length) {
        const lt = rawHtml.indexOf('<', cursor);
        if (lt === -1) {
            outParts.push(rawHtml.slice(cursor));
            break;
        }
        if (lt > cursor)
            outParts.push(rawHtml.slice(cursor, lt));
        if (rawHtml.startsWith('<!--', lt)) {
            const endComment = rawHtml.indexOf('-->', lt + 4);
            const next = endComment === -1 ? rawHtml.length : endComment + 3;
            outParts.push(rawHtml.slice(lt, next));
            cursor = next;
            continue;
        }
        let gt = lt + 1;
        let quote = null;
        while (gt < rawHtml.length) {
            const ch = rawHtml[gt];
            if (quote) {
                if (ch === quote)
                    quote = null;
            }
            else if (ch === '"' || ch === "'") {
                quote = ch;
            }
            else if (ch === '>') {
                break;
            }
            gt++;
        }
        if (gt >= rawHtml.length) {
            outParts.push(rawHtml.slice(lt));
            break;
        }
        const tagContent = rawHtml.slice(lt + 1, gt);
        const trimmedTag = tagContent.trim();
        const spaceIdx = trimmedTag.search(/[\s/>]/);
        const tagName = (spaceIdx === -1 ? trimmedTag : trimmedTag.slice(0, spaceIdx)).toLowerCase();
        const rawAttrs = spaceIdx === -1 ? '' : trimmedTag.slice(spaceIdx);
        if (tagName === 'base' && extractAttributeValue(rawAttrs, 'href')) {
            throw new Error('HTML preview refuses <base href> overrides.');
        }
        const readBundledAsset = (ref) => {
            if (packedAssets >= MAX_PACK_ASSETS || !isSafeRelativeAssetRef(ref))
                return null;
            const cleanRef = ref.split(/[?#]/, 1)[0] ?? '';
            if (!cleanRef)
                return null;
            const candidate = path.resolve(baseDir, cleanRef);
            if (!isPhysicalPathAllowed(candidate, [workspaceRoot], false))
                return null;
            if (isIgnoredByCausyneIgnore(candidate, workspaceRoot, false))
                return null;
            try {
                const stat = fs.lstatSync(candidate);
                if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_PACK_ASSET_BYTES)
                    return null;
                if (totalBytes + stat.size > MAX_PACK_TOTAL_BYTES)
                    return null;
                const buf = fs.readFileSync(candidate);
                if (buf.includes(0))
                    return null;
                packedAssets++;
                totalBytes += buf.length;
                return buf.toString('utf8');
            }
            catch {
                return null;
            }
        };
        if (tagName === 'link') {
            const rel = (extractAttributeValue(rawAttrs, 'rel') || '').toLowerCase();
            const href = extractAttributeValue(rawAttrs, 'href');
            if (rel.split(/\s+/).includes('stylesheet') && href) {
                const css = readBundledAsset(href);
                if (css !== null) {
                    outParts.push(`<style>${escapeInlineTagClose(css, 'style')}</style>`);
                    cursor = gt + 1;
                    continue;
                }
            }
        }
        if (tagName === 'script') {
            const src = extractAttributeValue(rawAttrs, 'src');
            const closeEnd = findRawTagClose(lowerHtml, 'script', gt + 1);
            if (src) {
                const js = readBundledAsset(src);
                if (js !== null) {
                    const scriptType = extractAttributeValue(rawAttrs, 'type');
                    const typeAttr = scriptType && scriptType.toLowerCase() === 'module' ? ' type="module"' : '';
                    outParts.push(`<script${typeAttr}>${escapeInlineTagClose(js, 'script')}</script>`);
                    cursor = closeEnd === -1 ? gt + 1 : closeEnd;
                    continue;
                }
            }
            // Copy inline <script> body verbatim so JS strings/comments never break HTML tag scanning.
            const next = closeEnd === -1 ? rawHtml.length : closeEnd;
            outParts.push(rawHtml.slice(lt, next));
            cursor = next;
            continue;
        }
        if (tagName === 'style') {
            const closeEnd = findRawTagClose(lowerHtml, 'style', gt + 1);
            const next = closeEnd === -1 ? rawHtml.length : closeEnd;
            outParts.push(rawHtml.slice(lt, next));
            cursor = next;
            continue;
        }
        outParts.push(rawHtml.slice(lt, gt + 1));
        cursor = gt + 1;
    }
    return { html: outParts.join(''), packedAssets, totalBytes };
}

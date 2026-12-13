import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isSamePhysicalPath, isWithinPhysicalPath, realpathNative } from '../agent/workspaceBoundary.js';
import { causyneHome } from '../utils/paths.js';
function sanitizeIdentifier(id) {
    const cleaned = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    return cleaned.length > 0 ? cleaned.slice(0, 64) : 'tool';
}
function sliceSafeHead(text, maxLen) {
    if (maxLen <= 0)
        return '';
    if (text.length <= maxLen)
        return text;
    let end = maxLen;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff)
        end -= 1;
    return text.slice(0, Math.max(0, end));
}
function sliceSafeTail(text, maxLen) {
    if (maxLen <= 0)
        return '';
    if (text.length <= maxLen)
        return text;
    let start = text.length - maxLen;
    const first = text.charCodeAt(start);
    if (first >= 0xdc00 && first <= 0xdfff && start + 1 < text.length)
        start += 1;
    return text.slice(start);
}
export class ToolOutputStore {
    config;
    constructor(customConfig) {
        this.config = {
            maxChars: customConfig?.maxChars ?? 2500,
            maxLines: customConfig?.maxLines ?? 100,
            maxBytes: customConfig?.maxBytes ?? 50 * 1024,
            headLines: customConfig?.headLines ?? 35,
            tailLines: customConfig?.tailLines ?? 35,
            storageDir: customConfig?.storageDir ?? path.join(causyneHome(), 'tool-output')
        };
    }
    getConfig() {
        return { ...this.config };
    }
    processToolOutput(sessionId, toolCallId, rawOutput) {
        const text = typeof rawOutput === 'string' ? rawOutput : String(rawOutput ?? '');
        const totalBytes = Buffer.byteLength(text, 'utf8');
        const lines = text.split('\n');
        const totalLines = lines.length;
        const contentHash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
        if (process.env.CAUSYNE_OUTPUT_SPILL === '0'
            || (text.length <= this.config.maxChars && totalLines <= this.config.maxLines && totalBytes <= this.config.maxBytes)) {
            return {
                contentForModel: text,
                isTruncated: false,
                totalLines,
                totalBytes,
                contentHash
            };
        }
        const safeSession = sanitizeIdentifier(sessionId);
        const safeToolId = sanitizeIdentifier(toolCallId);
        const sessionDir = path.join(this.config.storageDir, safeSession);
        const diskPath = path.join(sessionDir, `${safeToolId}_${contentHash}.log`);
        let temporaryPath;
        try {
            fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
            if (fs.lstatSync(sessionDir).isSymbolicLink())
                throw new Error('Output directory is a symlink');
            temporaryPath = path.join(sessionDir, `.${crypto.randomUUID()}.tmp`);
            fs.writeFileSync(temporaryPath, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
            fs.renameSync(temporaryPath, diskPath);
        }
        catch {
            if (temporaryPath) {
                try {
                    fs.unlinkSync(temporaryPath);
                }
                catch { /* already renamed or unavailable */ }
            }
            // Never discard an observation when its recovery file could not be saved.
            return { contentForModel: text, isTruncated: false, totalLines, totalBytes, contentHash };
        }
        // Line bounds alone do not bound a minified file or a single huge JSON line.
        const omittedLines = Math.max(0, totalLines - (this.config.headLines + this.config.tailLines));
        const notice = [
            `\n[... Causyne ToolOutputStore: ${omittedLines} lines (${Math.max(1, Math.round(totalBytes / 1024))} KB) truncated. Content Hash: ${contentHash} ...]`,
            `[... Full log persisted to: ${diskPath} ...]`,
            '[... Read or search a relevant range with fs_read or code_search_ripgrep; do not rerun the original tool ...]\n'
        ].join('\n');
        let head = '';
        let tail = '';
        if (lines.length === 1) {
            const budget = Math.max(0, this.config.maxChars - notice.length);
            const half = Math.floor(budget / 2);
            head = sliceSafeHead(text, half);
            tail = sliceSafeTail(text, half);
        }
        else {
            const headCount = Math.max(0, Math.floor(this.config.headLines));
            const tailCount = Math.max(0, Math.floor(this.config.tailLines));
            const rawHead = headCount > 0 ? lines.slice(0, headCount).join('\n') : '';
            const rawTail = tailCount > 0 ? lines.slice(-tailCount).join('\n') : '';
            const maxBudget = this.config.maxChars;
            if (rawHead.length + rawTail.length + notice.length > maxBudget) {
                const budget = Math.max(0, maxBudget - notice.length);
                const half = Math.floor(budget / 2);
                head = sliceSafeHead(rawHead, half);
                tail = sliceSafeTail(rawTail, half);
            }
            else {
                head = rawHead;
                tail = rawTail;
            }
        }
        const contentForModel = head + notice + tail;
        return {
            contentForModel,
            isTruncated: true,
            totalLines,
            totalBytes,
            contentHash,
            diskPath
        };
    }
    readSlice(diskPath, startLine, endLine) {
        const resolvedPath = path.resolve(diskPath);
        if (!fs.existsSync(resolvedPath)) {
            throw new Error(`ToolOutputStore: Log file not found at ${resolvedPath}`);
        }
        const realStorage = realpathNative(this.config.storageDir);
        const realTarget = realpathNative(resolvedPath);
        if (isSamePhysicalPath(realTarget, realStorage) || !isWithinPhysicalPath(realTarget, realStorage)) {
            throw new Error('ToolOutputStore: Requested file is outside the output store');
        }
        const lines = fs.readFileSync(resolvedPath, 'utf8').split('\n');
        const safeStart = Number.isFinite(startLine) ? Math.floor(startLine) : 1;
        const safeEnd = Number.isFinite(endLine) ? Math.floor(endLine) : lines.length;
        const clampedStart = Math.max(1, Math.min(safeStart, lines.length));
        const clampedEnd = Math.max(clampedStart, Math.min(safeEnd, lines.length));
        return lines.slice(clampedStart - 1, clampedEnd).join('\n');
    }
    pruneOldOutputs(maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
        if (!fs.existsSync(this.config.storageDir))
            return 0;
        let pruned = 0;
        const now = Date.now();
        try {
            const sessions = fs.readdirSync(this.config.storageDir);
            for (const session of sessions) {
                try {
                    const sessionPath = path.join(this.config.storageDir, session);
                    const stat = fs.lstatSync(sessionPath);
                    if (stat.isDirectory() && !stat.isSymbolicLink()) {
                        const files = fs.readdirSync(sessionPath);
                        for (const file of files) {
                            try {
                                const filePath = path.join(sessionPath, file);
                                const fileStat = fs.lstatSync(filePath);
                                if (!fileStat.isFile())
                                    continue;
                                if (now - fileStat.mtimeMs > maxAgeMs) {
                                    fs.unlinkSync(filePath);
                                    pruned++;
                                }
                            }
                            catch {
                                // Skip unreadable or transient entries without aborting remaining cleanup
                            }
                        }
                        if (fs.readdirSync(sessionPath).length === 0) {
                            fs.rmdirSync(sessionPath);
                        }
                    }
                }
                catch {
                    // Continue pruning remaining session directories
                }
            }
        }
        catch {
            // Non-fatal cleanup
        }
        return pruned;
    }
}
export const defaultToolOutputStore = new ToolOutputStore();
export function processToolOutputWithStore(sessionId, toolCallId, rawOutput, store = defaultToolOutputStore) {
    return store.processToolOutput(sessionId, toolCallId, rawOutput);
}
export function renderSpillDocument(result, meta = {}) {
    if (typeof result === 'string')
        return result;
    if (result === null || typeof result !== 'object')
        return String(result);
    const header = [
        '=== CAUSYNE TOOL OUTPUT (full, untruncated) ===',
        `tool : ${meta.tool || 'unknown'}`,
        `task : ${meta.taskId || 'unknown'}   step: ${meta.step == null ? 'unknown' : meta.step}`,
        `saved: ${new Date().toISOString()}`
    ];
    const sections = [];
    const scalars = [];
    const safeStringify = (input, indent) => {
        try {
            return JSON.stringify(input, null, indent);
        }
        catch {
            const seen = new WeakSet();
            try {
                return JSON.stringify(input, (_k, v) => {
                    if (typeof v === 'bigint')
                        return v.toString();
                    if (v !== null && typeof v === 'object') {
                        if (seen.has(v))
                            return '[Circular]';
                        seen.add(v);
                    }
                    return v;
                }, indent);
            }
            catch {
                return String(input);
            }
        }
    };
    for (const [key, value] of Object.entries(result)) {
        if (typeof value === 'string' && value.length > 500) {
            sections.push(`\n--- field: ${key} (${value.length} chars) ---\n${value}`);
        }
        else if (value !== null && typeof value === 'object') {
            sections.push(`\n--- field: ${key} (JSON) ---\n${safeStringify(value, 2)}`);
        }
        else {
            scalars.push(`${key}: ${safeStringify(value)}`);
        }
    }
    if (scalars.length > 0)
        header.push('', ...scalars);
    return header.join('\n') + '\n' + sections.join('\n') + '\n';
}

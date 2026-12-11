export function startsWithSvgDocument(content) {
    let offset = content.length - content.trimStart().length;
    if (content.slice(offset, offset + 5).toLowerCase() === '<?xml') {
        const end = content.indexOf('?>', offset + 5);
        if (end === -1)
            return false;
        offset = end + 2;
    }
    for (;;) {
        while (offset < content.length && /\s/.test(content.charAt(offset)))
            offset += 1;
        if (!content.startsWith('<!--', offset))
            break;
        const end = content.indexOf('-->', offset + 4);
        if (end === -1)
            return false;
        offset = end + 3;
    }
    return /^<svg(?=[\s/>])/i.test(content.slice(offset, offset + 5));
}
export function isSafeHttpUrl(raw) {
    try {
        const u = new URL(raw);
        return u.protocol === 'https:' || u.protocol === 'http:';
    }
    catch {
        return false;
    }
}
export function parseLoopbackUrl(raw) {
    try {
        const trimmed = String(raw || '').trim();
        if (!trimmed)
            return null;
        const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : (`http://${trimmed}`);
        const u = new URL(normalized);
        const host = u.hostname.toLowerCase();
        if (u.protocol !== 'http:' && u.protocol !== 'https:')
            return null;
        if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1')
            return null;
        if (typeof window !== 'undefined' && window.location && u.origin === window.location.origin)
            return null;
        return u.href;
    }
    catch {
        return null;
    }
}
export function extractLoopbackUrls(text) {
    const found = [];
    const matches = String(text || '').match(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{2,5}(?:\/[^\s)\[\]'"`<>]*)?/gi) || [];
    for (const m of matches) {
        const cleaned = m.replace(/[.,;:!?\])*_~`]+$/g, '');
        const valid = parseLoopbackUrl(cleaned);
        if (valid && !found.includes(valid))
            found.push(valid);
    }
    return found.slice(0, 3);
}
function normalizePathSlashes(raw) {
    return raw.replace(/\\/g, '/');
}
function normalizeDrivePrefix(raw) {
    // file:///C:/foo -> C:/foo (Windows compatibility alongside POSIX /Users/...)
    const winFile = /^\/([a-zA-Z]:\/.*)$/.exec(raw);
    return winFile?.[1] ? winFile[1] : raw;
}
export function parseWorkspaceFileHref(rawHref, workspaceRoot) {
    const trimmed = String(rawHref || '').trim();
    if (!trimmed || trimmed.startsWith('#'))
        return null;
    const isFileScheme = trimmed.toLowerCase().startsWith('file://');
    const isWinDrivePath = /^[a-zA-Z]:[\\/]/.test(trimmed);
    // Reject every non-file URI scheme (javascript:, data:, vbscript:, mailto:, http:, etc.)
    if (!isFileScheme && !isWinDrivePath && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed))
        return null;
    let body = isFileScheme ? trimmed.slice(7) : trimmed;
    if (isFileScheme && body.toLowerCase().startsWith('localhost/')) {
        body = body.slice('localhost'.length);
    }
    let lineBadge = '';
    const hashIdx = body.indexOf('#');
    if (hashIdx >= 0) {
        const frag = body.slice(hashIdx + 1);
        body = body.slice(0, hashIdx);
        const lm = frag.match(/^L(\d+)(?:-L?(\d+))?$/i);
        if (lm?.[1])
            lineBadge = lm[2] ? (`:${lm[1]}-${lm[2]}`) : (`:${lm[1]}`);
    }
    const qIdx = body.indexOf('?');
    if (qIdx >= 0)
        body = body.slice(0, qIdx);
    try {
        body = decodeURIComponent(body);
    }
    catch { /* keep raw */ }
    // Reject control characters or NUL bytes
    for (let i = 0; i < body.length; i += 1) {
        const code = body.charCodeAt(i);
        if (code < 0x20 || code === 0x7f)
            return null;
    }
    const wsRoot = normalizePathSlashes(String(workspaceRoot || '')).replace(/\/+$/, '');
    const normPrivate = (p) => p.replace(/^\/private(?=\/(?:var|tmp)(?:\/|$))/, '');
    if (isFileScheme) {
        const bodyClean = normalizeDrivePrefix(normalizePathSlashes(body));
        const bodyNorm = normPrivate(bodyClean);
        const wsNorm = normPrivate(wsRoot);
        let relPath = null;
        if (wsNorm) {
            const isWin = /^[a-zA-Z]:\//.test(wsNorm);
            const cmpBody = isWin ? bodyNorm.toLowerCase() : bodyNorm;
            const cmpWs = isWin ? wsNorm.toLowerCase() : wsNorm;
            if (cmpBody.startsWith(`${cmpWs}/`)) {
                relPath = bodyNorm.slice(wsNorm.length + 1);
            }
        }
        const display = relPath || bodyClean.split('/').slice(-2).join('/') || bodyClean;
        return { fullPath: bodyClean, relPath, display, lineBadge };
    }
    // Safe relative workspace file link (e.g. "package.json", "./src/index.ts", "docs/guide.md#L12")
    const relClean = normalizePathSlashes(body).replace(/^\.\//, '');
    if (!relClean || relClean.startsWith('/') || relClean.endsWith('/'))
        return null;
    if (/^[a-zA-Z]:/.test(relClean))
        return null;
    const segments = relClean.split('/');
    if (segments.some((seg) => !seg || seg === '.' || seg === '..'))
        return null;
    // Require a recognizable file name (has extension or dotfile/Makefile-style relative path)
    const leaf = segments[segments.length - 1] || '';
    if (!leaf.includes('.') && segments.length < 2)
        return null;
    const fullPath = wsRoot ? `${wsRoot}/${relClean}` : relClean;
    return { fullPath, relPath: relClean, display: relClean, lineBadge };
}
export function isHtmlOrSvgPath(relPath) {
    const p = String(relPath || '').toLowerCase();
    return p.endsWith('.html') || p.endsWith('.htm') || p.endsWith('.svg');
}
export function artifactBadgeFor(relPath, lang) {
    const p = String(relPath || '').toLowerCase();
    if (p.endsWith('.idoc.md'))
        return { tag: 'IDOC', label: 'idoc Document' };
    if (p.endsWith('.html') || p.endsWith('.htm') || lang === 'html')
        return { tag: 'HTML', label: 'Interactive HTML' };
    if (p.endsWith('.svg') || lang === 'svg')
        return { tag: 'SVG', label: 'SVG Graphic' };
    if (p.endsWith('.md') || lang === 'markdown' || lang === 'md')
        return { tag: 'DOC', label: 'Markdown Document' };
    const ext = p.includes('.')
        ? (p.split('.').pop() || '').toUpperCase().slice(0, 4)
        : (lang ? lang.toUpperCase().slice(0, 4) : 'CODE');
    return { tag: ext || 'CODE', label: 'Source File' };
}
export function isSafeBillingUrl(raw) {
    try {
        const u = new URL(String(raw || ''));
        if (u.protocol !== 'https:' || u.username || u.password || u.port)
            return false;
        const h = u.hostname.toLowerCase();
        return h === 'paddle.com'
            || h.endsWith('.paddle.com')
            || h === 'dodopayments.com'
            || h.endsWith('.dodopayments.com')
            || h === 'causyne.com'
            || h.endsWith('.causyne.com');
    }
    catch {
        return false;
    }
}

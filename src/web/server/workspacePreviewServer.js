import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPhysicalPathAllowed } from '../../agent/workspaceBoundary.js';
import { isIgnoredByCausyneIgnore } from '../../ignoreRules.js';
import { MAX_RAW_FILE_BYTES, resolveWorkspaceRelativePath } from './workspaceFiles.js';
const PREVIEW_MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.cjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.wasm': 'application/wasm',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.txt': 'text/plain; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.map': 'application/json; charset=utf-8'
};
const SENSITIVE_PREVIEW_FILE_RE = /^(?:\.env(?:\.|$)|.*\.(?:pem|key|p12|pfx|jks|keystore)$)/i;
function timingSafeTokenMatch(actual, expected) {
    const a = Buffer.from(actual, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length)
        return false;
    return crypto.timingSafeEqual(a, b);
}
function isAllowedPreviewHost(hostHeader, boundPort) {
    if (!hostHeader)
        return false;
    const h = hostHeader.trim().toLowerCase();
    return h === `127.0.0.1:${boundPort}` || h === `localhost:${boundPort}` || h === `[::1]:${boundPort}`;
}
function decodePreviewPath(rawTail) {
    const segments = rawTail.split('/');
    const decoded = [];
    for (const seg of segments) {
        if (!seg)
            continue;
        try {
            const part = decodeURIComponent(seg);
            if (!part || part === '.' || part === '..' || part.includes('\0') || part.includes('/') || part.includes('\\')) {
                return null;
            }
            decoded.push(part);
        }
        catch {
            return null;
        }
    }
    return decoded.length > 0 ? decoded.join('/') : null;
}
/**
 * Ephemeral, origin-isolated loopback HTTP server for workspace HTML/web previews.
 * Runs on a distinct loopback port from Skybridge Studio so previewed HTML/JS:
 *  - Does NOT inherit Studio's strict script-src nonce CSP (allowing inline & modular JS, CSS, audio, canvas)
 *  - Has full browser origin features (localStorage, relative JS/CSS/images/fetch)
 *  - Cannot read Studio's DOM, sessionStorage Bearer token, or authenticated /api/* endpoints.
 */
export async function startWorkspacePreviewServer(options) {
    const { workspaceRoot, getStudioPort, extraFrameAncestors = [] } = options;
    const previewToken = crypto.randomBytes(18).toString('base64url');
    let boundPort = 0;
    const server = http.createServer((req, res) => {
        if (!isAllowedPreviewHost(req.headers.host, boundPort)) {
            res.statusCode = 403;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end('Forbidden host.');
            return;
        }
        const studioPort = getStudioPort();
        const ancestors = [
            `http://127.0.0.1:${studioPort}`,
            `http://localhost:${studioPort}`,
            ...extraFrameAncestors.filter((o) => /^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(o))
        ];
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Content-Security-Policy', `frame-ancestors ${ancestors.join(' ')}`);
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.statusCode = 405;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end('Method not allowed.');
            return;
        }
        const parsed = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
        const match = parsed.pathname.match(/^\/p\/([A-Za-z0-9_-]+)\/(.*)$/);
        if (!match || !timingSafeTokenMatch(match[1] || '', previewToken)) {
            res.statusCode = 403;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end('Invalid preview token.');
            return;
        }
        const relPath = decodePreviewPath(match[2] || '');
        if (!relPath) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end('Invalid workspace preview path.');
            return;
        }
        let absTarget = resolveWorkspaceRelativePath(workspaceRoot, relPath);
        if (!absTarget || !isPhysicalPathAllowed(absTarget, [workspaceRoot], false)) {
            res.statusCode = 403;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end('Path is outside the locked workspace.');
            return;
        }
        try {
            let stat = fs.lstatSync(absTarget);
            if (stat.isSymbolicLink()) {
                res.statusCode = 403;
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                res.end('Symlinks are not served in workspace preview.');
                return;
            }
            if (stat.isDirectory()) {
                const indexAbs = path.join(absTarget, 'index.html');
                if (!isPhysicalPathAllowed(indexAbs, [workspaceRoot], false)) {
                    res.statusCode = 404;
                    res.end('Not found.');
                    return;
                }
                stat = fs.lstatSync(indexAbs);
                if (stat.isSymbolicLink() || !stat.isFile()) {
                    res.statusCode = 404;
                    res.end('Not found.');
                    return;
                }
                absTarget = indexAbs;
            }
            if (!stat.isFile()) {
                res.statusCode = 404;
                res.end('Not found.');
                return;
            }
            const baseName = path.basename(absTarget);
            if (SENSITIVE_PREVIEW_FILE_RE.test(baseName) || isIgnoredByCausyneIgnore(absTarget, workspaceRoot, false)) {
                res.statusCode = 403;
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                res.end('File is excluded from workspace preview.');
                return;
            }
            if (stat.size > MAX_RAW_FILE_BYTES) {
                res.statusCode = 413;
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                res.end('File exceeds preview size cap.');
                return;
            }
            const ext = path.extname(absTarget).toLowerCase();
            const contentType = PREVIEW_MIME_TYPES[ext] || 'application/octet-stream';
            res.statusCode = 200;
            res.setHeader('Content-Type', contentType);
            res.setHeader('Content-Length', String(stat.size));
            if (req.method === 'HEAD') {
                res.end();
                return;
            }
            const stream = fs.createReadStream(absTarget);
            stream.on('error', () => {
                if (!res.headersSent)
                    res.statusCode = 500;
                if (!res.writableEnded)
                    res.end();
            });
            stream.pipe(res);
        }
        catch (err) {
            const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
            res.statusCode = code === 'ENOENT' ? 404 : 400;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end(code === 'ENOENT' ? 'File not found.' : 'Preview unavailable.');
        }
    });
    server.requestTimeout = 30_000;
    server.headersTimeout = 15_000;
    server.keepAliveTimeout = 15_000;
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            const addr = server.address();
            boundPort = addr?.port ?? 0;
            resolve();
        });
    });
    const origin = `http://127.0.0.1:${boundPort}`;
    const baseUrl = `${origin}/p/${previewToken}`;
    return {
        port: boundPort,
        origin,
        token: previewToken,
        baseUrl,
        close: async () => {
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(() => resolve()));
        }
    };
}

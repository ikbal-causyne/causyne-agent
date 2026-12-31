import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPhysicalPathAllowed } from '../../agent/workspaceBoundary.js';
import { isIgnoredByCausyneIgnore } from '../../ignoreRules.js';
import { MAX_RAW_FILE_BYTES, resolveWorkspaceRelativePath } from './workspaceFiles.js';
import { MAX_MEDIA_STREAM_BYTES, inferMediaMimeType, isStreamableMediaExtension, parseByteRangeHeader } from './mediaTypes.js';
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
function buildPreviewInspectorScript(allowedStudioOrigins) {
    const originsJson = JSON.stringify(allowedStudioOrigins);
    // Dormant until Studio sends { type: 'causyne:set-inspect', enabled: true } from an allowed Studio origin.
    return `<script data-causyne-inspector="1">(function(){
var ALLOWED=${originsJson};
var active=false,parentOrigin=null,box=null,tagEl=null,lastEl=null;
function ensureOverlay(){
  if(box&&box.isConnected)return;
  box=document.createElement('div');
  box.setAttribute('data-causyne-inspector-ui','1');
  box.style.cssText='position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #9fe043;background:rgba(159,224,67,0.12);border-radius:4px;display:none;box-sizing:border-box;transition:all 60ms ease-out;';
  tagEl=document.createElement('div');
  tagEl.setAttribute('data-causyne-inspector-ui','1');
  tagEl.style.cssText='position:fixed;pointer-events:none;z-index:2147483647;background:#141714;color:#9fe043;border:1px solid rgba(159,224,67,0.5);border-radius:6px;padding:2px 7px;font:600 11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;display:none;white-space:nowrap;box-shadow:0 4px 12px rgba(0,0,0,0.35);';
  (document.body||document.documentElement).appendChild(box);
  (document.body||document.documentElement).appendChild(tagEl);
}
function hideOverlay(){if(box)box.style.display='none';if(tagEl)tagEl.style.display='none';lastEl=null;}
function cssSelector(el){
  if(!el||el.nodeType!==1)return '';
  if(el.id)return '#'+el.id;
  var parts=[];var cur=el;var depth=0;
  while(cur&&cur.nodeType===1&&depth<4){
    var seg=cur.tagName.toLowerCase();
    if(cur.id){parts.unshift('#'+cur.id);break;}
    var cls=typeof cur.className==='string'?cur.className.trim().split(/\\s+/).filter(Boolean).slice(0,2):[];
    if(cls.length)seg+='.'+cls.join('.');
    parts.unshift(seg);
    cur=cur.parentElement;depth++;
  }
  return parts.join(' > ');
}
function isOwnUi(el){return !!(el&&el.closest&&el.closest('[data-causyne-inspector-ui]'));}
function onMove(ev){
  if(!active)return;
  var el=document.elementFromPoint(ev.clientX,ev.clientY);
  if(!el||isOwnUi(el)||el===document.documentElement||el===document.body){hideOverlay();return;}
  if(el===lastEl)return;
  lastEl=el;ensureOverlay();
  var r=el.getBoundingClientRect();
  box.style.display='block';
  box.style.left=Math.round(r.left)+'px';box.style.top=Math.round(r.top)+'px';
  box.style.width=Math.max(2,Math.round(r.width))+'px';box.style.height=Math.max(2,Math.round(r.height))+'px';
  var label=cssSelector(el)+' · '+Math.round(r.width)+'x'+Math.round(r.height);
  tagEl.textContent=label;tagEl.style.display='block';
  tagEl.style.left=Math.max(4,Math.min(window.innerWidth-180,Math.round(r.left)))+'px';
  tagEl.style.top=Math.max(4,Math.round(r.top>26?r.top-24:r.bottom+4))+'px';
}
function onClick(ev){
  if(!active)return;
  var el=document.elementFromPoint(ev.clientX,ev.clientY);
  if(!el||isOwnUi(el))return;
  ev.preventDefault();ev.stopPropagation();ev.stopImmediatePropagation();
  var r=el.getBoundingClientRect();
  var cs=window.getComputedStyle(el);
  var rawHtml=String(el.outerHTML||'').replace(/\\s+/g,' ').trim();
  var textSnip=String(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();
  var cls=typeof el.className==='string'?el.className.trim().split(/\\s+/).filter(Boolean).slice(0,6):[];
  var targetOrigin=parentOrigin||ALLOWED[0];
  if(window.parent&&targetOrigin){
    window.parent.postMessage({
      type:'causyne:element-picked',
      tag:el.tagName.toLowerCase(),
      id:el.id||'',
      classes:cls,
      selector:cssSelector(el),
      textSnippet:textSnip.slice(0,220),
      outerHtmlSnippet:rawHtml.slice(0,500),
      styles:{
        color:cs.color||'',
        background:cs.backgroundColor||'',
        fontSize:cs.fontSize||'',
        fontFamily:(cs.fontFamily||'').split(',')[0]||'',
        size:Math.round(r.width)+'x'+Math.round(r.height)+'px'
      },
      rect:{x:Math.round(r.left),y:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)}
    },targetOrigin);
  }
}
function onKey(ev){
  if(!active)return;
  if(ev.key==='Escape'){
    active=false;hideOverlay();document.documentElement.style.cursor='';
    var targetOrigin=parentOrigin||ALLOWED[0];
    if(window.parent&&targetOrigin)window.parent.postMessage({type:'causyne:inspect-cancelled'},targetOrigin);
  }
}
window.addEventListener('message',function(ev){
  if(ALLOWED.indexOf(ev.origin)===-1)return;
  var d=ev.data;
  if(!d||typeof d!=='object')return;
  if(d.type==='causyne:set-inspect'){
    parentOrigin=ev.origin;
    active=Boolean(d.enabled);
    document.documentElement.style.cursor=active?'crosshair':'';
    if(!active)hideOverlay();
  }
});
document.addEventListener('mousemove',onMove,true);
document.addEventListener('click',onClick,true);
document.addEventListener('keydown',onKey,true);
})();</script>`;
}
function injectInspectorIntoHtml(html, inspectorScript) {
    const lower = html.toLowerCase();
    const bodyIdx = lower.lastIndexOf('</body>');
    if (bodyIdx >= 0) {
        return `${html.slice(0, bodyIdx)}${inspectorScript}${html.slice(bodyIdx)}`;
    }
    const htmlIdx = lower.lastIndexOf('</html>');
    if (htmlIdx >= 0) {
        return `${html.slice(0, htmlIdx)}${inspectorScript}${html.slice(htmlIdx)}`;
    }
    return `${html}\n${inspectorScript}`;
}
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
            const ext = path.extname(absTarget).toLowerCase();
            const isMedia = isStreamableMediaExtension(ext);
            const maxAllowedBytes = isMedia ? MAX_MEDIA_STREAM_BYTES : MAX_RAW_FILE_BYTES;
            if (stat.size > maxAllowedBytes) {
                res.statusCode = 413;
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                res.end('File exceeds preview size cap.');
                return;
            }
            const contentType = inferMediaMimeType(ext) || PREVIEW_MIME_TYPES[ext] || 'application/octet-stream';
            const wantInspector = (ext === '.html' || ext === '.htm') && parsed.searchParams.get('_inspect') === '1';
            if (wantInspector && req.method === 'GET' && stat.size <= 2 * 1024 * 1024) {
                const rawHtml = fs.readFileSync(absTarget, 'utf8');
                const injected = injectInspectorIntoHtml(rawHtml, buildPreviewInspectorScript(ancestors));
                const bodyBuf = Buffer.from(injected, 'utf8');
                res.statusCode = 200;
                res.setHeader('Content-Type', contentType);
                res.setHeader('Content-Length', String(bodyBuf.length));
                res.end(bodyBuf);
                return;
            }
            res.setHeader('Content-Type', contentType);
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('ETag', `W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`);
            res.setHeader('Last-Modified', stat.mtime.toUTCString());
            const rangeResult = parseByteRangeHeader(req.headers.range, stat.size);
            if (rangeResult.kind === 'unsatisfiable') {
                res.statusCode = 416;
                res.setHeader('Content-Range', `bytes */${stat.size}`);
                res.end();
                return;
            }
            let streamOpts;
            if (rangeResult.kind === 'valid') {
                res.statusCode = 206;
                res.setHeader('Content-Range', `bytes ${rangeResult.start}-${rangeResult.end}/${stat.size}`);
                res.setHeader('Content-Length', String(rangeResult.length));
                streamOpts = { start: rangeResult.start, end: rangeResult.end };
            }
            else {
                res.statusCode = 200;
                res.setHeader('Content-Length', String(stat.size));
            }
            if (req.method === 'HEAD') {
                res.end();
                return;
            }
            const stream = streamOpts
                ? fs.createReadStream(absTarget, streamOpts)
                : fs.createReadStream(absTarget);
            res.on('close', () => {
                if (!stream.destroyed)
                    stream.destroy();
            });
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
    // Allow long-lived Range media playback without mid-stream 30s aborts while keeping header timeouts strict.
    server.requestTimeout = 0;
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

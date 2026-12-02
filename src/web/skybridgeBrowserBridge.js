/**
 * Causyne Skybridge: Shared Agent + Human Browser & Explicit Local Chrome CDP Bridge
 *
 * Zero-malware architecture:
 *   - Operates ONLY the shared workspace-scoped `CausyneBrowser` instance.
 *   - Connects to a user's local Chrome/Brave/Edge ONLY via explicit loopback
 *     DevTools Protocol (`http://127.0.0.1:<port>`) when the user requests it.
 *   - NEVER reads, copies, or decrypts Chrome's disk SQLite databases or OS
 *     Keychain Safe Storage keys.
 *   - Supports explicit user-initiated import of exported Bookmarks HTML or
 *     Playwright `storageState.json` cookies into the workspace browser profile.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { causyneBrowser } from '../browser/causyneBrowser.js';
import { assertBrowserNavigableUrl } from '../browser/urlPolicy.js';
const CDP_TIMEOUT_MS = 4500;
const MAX_CDP_TABS = 40;
const MAX_IMPORT_URLS = 25;
export function parseValidatedCdpPort(rawPort) {
    const parsed = Number.parseInt(String(rawPort ?? '9222'), 10);
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
        throw new Error('CDP port must be an integer between 1024 and 65535.');
    }
    return parsed;
}
function defaultChromiumDebugDirs() {
    const home = os.homedir();
    if (process.platform === 'darwin') {
        const appSupport = path.join(home, 'Library', 'Application Support');
        return [
            path.join(appSupport, 'Google', 'Chrome'),
            path.join(appSupport, 'Google', 'Chrome Canary'),
            path.join(appSupport, 'Chromium'),
            path.join(appSupport, 'BraveSoftware', 'Brave-Browser'),
            path.join(appSupport, 'Microsoft Edge')
        ];
    }
    if (process.platform === 'win32') {
        const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
        return [
            path.join(localAppData, 'Google', 'Chrome', 'User Data'),
            path.join(localAppData, 'Chromium', 'User Data'),
            path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'),
            path.join(localAppData, 'Microsoft', 'Edge', 'User Data')
        ];
    }
    const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    return [
        path.join(configHome, 'google-chrome'),
        path.join(configHome, 'chromium'),
        path.join(configHome, 'BraveSoftware', 'Brave-Browser'),
        path.join(configHome, 'microsoft-edge')
    ];
}
/**
 * Safely discover a live loopback remote-debugging port written by the user's
 * running Chrome/Edge/Brave (for example via chrome://inspect/#remote-debugging).
 * Strictly ignores stale DevToolsActivePort files and verifies that 127.0.0.1:<port>
 * answers /json/version with the exact matching WebSocket path. Never reads any
 * profile cookies, databases, or OS Keychain data.
 */
export async function discoverActiveLocalChromeDebugPort() {
    for (const dir of defaultChromiumDebugDirs()) {
        const portFile = path.join(dir, 'DevToolsActivePort');
        try {
            const [raw, portStat] = await Promise.all([
                fs.readFile(portFile, 'utf8'),
                fs.stat(portFile)
            ]);
            if (process.platform !== 'win32') {
                try {
                    const lockStat = await fs.lstat(path.join(dir, 'SingletonLock'));
                    if (portStat.mtimeMs < lockStat.mtimeMs) {
                        continue;
                    }
                }
                catch {
                    // No SingletonLock means Chrome is not running on this profile dir.
                    continue;
                }
            }
            const lines = raw.trim().split(/\r?\n/);
            if (lines.length < 2)
                continue;
            const port = Number.parseInt((lines[0] ?? '').trim(), 10);
            const wsPath = (lines[1] ?? '').trim();
            if (!Number.isInteger(port) || port < 1024 || port > 65535 || !wsPath.startsWith('/devtools/browser/')) {
                continue;
            }
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 1200);
            try {
                const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
                    signal: controller.signal,
                    headers: { Accept: 'application/json' }
                });
                if (!res.ok)
                    continue;
                const ver = (await res.json());
                if (typeof ver.webSocketDebuggerUrl === 'string') {
                    const parsedWs = new URL(ver.webSocketDebuggerUrl);
                    if (parsedWs.pathname === wsPath) {
                        return port;
                    }
                }
            }
            catch {
                continue;
            }
            finally {
                clearTimeout(timer);
            }
        }
        catch {
            continue;
        }
    }
    return null;
}
export async function discoverLocalCdpTabs(rawPort = 9222) {
    let port;
    if (rawPort === undefined || rawPort === null || rawPort === '' || rawPort === 'auto' || Number(rawPort) === 0) {
        port = (await discoverActiveLocalChromeDebugPort()) ?? 9222;
    }
    else {
        port = parseValidatedCdpPort(rawPort);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CDP_TIMEOUT_MS);
    try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
            signal: controller.signal,
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) {
            throw new Error(`Local browser CDP returned HTTP ${res.status}.`);
        }
        const raw = (await res.json());
        if (!Array.isArray(raw))
            return { port, tabs: [] };
        const tabs = [];
        for (const item of raw) {
            if (tabs.length >= MAX_CDP_TABS)
                break;
            if (!item || typeof item !== 'object')
                continue;
            const rec = item;
            if (rec.type !== 'page')
                continue;
            const url = typeof rec.url === 'string' ? rec.url.trim() : '';
            if (!url || (!url.startsWith('http://') && !url.startsWith('https://')))
                continue;
            const id = typeof rec.id === 'string' ? rec.id : '';
            if (!id)
                continue;
            const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : url;
            const wsUrl = typeof rec.webSocketDebuggerUrl === 'string' ? rec.webSocketDebuggerUrl : undefined;
            tabs.push({ id, title: title.slice(0, 140), url, ...(wsUrl ? { webSocketDebuggerUrl: wsUrl } : {}) });
        }
        return { port, tabs };
    }
    finally {
        clearTimeout(timer);
    }
}
async function fetchSingleTabCdpCookies(wsDebuggerUrl, targetUrl) {
    let parsedWs;
    try {
        parsedWs = new URL(wsDebuggerUrl);
    }
    catch {
        return [];
    }
    const host = parsedWs.hostname.toLowerCase();
    if ((parsedWs.protocol !== 'ws:' && parsedWs.protocol !== 'wss:') || (host !== '127.0.0.1' && host !== 'localhost')) {
        throw new Error('Refusing non-loopback CDP WebSocket endpoint.');
    }
    const WebSocketCtor = globalThis.WebSocket;
    if (typeof WebSocketCtor !== 'function') {
        return [];
    }
    return new Promise((resolve, reject) => {
        const ws = new WebSocketCtor(parsedWs.href);
        const timer = setTimeout(() => {
            try {
                ws.close();
            }
            catch { /* ignore */ }
            reject(new Error('Timed out reading selected tab session via loopback CDP.'));
        }, CDP_TIMEOUT_MS);
        const finish = (cookies, err) => {
            clearTimeout(timer);
            try {
                ws.close();
            }
            catch { /* ignore */ }
            if (err)
                reject(err);
            else
                resolve(cookies);
        };
        ws.onopen = () => {
            ws.send(JSON.stringify({
                id: 1,
                method: 'Network.getCookies',
                params: { urls: [targetUrl] }
            }));
        };
        ws.onerror = () => finish([], new Error('Could not open loopback CDP WebSocket to selected tab.'));
        ws.onmessage = (event) => {
            try {
                const msg = JSON.parse(String(event.data || ''));
                if (msg.id !== 1)
                    return;
                if (msg.error) {
                    finish([], new Error('CDP rejected Network.getCookies for selected tab.'));
                    return;
                }
                const rawList = Array.isArray(msg.result?.cookies) ? msg.result.cookies : [];
                const cookies = [];
                for (const c of rawList) {
                    if (typeof c.name !== 'string' || typeof c.value !== 'string' || typeof c.domain !== 'string')
                        continue;
                    const sameSite = c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None'
                        ? c.sameSite
                        : undefined;
                    cookies.push({
                        name: c.name,
                        value: c.value,
                        domain: c.domain,
                        path: typeof c.path === 'string' ? c.path : '/',
                        ...(typeof c.expires === 'number' && Number.isFinite(c.expires) && c.expires > 0 ? { expires: c.expires } : {}),
                        ...(typeof c.httpOnly === 'boolean' ? { httpOnly: c.httpOnly } : {}),
                        ...(typeof c.secure === 'boolean' ? { secure: c.secure } : {}),
                        ...(sameSite ? { sameSite } : {})
                    });
                }
                finish(cookies);
            }
            catch {
                finish([]);
            }
        };
    });
}
export async function syncLocalCdpTabToCausyne(options) {
    const { tabs } = await discoverLocalCdpTabs(options.port);
    const selected = tabs.find((t) => t.id === options.targetId);
    if (!selected) {
        throw new Error('Selected local browser tab was not found. Refresh tab list and retry.');
    }
    const validated = await assertBrowserNavigableUrl(selected.url);
    const browser = causyneBrowser({ workspace: options.workspaceRoot });
    let importedCookies = 0;
    if (options.includeCookies && selected.webSocketDebuggerUrl) {
        const cookies = await fetchSingleTabCdpCookies(selected.webSocketDebuggerUrl, validated.href);
        if (cookies.length > 0) {
            const res = await browser.importCookies(cookies);
            importedCookies = res.imported;
        }
    }
    await browser.run([{ type: 'goto', url: validated.href }], { workspace: options.workspaceRoot });
    const frame = await browser.captureLiveFrame({ ensureStarted: true });
    return { frame, importedCookies, syncedUrl: validated.href };
}
/**
 * Extracts http(s) URLs from a user-supplied bookmarks export or plain URL list
 * using linear scanning (zero catastrophic regexes, zero HTML injection).
 */
export function extractExplicitBookmarkUrls(rawText) {
    const text = String(rawText || '').slice(0, 256 * 1024);
    const found = [];
    const seen = new Set();
    let pos = 0;
    while (pos < text.length && found.length < MAX_IMPORT_URLS) {
        const httpIdx = text.indexOf('http://', pos);
        const httpsIdx = text.indexOf('https://', pos);
        let start = -1;
        if (httpIdx >= 0 && httpsIdx >= 0)
            start = Math.min(httpIdx, httpsIdx);
        else
            start = Math.max(httpIdx, httpsIdx);
        if (start < 0)
            break;
        let end = start;
        while (end < text.length) {
            const ch = text[end];
            if (ch === '"' || ch === "'" || ch === '<' || ch === '>' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
                break;
            }
            end += 1;
        }
        const candidate = text.slice(start, end).trim();
        pos = end + 1;
        try {
            const parsed = new URL(candidate);
            if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !seen.has(parsed.href)) {
                seen.add(parsed.href);
                found.push(parsed.href);
            }
        }
        catch {
            // ignore malformed URL token
        }
    }
    return found;
}
export async function importExplicitUserBrowserData(options) {
    const raw = String(options.rawText || '').trim();
    if (!raw) {
        throw new Error('Provide exported storageState JSON, cookies JSON, or bookmarks/URLs to import.');
    }
    const browser = causyneBrowser({ workspace: options.workspaceRoot });
    let importedCookies = 0;
    let importedUrls = [];
    let openedUrl = null;
    if (raw.startsWith('{') || raw.startsWith('[')) {
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            throw new Error('Invalid JSON format. Provide valid storageState JSON, cookies array, or URL list.');
        }
        const rawCookies = Array.isArray(parsed)
            ? parsed
            : (parsed && typeof parsed === 'object' && Array.isArray(parsed.cookies))
                ? parsed.cookies
                : [];
        if (rawCookies.length > 0) {
            const res = await browser.importCookies(rawCookies);
            importedCookies = res.imported;
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const origins = parsed.origins;
            if (Array.isArray(origins)) {
                for (const o of origins) {
                    if (o && typeof o === 'object' && typeof o.origin === 'string') {
                        const candidate = String(o.origin);
                        if (candidate.startsWith('http://') || candidate.startsWith('https://')) {
                            importedUrls.push(candidate);
                        }
                    }
                }
            }
        }
    }
    else {
        importedUrls = extractExplicitBookmarkUrls(raw);
    }
    if (options.openFirstUrl !== false && importedUrls.length > 0) {
        const validated = await assertBrowserNavigableUrl(importedUrls[0]);
        await browser.run([{ type: 'goto', url: validated.href }], { workspace: options.workspaceRoot });
        openedUrl = validated.href;
    }
    return { importedCookies, importedUrls, openedUrl };
}

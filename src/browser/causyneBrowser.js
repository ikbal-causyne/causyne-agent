import { WorkspacePreview } from './workspacePreview.js';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
function canonicalWorkspacePath(workspace) {
    const resolved = path.resolve(workspace ?? process.cwd());
    try {
        return fsSync.realpathSync(resolved);
    }
    catch {
        return resolved;
    }
}
import { capabilityDirectory, ensureCapability, loadCapabilityPackage } from '../provisioning/capabilityProvisioner.js';
import { inspectAvailableBrowserRuntimes, resolveBrowserRuntime, resolveCamoufoxRuntime, resolveChromiumRuntime } from './browserRuntime.js';
import { assertPublicWebUrl, assertBrowserNavigableUrl, isLoopbackHost } from './urlPolicy.js';
import { ensureSafeWorkspaceInputPath, ensureSafeWorkspaceOutputPath } from './workspacePathSafety.js';
import { clearCausyneInteractionHighlight, detectVerificationGate, drawCausyneInteractionHighlight, launchDirectChromium, normalizeHeadlessUserAgent, renderCausyneSearchResultsHtml, waitForDomQuietSettle } from './cdpBrowserEngine.js';
import { windowSnapshot } from './snapshotWindow.js';
import { searchPublicWeb, publicResultUrl } from './searchProviders.js';
const NAVIGATION_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 12_000;
const IFRAME_SNAPSHOT_TIMEOUT_MS = 3_000;
const IDLE_CLOSE_MS = 120 * 60_000;
function workspaceProfileDirectory(workspace) {
    const id = crypto.createHash('sha256').update(canonicalWorkspacePath(workspace)).digest('hex');
    return path.join(capabilityDirectory(), 'browser-profiles', id);
}
const MAX_SEARCH_RESULTS = 10;
const MAX_EXTRACT_CHARS = 80_000;
const MAX_DOWNLOAD_BYTES = 250 * 1024 * 1024;
const MAX_SCREENSHOT_BYTES = 25 * 1024 * 1024;
const MAX_SNAPSHOT_NODES = 500;
const MAX_IFRAMES_TO_PROCESS = 8;
const INTERACTIVE_ROLES = new Set([
    'button', 'checkbox', 'combobox', 'link', 'listitem', 'menuitem', 'option', 'radio',
    'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'textbox', 'treeitem'
]);
const SKIP_PATTERNS = [
    /datepicker/i, /date.?picker/i, /calendar/i, /^date$/i
];
const IFRAME_SKIP_PATTERNS = [
    /web-pixel/i, /analytics/i, /tracking/i, /gtm/i, /facebook/i,
    /doubleclick/i, /google.*tag/i, /hotjar/i, /segment/i, /sentry/i,
    /recaptcha/i, /gstatic/i, /app-bridge/i, /extensions\.shopifycdn/i,
    /px-iframe/i, /px-captcha/i, /perimeterx/i, /\bcaptcha\b/i, /hcaptcha/i,
    /arkose/i, /funcaptcha/i, /datadome/i
];
const NON_FILLABLE_INPUT_TYPES = new Set([
    'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'
]);
const KEY_MODIFIER_ALIASES = new Map([
    ['ctrl', 'Control'],
    ['control', 'Control'],
    ['cmd', 'Meta'],
    ['command', 'Meta'],
    ['meta', 'Meta'],
    ['option', 'Alt'],
    ['esc', 'Escape'],
    ['return', 'Enter'],
    ['enter', 'Enter'],
    ['del', 'Delete'],
    ['space', 'Space'],
    ['spacebar', 'Space']
]);
const SEARCH_MACROS = {
    '@google_search': query => `https://www.google.com/search?q=${encodeURIComponent(query || '')}`,
    '@duckduckgo_search': query => `https://duckduckgo.com/?q=${encodeURIComponent(query || '')}`,
    '@bing_search': query => `https://www.bing.com/search?q=${encodeURIComponent(query || '')}`,
    '@github_search': query => `https://github.com/search?q=${encodeURIComponent(query || '')}`,
    '@youtube_search': query => `https://www.youtube.com/results?search_query=${encodeURIComponent(query || '')}`,
    '@amazon_search': query => `https://www.amazon.com/s?k=${encodeURIComponent(query || '')}`,
    '@reddit_search': query => `https://www.reddit.com/search.json?q=${encodeURIComponent(query || '')}&limit=25`,
    '@reddit_subreddit': query => `https://www.reddit.com/r/${encodeURIComponent(query || 'all')}.json?limit=25`,
    '@wikipedia_search': query => `https://en.wikipedia.org/wiki/Special:Search?search=${encodeURIComponent(query || '')}`,
    '@twitter_search': query => `https://twitter.com/search?q=${encodeURIComponent(query || '')}`,
    '@yelp_search': query => `https://www.yelp.com/search?find_desc=${encodeURIComponent(query || '')}`,
    '@spotify_search': query => `https://open.spotify.com/search/${encodeURIComponent(query || '')}`,
    '@netflix_search': query => `https://www.netflix.com/search?q=${encodeURIComponent(query || '')}`,
    '@linkedin_search': query => `https://www.linkedin.com/search/results/all/?keywords=${encodeURIComponent(query || '')}`,
    '@instagram_search': query => `https://www.instagram.com/explore/tags/${encodeURIComponent(query || '')}`,
    '@tiktok_search': query => `https://www.tiktok.com/search?q=${encodeURIComponent(query || '')}`,
    '@twitch_search': query => `https://www.twitch.tv/search?term=${encodeURIComponent(query || '')}`
};
export function expandSearchMacro(macro, query = '') {
    const key = String(macro || '').trim();
    const fn = Object.hasOwn(SEARCH_MACROS, key) ? SEARCH_MACROS[key] : undefined;
    return fn ? fn(String(query ?? '')) : null;
}
export function getSupportedSearchMacros() {
    return Object.keys(SEARCH_MACROS);
}
export function normalizeBrowserKey(key) {
    if (typeof key !== 'string' || !key.length)
        return 'Enter';
    if (key === ' ')
        return 'Space';
    if (!key.trim())
        return 'Space';
    return key
        .split('+')
        .map(part => {
        if (part === ' ')
            return 'Space';
        const trimmed = part.trim();
        return KEY_MODIFIER_ALIASES.get(trimmed.toLowerCase()) ?? trimmed;
    })
        .join('+');
}
export function visibleSelectorCandidate(selector) {
    if (typeof selector !== 'string')
        return null;
    const trimmed = selector.trim();
    if (!trimmed || trimmed.includes(',') || trimmed.includes(':visible'))
        return null;
    return `${trimmed}:visible`;
}
export function selectorValidationError(selector) {
    if (selector === undefined || selector === null)
        return null;
    if (typeof selector !== 'string' || selector.trim() === '')
        return 'selector must be a non-empty string';
    if (/^text\s*\(/i.test(selector))
        return 'Invalid text selector syntax. Use text=... or a valid CSS selector.';
    const stack = [];
    let quote = null;
    let escaped = false;
    const pairs = { ')': '(', ']': '[', '}': '{' };
    for (const ch of selector) {
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            escaped = true;
            continue;
        }
        if (quote) {
            if (ch === quote)
                quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '(' || ch === '[' || ch === '{')
            stack.push(ch);
        if (ch === ')' || ch === ']' || ch === '}') {
            if (stack.pop() !== pairs[ch])
                return `Invalid selector syntax: ${selector}`;
        }
    }
    if (quote || stack.length > 0)
        return `Invalid selector syntax: ${selector}`;
    return null;
}
const SUPPORTED_SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'null']);
export function validateExtractSchema(schema) {
    if (!schema || typeof schema !== 'object') {
        return { ok: false, error: 'schema must be an object' };
    }
    const candidate = schema;
    if (candidate.type !== 'object') {
        return { ok: false, error: 'top-level schema must have type: object' };
    }
    if (!candidate.properties || typeof candidate.properties !== 'object' || Array.isArray(candidate.properties)) {
        return { ok: false, error: 'schema must have a properties object' };
    }
    for (const [prop, def] of Object.entries(candidate.properties)) {
        if (!def || typeof def !== 'object') {
            return { ok: false, error: `property "${prop}" must be an object` };
        }
        const propDef = def;
        if (propDef.type && !SUPPORTED_SCHEMA_TYPES.has(propDef.type)) {
            return { ok: false, error: `property "${prop}" has unsupported type "${propDef.type}"` };
        }
    }
    return { ok: true };
}
function boundedFiniteInteger(value, fallback, min, max) {
    const numeric = typeof value === 'string' && !value.trim() ? Number.NaN : Number(value ?? fallback);
    const base = Number.isFinite(numeric) ? Math.floor(numeric) : fallback;
    return Math.max(min, Math.min(max, base));
}
function coerceSchemaValue(raw, type) {
    if (raw == null)
        return null;
    if (type === 'string' || !type)
        return String(raw).trim();
    if (type === 'number') {
        const n = parseFloat(String(raw).replace(/[^0-9.eE+-]/g, ''));
        return Number.isFinite(n) ? n : null;
    }
    if (type === 'integer') {
        const n = parseInt(String(raw).replace(/[^0-9-]/g, ''), 10);
        return Number.isFinite(n) ? n : null;
    }
    if (type === 'boolean') {
        const s = String(raw).toLowerCase().trim();
        if (s === 'true' || s === 'yes' || s === '1')
            return true;
        if (s === 'false' || s === 'no' || s === '0')
            return false;
        return null;
    }
    return raw;
}
export function extractDeterministic(options) {
    const check = validateExtractSchema(options.schema);
    if (!check.ok)
        throw new Error(check.error ?? 'Invalid extraction schema');
    const result = Object.create(null);
    for (const [prop, def] of Object.entries(options.schema.properties)) {
        if (prop === '__proto__' || prop === 'constructor' || prop === 'prototype')
            continue;
        const refId = def['x-ref'];
        let value = null;
        if (refId) {
            const info = options.refs.get(refId);
            const raw = info?.name ? info.name : null;
            if (raw != null) {
                value = def.type && def.type !== 'object' ? coerceSchemaValue(raw, def.type) : raw;
            }
        }
        if (value == null && Array.isArray(options.schema.required) && options.schema.required.includes(prop)) {
            throw new Error(`required property "${prop}" could not be extracted (x-ref=${refId || 'n/a'})`);
        }
        result[prop] = value;
    }
    return { ...result };
}
export function attachStructureRefs(structure, refs) {
    if (!structure || !(refs instanceof Map))
        return structure;
    const refByRoleAndName = new Map();
    for (const [ref, info] of refs) {
        refByRoleAndName.set(`${info.role}:${info.name}:${info.nth}`, ref);
    }
    const assign = (control, role) => {
        if (!control?.label)
            return;
        const ref = refByRoleAndName.get(`${role}:${control.label}:0`);
        if (ref)
            control.ref = ref;
    };
    for (const form of structure.forms || []) {
        for (const field of form.fields || [])
            assign(field, field.role);
        for (const control of form.submitControls || [])
            assign(control, 'button');
    }
    return structure;
}
export function isDeadContextError(err) {
    const msg = errorMessage(err);
    const lower = msg.toLowerCase();
    return msg.includes('Target page, context or browser has been closed')
        || lower.includes('browser has been closed')
        || lower.includes('target closed')
        || lower.includes('session closed')
        || lower.includes('connection closed')
        || msg.includes('Context closed')
        || msg.includes('Browser closed');
}
export function isExecutionContextDestroyedError(err) {
    const msg = errorMessage(err);
    const lower = msg.toLowerCase();
    return msg.includes('Execution context was destroyed')
        || msg.includes('Cannot find context with specified id')
        || lower.includes('frame was detached');
}
export function isRecoverableNavigationAbortError(err) {
    const lower = errorMessage(err).toLowerCase();
    return lower.includes('net::err_aborted')
        || lower.includes('frame was detached')
        || lower.includes('navigation interrupted');
}
export function isNavigationTimeoutError(err) {
    const lower = errorMessage(err).toLowerCase();
    return lower.includes('timeout') && (lower.includes('exceeded') || lower.includes('timed out'));
}
const NON_DOMAIN_DOTTED_EXTS = new Set([
    'js', 'ts', 'tsx', 'jsx', 'mjs', 'cjs', 'py', 'json', 'md', 'css', 'scss',
    'yml', 'yaml', 'toml', 'rs', 'java', 'cpp', 'hpp', 'c', 'h', 'sh', 'env',
    'txt', 'log', 'lock', 'csv', 'xml', 'sql', 'pdf', 'png', 'jpg', 'jpeg',
    'svg', 'zip', 'tar', 'gz', 'exe', 'dmg', 'apk'
]);
function looksLikeSchemelessPublicUrl(trimmed) {
    if (!trimmed.includes('.') || /\s/.test(trimmed))
        return false;
    const slashIdx = trimmed.indexOf('/');
    const queryIdx = trimmed.indexOf('?');
    const hashIdx = trimmed.indexOf('#');
    let hostEnd = trimmed.length;
    if (slashIdx >= 0)
        hostEnd = Math.min(hostEnd, slashIdx);
    if (queryIdx >= 0)
        hostEnd = Math.min(hostEnd, queryIdx);
    if (hashIdx >= 0)
        hostEnd = Math.min(hostEnd, hashIdx);
    const hostPort = trimmed.slice(0, hostEnd);
    const hasExplicitPathOrPort = hostEnd < trimmed.length || /:\d{1,5}$/.test(hostPort);
    const host = hostPort.replace(/:\d{1,5}$/, '').toLowerCase();
    if (!host || host.startsWith('.') || host.endsWith('.') || host.includes('..'))
        return false;
    if (/^\d+(?:\.\d+){3}$/.test(host))
        return true; // IPv4 literal
    if (!hasExplicitPathOrPort) {
        // Reject version strings like "v1.20.138" or "1.2.3"
        if (/^v?\d+(?:\.\d+)+$/i.test(host))
            return false;
        const tld = host.slice(host.lastIndexOf('.') + 1);
        if (!/^[a-z]{2,24}$/.test(tld) && !/^xn--[a-z0-9-]{2,}$/.test(tld))
            return false;
        if (NON_DOMAIN_DOTTED_EXTS.has(tld) && host.split('.').length === 2)
            return false;
    }
    return true;
}
export function classifyBrowserNavigationInput(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed)
        return { kind: 'url', url: '' };
    if (trimmed.startsWith('@')) {
        const spaceIdx = trimmed.indexOf(' ');
        const macro = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
        const query = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();
        const expanded = expandSearchMacro(macro, query);
        if (expanded)
            return { kind: 'url', url: expanded };
    }
    const hasExplicitScheme = /^[A-Za-z][A-Za-z\d+.-]*:(?!\d+(?:[/?#]|$))/.test(trimmed);
    if (hasExplicitScheme)
        return { kind: 'url', url: trimmed };
    const lower = trimmed.toLowerCase();
    const isLocal = lower.startsWith('localhost')
        || lower.startsWith('127.0.0.1')
        || lower.startsWith('[::1]');
    if (isLocal) {
        return { kind: 'url', url: `http://${trimmed}` };
    }
    if (looksLikeSchemelessPublicUrl(trimmed)) {
        return { kind: 'url', url: `https://${trimmed}` };
    }
    const fallbackUrl = expandSearchMacro('@duckduckgo_search', trimmed)
        || `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
    return { kind: 'search', query: trimmed, fallbackUrl };
}
export function resolveBrowserNavigationInput(raw) {
    const classified = classifyBrowserNavigationInput(raw);
    return classified.kind === 'url' ? classified.url : classified.fallbackUrl;
}
const CHROMIUM_VARIATION_ARTIFACTS = [
    'Variations',
    'VariationsSeedV2',
    'VariationsSafeSeedV2',
    'Local State'
];
const CHROMIUM_SINGLETON_ARTIFACTS = [
    'SingletonLock',
    'SingletonSocket',
    'SingletonCookie'
];
function isPosixPidConfirmedDead(pid) {
    if (!Number.isInteger(pid) || pid <= 1)
        return false;
    try {
        process.kill(pid, 0);
        return false;
    }
    catch (err) {
        const code = err?.code;
        return code === 'ESRCH';
    }
}
/**
 * Remove stale Chromium SingletonLock/Socket/Cookie entries left behind when a
 * previous browser process crashed or was SIGKILL'd. Never removes a lock owned
 * by a still-running PID.
 */
export async function cleanupStaleChromiumSingletonLock(profileDir, pidDeadCheck = isPosixPidConfirmedDead) {
    if (!profileDir || typeof profileDir !== 'string' || process.platform === 'win32')
        return false;
    const lockPath = path.join(profileDir, 'SingletonLock');
    let target;
    try {
        target = await fs.readlink(lockPath);
    }
    catch {
        return false;
    }
    const dashIdx = target.lastIndexOf('-');
    if (dashIdx === -1)
        return false;
    const pid = Number.parseInt(target.slice(dashIdx + 1), 10);
    if (!Number.isInteger(pid) || pid <= 1 || !pidDeadCheck(pid))
        return false;
    for (const name of CHROMIUM_SINGLETON_ARTIFACTS) {
        await fs.rm(path.join(profileDir, name), { recursive: true, force: true }).catch(() => { });
    }
    return true;
}
/**
 * Remove stale root-level Chromium Finch field-trial seeds and dead singleton
 * locks before launching a persistent profile. Google Chrome v130+ activates
 * downloaded Finch experiments on subsequent launches that deadlock CDP Fetch
 * interception (`context.route`) on redirect chains (e.g. `google.com` ->
 * `www.google.com`). Removing only the root variation seeds, `Local State`,
 * and confirmed-dead singleton locks preserves 100% of `Default/` user cookies,
 * storage, sessions, and history across macOS, Windows, and Linux.
 */
export async function sanitizeChromiumProfileForLaunch(profileDir) {
    if (!profileDir || typeof profileDir !== 'string')
        return;
    await cleanupStaleChromiumSingletonLock(profileDir);
    for (const name of CHROMIUM_VARIATION_ARTIFACTS) {
        await fs.rm(path.join(profileDir, name), { recursive: true, force: true }).catch(() => { });
    }
}
const CAUSYNE_BROWSER_START_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>New Tab</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; width: 100%; height: 100%;
    background: #141614; color: #e7ebe5;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    display: flex; align-items: center; justify-content: center;
  }
  .wrap { width: min(560px, 90vw); display: flex; flex-direction: column; gap: 18px; align-items: center; }
  .title { font-size: 20px; font-weight: 500; letter-spacing: -0.02em; color: #f0f3ee; margin: 0; }
  form { width: 100%; display: flex; gap: 8px; }
  input[type="search"] {
    flex: 1; height: 42px; padding: 0 14px; border-radius: 10px;
    border: 1px solid #2b302b; background: #1c201c; color: #f0f3ee; font-size: 14px; outline: none;
  }
  input[type="search"]:focus { border-color: #9be15d; }
  button {
    height: 42px; padding: 0 18px; border-radius: 10px; border: none;
    background: #e9eee6; color: #141614; font-size: 13.5px; font-weight: 600; cursor: pointer;
  }
  button:hover { background: #ffffff; }
  .links { width: 100%; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
  .tile {
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
    padding: 14px 8px; border-radius: 10px; border: 1px solid #262b26; background: #1a1d1a;
    color: #d6dcd4; text-decoration: none; font-size: 13px; font-weight: 500;
  }
  .tile:hover { border-color: #3e473e; background: #222622; color: #ffffff; }
  .host { font-size: 11px; color: #7e887b; font-weight: 400; }
</style>
</head>
<body>
  <main class="wrap">
    <h1 class="title">Causyne Browser</h1>
    <form action="https://www.bing.com/search" method="GET">
      <input type="search" name="q" placeholder="Search or enter URL" autocomplete="off" autofocus>
      <button type="submit">Search</button>
    </form>
    <nav class="links" aria-label="Quick links">
      <a class="tile" href="https://www.google.com/"><span>Google</span><span class="host">google.com</span></a>
      <a class="tile" href="https://www.youtube.com/"><span>YouTube</span><span class="host">youtube.com</span></a>
      <a class="tile" href="https://github.com/"><span>GitHub</span><span class="host">github.com</span></a>
      <a class="tile" href="https://en.wikipedia.org/"><span>Wikipedia</span><span class="host">wikipedia.org</span></a>
    </nav>
  </main>
</body>
</html>`;
export function isPageCrashedError(err) {
    const msg = errorMessage(err);
    return msg.includes('Page crashed')
        || msg.includes('Target crashed')
        || msg.includes('crashed page');
}
export class BrowserCapabilityError extends Error {
    requiresConsent;
    constructor(message, requiresConsent = false) {
        super(message);
        this.name = 'BrowserCapabilityError';
        this.requiresConsent = requiresConsent;
    }
}
export class BrowserBatchError extends Error {
    completedActions;
    failedActionIndex;
    failedActionType;
    constructor(error, completedActions, index, actionType) {
        super(`Browser action ${index + 1} (${actionType}) failed: ${errorMessage(error)}`);
        this.name = 'BrowserBatchError';
        this.completedActions = [...completedActions];
        this.failedActionIndex = index;
        this.failedActionType = actionType;
    }
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function boundedText(value, limit = MAX_EXTRACT_CHARS) {
    const text = String(value ?? '').replace(/\u0000/g, '');
    return text.length > limit ? `${text.slice(0, limit)}\n\n[Browser output truncated at ${limit} characters]` : text;
}
function isWithin(root, candidate) {
    const relative = path.relative(root, candidate);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
function matchAriaNodeLine(line) {
    const dashIdx = line.indexOf('-');
    if (dashIdx === -1)
        return null;
    for (let i = 0; i < dashIdx; i++) {
        const ch = line.charCodeAt(i);
        if (ch !== 32 && ch !== 9)
            return null;
    }
    let rest = line.slice(dashIdx + 1).trim();
    if (!rest)
        return null;
    // Playwright ariaSnapshot wraps YAML items containing colons in single quotes: - 'button "Count: 2"'
    if (rest.startsWith("'")) {
        const closingQuote = rest.endsWith("':") ? rest.length - 2 : (rest.endsWith("'") ? rest.length - 1 : -1);
        if (closingQuote > 1) {
            rest = rest.slice(1, closingQuote).replace(/''/g, "'");
        }
    }
    const rolePrefix = rest.match(/^([a-z][\w-]*)/i);
    if (!rolePrefix)
        return null;
    const role = (rolePrefix[1] ?? '').toLowerCase();
    let cursor = rolePrefix[0].length;
    while (cursor < rest.length && (rest[cursor] === ' ' || rest[cursor] === '\t'))
        cursor += 1;
    let name = '';
    if (rest[cursor] === '"') {
        cursor += 1;
        let out = '';
        while (cursor < rest.length) {
            const ch = rest[cursor];
            if (ch === '\\' && cursor + 1 < rest.length) {
                const next = rest[cursor + 1];
                if (next === '"' || next === '\\') {
                    out += next;
                    cursor += 2;
                    continue;
                }
            }
            if (ch === '"')
                break;
            out += ch;
            cursor += 1;
        }
        name = out;
    }
    return { role, name };
}
export function parseAriaRefs(snapshot) {
    const refs = new Map();
    const seen = new Map();
    let counter = 1;
    for (const line of String(snapshot ?? '').split('\n')) {
        if (counter > MAX_SNAPSHOT_NODES)
            break;
        const parsed = matchAriaNodeLine(line);
        if (!parsed)
            continue;
        const { role, name } = parsed;
        if (name && SKIP_PATTERNS.some(pattern => pattern.test(name)))
            continue;
        if (!INTERACTIVE_ROLES.has(role))
            continue;
        const key = `${role}:${name}`;
        const nth = seen.get(key) ?? 0;
        seen.set(key, nth + 1);
        refs.set(`e${counter++}`, { role, name, nth });
    }
    return refs;
}
export function annotateAriaSnapshot(snapshot, refs) {
    const queues = new Map();
    for (const [id, ref] of refs) {
        if (ref.frameName || ref.frameUrl)
            continue;
        const key = `${ref.role}:${ref.name}`;
        queues.set(key, [...(queues.get(key) ?? []), id]);
    }
    return String(snapshot ?? '').split('\n').map(line => {
        const parsed = matchAriaNodeLine(line);
        if (!parsed)
            return line;
        const { role, name } = parsed;
        if (name && SKIP_PATTERNS.some(pattern => pattern.test(name)))
            return line;
        const key = `${role}:${name}`;
        const id = queues.get(key)?.shift();
        return id ? `${line} [${id}]` : line;
    }).join('\n');
}
const PAGE_STRUCTURE_EXTRACT_SCRIPT = `(() => {
  const MAX_FORMS = 20;
  const MAX_FIELDS_PER_FORM = 30;
  const MAX_TABLES = 20;
  const MAX_ROWS_PER_TABLE = 50;
  const MAX_CELLS_PER_ROW = 30;
  const MAX_CELL_CHARS = 200;
  const MAX_OPTIONS_PER_SELECT = 30;
  const MAX_LABEL_CHARS = 150;
  const SENSITIVE_FIELD_RE = /password|passwd|pwd|secret|token|api[_-]?key|ssn|credit|card|cvv|cvc/i;

  function trunc(str, max) {
    if (!str) return '';
    const s = String(str).replace(/\\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0;
  }

  function resolveLabel(el) {
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) return trunc(ariaLabel, MAX_LABEL_CHARS);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy
        .split(/\\s+/)
        .map(id => document.getElementById(id)?.textContent || '')
        .join(' ')
        .trim();
      if (text) return trunc(text, MAX_LABEL_CHARS);
    }
    if (el.id) {
      const escapedId = String(el.id).replace(/"/g, '\\\\"');
      const byFor = document.querySelector('label[for="' + escapedId + '"]');
      if (byFor) return trunc(byFor.textContent, MAX_LABEL_CHARS);
    }
    const parentLabel = el.closest('label');
    if (parentLabel) {
      const clone = parentLabel.cloneNode(true);
      clone.querySelectorAll('input,select,textarea,button').forEach(node => node.remove());
      const text = clone.textContent?.trim();
      if (text) return trunc(text, MAX_LABEL_CHARS);
    }
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) return trunc(placeholder, MAX_LABEL_CHARS);
    const title = el.getAttribute('title');
    if (title) return trunc(title, MAX_LABEL_CHARS);
    return null;
  }

  function inferRole(el, tag, type) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'search') return 'searchbox';
      if (type === 'number') return 'spinbutton';
      if (type === 'range') return 'slider';
      return 'textbox';
    }
    return null;
  }

  function extractField(el) {
    const tag = (el.tagName || '').toLowerCase();
    const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : tag;
    if (type === 'hidden') return null;
    if (!isVisible(el)) return null;
    const name = el.getAttribute('name') || null;
    const id = el.id || null;
    const label = resolveLabel(el);
    const role = inferRole(el, tag, type);
    const accessibleName = trunc(
      el.getAttribute('aria-label') || label || el.value || el.textContent || '',
      MAX_LABEL_CHARS
    ) || null;
    const isSensitive = type === 'password'
      || SENSITIVE_FIELD_RE.test(name || '')
      || SENSITIVE_FIELD_RE.test(id || '')
      || SENSITIVE_FIELD_RE.test(el.getAttribute('autocomplete') || '');
    const field = { tag, type };
    if (name) field.name = trunc(name, 80);
    if (id) field.id = trunc(id, 80);
    if (label) field.label = label;
    if (role) field.role = role;
    if (accessibleName) field._accessibleName = accessibleName;
    const placeholder = el.getAttribute('placeholder');
    if (placeholder && placeholder !== label) field.placeholder = trunc(placeholder, MAX_LABEL_CHARS);
    if (el.required || el.getAttribute('aria-required') === 'true') field.required = true;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') field.disabled = true;
    if (el.readOnly) field.readOnly = true;
    if (type === 'checkbox' || type === 'radio') {
      field.checked = Boolean(el.checked);
      if (el.value && el.value !== 'on') field.value = trunc(el.value, 100);
    } else if (tag === 'select') {
      const opts = Array.from(el.options || []).slice(0, MAX_OPTIONS_PER_SELECT).map(o => ({
        value: trunc(o.value, 100),
        text: trunc(o.text, 100),
        ...(o.selected ? { selected: true } : {})
      }));
      field.options = opts;
      if ((el.options || []).length > MAX_OPTIONS_PER_SELECT) field.optionsTruncated = true;
    } else if (tag === 'button' || type === 'submit' || type === 'button' || type === 'reset') {
      const btnText = trunc(el.textContent || el.value || '', 100);
      if (btnText) field.text = btnText;
    } else if (isSensitive) {
      field.value = el.value ? '[REDACTED]' : '';
      field.redacted = true;
    } else if (typeof el.value === 'string' && el.value.length > 0) {
      field.value = trunc(el.value, MAX_CELL_CHARS);
    }
    return field;
  }

  const formEls = Array.from(document.querySelectorAll('form'));
  const forms = [];
  const seenControls = new Set();

  for (const formEl of formEls.slice(0, MAX_FORMS)) {
    const controls = Array.from(formEl.querySelectorAll('input, select, textarea, button'));
    controls.forEach(c => seenControls.add(c));
    const fields = [];
    for (const ctrl of controls) {
      if (fields.length >= MAX_FIELDS_PER_FORM) break;
      const f = extractField(ctrl);
      if (f) fields.push(f);
    }
    if (fields.length === 0) continue;
    const formObj = { fields };
    if (formEl.id) formObj.id = trunc(formEl.id, 80);
    const fName = formEl.getAttribute('name') || formEl.getAttribute('aria-label');
    if (fName) formObj.name = trunc(fName, 100);
    const action = formEl.getAttribute('action');
    if (action) formObj.action = trunc(action, 200);
    const method = (formEl.getAttribute('method') || 'get').toUpperCase();
    formObj.method = method;
    if (controls.length > MAX_FIELDS_PER_FORM) formObj.fieldsTruncated = true;
    forms.push(formObj);
  }

  if (forms.length < MAX_FORMS) {
    const orphans = Array.from(document.querySelectorAll('input, select, textarea'))
      .filter(el => !seenControls.has(el));
    const orphanFields = [];
    for (const ctrl of orphans) {
      if (orphanFields.length >= MAX_FIELDS_PER_FORM) break;
      const f = extractField(ctrl);
      if (f) orphanFields.push(f);
    }
    if (orphanFields.length > 0) {
      forms.push({ implicit: true, fields: orphanFields });
    }
  }

  const tableEls = Array.from(document.querySelectorAll('table'));
  const tables = [];

  for (const tableEl of tableEls) {
    if (tables.length >= MAX_TABLES) break;
    if (!isVisible(tableEl)) continue;
    const allRows = Array.from(tableEl.querySelectorAll('tr'));
    if (allRows.length === 0) continue;
    let headers = [];
    const theadRow = tableEl.querySelector('thead tr');
    let bodyStartIdx = 0;
    if (theadRow) {
      headers = Array.from(theadRow.querySelectorAll('th, td'))
        .slice(0, MAX_CELLS_PER_ROW)
        .map(c => trunc(c.textContent, MAX_CELL_CHARS));
    } else {
      const firstRow = allRows[0];
      const ths = firstRow.querySelectorAll('th');
      if (ths.length > 0) {
        headers = Array.from(firstRow.querySelectorAll('th, td'))
          .slice(0, MAX_CELLS_PER_ROW)
          .map(c => trunc(c.textContent, MAX_CELL_CHARS));
        bodyStartIdx = 1;
      }
    }
    const bodyRowEls = theadRow
      ? Array.from(tableEl.querySelectorAll('tbody tr'))
      : allRows.slice(bodyStartIdx);
    const rows = [];
    for (const tr of bodyRowEls) {
      if (rows.length >= MAX_ROWS_PER_TABLE) break;
      const cells = Array.from(tr.querySelectorAll('td, th'))
        .slice(0, MAX_CELLS_PER_ROW)
        .map(c => trunc(c.textContent, MAX_CELL_CHARS));
      if (cells.length === 0 || cells.every(c => c === '')) continue;
      if (headers.length > 0 && headers.some(Boolean)) {
        const obj = Object.create(null);
        cells.forEach((val, idx) => {
          const rawKey = headers[idx] || ('col_' + (idx + 1));
          const key = (rawKey === '__proto__' || rawKey === 'constructor' || rawKey === 'prototype')
            ? ('col_' + (idx + 1))
            : rawKey;
          obj[key] = val;
        });
        rows.push(Object.assign({}, obj));
      } else {
        rows.push(cells);
      }
    }
    if (headers.length === 0 && rows.length < 2) continue;
    const tableObj = { headers, rows, rowCount: bodyRowEls.length };
    if (tableEl.id) tableObj.id = trunc(tableEl.id, 80);
    const caption = tableEl.querySelector('caption')?.textContent || tableEl.getAttribute('aria-label');
    if (caption) tableObj.caption = trunc(caption, MAX_LABEL_CHARS);
    if (bodyRowEls.length > MAX_ROWS_PER_TABLE) tableObj.rowsTruncated = true;
    tables.push(tableObj);
  }

  return { forms, tables };
})()`;
export async function extractPageStructure(page) {
    try {
        const raw = await page.evaluate(PAGE_STRUCTURE_EXTRACT_SCRIPT);
        if (!raw || typeof raw !== 'object' || !Array.isArray(raw.forms) || !Array.isArray(raw.tables)) {
            return null;
        }
        if (raw.forms.length === 0 && raw.tables.length === 0) {
            return null;
        }
        return raw;
    }
    catch {
        return null;
    }
}
const SEARCH_EXTRACT_SCRIPT = `(() => {
  const text = value => String(value || '').replace(/\\s+/g, ' ').trim();
  const candidates = [
    ...document.querySelectorAll('#rso h3, #search h3, li.b_algo h2, article h2, a.result__a')
  ];
  const seen = new Set();
  const results = [];
  for (const heading of candidates) {
    const anchor = heading.matches('a[href]') ? heading : heading.closest('a[href]');
    if (!anchor || !anchor.href) continue;
    let href = anchor.href;
    try {
      const parsed = new URL(href, document.baseURI);
      if (parsed.hostname.includes('google.') && parsed.pathname === '/url') {
        href = parsed.searchParams.get('q') || parsed.searchParams.get('url') || href;
      }
      if (/(^|\\.)duckduckgo\\.com$/i.test(parsed.hostname) && parsed.pathname.startsWith('/l/')) {
        href = parsed.searchParams.get('uddg') || href;
      }
      const clean = new URL(href, document.baseURI);
      if (!/^https?:$/.test(clean.protocol) || seen.has(clean.href)) continue;
      if (/^(www\\.)?(google|bing|duckduckgo)\\./i.test(clean.hostname)) continue;
      seen.add(clean.href);
      href = clean.href;
    } catch { continue; }
    const title = text(heading.textContent);
    if (!title) continue;
    const block = heading.closest('.MjjYud, .g, li.b_algo, article, .result') || anchor.parentElement?.parentElement;
    let snippet = '';
    if (block) {
      const snippetNode = block.querySelector('.VwiC3b, .b_caption p, .result__snippet, [data-sncf]');
      snippet = text(snippetNode?.textContent || '');
      if (!snippet) snippet = text(block.textContent).replace(title, '').slice(0, 500);
    }
    results.push({ title: title.slice(0, 300), url: href, snippet: snippet.slice(0, 500) });
    if (results.length >= ${MAX_SEARCH_RESULTS}) break;
  }
  return results;
})()`;
const LINKS_EXTRACT_SCRIPT = `(opts) => {
  const scope = opts && opts.selector ? document.querySelector(opts.selector) : document;
  if (!scope) return { links: [], totalLinks: 0 };
  const anchors = scope.querySelectorAll('a[href]');
  const seen = new Set();
  const links = [];
  const start = (opts && opts.offset) || 0;
  const max = (opts && opts.limit) || 50;
  let totalLinks = 0;
  for (const a of anchors) {
    let href;
    try {
      href = new URL(a.getAttribute('href'), document.baseURI).href;
    } catch {
      continue;
    }
    if (!href.startsWith('http://') && !href.startsWith('https://')) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    const text = (a.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 200);
    if (totalLinks >= start && links.length < max) links.push({ url: href, text: text || undefined });
    totalLinks++;
  }
  return { links, totalLinks };
}`;
export const IMAGES_EXTRACT_SCRIPT = `(opts) => {
  const max = Math.min(Math.max(Number(opts && opts.limit) || 100, 1), 300);
  const imgs = Array.from(document.querySelectorAll('img'));
  const seen = new Set();
  const out = [];
  for (const img of imgs) {
    const src = img.currentSrc || img.src || '';
    if (!src || src.length > 4096 || seen.has(src)) continue;
    let parsed;
    try { parsed = new URL(src, document.baseURI); } catch { continue; }
    if (!['http:', 'https:', 'blob:'].includes(parsed.protocol) || parsed.username || parsed.password) continue;
    const width = Number(img.naturalWidth || img.width || 0);
    const height = Number(img.naturalHeight || img.height || 0);
    seen.add(src);
    out.push({
      src,
      alt: (img.alt || '').trim().slice(0, 200) || undefined,
      width,
      height
    });
    if (out.length >= max) break;
  }
  return out;
}`;
const CONSENT_DISMISS_SELECTORS = [
    '#onetrust-accept-btn-handler',
    '.onetrust-close-btn-handler',
    '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
    '#CybotCookiebotDialogBodyButtonAccept',
    '[data-testid="cookie-policy-dialog-accept-button"]',
    'button[id*="cookie"][id*="accept" i]',
    'button[class*="cookie"][class*="accept" i]',
    'button[aria-label*="Accept all" i]',
    'button[aria-label*="Accept cookies" i]'
];
const WAIT_FOR_PAGE_READY_SCRIPT = `(() => {
  return new Promise(resolve => {
    if (document.readyState === 'complete') {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
    } else {
      window.addEventListener('load', () => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
      }, { once: true });
      setTimeout(() => resolve(false), 3000);
    }
  });
})()`;
export class CausyneBrowser {
    workspace;
    workspacePreview = new WorkspacePreview();
    ensureBrowserCapability;
    loadBrowserEngine;
    resolveRuntime;
    customResolveRuntime;
    profileDirectory;
    pinnedProfileDirectory;
    queuedOperations = 0;
    visible;
    enginePreference = 'auto';
    activeEngine = null;
    validateUrl;
    session = null;
    directChromium = null;
    directCdpBrowser = null;
    starting = null;
    operationTail = Promise.resolve();
    tabs = new Map();
    activeTabId = null;
    idleTimer = null;
    idleGeneration = 0;
    securedPages = new WeakSet();
    pageStates = new WeakMap();
    contextRouteInstalled = false;
    approvedLoopbackOrigins = new Set();
    pendingLocalNavigation = null;
    lastTarget = null;
    streamListeners = new Set();
    cdpSession = null;
    cdpPage = null;
    cdpFrameHandler = null;
    streamMode = 'idle';
    adaptiveTimer = null;
    metaSyncTimer = null;
    adaptiveInFlight = false;
    recentFrameTimestamps = [];
    cachedTabSummaries = [];
    cachedUrl = '';
    cachedTitle = '';
    cachedWidth = 1280;
    cachedHeight = 800;
    sessionClosed = false;
    streamAttachInFlight = null;
    streamAttachPending = false;
    cdpViewportW = 0;
    cdpViewportH = 0;
    inputTail = Promise.resolve();
    lastHumanAction = null;
    lastHumanActionAt = 0;
    constructor(options = {}) {
        this.workspace = canonicalWorkspacePath(options.workspace ?? process.cwd());
        this.ensureBrowserCapability = options.ensureBrowserCapability ?? (() => ensureCapability('browser'));
        this.loadBrowserEngine = options.loadBrowserEngine ?? (async () => await loadCapabilityPackage('camoufox-js'));
        this.customResolveRuntime = options.resolveRuntime !== undefined;
        this.resolveRuntime = options.resolveRuntime ?? resolveBrowserRuntime;
        this.pinnedProfileDirectory = options.profileDirectory !== undefined;
        this.profileDirectory = path.resolve(options.profileDirectory ?? workspaceProfileDirectory(this.workspace));
        this.visible = options.visible ?? process.env.CAUSYNE_BROWSER_VISIBLE === '1';
        this.validateUrl = options.validateUrl ?? assertBrowserNavigableUrl;
    }
    setWorkspace(workspace) {
        if (!workspace || typeof workspace !== 'string')
            return;
        const next = canonicalWorkspacePath(workspace);
        if (next === this.workspace)
            return;
        if (this.session || this.starting || this.queuedOperations > 0) {
            throw new Error('Cannot switch the workspace of an active browser session; use a workspace-scoped browser');
        }
        if (this.pinnedProfileDirectory) {
            throw new Error('Cannot switch workspaces with an explicitly configured browser profile');
        }
        this.workspacePreview.clear();
        this.lastTarget = null;
        this.approvedLoopbackOrigins.clear();
        this.pendingLocalNavigation = null;
        this.workspace = next;
        this.profileDirectory = workspaceProfileDirectory(next);
    }
    getWorkspace() {
        return this.workspace;
    }
    async enqueueOperation(operation, signal) {
        if (signal?.aborted) {
            throw new Error('Browser operation aborted.');
        }
        this.queuedOperations++;
        const previous = this.operationTail;
        let release;
        this.operationTail = new Promise(resolve => { release = resolve; });
        try {
            if (signal) {
                await new Promise((resolve, reject) => {
                    const onAbort = () => {
                        reject(new Error('Browser operation aborted while waiting in queue.'));
                    };
                    if (signal.aborted) {
                        onAbort();
                        return;
                    }
                    signal.addEventListener('abort', onAbort, { once: true });
                    previous.then(() => {
                        signal.removeEventListener('abort', onAbort);
                        resolve();
                    }, () => {
                        signal.removeEventListener('abort', onAbort);
                        resolve();
                    });
                });
            }
            else {
                await previous;
            }
            if (signal?.aborted) {
                throw new Error('Browser operation aborted.');
            }
            return await operation();
        }
        finally {
            this.queuedOperations--;
            release();
        }
    }
    async run(actions, options = {}) {
        return this.enqueueOperation(() => this.runUnlocked(actions, options), options.signal);
    }
    async runUnlocked(actions, options = {}) {
        if (!Array.isArray(actions) || actions.length === 0 || actions.length > 40) {
            throw new Error('Browser actions must contain between 1 and 40 operations');
        }
        const activeWorkspace = options.workspace ? canonicalWorkspacePath(options.workspace) : this.workspace;
        if (activeWorkspace !== this.workspace) {
            throw new Error('Browser action workspace must match the isolated browser session workspace');
        }
        await this.start();
        const results = [];
        for (let index = 0; index < actions.length; index++) {
            const action = actions[index];
            try {
                results.push(await this.runAction(action, activeWorkspace));
            }
            catch (error) {
                try {
                    const isDeadOrCrashed = isDeadContextError(error)
                        || isPageCrashedError(error)
                        || isExecutionContextDestroyedError(error)
                        || isRecoverableNavigationAbortError(error);
                    const isReplaySafe = [
                        'goto', 'open', 'navigate', 'preview', 'snapshot', 'scrape',
                        'readPage', 'read_page', 'console', 'network', 'search',
                        'links', 'images', 'extract', 'listTabs', 'list_tabs',
                        'newTab', 'new_tab', 'viewport', 'reload', 'refresh'
                    ].includes(action.type);
                    if (isDeadOrCrashed && isReplaySafe) {
                        await this.close();
                        await this.start();
                        results.push(await this.runAction(action, activeWorkspace));
                    }
                    else {
                        if (isDeadContextError(error) || isPageCrashedError(error)) {
                            await this.close().catch(() => { });
                        }
                        throw error;
                    }
                }
                catch (finalError) {
                    throw new BrowserBatchError(finalError, results, index, action.type);
                }
            }
        }
        this.touch();
        if (this.streamListeners.size > 0 && this.isSessionHealthy()) {
            void this.notifyLiveStreamAfterMutation().catch(() => { });
        }
        return results;
    }
    async search(query, options = {}) {
        return this.enqueueOperation(async () => {
            try {
                return await this.searchUnlocked(query, options);
            }
            finally {
                if (this.session)
                    this.touch();
            }
        });
    }
    /**
     * Perform a fast organic web search using Causyne's public search providers
     * first (avoiding search-engine anti-bot gates), then render the clickable
     * dark results page directly inside the live shared browser tab.
     */
    async searchAndDisplay(query, options = {}) {
        return this.enqueueOperation(async () => {
            try {
                if (typeof query !== 'string')
                    throw new Error('Browser search query must be a string');
                const cleaned = query.trim();
                if (!cleaned || cleaned.length > 1_000)
                    throw new Error('Search query must contain 1-1000 characters');
                await this.start();
                let state;
                if (options.newTab) {
                    state = await this.createTab();
                }
                else {
                    state = await this.activeTab();
                }
                if (typeof options.width === 'number' && typeof options.height === 'number'
                    && options.width >= 320 && options.height >= 240
                    && typeof state.page.setViewportSize === 'function') {
                    const w = Math.max(320, Math.min(2560, Math.round(options.width)));
                    const h = Math.max(240, Math.min(1440, Math.round(options.height)));
                    await state.page.setViewportSize({ width: w, height: h }).catch(() => { });
                    this.cachedWidth = w;
                    this.cachedHeight = h;
                }
                let results = [];
                try {
                    results = (await searchPublicWeb(cleaned)).slice(0, MAX_SEARCH_RESULTS);
                }
                catch {
                    results = [];
                }
                if (results.length > 0 && typeof state.page.setContent === 'function') {
                    const html = renderCausyneSearchResultsHtml(cleaned, results);
                    await state.page.setContent(html, { waitUntil: 'domcontentloaded' });
                    this.lastTarget = null;
                    state.refs.clear();
                    state.lastSnapshot = '';
                    state.lastStructure = null;
                    state.cachedVisibleText = results.map((r, i) => `${i + 1}. ${r.title} (${r.url})\n${r.snippet}`).join('\n\n').slice(0, 2000);
                    await this.refreshCachedTabMetadata().catch(() => { });
                    void this.notifyLiveStreamAfterMutation().catch(() => { });
                    return results;
                }
                return await this.searchUnlocked(cleaned);
            }
            finally {
                if (this.session)
                    this.touch();
            }
        });
    }
    async searchUnlocked(query, options = {}) {
        if (typeof query !== 'string')
            throw new Error('Browser search query must be a string');
        const cleaned = query.trim();
        if (!cleaned || cleaned.length > 1_000)
            throw new Error('Search query must contain 1-1000 characters');
        const failures = [];
        try {
            await this.start();
            const state = await this.activeTab();
            const targets = [
                { engine: 'google', url: `https://www.google.com/search?q=${encodeURIComponent(cleaned)}` },
                { engine: 'duckduckgo', url: `https://duckduckgo.com/html/?q=${encodeURIComponent(cleaned)}` },
                { engine: 'bing', url: `https://www.bing.com/search?q=${encodeURIComponent(cleaned)}` }
            ];
            for (const target of targets) {
                try {
                    await this.navigate(state, target.url);
                    const gate = detectVerificationGate({
                        url: state.page.url(),
                        title: await this.safePageTitle(state.page),
                        visibleText: state.cachedVisibleText
                    });
                    if (gate.detected) {
                        failures.push(`${target.engine}: ${gate.provider || 'verification gate'}`);
                        continue;
                    }
                    const extracted = await state.page.evaluate(SEARCH_EXTRACT_SCRIPT);
                    if (Array.isArray(extracted) && extracted.length > 0) {
                        const safe = extracted.filter(result => typeof result?.url === 'string' && publicResultUrl(result.url));
                        if (safe.length > 0)
                            return safe.slice(0, MAX_SEARCH_RESULTS).map(result => ({ ...result, engine: target.engine }));
                    }
                    failures.push(`${target.engine}: no organic results`);
                }
                catch (error) {
                    failures.push(`${target.engine}: ${errorMessage(error)}`);
                }
            }
        }
        catch (browserErr) {
            failures.push(`browser_session: ${errorMessage(browserErr)}`);
        }
        if (options.skipPublicFallback) {
            throw new Error(`Rendered search providers exhausted. ${failures.join('; ')}`);
        }
        // High-reliability search fallback: query lightweight search providers (DuckDuckGo HTML / Bing RSS) directly
        try {
            const publicResults = await searchPublicWeb(cleaned);
            if (Array.isArray(publicResults) && publicResults.length > 0) {
                const bounded = publicResults.slice(0, MAX_SEARCH_RESULTS);
                if (this.isSessionHealthy()) {
                    try {
                        const state = await this.activeTab();
                        if (typeof state.page.setContent === 'function') {
                            await state.page.setContent(renderCausyneSearchResultsHtml(cleaned, bounded), { waitUntil: 'domcontentloaded' });
                            await this.refreshCachedTabMetadata().catch(() => { });
                            void this.notifyLiveStreamAfterMutation().catch(() => { });
                        }
                    }
                    catch { /* Non-fatal if browser closed concurrently. */ }
                }
                return bounded;
            }
            failures.push('public_web: no organic results');
        }
        catch (pubErr) {
            failures.push(`public_web: ${errorMessage(pubErr)}`);
        }
        throw new Error(`Search providers exhausted. ${failures.join('; ')}`);
    }
    async snapshot(offset = 0) {
        return this.enqueueOperation(() => this.snapshotUnlocked(offset));
    }
    async snapshotUnlocked(offset = 0) {
        await this.start();
        const state = await this.activeTab();
        await this.restoreLastTargetIfBlank(state);
        await this.captureSnapshotState(state);
        return {
            ...windowSnapshot(state.lastSnapshot, offset),
            tabId: state.id,
            url: state.page.url(),
            title: await this.safePageTitle(state.page),
            refsCount: state.refs.size,
            ...(state.lastStructure ? { structure: state.lastStructure } : {})
        };
    }
    async close() {
        this.idleGeneration++;
        this.sessionClosed = true;
        if (this.idleTimer)
            clearTimeout(this.idleTimer);
        this.idleTimer = null;
        await Promise.race([
            this.stopLiveStreamTransport(true).catch(() => { }),
            new Promise((resolve) => setTimeout(resolve, 1500))
        ]);
        const session = this.session;
        const directCdpBrowser = this.directCdpBrowser;
        const directChromium = this.directChromium;
        this.session = null;
        this.directCdpBrowser = null;
        this.directChromium = null;
        this.activeEngine = null;
        this.starting = null;
        this.tabs.clear();
        this.workspacePreview.clear();
        this.activeTabId = null;
        this.contextRouteInstalled = false;
        this.approvedLoopbackOrigins.clear();
        this.pendingLocalNavigation = null;
        this.securedPages = new WeakSet();
        this.pageStates = new WeakMap();
        this.cachedTabSummaries = [];
        this.cachedUrl = '';
        this.cachedTitle = '';
        this.cdpViewportW = 0;
        this.cdpViewportH = 0;
        this.lastHumanAction = null;
        this.lastHumanActionAt = 0;
        // Reset popped-out desktop visibility back to default headless embedded panel
        // so closing an external Chrome window never hijacks future embedded sessions.
        this.visible = process.env.CAUSYNE_BROWSER_VISIBLE === '1';
        if (directCdpBrowser) {
            await Promise.race([
                directCdpBrowser.close().catch(() => { }),
                new Promise((resolve) => setTimeout(resolve, 2000))
            ]);
        }
        else if (session) {
            await Promise.race([
                session.close().catch(() => { }),
                new Promise((resolve) => setTimeout(resolve, 3000))
            ]);
        }
        if (directChromium) {
            await Promise.race([
                directChromium.stop().catch(() => { }),
                new Promise((resolve) => setTimeout(resolve, 4000))
            ]);
        }
    }
    isActive() {
        return this.isSessionHealthy();
    }
    recordHumanAction(description) {
        const clean = String(description || '').trim().slice(0, 240);
        if (!clean)
            return;
        this.lastHumanAction = clean;
        this.lastHumanActionAt = Date.now();
    }
    /**
     * Synchronous, zero-side-effect snapshot of the live shared browser state for
     * agent prompt awareness. Never launches the browser when idle.
     */
    getLiveAwarenessContext() {
        if (!this.isSessionHealthy()) {
            return {
                active: false,
                visible: this.visible,
                engine: null,
                activeTabId: null,
                url: '',
                title: '',
                viewport: { width: this.cachedWidth, height: this.cachedHeight },
                tabs: [],
                lastHumanAction: null,
                recentErrors: [],
                networkErrorCount: 0,
                pageTextExcerpt: '',
                refsCount: 0
            };
        }
        const cachedTitleById = new Map();
        for (const item of this.cachedTabSummaries) {
            cachedTitleById.set(item.tabId, item.title);
        }
        const liveTabs = [];
        let activeTab = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
        if (activeTab && (activeTab.page.isClosed() || activeTab.crashed)) {
            activeTab = undefined;
        }
        for (const tab of this.tabs.values()) {
            if (tab.page.isClosed() || tab.crashed)
                continue;
            if (!activeTab)
                activeTab = tab;
            const liveUrl = tab.page.url();
            const title = cachedTitleById.get(tab.id) ?? (tab.id === activeTab.id ? this.cachedTitle : '');
            liveTabs.push({
                tabId: tab.id,
                url: liveUrl,
                title,
                active: tab.id === activeTab.id
            });
        }
        const activeUrl = activeTab ? activeTab.page.url() : this.cachedUrl;
        const activeTitle = activeTab
            ? (cachedTitleById.get(activeTab.id) || this.cachedTitle)
            : this.cachedTitle;
        const vp = activeTab && typeof activeTab.page.viewportSize === 'function'
            ? activeTab.page.viewportSize()
            : null;
        const recentErrors = [];
        let networkErrorCount = 0;
        if (activeTab) {
            for (const err of activeTab.runtimeErrors.slice(-5)) {
                recentErrors.push(err);
            }
            for (const net of (activeTab.networkEntries ?? [])) {
                if (net.failed || net.status >= 400) {
                    networkErrorCount += 1;
                }
            }
        }
        const humanRecent = this.lastHumanAction && (Date.now() - this.lastHumanActionAt) < 15 * 60_000
            ? this.lastHumanAction
            : null;
        return {
            active: liveTabs.length > 0,
            visible: this.visible,
            engine: this.activeEngine,
            activeTabId: activeTab?.id ?? null,
            url: activeUrl,
            title: activeTitle,
            viewport: {
                width: vp?.width ?? this.cachedWidth,
                height: vp?.height ?? this.cachedHeight
            },
            tabs: liveTabs,
            lastHumanAction: humanRecent,
            recentErrors,
            networkErrorCount,
            pageTextExcerpt: (activeTab?.cachedVisibleText || '').slice(0, 1200),
            refsCount: activeTab?.refs.size ?? 0
        };
    }
    /**
     * Rich structured page inspection for agent tool calls (`causyne-browser` MCP
     * and shared browser workflows): URL, title, media/video playback state,
     * visible page text, interactive accessibility tree, and runtime errors.
     */
    async inspectPageForAgent(options = {}) {
        return this.enqueueOperation(async () => {
            try {
                return await this.inspectPageForAgentUnlocked(options);
            }
            catch (error) {
                if (isDeadContextError(error) || isPageCrashedError(error)) {
                    await this.close();
                    return await this.inspectPageForAgentUnlocked(options);
                }
                throw error;
            }
        });
    }
    async inspectPageForAgentUnlocked(options = {}) {
        await this.start();
        let state;
        if (options.tabId) {
            const chosen = this.tabs.get(options.tabId);
            if (!chosen || chosen.page.isClosed() || chosen.crashed) {
                throw new Error(`Unknown or closed browser tab: ${options.tabId}`);
            }
            this.activeTabId = chosen.id;
            state = chosen;
        }
        else {
            state = await this.activeTab();
        }
        await this.restoreLastTargetIfBlank(state);
        const maxChars = Math.max(500, Math.min(24000, options.maxChars ?? 8000));
        const includeSnapshot = options.includeSnapshot !== false;
        if (includeSnapshot) {
            await this.captureSnapshotState(state);
        }
        await this.refreshCachedTabMetadata();
        const domInfo = await state.page.evaluate(`(() => {
      const rawText = (document.body && (document.body.innerText || document.body.textContent)) || '';
      const visibleText = rawText.replace(/\\r/g, '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${maxChars});
      const media = [];
      const nodes = document.querySelectorAll('video, audio');
      for (let i = 0; i < nodes.length && i < 6; i += 1) {
        const el = nodes[i];
        const tag = el.tagName.toLowerCase() === 'audio' ? 'audio' : 'video';
        const errMsg = el.error ? (el.error.message || ('MEDIA_ERR_' + el.error.code)) : '';
        media.push({
          tag,
          paused: Boolean(el.paused),
          ended: Boolean(el.ended),
          muted: Boolean(el.muted),
          currentTime: Number.isFinite(el.currentTime) ? Number(el.currentTime) : 0,
          duration: Number.isFinite(el.duration) ? Number(el.duration) : 0,
          width: Number(el.videoWidth || el.clientWidth || 0),
          height: Number(el.videoHeight || el.clientHeight || 0),
          readyState: Number(el.readyState || 0),
          error: String(errMsg || '')
        });
      }
      return { visibleText, media };
    })()`).catch(() => ({ visibleText: '', media: [] }));
        state.cachedVisibleText = domInfo.visibleText.slice(0, 2000);
        const vp = typeof state.page.viewportSize === 'function' ? state.page.viewportSize() : null;
        const snapWindow = includeSnapshot ? windowSnapshot(state.lastSnapshot, 0) : null;
        const pageUrl = state.page.url();
        const pageTitle = await this.safePageTitle(state.page);
        const verificationGate = detectVerificationGate({
            url: pageUrl,
            title: pageTitle,
            visibleText: domInfo.visibleText
        });
        return {
            tabId: state.id,
            url: pageUrl,
            title: pageTitle,
            engine: this.activeEngine,
            visible: this.visible,
            viewport: { width: vp?.width ?? this.cachedWidth, height: vp?.height ?? this.cachedHeight },
            refsCount: state.refs.size,
            snapshot: snapWindow ? snapWindow.text : '',
            visibleText: domInfo.visibleText,
            media: domInfo.media,
            runtimeErrors: [...state.runtimeErrors],
            tabs: [...this.cachedTabSummaries],
            ...(verificationGate.detected ? { verificationGate } : {})
        };
    }
    /**
     * Capture a live viewport frame buffer plus active media playback timestamp
     * for vision-capable agents inspecting the shared browser.
     */
    async captureViewportBuffer(options = {}) {
        const capture = async () => {
            await this.start();
            let state;
            if (options.tabId) {
                const chosen = this.tabs.get(options.tabId);
                if (!chosen || chosen.page.isClosed() || chosen.crashed) {
                    throw new Error(`Unknown or closed browser tab: ${options.tabId}`);
                }
                this.activeTabId = chosen.id;
                state = chosen;
            }
            else {
                state = await this.activeTab();
            }
            await this.restoreLastTargetIfBlank(state);
            await this.refreshCachedTabMetadata();
            await clearCausyneInteractionHighlight(state.page);
            const quality = Math.max(40, Math.min(92, options.quality ?? 78));
            const buffer = await state.page.screenshot({
                type: 'jpeg',
                quality,
                ...(options.fullPage === true ? { fullPage: true } : {}),
                timeout: 8000
            });
            const mediaState = await state.page.evaluate(`(() => {
        const v = document.querySelector('video');
        if (!v) return { time: null, paused: null };
        return {
          time: Number.isFinite(v.currentTime) ? Number(v.currentTime) : null,
          paused: Boolean(v.paused)
        };
      })()`).catch(() => ({ time: null, paused: null }));
            const vp = typeof state.page.viewportSize === 'function' ? state.page.viewportSize() : null;
            return {
                tabId: state.id,
                url: state.page.url(),
                title: await this.safePageTitle(state.page),
                width: vp?.width ?? this.cachedWidth,
                height: vp?.height ?? this.cachedHeight,
                mimeType: 'image/jpeg',
                buffer,
                mediaTimeSeconds: mediaState.time,
                mediaPaused: mediaState.paused
            };
        };
        return this.enqueueOperation(async () => {
            try {
                return await capture();
            }
            catch (error) {
                if (isDeadContextError(error) || isPageCrashedError(error)) {
                    await this.close();
                    return await capture();
                }
                throw error;
            }
        });
    }
    getRuntimeStatus() {
        const avail = inspectAvailableBrowserRuntimes();
        return {
            active: this.isSessionHealthy(),
            visible: this.visible,
            engine: this.activeEngine,
            enginePreference: this.enginePreference,
            streamMode: this.streamMode,
            enginesAvailable: { camoufox: avail.camoufox, chromium: avail.chromium }
        };
    }
    async setDisplayMode(options) {
        return this.enqueueOperation(async () => {
            const nextVisible = typeof options.visible === 'boolean' ? options.visible : this.visible;
            const nextEngine = options.enginePreference === 'camoufox'
                || options.enginePreference === 'chromium'
                || options.enginePreference === 'auto'
                ? options.enginePreference
                : this.enginePreference;
            const wasActive = this.isSessionHealthy();
            const changed = nextVisible !== this.visible || nextEngine !== this.enginePreference;
            const preservedUrls = [];
            let activeIdx = 0;
            if (wasActive && changed) {
                let idx = 0;
                for (const tab of this.tabs.values()) {
                    if (tab.page.isClosed() || tab.crashed)
                        continue;
                    const u = tab.page.url();
                    if (u && u !== 'about:blank') {
                        if (tab.id === this.activeTabId)
                            activeIdx = preservedUrls.length;
                        preservedUrls.push(u);
                    }
                    idx += 1;
                }
                void idx;
                await this.close();
            }
            this.visible = nextVisible;
            this.enginePreference = nextEngine;
            if (wasActive || options.ensureStarted) {
                await this.start();
                if (preservedUrls.length > 0) {
                    let activeState = null;
                    for (let i = 0; i < preservedUrls.length; i += 1) {
                        const targetUrl = preservedUrls[i];
                        const tabState = i === 0 ? await this.activeTab() : await this.createTab();
                        try {
                            await this.navigate(tabState, targetUrl);
                        }
                        catch {
                            // Keep best-effort restoration across mode switches.
                        }
                        if (i === activeIdx)
                            activeState = tabState;
                    }
                    if (activeState)
                        this.activeTabId = activeState.id;
                }
                if (this.streamListeners.size > 0) {
                    void this.syncLiveStreamAttachment().catch(() => { });
                }
            }
            return this.captureLiveFrameUnlocked({ ensureStarted: Boolean(options.ensureStarted || wasActive) });
        });
    }
    subscribeLiveStream(listener) {
        this.streamListeners.add(listener);
        if (this.isSessionHealthy()) {
            void this.syncLiveStreamAttachment().catch(() => { });
        }
        else {
            const status = this.getRuntimeStatus();
            listener({
                type: 'meta',
                active: false,
                visible: status.visible,
                engine: status.engine,
                enginePreference: status.enginePreference,
                streamMode: 'idle',
                enginesAvailable: status.enginesAvailable,
                tabId: null,
                url: '',
                title: '',
                width: this.cachedWidth,
                height: this.cachedHeight,
                tabs: []
            });
        }
        return () => {
            this.streamListeners.delete(listener);
            if (this.streamListeners.size === 0) {
                void this.stopLiveStreamTransport(false).catch(() => { });
            }
        };
    }
    emitLiveStreamEvent(event) {
        for (const listener of this.streamListeners) {
            try {
                listener(event);
            }
            catch {
                // Isolate subscriber errors.
            }
        }
    }
    computeLiveFps() {
        const now = Date.now();
        this.recentFrameTimestamps.push(now);
        while (this.recentFrameTimestamps.length > 0 && now - this.recentFrameTimestamps[0] > 1000) {
            this.recentFrameTimestamps.shift();
        }
        return this.recentFrameTimestamps.length;
    }
    async stopLiveStreamTransport(notifyClosed) {
        if (this.adaptiveTimer) {
            clearInterval(this.adaptiveTimer);
            this.adaptiveTimer = null;
        }
        if (this.metaSyncTimer) {
            clearInterval(this.metaSyncTimer);
            this.metaSyncTimer = null;
        }
        this.adaptiveInFlight = false;
        this.recentFrameTimestamps = [];
        const cdp = this.cdpSession;
        const handler = this.cdpFrameHandler;
        this.cdpSession = null;
        this.cdpPage = null;
        this.cdpFrameHandler = null;
        this.streamMode = 'idle';
        if (cdp) {
            if (handler && typeof cdp.off === 'function') {
                try {
                    cdp.off('Page.screencastFrame', handler);
                }
                catch { /* ignore */ }
            }
            await cdp.send('Page.stopScreencast').catch(() => { });
            await cdp.detach().catch(() => { });
        }
        if (notifyClosed && this.streamListeners.size > 0) {
            const status = this.getRuntimeStatus();
            this.emitLiveStreamEvent({
                type: 'closed',
                active: false,
                visible: status.visible,
                engine: null,
                enginePreference: status.enginePreference,
                streamMode: 'idle',
                enginesAvailable: status.enginesAvailable,
                tabId: null,
                url: '',
                title: '',
                width: this.cachedWidth,
                height: this.cachedHeight,
                tabs: []
            });
        }
    }
    async refreshCachedTabMetadata() {
        if (!this.isSessionHealthy())
            return false;
        const active = this.activeTabId ? this.tabs.get(this.activeTabId) : [...this.tabs.values()].find(t => !t.page.isClosed() && !t.crashed);
        if (!active || active.page.isClosed() || active.crashed)
            return false;
        const vp = typeof active.page.viewportSize === 'function' ? active.page.viewportSize() : null;
        const width = vp?.width ?? 1280;
        const height = vp?.height ?? 800;
        const tabs = [];
        for (const tab of this.tabs.values()) {
            if (tab.page.isClosed() || tab.crashed)
                continue;
            tabs.push({
                tabId: tab.id,
                url: tab.page.url(),
                title: await this.safePageTitle(tab.page),
                active: tab.id === active.id
            });
        }
        const url = active.page.url();
        const title = await this.safePageTitle(active.page);
        const sigPrev = JSON.stringify([this.cachedUrl, this.cachedTitle, this.cachedWidth, this.cachedHeight, this.cachedTabSummaries]);
        const sigNext = JSON.stringify([url, title, width, height, tabs]);
        this.cachedUrl = url;
        this.cachedTitle = title;
        this.cachedWidth = width;
        this.cachedHeight = height;
        this.cachedTabSummaries = tabs;
        return sigPrev !== sigNext;
    }
    async pushSingleAdaptiveFrame() {
        if (this.adaptiveInFlight || this.queuedOperations > 0 || !this.isSessionHealthy() || this.streamListeners.size === 0) {
            return;
        }
        const active = this.activeTabId ? this.tabs.get(this.activeTabId) : [...this.tabs.values()].find(t => !t.page.isClosed() && !t.crashed);
        if (!active || active.page.isClosed() || active.crashed)
            return;
        this.adaptiveInFlight = true;
        try {
            await this.refreshCachedTabMetadata();
            const buf = await active.page.screenshot({ type: 'jpeg', quality: 68, timeout: 3000 });
            const status = this.getRuntimeStatus();
            this.emitLiveStreamEvent({
                type: 'frame',
                active: true,
                visible: status.visible,
                engine: status.engine,
                enginePreference: status.enginePreference,
                streamMode: this.streamMode,
                enginesAvailable: status.enginesAvailable,
                tabId: active.id,
                url: this.cachedUrl,
                title: this.cachedTitle,
                width: this.cachedWidth,
                height: this.cachedHeight,
                tabs: this.cachedTabSummaries,
                imageBase64: buf.toString('base64'),
                mimeType: 'image/jpeg',
                fps: this.computeLiveFps()
            });
        }
        catch {
            // Skip transient frame capture errors while page navigates.
        }
        finally {
            this.adaptiveInFlight = false;
        }
    }
    emitAgentCursor(x, y, kind, label) {
        if (this.streamListeners.size === 0 || !this.isSessionHealthy())
            return;
        if (!Number.isFinite(x) || !Number.isFinite(y))
            return;
        const status = this.getRuntimeStatus();
        this.emitLiveStreamEvent({
            type: 'cursor',
            active: true,
            visible: status.visible,
            engine: status.engine,
            enginePreference: status.enginePreference,
            streamMode: this.streamMode,
            enginesAvailable: status.enginesAvailable,
            tabId: this.activeTabId,
            url: this.cachedUrl,
            title: this.cachedTitle,
            width: this.cachedWidth,
            height: this.cachedHeight,
            tabs: this.cachedTabSummaries,
            agentCursor: {
                x: Math.max(0, Math.min(this.cachedWidth, Math.round(x))),
                y: Math.max(0, Math.min(this.cachedHeight, Math.round(y))),
                kind,
                ...(label ? { label: label.slice(0, 80) } : {})
            }
        });
    }
    async notifyLiveStreamAfterMutation() {
        if (this.streamListeners.size === 0 || !this.isSessionHealthy())
            return;
        await this.refreshCachedTabMetadata().catch(() => { });
        await this.syncLiveStreamAttachment().catch(() => { });
        const status = this.getRuntimeStatus();
        this.emitLiveStreamEvent({
            type: 'meta',
            active: true,
            visible: status.visible,
            engine: status.engine,
            enginePreference: status.enginePreference,
            streamMode: this.streamMode,
            enginesAvailable: status.enginesAvailable,
            tabId: this.activeTabId,
            url: this.cachedUrl,
            title: this.cachedTitle,
            width: this.cachedWidth,
            height: this.cachedHeight,
            tabs: this.cachedTabSummaries
        });
        if (this.streamMode !== 'cdp-screencast') {
            void this.pushSingleAdaptiveFrame().catch(() => { });
        }
    }
    async syncLiveStreamAttachment() {
        if (this.streamAttachInFlight) {
            this.streamAttachPending = true;
            return this.streamAttachInFlight;
        }
        this.streamAttachInFlight = (async () => {
            try {
                do {
                    this.streamAttachPending = false;
                    await this.syncLiveStreamAttachmentOnce();
                } while (this.streamAttachPending);
            }
            finally {
                this.streamAttachInFlight = null;
            }
        })();
        return this.streamAttachInFlight;
    }
    async syncLiveStreamAttachmentOnce() {
        if (this.streamListeners.size === 0 || !this.isSessionHealthy() || !this.session) {
            await this.stopLiveStreamTransport(false);
            return;
        }
        const active = this.activeTabId
            ? this.tabs.get(this.activeTabId)
            : [...this.tabs.values()].find(t => !t.page.isClosed() && !t.crashed);
        if (!active || active.page.isClosed() || active.crashed)
            return;
        await this.refreshCachedTabMetadata();
        if (!this.metaSyncTimer) {
            this.metaSyncTimer = setInterval(() => {
                if (this.streamListeners.size === 0 || !this.isSessionHealthy())
                    return;
                const cur = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
                if (cur && this.cdpPage && cur.page !== this.cdpPage) {
                    void this.syncLiveStreamAttachment().catch(() => { });
                    return;
                }
                void this.refreshCachedTabMetadata().then((changed) => {
                    if (!changed || this.streamListeners.size === 0)
                        return;
                    const status = this.getRuntimeStatus();
                    this.emitLiveStreamEvent({
                        type: 'meta',
                        active: true,
                        visible: status.visible,
                        engine: status.engine,
                        enginePreference: status.enginePreference,
                        streamMode: this.streamMode,
                        enginesAvailable: status.enginesAvailable,
                        tabId: this.activeTabId,
                        url: this.cachedUrl,
                        title: this.cachedTitle,
                        width: this.cachedWidth,
                        height: this.cachedHeight,
                        tabs: this.cachedTabSummaries
                    });
                }).catch(() => { });
            }, 1200);
            this.metaSyncTimer.unref?.();
        }
        if (typeof this.session.newCDPSession === 'function' && this.activeEngine === 'chromium') {
            const targetMaxW = Math.min(1440, Math.max(320, this.cachedWidth));
            const targetMaxH = Math.min(960, Math.max(240, this.cachedHeight));
            if (this.cdpSession
                && this.cdpPage === active.page
                && this.streamMode === 'cdp-screencast'
                && this.cdpViewportW === targetMaxW
                && this.cdpViewportH === targetMaxH) {
                return;
            }
            if (this.adaptiveTimer) {
                clearInterval(this.adaptiveTimer);
                this.adaptiveTimer = null;
            }
            if (this.cdpSession) {
                const prev = this.cdpSession;
                const prevHandler = this.cdpFrameHandler;
                this.cdpSession = null;
                this.cdpPage = null;
                this.cdpFrameHandler = null;
                this.cdpViewportW = 0;
                this.cdpViewportH = 0;
                if (prevHandler && typeof prev.off === 'function') {
                    try {
                        prev.off('Page.screencastFrame', prevHandler);
                    }
                    catch { /* ignore */ }
                }
                await prev.send('Page.stopScreencast').catch(() => { });
                await prev.detach().catch(() => { });
            }
            try {
                const cdp = await this.session.newCDPSession(active.page);
                const capturedTabId = active.id;
                const handler = (payload) => {
                    const sessionId = payload.sessionId;
                    if (typeof sessionId === 'number') {
                        void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => { });
                    }
                    const data = typeof payload.data === 'string' ? payload.data : '';
                    if (!data || this.streamListeners.size === 0 || this.cdpPage !== active.page)
                        return;
                    const meta = payload.metadata && typeof payload.metadata === 'object'
                        ? payload.metadata
                        : null;
                    if (typeof meta?.deviceWidth === 'number' && meta.deviceWidth > 0)
                        this.cachedWidth = meta.deviceWidth;
                    if (typeof meta?.deviceHeight === 'number' && meta.deviceHeight > 0)
                        this.cachedHeight = meta.deviceHeight;
                    const liveUrl = active.page.url();
                    if (liveUrl && liveUrl !== this.cachedUrl) {
                        this.cachedUrl = liveUrl;
                        this.cachedTabSummaries = this.cachedTabSummaries.map((t) => t.tabId === capturedTabId ? { ...t, url: liveUrl } : t);
                        void this.refreshCachedTabMetadata().catch(() => { });
                    }
                    const status = this.getRuntimeStatus();
                    this.emitLiveStreamEvent({
                        type: 'frame',
                        active: true,
                        visible: status.visible,
                        engine: status.engine,
                        enginePreference: status.enginePreference,
                        streamMode: 'cdp-screencast',
                        enginesAvailable: status.enginesAvailable,
                        tabId: capturedTabId,
                        url: liveUrl || this.cachedUrl,
                        title: this.cachedTitle,
                        width: this.cachedWidth,
                        height: this.cachedHeight,
                        tabs: this.cachedTabSummaries,
                        imageBase64: data,
                        mimeType: 'image/jpeg',
                        fps: this.computeLiveFps()
                    });
                };
                cdp.on('Page.screencastFrame', handler);
                await cdp.send('Page.startScreencast', {
                    format: 'jpeg',
                    quality: 70,
                    maxWidth: targetMaxW,
                    maxHeight: targetMaxH,
                    everyNthFrame: 1
                });
                this.cdpSession = cdp;
                this.cdpPage = active.page;
                this.cdpFrameHandler = handler;
                this.cdpViewportW = targetMaxW;
                this.cdpViewportH = targetMaxH;
                this.streamMode = 'cdp-screencast';
                void this.pushSingleAdaptiveFrame().catch(() => { });
                return;
            }
            catch {
                // Fall through cleanly to adaptive frame streaming if CDP screencast is unavailable.
            }
        }
        this.streamMode = 'adaptive-frames';
        if (!this.adaptiveTimer) {
            this.adaptiveTimer = setInterval(() => {
                void this.pushSingleAdaptiveFrame().catch(() => { });
            }, 240);
            this.adaptiveTimer.unref?.();
        }
        void this.pushSingleAdaptiveFrame().catch(() => { });
    }
    async ensureInteractiveStartPage() {
        return this.enqueueOperation(async () => {
            await this.start();
            const state = await this.activeTab();
            const current = state.page.url();
            if ((!current || current === 'about:blank') && typeof state.page.setContent === 'function') {
                await state.page.setContent(CAUSYNE_BROWSER_START_PAGE_HTML, { waitUntil: 'domcontentloaded' }).catch(() => { });
                this.lastTarget = null;
                await this.refreshCachedTabMetadata().catch(() => { });
            }
            if (this.streamListeners.size > 0 && this.isSessionHealthy()) {
                void this.notifyLiveStreamAfterMutation().catch(() => { });
            }
        });
    }
    async captureLiveFrame(options = {}) {
        return this.enqueueOperation(async () => {
            try {
                return await this.captureLiveFrameUnlocked(options);
            }
            catch (error) {
                if (isDeadContextError(error) || isPageCrashedError(error)) {
                    await this.close();
                    if (options.ensureStarted) {
                        return await this.captureLiveFrameUnlocked(options);
                    }
                    return await this.captureLiveFrameUnlocked({ ensureStarted: false });
                }
                throw error;
            }
        });
    }
    async closeLiveSession() {
        // Explicit user close clears lastTarget so a fresh Start Page is never hijacked by a closed page.
        this.lastTarget = null;
        await this.close();
        return this.captureLiveFrameUnlocked({ ensureStarted: false });
    }
    async closeLiveTab(tabId) {
        return this.enqueueOperation(async () => {
            if (!this.isSessionHealthy()) {
                return this.captureLiveFrameUnlocked({ ensureStarted: false });
            }
            const target = this.tabs.get(tabId);
            if (target) {
                this.tabs.delete(tabId);
                if (this.activeTabId === tabId)
                    this.activeTabId = null;
                if (!target.page.isClosed()) {
                    await Promise.race([
                        target.page.close().catch(() => { }),
                        new Promise((resolve) => setTimeout(resolve, 2000))
                    ]);
                }
            }
            const liveTabs = [...this.tabs.values()].filter((t) => !t.page.isClosed() && !t.crashed);
            if (liveTabs.length === 0) {
                await this.close();
                return this.captureLiveFrameUnlocked({ ensureStarted: false });
            }
            if (!this.activeTabId || !this.tabs.has(this.activeTabId)) {
                this.activeTabId = liveTabs[liveTabs.length - 1].id;
            }
            return this.captureLiveFrameUnlocked({ ensureStarted: false });
        });
    }
    async captureLiveFrameUnlocked(options = {}) {
        const status = this.getRuntimeStatus();
        if (!this.isSessionHealthy()) {
            if (!options.ensureStarted) {
                return {
                    active: false,
                    visible: status.visible,
                    engine: status.engine,
                    enginePreference: status.enginePreference,
                    streamMode: this.streamMode,
                    enginesAvailable: status.enginesAvailable,
                    tabId: null,
                    url: '',
                    title: '',
                    width: 1280,
                    height: 800,
                    tabs: [],
                    imageBase64: null,
                    mimeType: 'image/jpeg'
                };
            }
            await this.start();
        }
        const state = await this.activeTab();
        const vp = typeof state.page.viewportSize === 'function' ? state.page.viewportSize() : null;
        const width = vp?.width ?? 1280;
        const height = vp?.height ?? 800;
        const tabs = [];
        for (const tab of this.tabs.values()) {
            if (tab.page.isClosed() || tab.crashed)
                continue;
            tabs.push({
                tabId: tab.id,
                url: tab.page.url(),
                title: await this.safePageTitle(tab.page),
                active: tab.id === state.id
            });
        }
        let imageBase64 = null;
        let mimeType = 'image/jpeg';
        try {
            const buf = await state.page.screenshot({ type: 'jpeg', quality: 72, timeout: 5000 });
            imageBase64 = buf.toString('base64');
        }
        catch {
            try {
                const buf = await state.page.screenshot({ type: 'png', timeout: 5000 });
                imageBase64 = buf.toString('base64');
                mimeType = 'image/png';
            }
            catch {
                imageBase64 = null;
            }
        }
        this.cachedUrl = state.page.url();
        this.cachedTitle = await this.safePageTitle(state.page);
        this.cachedWidth = width;
        this.cachedHeight = height;
        this.cachedTabSummaries = tabs;
        if (this.streamListeners.size > 0) {
            void this.syncLiveStreamAttachment().catch(() => { });
            const latestStatus = this.getRuntimeStatus();
            this.emitLiveStreamEvent({
                type: 'meta',
                active: true,
                visible: latestStatus.visible,
                engine: latestStatus.engine,
                enginePreference: latestStatus.enginePreference,
                streamMode: this.streamMode,
                enginesAvailable: latestStatus.enginesAvailable,
                tabId: state.id,
                url: this.cachedUrl,
                title: this.cachedTitle,
                width,
                height,
                tabs
            });
        }
        const updatedStatus = this.getRuntimeStatus();
        this.touch();
        return {
            active: true,
            visible: updatedStatus.visible,
            engine: updatedStatus.engine,
            enginePreference: updatedStatus.enginePreference,
            streamMode: this.streamMode,
            enginesAvailable: updatedStatus.enginesAvailable,
            tabId: state.id,
            url: this.cachedUrl,
            title: this.cachedTitle,
            width,
            height,
            tabs,
            imageBase64,
            mimeType
        };
    }
    async dispatchInputOnPage(state, input) {
        const vp = typeof state.page.viewportSize === 'function' ? state.page.viewportSize() : null;
        const maxW = vp?.width ?? 1280;
        const maxH = vp?.height ?? 800;
        const clamp = (val, lo, hi) => {
            const n = typeof val === 'number' && Number.isFinite(val) ? val : 0;
            return Math.max(lo, Math.min(hi, Math.round(n)));
        };
        const btn = input.button === 'right' || input.button === 'middle' ? input.button : 'left';
        if (input.kind === 'mousemove') {
            const x = clamp(input.x, 0, maxW);
            const y = clamp(input.y, 0, maxH);
            if (typeof state.page.mouse.move === 'function') {
                await state.page.mouse.move(x, y);
            }
        }
        else if (input.kind === 'mousedown') {
            const x = clamp(input.x, 0, maxW);
            const y = clamp(input.y, 0, maxH);
            if (typeof state.page.mouse.move === 'function')
                await state.page.mouse.move(x, y);
            if (typeof state.page.mouse.down === 'function')
                await state.page.mouse.down({ button: btn });
        }
        else if (input.kind === 'mouseup') {
            const x = clamp(input.x, 0, maxW);
            const y = clamp(input.y, 0, maxH);
            if (typeof state.page.mouse.move === 'function')
                await state.page.mouse.move(x, y);
            if (typeof state.page.mouse.up === 'function')
                await state.page.mouse.up({ button: btn });
        }
        else if (input.kind === 'click' || input.kind === 'dblclick' || input.kind === 'contextmenu') {
            const x = clamp(input.x, 0, maxW);
            const y = clamp(input.y, 0, maxH);
            const clickBtn = input.kind === 'contextmenu' ? 'right' : btn;
            if (input.kind === 'dblclick' && typeof state.page.mouse.dblclick === 'function') {
                await state.page.mouse.dblclick(x, y, { button: clickBtn });
            }
            else if (typeof state.page.mouse.click === 'function') {
                await state.page.mouse.click(x, y, { button: clickBtn });
            }
            else if (state.page.mouse.move && state.page.mouse.down && state.page.mouse.up) {
                await state.page.mouse.move(x, y);
                await state.page.mouse.down({ button: clickBtn });
                await state.page.mouse.up({ button: clickBtn });
            }
            if (!input.skipFrame)
                await state.page.waitForTimeout(140);
        }
        else if (input.kind === 'wheel') {
            const dx = clamp(input.deltaX, -1200, 1200);
            const dy = clamp(input.deltaY, -1600, 1600);
            if (typeof input.x === 'number' && typeof input.y === 'number' && typeof state.page.mouse.move === 'function') {
                await state.page.mouse.move(clamp(input.x, 0, maxW), clamp(input.y, 0, maxH));
            }
            await state.page.mouse.wheel(dx, dy);
            if (!input.skipFrame)
                await state.page.waitForTimeout(90);
        }
        else if (input.kind === 'type' || input.kind === 'paste') {
            const text = typeof input.text === 'string' ? input.text.slice(0, 4000) : '';
            if (text) {
                if (input.kind === 'paste' && typeof state.page.keyboard.insertText === 'function') {
                    await state.page.keyboard.insertText(text);
                }
                else if (text.length === 1 && input.kind === 'type') {
                    await state.page.keyboard.press(normalizeBrowserKey(text));
                }
                else if (typeof state.page.keyboard.insertText === 'function') {
                    await state.page.keyboard.insertText(text);
                }
                else if (typeof state.page.keyboard.type === 'function') {
                    await state.page.keyboard.type(text, { delay: 10 });
                }
                if (!input.skipFrame)
                    await state.page.waitForTimeout(80);
            }
        }
        else if (input.kind === 'key') {
            const key = normalizeBrowserKey(String(input.key || 'Enter'));
            await state.page.keyboard.press(key);
            if (!input.skipFrame)
                await state.page.waitForTimeout(100);
        }
        else if (input.kind === 'keydown') {
            const key = normalizeBrowserKey(String(input.key || 'Enter'));
            if (typeof state.page.keyboard.down === 'function') {
                await state.page.keyboard.down(key);
            }
            else {
                await state.page.keyboard.press(key);
            }
        }
        else if (input.kind === 'keyup') {
            const key = normalizeBrowserKey(String(input.key || 'Enter'));
            if (typeof state.page.keyboard.up === 'function') {
                await state.page.keyboard.up(key);
            }
        }
        state.refs.clear();
    }
    /** Serialized, low-latency human input dispatch when real-time live stream is active. */
    async dispatchLiveInput(input) {
        const runOne = async () => {
            try {
                if (!this.isSessionHealthy()) {
                    await this.interactAt(input);
                    return { ok: true };
                }
                const active = this.activeTabId
                    ? this.tabs.get(this.activeTabId)
                    : [...this.tabs.values()].find(t => !t.page.isClosed() && !t.crashed);
                if (!active || active.page.isClosed() || active.crashed) {
                    return { ok: false, error: 'No active browser tab is open.' };
                }
                await this.dispatchInputOnPage(active, { ...input, skipFrame: true });
                this.touch();
                const url = active.page.url() || this.cachedUrl;
                if (input.kind === 'mouseup' || input.kind === 'click') {
                    this.recordHumanAction(`User clicked (${Math.round(input.x ?? 0)}, ${Math.round(input.y ?? 0)}) on ${url}`);
                }
                else if (input.kind === 'type' || input.kind === 'paste' || input.kind === 'key') {
                    this.recordHumanAction(`User interacted with keyboard on ${url}`);
                }
                if (input.kind !== 'mousemove' && input.kind !== 'keydown' && input.kind !== 'keyup') {
                    void this.refreshCachedTabMetadata().then((changed) => {
                        if (changed && this.streamListeners.size > 0) {
                            const status = this.getRuntimeStatus();
                            this.emitLiveStreamEvent({
                                type: 'meta',
                                active: true,
                                visible: status.visible,
                                engine: status.engine,
                                enginePreference: status.enginePreference,
                                streamMode: this.streamMode,
                                enginesAvailable: status.enginesAvailable,
                                tabId: active.id,
                                url: this.cachedUrl,
                                title: this.cachedTitle,
                                width: this.cachedWidth,
                                height: this.cachedHeight,
                                tabs: this.cachedTabSummaries
                            });
                        }
                    }).catch(() => { });
                    if (this.streamMode === 'adaptive-frames') {
                        void this.pushSingleAdaptiveFrame().catch(() => { });
                    }
                }
                return { ok: true };
            }
            catch (error) {
                if (isDeadContextError(error) || isPageCrashedError(error)) {
                    await this.close().catch(() => { });
                    return { ok: false, error: 'Browser session was closed. Reload or navigate to restart.' };
                }
                return { ok: false, error: errorMessage(error) };
            }
        };
        const prev = this.inputTail;
        let release;
        this.inputTail = new Promise(resolve => { release = resolve; });
        try {
            await prev;
            return await runOne();
        }
        finally {
            release();
        }
    }
    async interactAt(input) {
        const exec = async () => {
            await this.start();
            const state = await this.activeTab();
            await this.dispatchInputOnPage(state, input);
            return this.captureLiveFrameUnlocked({ ensureStarted: true });
        };
        return this.enqueueOperation(async () => {
            try {
                return await exec();
            }
            catch (error) {
                if (isDeadContextError(error) || isPageCrashedError(error)) {
                    await this.close();
                    return await exec();
                }
                throw error;
            }
        });
    }
    async importCookies(cookies) {
        return this.enqueueOperation(async () => {
            await this.start();
            if (!this.session || typeof this.session.addCookies !== 'function') {
                throw new Error('Active browser engine does not support cookie session import.');
            }
            const sanitized = [];
            for (const item of cookies.slice(0, 200)) {
                if (!item || typeof item.name !== 'string' || typeof item.value !== 'string' || typeof item.domain !== 'string') {
                    continue;
                }
                const name = item.name.trim();
                const domain = item.domain.trim();
                if (!name || !domain || domain.includes('\0') || name.includes('\0'))
                    continue;
                const entry = {
                    name,
                    value: item.value,
                    domain,
                    path: typeof item.path === 'string' && item.path.startsWith('/') ? item.path : '/'
                };
                if (typeof item.expires === 'number' && Number.isFinite(item.expires) && item.expires > 0) {
                    entry.expires = item.expires;
                }
                if (typeof item.httpOnly === 'boolean')
                    entry.httpOnly = item.httpOnly;
                if (typeof item.secure === 'boolean')
                    entry.secure = item.secure;
                if (item.sameSite === 'Strict' || item.sameSite === 'Lax' || item.sameSite === 'None') {
                    entry.sameSite = item.sameSite;
                }
                sanitized.push(entry);
            }
            if (sanitized.length > 0) {
                await this.session.addCookies(sanitized);
            }
            this.touch();
            return { imported: sanitized.length };
        });
    }
    async exportSessionCookies(url) {
        return this.enqueueOperation(async () => {
            if (!this.isSessionHealthy() || !this.session || typeof this.session.cookies !== 'function') {
                return [];
            }
            return url ? this.session.cookies([url]) : this.session.cookies();
        });
    }
    isSessionHealthy() {
        if (!this.session || this.sessionClosed)
            return false;
        if (this.directCdpBrowser && typeof this.directCdpBrowser.isConnected === 'function' && !this.directCdpBrowser.isConnected()) {
            return false;
        }
        if (typeof this.session.isConnected === 'function' && !this.session.isConnected()) {
            return false;
        }
        try {
            const browserHandle = typeof this.session.browser === 'function' ? this.session.browser() : null;
            if (browserHandle && typeof browserHandle.isConnected === 'function' && !browserHandle.isConnected()) {
                return false;
            }
            const pages = this.session.pages();
            if (this.tabs.size > 0) {
                let hasOpen = false;
                for (const tab of this.tabs.values()) {
                    if (!tab.page.isClosed() && !tab.crashed) {
                        hasOpen = true;
                        break;
                    }
                }
                if (!hasOpen && pages.every((p) => p.isClosed()))
                    return false;
            }
            return true;
        }
        catch {
            return false;
        }
    }
    resolvePreferredRuntime() {
        if (this.customResolveRuntime || this.enginePreference === 'auto') {
            return this.resolveRuntime();
        }
        if (this.enginePreference === 'camoufox') {
            const cf = resolveCamoufoxRuntime();
            if (!cf) {
                throw new Error('Camoufox runtime is not installed locally. Install Camoufox and set CAMOUFOX_EXECUTABLE_PATH, or switch engine to Chromium.');
            }
            return cf;
        }
        const ch = resolveChromiumRuntime();
        if (!ch) {
            throw new Error('Chromium/Chrome runtime was not found locally. Switch engine to Auto or Camoufox.');
        }
        return ch;
    }
    async start() {
        if (this.session) {
            if (this.isSessionHealthy())
                return;
            await this.close();
        }
        if (this.starting)
            return this.starting;
        const launchGen = this.idleGeneration;
        const startPromise = (async () => {
            const verdict = await this.ensureBrowserCapability();
            if (!verdict.ok)
                throw new BrowserCapabilityError(verdict.reason ?? 'Browser capability is unavailable', verdict.requiresConsent);
            if (launchGen !== this.idleGeneration) {
                throw new Error('Browser session was closed during launch');
            }
            const runtime = this.resolvePreferredRuntime();
            let launched;
            let directHandle = null;
            let directBrowser = null;
            if (runtime.engine === 'chromium') {
                this.activeEngine = 'chromium';
                const engine = await loadCapabilityPackage('playwright-core');
                const profile = path.join(this.profileDirectory, 'chromium');
                await sanitizeChromiumProfileForLaunch(profile);
                const canUseDirectCdp = typeof engine.chromium.connectOverCDP === 'function'
                    && typeof runtime.executablePath === 'string'
                    && runtime.executablePath.length > 0;
                let connectedViaDirect = false;
                if (canUseDirectCdp && runtime.executablePath && engine.chromium.connectOverCDP) {
                    try {
                        directHandle = await launchDirectChromium({
                            executablePath: runtime.executablePath,
                            userDataDir: profile,
                            headless: !this.visible,
                            viewportWidth: this.cachedWidth || 1280,
                            viewportHeight: this.cachedHeight || 800
                        });
                        if (launchGen !== this.idleGeneration) {
                            await directHandle.stop().catch(() => { });
                            throw new Error('Browser session was closed during launch');
                        }
                        directBrowser = await engine.chromium.connectOverCDP(directHandle.wsEndpoint, { timeout: 15_000 });
                        const existingContext = directBrowser.contexts()[0];
                        if (existingContext) {
                            launched = existingContext;
                            connectedViaDirect = true;
                        }
                        else if (typeof directBrowser.newContext === 'function') {
                            launched = await directBrowser.newContext({ viewport: { width: 1280, height: 800 } });
                            connectedViaDirect = true;
                        }
                        else {
                            throw new Error('Connected Chromium instance exposed no browser context');
                        }
                    }
                    catch (directErr) {
                        if (launchGen !== this.idleGeneration) {
                            if (directBrowser)
                                await directBrowser.close().catch(() => { });
                            if (directHandle)
                                await directHandle.stop().catch(() => { });
                            throw directErr;
                        }
                        if (directBrowser) {
                            await directBrowser.close().catch(() => { });
                            directBrowser = null;
                        }
                        if (directHandle) {
                            await directHandle.stop().catch(() => { });
                            directHandle = null;
                        }
                        // Fall back cleanly to Playwright persistent launch if direct CDP launch failed.
                    }
                }
                if (!connectedViaDirect) {
                    const isSystemChrome = runtime.source === 'system'
                        && typeof runtime.executablePath === 'string'
                        && !/headless/i.test(path.basename(runtime.executablePath));
                    const chromiumArgs = [
                        ...(!this.visible && isSystemChrome ? ['--headless=new'] : []),
                        '--no-first-run',
                        '--no-default-browser-check',
                        '--allow-pre-commit-input',
                        '--disable-background-timer-throttling',
                        '--disable-renderer-backgrounding',
                        '--disable-backgrounding-occluded-windows',
                        '--autoplay-policy=no-user-gesture-required',
                        ...(this.visible ? ['--window-size=1300,880'] : [])
                    ];
                    const canUseLinuxSandbox = process.platform !== 'linux'
                        || (typeof process.getuid === 'function' ? process.getuid() !== 0 : true);
                    launched = await engine.chromium.launchPersistentContext(profile, {
                        executablePath: runtime.executablePath,
                        headless: !this.visible,
                        viewport: { width: 1280, height: 800 },
                        ignoreDefaultArgs: ['--enable-automation'],
                        chromiumSandbox: canUseLinuxSandbox,
                        args: chromiumArgs,
                        handleSIGTERM: false,
                        handleSIGINT: false,
                        handleSIGHUP: false
                    });
                }
            }
            else {
                this.activeEngine = 'camoufox';
                process.env.CAMOUFOX_INSTALL_DIR = runtime.installDirectory;
                await fs.mkdir(this.profileDirectory, { recursive: true, mode: 0o700 });
                const module = await this.loadBrowserEngine();
                if (!module || typeof module.Camoufox !== 'function')
                    throw new Error('Causyne Browser has no usable launcher');
                launched = await module.Camoufox({
                    headless: !this.visible,
                    user_data_dir: this.profileDirectory,
                    viewport: { width: 1280, height: 800 },
                    humanize: 0.35,
                    block_webrtc: true,
                    geoip: false,
                    enable_cache: true,
                    ...(runtime.executablePath ? { executable_path: runtime.executablePath } : {}),
                    firefox_user_prefs: {
                        'Security.OCSP.enabled': 0
                    },
                    handleSIGTERM: false,
                    handleSIGINT: false,
                    handleSIGHUP: false
                });
            }
            if (launchGen !== this.idleGeneration) {
                if (directBrowser)
                    await directBrowser.close().catch(() => { });
                else
                    await launched.close().catch(() => { });
                if (directHandle)
                    await directHandle.stop().catch(() => { });
                throw new Error('Browser session was closed during launch');
            }
            this.sessionClosed = false;
            this.session = launched;
            this.directChromium = directHandle;
            this.directCdpBrowser = directBrowser;
            const markSessionClosed = () => {
                if (this.session !== launched)
                    return;
                this.sessionClosed = true;
                this.visible = process.env.CAUSYNE_BROWSER_VISIBLE === '1';
                this.tabs.clear();
                this.activeTabId = null;
                const staleDirect = this.directChromium;
                this.directChromium = null;
                this.directCdpBrowser = null;
                if (staleDirect) {
                    void staleDirect.stop().catch(() => { });
                }
                if (this.streamListeners.size > 0) {
                    void this.stopLiveStreamTransport(true).catch(() => { });
                }
            };
            launched.on?.('close', markSessionClosed);
            directBrowser?.on?.('disconnected', markSessionClosed);
            const useCdpRouteGuard = this.activeEngine === 'chromium'
                && typeof launched.newCDPSession === 'function';
            if (!useCdpRouteGuard && typeof launched.route === 'function') {
                await launched.route('**/*', route => this.guardRoute(route));
                this.contextRouteInstalled = true;
            }
            launched.on?.('page', page => {
                if (this.session !== launched)
                    return;
                void this.registerPage(page)
                    .then(() => this.notifyLiveStreamAfterMutation())
                    .catch(() => { });
            });
            const existing = launched.pages().find(page => !page.isClosed());
            if (existing) {
                if (directBrowser && !this.visible && typeof existing.setViewportSize === 'function') {
                    await existing.setViewportSize({
                        width: this.cachedWidth || 1280,
                        height: this.cachedHeight || 800
                    }).catch(() => { });
                }
                await this.registerPage(existing);
            }
            else {
                await this.createTab();
            }
            if (this.streamListeners.size > 0) {
                void this.syncLiveStreamAttachment().catch(() => { });
            }
        })();
        this.starting = startPromise;
        try {
            await startPromise;
        }
        catch (error) {
            if (launchGen === this.idleGeneration) {
                await this.close();
            }
            throw error;
        }
        finally {
            if (this.starting === startPromise) {
                this.starting = null;
            }
        }
    }
    async registerPage(page) {
        const known = this.pageStates.get(page);
        if (known) {
            this.activeTabId = known.id;
            return known;
        }
        const id = crypto.randomUUID();
        page.setDefaultTimeout(ACTION_TIMEOUT_MS);
        let guardCdp = null;
        if (!this.contextRouteInstalled && !this.securedPages.has(page)) {
            if (this.activeEngine === 'chromium' && this.session && typeof this.session.newCDPSession === 'function') {
                try {
                    guardCdp = await this.attachCdpRouteGuard(page);
                    this.securedPages.add(page);
                }
                catch {
                    guardCdp = null;
                }
            }
            if (!this.securedPages.has(page)) {
                await page.route('**/*', route => this.guardRoute(route));
                this.securedPages.add(page);
            }
        }
        const state = {
            id,
            page,
            refs: new Map(),
            lastSnapshot: '',
            lastStructure: null,
            runtimeErrors: [],
            consoleLogs: [],
            networkEntries: [],
            lastHttpStatus: null,
            cachedVisibleText: ''
        };
        const pushConsole = (level, text) => {
            const logs = state.consoleLogs ?? (state.consoleLogs = []);
            logs.push({ level, text: text.slice(0, 600), timestamp: Date.now() });
            if (logs.length > 150)
                logs.splice(0, logs.length - 150);
        };
        const pushNetwork = (entry) => {
            const list = state.networkEntries ?? (state.networkEntries = []);
            list.push(entry);
            if (list.length > 150)
                list.splice(0, list.length - 150);
        };
        page.on?.('pageerror', (error) => {
            const msg = error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400);
            if (state.runtimeErrors.length < 25)
                state.runtimeErrors.push(msg);
            pushConsole('pageerror', msg);
        });
        page.on?.('console', (msg) => {
            const type = typeof msg?.type === 'function' ? msg.type() : (msg?.type || 'log');
            const text = typeof msg?.text === 'function' ? msg.text() : String(msg?.text || msg || '');
            pushConsole(String(type), text);
            if (type === 'error' || type === 'warning') {
                if (state.runtimeErrors.length < 25) {
                    state.runtimeErrors.push(`[console.${type}] ${text.slice(0, 400)}`);
                }
            }
        });
        page.on?.('response', (response) => {
            try {
                const req = typeof response?.request === 'function' ? response.request() : null;
                const status = typeof response?.status === 'function' ? Number(response.status()) : 0;
                const url = typeof response?.url === 'function' ? String(response.url()) : '';
                if (!url || /^(data:|blob:)/i.test(url))
                    return;
                pushNetwork({
                    url: url.slice(0, 500),
                    method: typeof req?.method === 'function' ? String(req.method()) : 'GET',
                    status,
                    resourceType: typeof req?.resourceType === 'function' ? String(req.resourceType()) : 'other',
                    ...(status >= 400 ? { failed: true } : {}),
                    timestamp: Date.now()
                });
            }
            catch { /* ignore */ }
        });
        page.on?.('requestfailed', (req) => {
            try {
                const url = typeof req?.url === 'function' ? String(req.url()) : '';
                if (!url || /^(data:|blob:)/i.test(url))
                    return;
                const failure = typeof req?.failure === 'function' ? req.failure() : null;
                pushNetwork({
                    url: url.slice(0, 500),
                    method: typeof req?.method === 'function' ? String(req.method()) : 'GET',
                    status: 0,
                    resourceType: typeof req?.resourceType === 'function' ? String(req.resourceType()) : 'other',
                    failed: true,
                    errorText: String(failure?.errorText || 'request failed').slice(0, 200),
                    timestamp: Date.now()
                });
            }
            catch { /* ignore */ }
        });
        page.on?.('load', () => {
            void page.evaluate(`(() => ((document.body && (document.body.innerText || document.body.textContent)) || '').replace(/\\r/g, '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 1500))()`)
                .then((excerpt) => {
                if (typeof excerpt === 'string')
                    state.cachedVisibleText = excerpt;
            })
                .catch(() => { });
            if (this.streamListeners.size > 0 && this.activeTabId === id) {
                void this.notifyLiveStreamAfterMutation().catch(() => { });
            }
        });
        page.on?.('crash', () => {
            state.crashed = true;
        });
        page.on?.('dialog', (dialog) => {
            try {
                const kind = typeof dialog?.type === 'function' ? String(dialog.type()) : 'dialog';
                const msg = typeof dialog?.message === 'function' ? String(dialog.message()).slice(0, 240) : '';
                pushConsole('dialog', `[dialog ${kind}] ${msg}`);
                if (typeof dialog?.accept === 'function') {
                    void dialog.accept().catch(() => { });
                }
            }
            catch { /* ignore */ }
        });
        page.on?.('close', () => {
            if (guardCdp) {
                const detachTarget = guardCdp;
                guardCdp = null;
                void detachTarget.detach().catch(() => { });
            }
            this.tabs.delete(id);
            if (this.activeTabId === id) {
                const remaining = [...this.tabs.values()].find(tab => !tab.page.isClosed() && !tab.crashed);
                this.activeTabId = remaining?.id ?? null;
            }
            if (this.streamListeners.size > 0) {
                if (this.activeTabId) {
                    void this.notifyLiveStreamAfterMutation().catch(() => { });
                }
                else {
                    void this.stopLiveStreamTransport(true).catch(() => { });
                }
            }
        });
        this.pageStates.set(page, state);
        this.tabs.set(id, state);
        this.activeTabId = id;
        return state;
    }
    /**
     * Dedicated per-page CDP Fetch route guard for Chromium.
     * Playwright's wildcard context.route deadlocks on Chrome 130–158+ cross-host
     * 301 redirect chains (such as google.com -> www.google.com) because the
     * redirected Fetch.requestPaused event is never resumed. Running our own
     * lightweight CDP Fetch.enable session on a separate session from
     * Page.startScreencast validates every initial request, redirect hop, and
     * subresource against workspacePreview, file:, loopback isolation, and
     * validateUrl without ever hanging redirects.
     */
    async attachCdpRouteGuard(page) {
        if (!this.session || typeof this.session.newCDPSession !== 'function') {
            throw new Error('CDP session unavailable');
        }
        const cdp = await this.session.newCDPSession(page);
        if (!this.visible) {
            await normalizeHeadlessUserAgent(cdp);
        }
        await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
        cdp.on('Fetch.requestPaused', (ev) => {
            const requestId = typeof ev.requestId === 'string' ? ev.requestId : '';
            if (!requestId)
                return;
            const req = ev.request && typeof ev.request === 'object' ? ev.request : null;
            const url = typeof req?.url === 'string' ? req.url : '';
            const resourceType = typeof ev.resourceType === 'string' ? ev.resourceType : '';
            const isNav = resourceType === 'Document';
            void this.handleCdpPausedRequest(cdp, page, requestId, url, isNav);
        });
        return cdp;
    }
    async handleCdpPausedRequest(cdp, page, requestId, url, isNavigationRequest) {
        if (!url || /^(about:|data:|blob:|moz-extension:|chrome:|chrome-extension:|devtools:)/i.test(url)) {
            await cdp.send('Fetch.continueRequest', { requestId }).catch(() => { });
            return;
        }
        try {
            const preview = await this.workspacePreview.response(url);
            if (preview) {
                await cdp.send('Fetch.fulfillRequest', {
                    requestId,
                    responseCode: preview.status,
                    responseHeaders: [{ name: 'Content-Type', value: preview.contentType }],
                    body: preview.body.toString('base64')
                }).catch(() => { });
                return;
            }
            const parsed = new URL(url);
            if (parsed.protocol === 'file:') {
                throw new Error('Direct file requests are not allowed; use an isolated workspace preview');
            }
            if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
                parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
            }
            if (isLoopbackHost(parsed.hostname)) {
                let sameOriginFrame = false;
                let approvedLoopbackFrame = false;
                try {
                    const frameUrl = page.url();
                    if (frameUrl && /^https?:\/\//i.test(frameUrl)) {
                        const parsedFrame = new URL(frameUrl);
                        sameOriginFrame = parsedFrame.origin === parsed.origin;
                        approvedLoopbackFrame = isLoopbackHost(parsedFrame.hostname)
                            && this.approvedLoopbackOrigins.has(parsedFrame.origin);
                    }
                }
                catch { /* Initial navigation has no http(s) frame URL yet. */ }
                const explicitlyNavigating = this.pendingLocalNavigation === parsed.origin && isNavigationRequest;
                const trustedSubresource = (sameOriginFrame
                    && (this.approvedLoopbackOrigins.has(parsed.origin) || this.pendingLocalNavigation === parsed.origin))
                    || approvedLoopbackFrame;
                if (!explicitlyNavigating && !trustedSubresource) {
                    throw new Error('A public page cannot request local services without explicit navigation');
                }
            }
            await this.validateUrl(parsed.href);
            await cdp.send('Fetch.continueRequest', { requestId }).catch(() => { });
        }
        catch {
            await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => { });
        }
    }
    async guardRoute(route) {
        const url = route.request().url();
        if (/^(about:|data:|blob:|moz-extension:|chrome:|chrome-extension:|devtools:)/i.test(url))
            return route.continue();
        try {
            const preview = await this.workspacePreview.response(url);
            if (preview) {
                if (!route.fulfill)
                    throw new Error('Browser engine cannot fulfill preview requests');
                await route.fulfill(preview);
                return;
            }
            const parsed = new URL(url);
            if (parsed.protocol === 'file:') {
                throw new Error('Direct file requests are not allowed; use an isolated workspace preview');
            }
            if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
                parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
            }
            if (isLoopbackHost(parsed.hostname)) {
                const request = route.request();
                let sameOriginFrame = false;
                let approvedLoopbackFrame = false;
                try {
                    const frameUrl = request.frame?.().url();
                    if (frameUrl) {
                        const parsedFrame = new URL(frameUrl);
                        sameOriginFrame = parsedFrame.origin === parsed.origin;
                        approvedLoopbackFrame = isLoopbackHost(parsedFrame.hostname)
                            && this.approvedLoopbackOrigins.has(parsedFrame.origin);
                    }
                }
                catch { /* Navigation requests can have no active frame. */ }
                const explicitlyNavigating = this.pendingLocalNavigation === parsed.origin
                    && request.isNavigationRequest?.() === true;
                const trustedSubresource = (sameOriginFrame
                    && (this.approvedLoopbackOrigins.has(parsed.origin) || this.pendingLocalNavigation === parsed.origin))
                    || approvedLoopbackFrame;
                if (!explicitlyNavigating && !trustedSubresource) {
                    throw new Error('A public page cannot request local services without explicit navigation');
                }
            }
            await this.validateUrl(parsed.href);
            await route.continue();
        }
        catch {
            await route.abort('blockedbyclient');
        }
    }
    async createTab(url) {
        if (!this.session)
            throw new Error('Browser is not started');
        let page;
        try {
            page = await this.session.newPage();
        }
        catch (error) {
            if (isDeadContextError(error)) {
                await this.close();
                await this.start();
                if (!this.session)
                    throw error;
                page = await this.session.newPage();
            }
            else {
                throw error;
            }
        }
        const state = await this.registerPage(page);
        if (url)
            await this.navigate(state, url);
        return state;
    }
    async activeTab() {
        const active = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
        if (active && !active.page.isClosed() && !active.crashed)
            return active;
        for (const candidate of this.tabs.values()) {
            if (!candidate.page.isClosed() && !candidate.crashed) {
                this.activeTabId = candidate.id;
                return candidate;
            }
        }
        return this.createTab();
    }
    requestedTab(action) {
        if (!action.tabId)
            return null;
        const state = this.tabs.get(action.tabId);
        if (!state || state.page.isClosed() || state.crashed)
            throw new Error(`Unknown or closed browser tab: ${action.tabId}`);
        this.activeTabId = state.id;
        return state;
    }
    async captureSnapshotState(state) {
        let raw;
        try {
            raw = await state.page.locator('body').ariaSnapshot({ timeout: ACTION_TIMEOUT_MS });
        }
        catch (error) {
            if (isDeadContextError(error) || isPageCrashedError(error))
                throw error;
            await state.page.waitForTimeout(400);
            raw = await state.page.locator('body').ariaSnapshot({ timeout: ACTION_TIMEOUT_MS });
        }
        const mainRefs = parseAriaRefs(raw);
        const annotatedParts = [annotateAriaSnapshot(raw, mainRefs)];
        const allRefs = new Map(mainRefs);
        let nextCounter = allRefs.size + 1;
        if (typeof state.page.frames === 'function') {
            try {
                const mainFrame = typeof state.page.mainFrame === 'function' ? state.page.mainFrame() : null;
                const childFrames = state.page.frames().filter(frame => frame !== mainFrame);
                for (const frame of childFrames.slice(0, MAX_IFRAMES_TO_PROCESS)) {
                    if (nextCounter > MAX_SNAPSHOT_NODES)
                        break;
                    const frameUrl = frame.url();
                    if (!frameUrl || frameUrl === 'about:blank' || frameUrl.startsWith('javascript:') || frameUrl.startsWith('data:') || frameUrl.startsWith('vbscript:')) {
                        continue;
                    }
                    if (IFRAME_SKIP_PATTERNS.some(pattern => pattern.test(frameUrl)))
                        continue;
                    try {
                        const frameYaml = await frame.locator('body').ariaSnapshot({ timeout: IFRAME_SNAPSHOT_TIMEOUT_MS });
                        if (!frameYaml || frameYaml.trim().length < 10)
                            continue;
                        const frameSeen = new Map();
                        const frameRefs = new Map();
                        const frameName = frame.name() || undefined;
                        for (const line of String(frameYaml).split('\n')) {
                            if (nextCounter > MAX_SNAPSHOT_NODES)
                                break;
                            const parsedNode = matchAriaNodeLine(line);
                            if (!parsedNode)
                                continue;
                            const { role, name } = parsedNode;
                            if (name && SKIP_PATTERNS.some(pattern => pattern.test(name)))
                                continue;
                            if (!INTERACTIVE_ROLES.has(role))
                                continue;
                            const key = `${role}:${name}`;
                            const nth = frameSeen.get(key) ?? 0;
                            frameSeen.set(key, nth + 1);
                            const id = `e${nextCounter++}`;
                            const ref = { role, name, nth, frameUrl, ...(frameName ? { frameName } : {}) };
                            frameRefs.set(id, ref);
                            allRefs.set(id, ref);
                        }
                        if (frameRefs.size > 0) {
                            const queues = new Map();
                            for (const [id, ref] of frameRefs) {
                                const key = `${ref.role}:${ref.name}`;
                                queues.set(key, [...(queues.get(key) ?? []), id]);
                            }
                            const annotatedFrame = String(frameYaml).split('\n').map(line => {
                                const parsedNode = matchAriaNodeLine(line);
                                if (!parsedNode)
                                    return line;
                                const { role, name } = parsedNode;
                                if (name && SKIP_PATTERNS.some(pattern => pattern.test(name)))
                                    return line;
                                const key = `${role}:${name}`;
                                const id = queues.get(key)?.shift();
                                return id ? `${line} [${id}]` : line;
                            }).join('\n');
                            annotatedParts.push(`\n--- iframe: ${frameName || frameUrl} ---\n${annotatedFrame}`);
                        }
                    }
                    catch {
                        // Cross-origin or detached iframe; skip gracefully
                    }
                }
            }
            catch {
                // Ignore frame enumeration errors
            }
        }
        const structure = await extractPageStructure(state.page);
        if (structure) {
            attachStructureRefs(structure, allRefs);
        }
        state.refs = allRefs;
        state.lastSnapshot = annotatedParts.join('\n');
        state.lastStructure = structure;
    }
    resolveTargetUrl(action) {
        if (action.macro) {
            const expanded = expandSearchMacro(action.macro, action.query ?? action.text ?? '');
            if (!expanded) {
                throw new Error(`Unsupported search macro: ${action.macro}. Supported macros: ${getSupportedSearchMacros().join(', ')}`);
            }
            return { targetUrl: expanded, macroName: action.macro, macroQuery: action.query ?? action.text ?? '' };
        }
        if (action.url && action.url.trim().startsWith('@')) {
            const trimmed = action.url.trim();
            const spaceIdx = trimmed.indexOf(' ');
            const macroName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
            const inlineQuery = spaceIdx === -1 ? (action.query ?? action.text ?? '') : trimmed.slice(spaceIdx + 1).trim();
            const expanded = expandSearchMacro(macroName, inlineQuery);
            if (expanded) {
                return { targetUrl: expanded, macroName, macroQuery: inlineQuery };
            }
        }
        if (!action.url)
            throw new Error(`${action.type} requires url or macro`);
        return { targetUrl: action.url };
    }
    normalizeNavigableInputUrl(raw) {
        return resolveBrowserNavigationInput(raw);
    }
    async navigate(state, value) {
        const normalizedInput = this.normalizeNavigableInputUrl(value);
        const url = await this.validateUrl(normalizedInput);
        state.runtimeErrors = [];
        state.consoleLogs = [];
        state.networkEntries = [];
        state.lastHttpStatus = null;
        state.cachedVisibleText = '';
        if (isLoopbackHost(url.hostname))
            this.pendingLocalNavigation = url.origin;
        const beforeUrl = state.page.url();
        let response = null;
        try {
            response = await state.page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
        }
        catch (gotoErr) {
            const alive = this.isSessionHealthy() && !state.page.isClosed() && !state.crashed;
            if (alive && isRecoverableNavigationAbortError(gotoErr)) {
                // Fast redirects or SPA navigations sometimes trigger ERR_ABORTED while landing cleanly on a new URL.
                await state.page.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => { });
                const afterUrl = state.page.url();
                if (afterUrl && afterUrl !== beforeUrl && /^https?:\/\//i.test(afterUrl)) {
                    response = null;
                }
                else {
                    throw gotoErr;
                }
            }
            else if (alive && isNavigationTimeoutError(gotoErr)) {
                // Heavy e-commerce/SPA pages often commit and render visible DOM while a slow
                // third-party script delays domcontentloaded past 30s. Recover if content rendered.
                const afterUrl = state.page.url();
                const committed = Boolean(afterUrl && /^https?:\/\//i.test(afterUrl) && (afterUrl !== beforeUrl || beforeUrl === url.href));
                let rendered = false;
                if (committed && typeof state.page.evaluate === 'function') {
                    rendered = await Promise.race([
                        state.page.evaluate(`(() => {
              const rs = document.readyState;
              const txt = ((document.body && (document.body.innerText || document.body.textContent)) || '').trim();
              return rs === 'interactive' || rs === 'complete' || txt.length > 0;
            })()`).catch(() => false),
                        new Promise((resolve) => setTimeout(() => resolve(false), 1500))
                    ]);
                }
                if (rendered) {
                    response = null;
                }
                else {
                    throw gotoErr;
                }
            }
            else {
                throw gotoErr;
            }
        }
        finally {
            this.pendingLocalNavigation = null;
        }
        if (isLoopbackHost(url.hostname))
            this.approvedLoopbackOrigins.add(url.origin);
        const status = response?.status() ?? 0;
        state.lastHttpStatus = status > 0 ? status : null;
        await state.page.waitForLoadState('domcontentloaded', { timeout: NAVIGATION_TIMEOUT_MS }).catch(() => { });
        if (typeof state.page.evaluate === 'function') {
            await waitForDomQuietSettle(state.page, { capMs: 650, quietMs: 80 });
            await Promise.race([
                state.page.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`).catch(() => false),
                new Promise((resolve) => setTimeout(resolve, 200))
            ]);
        }
        const landedUrl = state.page.url();
        if (landedUrl && !/^(about:|chrome-error:|edge-error:|chrome:|data:|blob:)/i.test(landedUrl)) {
            await this.validateUrl(landedUrl);
        }
        state.refs.clear();
        state.lastSnapshot = '';
        state.lastStructure = null;
        this.lastTarget = { kind: 'url', url: landedUrl || url.href };
        const excerpt = typeof state.page.evaluate === 'function'
            ? await state.page.evaluate(`(() => ((document.body && (document.body.innerText || document.body.textContent)) || '').replace(/\\r/g, '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 1500))()`).catch(() => '')
            : '';
        if (typeof excerpt === 'string')
            state.cachedVisibleText = excerpt;
        await this.refreshCachedTabMetadata().catch(() => { });
    }
    async preview(state, filePath, workspace) {
        state.runtimeErrors = [];
        const previewUrl = await this.workspacePreview.open(workspace, filePath);
        await state.page.goto(previewUrl, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
        await state.page.waitForLoadState('domcontentloaded', { timeout: NAVIGATION_TIMEOUT_MS });
        if (state.page.url() !== previewUrl)
            throw new Error('Preview navigated away from the selected workspace file');
        state.refs.clear();
        state.lastSnapshot = '';
        state.lastStructure = null;
        this.lastTarget = { kind: 'preview', workspace, filePath };
    }
    async restoreLastTargetIfBlank(state) {
        if (!this.lastTarget)
            return false;
        const currentUrl = state.page.url();
        if (currentUrl && currentUrl !== 'about:blank')
            return false;
        const target = this.lastTarget;
        try {
            if (target.kind === 'preview') {
                await this.preview(state, target.filePath, target.workspace);
            }
            else {
                await this.navigate(state, target.url);
            }
            await this.captureSnapshotState(state);
            return true;
        }
        catch {
            return false;
        }
    }
    async navigateWithMacroFallback(state, action) {
        const { targetUrl, macroName, macroQuery } = this.resolveTargetUrl(action);
        if (macroName === '@google_search' && macroQuery) {
            const fallbacks = [
                targetUrl,
                `https://duckduckgo.com/html/?q=${encodeURIComponent(macroQuery)}`,
                `https://www.bing.com/search?q=${encodeURIComponent(macroQuery)}`
            ];
            let lastError = null;
            for (let i = 0; i < fallbacks.length; i++) {
                try {
                    await this.navigate(state, fallbacks[i]);
                    if (i === 0) {
                        await state.page.waitForTimeout(200);
                        const extracted = await state.page.evaluate(SEARCH_EXTRACT_SCRIPT).catch(() => []);
                        if (Array.isArray(extracted) && extracted.length === 0) {
                            const currentUrl = state.page.url();
                            if (/google\.[^/]+\/sorry/i.test(currentUrl)) {
                                continue;
                            }
                        }
                    }
                    return;
                }
                catch (error) {
                    lastError = error;
                }
            }
            if (lastError)
                throw lastError;
            return;
        }
        await this.navigate(state, targetUrl);
    }
    resolveRefFrame(state, ref) {
        if (!ref.frameName && !ref.frameUrl)
            return state.page;
        try {
            if (ref.frameName && typeof state.page.frame === 'function') {
                const byName = state.page.frame({ name: ref.frameName });
                if (byName)
                    return byName;
            }
            if (ref.frameUrl && typeof state.page.frames === 'function') {
                const exact = state.page.frames().find(f => f.url() === ref.frameUrl);
                if (exact)
                    return exact;
                const prefix = ref.frameUrl.split('?')[0] ?? '';
                if (prefix) {
                    const byPrefix = state.page.frames().find(f => f.url().startsWith(prefix));
                    if (byPrefix)
                        return byPrefix;
                }
            }
        }
        catch {
            // Fall back to main page
        }
        return state.page;
    }
    async locatorFor(state, action) {
        const rawRef = typeof action.ref === 'string' ? action.ref.trim().replace(/^@+/, '') : undefined;
        const refId = rawRef || (action.index !== undefined ? `e${action.index}` : undefined);
        if (refId) {
            let ref = state.refs.get(refId);
            if (!ref) {
                await this.restoreLastTargetIfBlank(state);
                if (!state.refs.has(refId)) {
                    await this.captureSnapshotState(state).catch(() => { });
                }
                ref = state.refs.get(refId);
            }
            if (!ref)
                throw new Error(`Unknown element ref ${refId}. Take a new snapshot before interacting.`);
            const target = this.resolveRefFrame(state, ref);
            return target.getByRole(ref.role, { name: ref.name, exact: true }).nth(ref.nth);
        }
        if (action.selector) {
            const validationErr = selectorValidationError(action.selector);
            if (validationErr)
                throw new Error(validationErr);
            const visibleCandidate = visibleSelectorCandidate(action.selector);
            if (visibleCandidate) {
                try {
                    const candidateLocator = state.page.locator(visibleCandidate);
                    if (typeof candidateLocator.count === 'function') {
                        const visibleCount = await candidateLocator.count();
                        if (visibleCount === 1) {
                            return candidateLocator.first();
                        }
                    }
                }
                catch {
                    // Fall back to standard locator
                }
            }
            return state.page.locator(action.selector).first();
        }
        throw new Error(`${action.type} requires a current ref or selector`);
    }
    async assertFillable(locator) {
        if (typeof locator.evaluate !== 'function')
            return;
        const check = await locator.evaluate((element) => {
            if (!element || !element.tagName)
                return { ok: true, reason: '' };
            const tag = String(element.tagName).toLowerCase();
            if (tag === 'textarea')
                return { ok: true, reason: '' };
            if (tag === 'input') {
                const inputType = String(element.getAttribute?.('type') || 'text').toLowerCase();
                const nonFillable = ['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'];
                if (nonFillable.includes(inputType)) {
                    return { ok: false, reason: `Cannot type into <input type="${inputType}">. Use click or selectOption instead.` };
                }
                return { ok: true, reason: '' };
            }
            if (element.isContentEditable)
                return { ok: true, reason: '' };
            const role = String(element.getAttribute?.('role') || '').toLowerCase();
            if (role === 'textbox' || role === 'searchbox' || role === 'combobox')
                return { ok: true, reason: '' };
            return {
                ok: false,
                reason: `Target <${tag}> is not an editable input, textarea, or contenteditable element.`
            };
        }).catch(() => ({ ok: true, reason: '' }));
        if (!check.ok) {
            throw new Error(check.reason);
        }
    }
    async performClick(_state, locator, doubleClick = false) {
        if (doubleClick) {
            if (typeof locator.dblclick !== 'function') {
                throw new Error('Browser engine does not support double-click actions');
            }
            await locator.dblclick({ timeout: ACTION_TIMEOUT_MS });
            return;
        }
        // A failed actionability check must not become a forced or synthetic click.
        // Retrying mutating actions could also submit the same form twice.
        await locator.click({ timeout: ACTION_TIMEOUT_MS });
    }
    async dismissConsentBanner(state) {
        for (const selector of CONSENT_DISMISS_SELECTORS) {
            const locator = state.page.locator(selector).first();
            if (typeof locator.isVisible !== 'function')
                continue;
            if (!await locator.isVisible().catch(() => false))
                continue;
            // Do not bypass actionability or retry a potentially mutating click.
            await locator.click({ timeout: ACTION_TIMEOUT_MS });
            state.refs.clear();
            return true;
        }
        return false;
    }
    async performType(state, locator, action) {
        if (typeof action.text !== 'string')
            throw new Error(`${action.type} requires text as a string`);
        await this.assertFillable(locator);
        if (action.mode === 'keyboard' && typeof state.page.keyboard.type === 'function') {
            await this.performClick(state, locator, false);
            const delay = boundedFiniteInteger(action.delay, 20, 0, 500);
            await state.page.keyboard.type(action.text, { delay });
        }
        else {
            try {
                await locator.fill(action.text, { timeout: ACTION_TIMEOUT_MS });
            }
            catch (fillErr) {
                const msg = errorMessage(fillErr);
                // ARIA combobox/searchbox wrappers often wrap an inner <input>; fall back cleanly to focus + text input.
                if (!/not an <input>, <textarea>|contenteditable/i.test(msg))
                    throw fillErr;
                await this.performClick(state, locator, false);
                if (typeof state.page.keyboard.insertText === 'function') {
                    await state.page.keyboard.insertText(action.text);
                }
                else if (typeof state.page.keyboard.type === 'function') {
                    await state.page.keyboard.type(action.text, { delay: 15 });
                }
                else {
                    throw fillErr;
                }
            }
        }
        if (action.submit || action.pressEnter) {
            await state.page.keyboard.press('Enter');
        }
    }
    async performSelectOption(locator, value) {
        try {
            const selected = await locator.selectOption(value, { timeout: ACTION_TIMEOUT_MS });
            if (!Array.isArray(selected) || selected.length > 0)
                return;
        }
        catch (error) {
            if (!/no option|option.*not found|did not match/i.test(errorMessage(error)))
                throw error;
        }
        await locator.selectOption({ label: value }, { timeout: ACTION_TIMEOUT_MS });
    }
    async performUpload(state, action, workspace) {
        const rawPaths = action.filePath ?? action.value;
        if (!rawPaths || (Array.isArray(rawPaths) && rawPaths.length === 0)) {
            throw new Error('upload requires filePath');
        }
        const list = Array.isArray(rawPaths) ? rawPaths : [rawPaths];
        const resolvedFiles = [];
        for (const item of list) {
            if (typeof item !== 'string' || !item.trim())
                throw new Error('upload requires non-empty filePath strings');
            const resolved = path.resolve(workspace, item);
            if (!isWithin(workspace, resolved)) {
                throw new Error('Upload file must stay inside the selected workspace');
            }
            const stat = await fs.stat(resolved).catch(() => null);
            if (!stat || !stat.isFile()) {
                throw new Error(`Upload file does not exist or is not a regular file: ${resolved}`);
            }
            await ensureSafeWorkspaceInputPath(workspace, resolved);
            resolvedFiles.push(resolved);
        }
        const locator = await this.locatorFor(state, action);
        if (typeof locator.setInputFiles === 'function') {
            await locator.setInputFiles(resolvedFiles, { timeout: ACTION_TIMEOUT_MS });
            state.refs.clear();
            return {
                action: action.type,
                tabId: state.id,
                url: state.page.url(),
                output: `Uploaded ${resolvedFiles.length} file(s)`
            };
        }
        const [chooser] = await Promise.all([
            state.page.waitForEvent('filechooser', { timeout: ACTION_TIMEOUT_MS }),
            this.performClick(state, locator, false)
        ]);
        await chooser.setFiles(resolvedFiles);
        state.refs.clear();
        return {
            action: action.type,
            tabId: state.id,
            url: state.page.url(),
            output: `Uploaded ${resolvedFiles.length} file(s) via file chooser`
        };
    }
    async saveDownload(state, action, workspace) {
        if (typeof action.outputFile !== 'string' || !action.outputFile.trim())
            throw new Error('download requires non-empty outputFile string');
        const target = path.resolve(workspace, action.outputFile);
        if (!isWithin(workspace, target))
            throw new Error('Download target must stay inside the selected workspace');
        await ensureSafeWorkspaceOutputPath(workspace, target);
        const locator = await this.locatorFor(state, action);
        const [download] = await Promise.all([
            state.page.waitForEvent('download', { timeout: NAVIGATION_TIMEOUT_MS }),
            this.performClick(state, locator, false)
        ]);
        // outputFile is an explicit file destination. Never let a server-selected
        // filename alter the caller's workspace-scoped target.
        const finalTarget = target;
        const temporary = `${finalTarget}.part-${crypto.randomUUID()}`;
        try {
            await download.saveAs(temporary);
            const failure = await download.failure();
            if (failure)
                throw new Error(failure);
            const stat = await fs.stat(temporary);
            if (stat.size > MAX_DOWNLOAD_BYTES)
                throw new Error(`Download exceeds ${MAX_DOWNLOAD_BYTES} bytes`);
            await fs.rename(temporary, finalTarget);
            return { action: action.type, tabId: state.id, url: state.page.url(), output: `Downloaded ${stat.size} bytes to ${finalTarget}` };
        }
        finally {
            await fs.unlink(temporary).catch(() => { });
        }
    }
    async saveScreenshot(state, action, workspace) {
        const hasOut = typeof action.outputFile === 'string' && action.outputFile.trim().length > 0;
        if (!hasOut && action.inline !== true) {
            throw new Error('screenshot requires non-empty outputFile string or inline: true');
        }
        if (!hasOut) {
            const bytes = await state.page.screenshot({
                fullPage: action.fullPage ?? false,
                type: 'jpeg',
                quality: 74
            });
            if (bytes.byteLength > MAX_SCREENSHOT_BYTES)
                throw new Error(`Screenshot exceeds ${MAX_SCREENSHOT_BYTES} bytes`);
            return {
                action: action.type,
                tabId: state.id,
                url: state.page.url(),
                title: await this.safePageTitle(state.page),
                output: `Captured live ${bytes.byteLength}-byte viewport screenshot`,
                imageBase64: bytes.toString('base64'),
                mimeType: 'image/jpeg'
            };
        }
        const target = path.resolve(workspace, action.outputFile);
        if (!isWithin(workspace, target))
            throw new Error('Screenshot target must stay inside the selected workspace');
        const extension = path.extname(target).toLowerCase();
        if (!['.png', '.jpg', '.jpeg'].includes(extension))
            throw new Error('Screenshot outputFile must end in .png, .jpg, or .jpeg');
        await ensureSafeWorkspaceOutputPath(workspace, target);
        const bytes = await state.page.screenshot({
            fullPage: action.fullPage ?? false,
            type: extension === '.png' ? 'png' : 'jpeg'
        });
        if (bytes.byteLength > MAX_SCREENSHOT_BYTES)
            throw new Error(`Screenshot exceeds ${MAX_SCREENSHOT_BYTES} bytes`);
        const temporary = `${target}.part-${crypto.randomUUID()}`;
        try {
            await fs.writeFile(temporary, bytes, { mode: 0o600 });
            await fs.rename(temporary, target);
            return {
                action: action.type,
                tabId: state.id,
                url: state.page.url(),
                output: `Saved ${bytes.byteLength}-byte screenshot to ${target}`,
                ...(action.inline !== false && bytes.byteLength <= 2 * 1024 * 1024
                    ? { imageBase64: bytes.toString('base64'), mimeType: extension === '.png' ? 'image/png' : 'image/jpeg' }
                    : {})
            };
        }
        finally {
            await fs.unlink(temporary).catch(() => { });
        }
    }
    async runAction(action, workspace = this.workspace) {
        if (!action || typeof action.type !== 'string')
            throw new Error('Every browser action needs a type');
        if (action.type === 'newTab' || action.type === 'new_tab') {
            const initialUrl = action.macro
                ? expandSearchMacro(action.macro, action.query ?? action.text ?? '')
                : action.url;
            if (action.macro && !initialUrl)
                throw new Error(`Unsupported search macro: ${action.macro}`);
            const state = await this.createTab(initialUrl ?? undefined);
            return { action: action.type, tabId: state.id, url: state.page.url(), title: await this.safePageTitle(state.page) };
        }
        if (action.type === 'listTabs' || action.type === 'list_tabs') {
            const data = await Promise.all([...this.tabs.values()].filter(tab => !tab.page.isClosed() && !tab.crashed).map(async (tab) => ({
                tabId: tab.id, active: tab.id === this.activeTabId, url: tab.page.url(), title: await this.safePageTitle(tab.page)
            })));
            return { action: action.type, data };
        }
        const requested = this.requestedTab(action);
        const state = requested ?? await this.activeTab();
        if (action.type === 'switchTab' || action.type === 'switch_tab') {
            await state.page.bringToFront?.().catch(() => { });
            return { action: action.type, tabId: state.id, url: state.page.url(), title: await this.safePageTitle(state.page) };
        }
        if (action.type === 'closeTab' || action.type === 'close_tab') {
            await state.page.close();
            this.tabs.delete(state.id);
            if (this.activeTabId === state.id)
                this.activeTabId = null;
            return { action: action.type, tabId: state.id, output: 'Tab closed' };
        }
        if (action.type === 'search') {
            const results = await this.searchUnlocked(action.query ?? action.text ?? '');
            const active = await this.activeTab();
            return { action: action.type, tabId: active.id, url: active.page.url(), data: results };
        }
        if (action.type === 'goto' || action.type === 'open' || action.type === 'navigate') {
            await this.navigateWithMacroFallback(state, action);
            return {
                action: action.type,
                tabId: state.id,
                url: state.page.url(),
                title: await this.safePageTitle(state.page),
                ...(typeof state.lastHttpStatus === 'number' ? { httpStatus: state.lastHttpStatus } : {})
            };
        }
        if (action.type === 'preview') {
            if (typeof action.filePath !== 'string')
                throw new Error('preview requires filePath');
            await this.preview(state, action.filePath, workspace);
            return { action: action.type, tabId: state.id, url: state.page.url(), title: await this.safePageTitle(state.page), output: 'Rendered in an isolated internal preview. This browser-only origin is not user-openable. Start a real local server with sysRunBg if the user needs an interactive URL.' };
        }
        if (action.type === 'readPage' || action.type === 'read_page') {
            const inspected = await this.inspectPageForAgentUnlocked({
                tabId: state.id,
                maxChars: action.maxChars,
                includeSnapshot: action.includeSnapshot
            });
            const consoleErrors = (state.consoleLogs ?? []).filter(c => c.level === 'error' || c.level === 'pageerror').slice(-10);
            const failedRequests = (state.networkEntries ?? []).filter(n => n.failed || n.status >= 400).slice(-10);
            return {
                action: action.type,
                tabId: inspected.tabId,
                url: inspected.url,
                title: inspected.title,
                output: [
                    `URL: ${inspected.url}`,
                    `Title: ${inspected.title}`,
                    `Viewport: ${inspected.viewport.width}x${inspected.viewport.height} (${inspected.tabs.length} open tab(s))`,
                    ...(inspected.media.length ? [`Media: ${JSON.stringify(inspected.media)}`] : []),
                    ...(inspected.visibleText ? [`\nVisible Text:\n${inspected.visibleText}`] : []),
                    ...(inspected.snapshot ? [`\nInteractive Accessibility Tree (${inspected.refsCount} refs):\n${inspected.snapshot}`] : []),
                    ...(inspected.runtimeErrors.length ? [`\nRuntime Errors:\n${inspected.runtimeErrors.join('\n')}`] : []),
                    ...(failedRequests.length ? [`\nFailed Network Requests (${failedRequests.length}):\n${failedRequests.map(r => `${r.method} ${r.status || 'ERR'} ${r.url}`).join('\n')}`] : [])
                ].join('\n'),
                data: {
                    ...inspected,
                    consoleErrors,
                    failedRequests
                }
            };
        }
        if (action.type === 'inspect') {
            const locator = await this.locatorFor(state, action);
            const requestedStyles = Array.isArray(action.styles) && action.styles.length > 0
                ? action.styles.slice(0, 32).map(s => String(s))
                : ['display', 'position', 'color', 'backgroundColor', 'fontSize', 'fontFamily', 'padding', 'margin', 'width', 'height', 'visibility', 'opacity'];
            const inspected = await locator.evaluate?.((el, props) => {
                const cs = globalThis.getComputedStyle(el);
                const rect = el.getBoundingClientRect();
                const styles = {};
                for (const p of props) {
                    styles[p] = cs.getPropertyValue(p) || cs[p] || '';
                }
                const attrs = {};
                for (const attr of Array.from(el.attributes || [])) {
                    attrs[attr.name] = String(attr.value || '').slice(0, 200);
                }
                return {
                    tagName: String(el.tagName || '').toLowerCase(),
                    id: String(el.id || ''),
                    className: String(el.className || ''),
                    text: String(el.innerText || el.textContent || '').trim().slice(0, 1200),
                    rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
                    attributes: attrs,
                    styles
                };
            }, requestedStyles);
            if (inspected?.rect) {
                this.emitAgentCursor(inspected.rect.x + inspected.rect.width / 2, inspected.rect.y + inspected.rect.height / 2, 'inspect', action.selector || action.ref || 'element');
            }
            return {
                action: action.type,
                tabId: state.id,
                url: state.page.url(),
                output: JSON.stringify(inspected, null, 2),
                data: inspected
            };
        }
        if (action.type === 'console') {
            const limit = boundedFiniteInteger(action.limit, 50, 1, 150);
            const raw = state.consoleLogs ?? [];
            const filtered = action.errorsOnly ? raw.filter(entry => entry.level === 'error' || entry.level === 'pageerror' || entry.level === 'warning') : raw;
            const entries = filtered.slice(-limit);
            return {
                action: action.type,
                tabId: state.id,
                url: state.page.url(),
                output: entries.length
                    ? entries.map(e => `[${e.level}] ${e.text}`).join('\n')
                    : 'No console messages recorded for this tab.',
                data: { entries, total: raw.length }
            };
        }
        if (action.type === 'network') {
            const limit = boundedFiniteInteger(action.limit, 50, 1, 150);
            const raw = state.networkEntries ?? [];
            const filtered = action.errorsOnly ? raw.filter(entry => entry.failed || entry.status >= 400) : raw;
            const entries = filtered.slice(-limit);
            return {
                action: action.type,
                tabId: state.id,
                url: state.page.url(),
                output: entries.length
                    ? entries.map(e => `${e.method} ${e.status || 'ERR'} [${e.resourceType}] ${e.url}${e.errorText ? ` (${e.errorText})` : ''}`).join('\n')
                    : 'No network requests recorded for this tab.',
                data: { entries, total: raw.length }
            };
        }
        if (action.type === 'evaluate') {
            const expr = typeof action.expression === 'string' && action.expression.trim()
                ? action.expression.trim()
                : (typeof action.text === 'string' ? action.text.trim() : '');
            if (!expr)
                throw new Error('evaluate requires a non-empty expression string');
            if (expr.length > 16_000)
                throw new Error('evaluate expression exceeds 16000 character limit');
            const result = await state.page.evaluate(`(async () => { return (${expr}); })()`);
            let serialized = '';
            try {
                serialized = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
            }
            catch {
                serialized = String(result);
            }
            const bounded = String(serialized ?? 'undefined').slice(0, 16_000);
            return {
                action: action.type,
                tabId: state.id,
                url: state.page.url(),
                output: bounded,
                data: result
            };
        }
        if (action.type === 'snapshot' || action.type === 'scrape') {
            const snapshot = await this.snapshotUnlocked(action.offset ?? 0);
            return {
                action: action.type,
                tabId: snapshot.tabId,
                url: snapshot.url,
                title: snapshot.title,
                output: snapshot.text + (state.runtimeErrors.length ? `\nRuntime errors: ${state.runtimeErrors.join('; ')}` : ''),
                ...(snapshot.structure ? { structure: snapshot.structure } : {}),
                data: {
                    runtimeErrors: [...state.runtimeErrors],
                    refsCount: snapshot.refsCount,
                    truncated: snapshot.truncated,
                    totalChars: snapshot.totalChars,
                    nextOffset: snapshot.nextOffset,
                    ...(snapshot.structure ? { structure: snapshot.structure } : {})
                }
            };
        }
        if (action.type === 'click' || action.type === 'clickIndex') {
            const hasCoords = typeof action.x === 'number' && Number.isFinite(action.x)
                && typeof action.y === 'number' && Number.isFinite(action.y)
                && !action.ref && action.index === undefined && !action.selector;
            if (hasCoords) {
                const vp = typeof state.page.viewportSize === 'function' ? state.page.viewportSize() : null;
                const cx = Math.max(0, Math.min(vp?.width ?? this.cachedWidth, Math.round(action.x)));
                const cy = Math.max(0, Math.min(vp?.height ?? this.cachedHeight, Math.round(action.y)));
                const btn = action.button === 'right' || action.button === 'middle' ? action.button : 'left';
                this.emitAgentCursor(cx, cy, action.doubleClick ? 'dblclick' : 'click', `(${cx}, ${cy})`);
                void drawCausyneInteractionHighlight(state.page, { x: cx, y: cy });
                if (action.doubleClick && typeof state.page.mouse.dblclick === 'function') {
                    await state.page.mouse.dblclick(cx, cy, { button: btn });
                }
                else if (typeof state.page.mouse.click === 'function') {
                    await state.page.mouse.click(cx, cy, { button: btn });
                }
                else if (state.page.mouse.move && state.page.mouse.down && state.page.mouse.up) {
                    await state.page.mouse.move(cx, cy);
                    await state.page.mouse.down({ button: btn });
                    await state.page.mouse.up({ button: btn });
                }
                state.refs.clear();
                return { action: action.type, tabId: state.id, url: state.page.url(), output: `Clicked coordinates (${cx}, ${cy})` };
            }
            const locator = await this.locatorFor(state, action);
            const box = typeof locator.boundingBox === 'function' ? await locator.boundingBox({ timeout: 1500 }).catch(() => null) : null;
            if (box) {
                this.emitAgentCursor(box.x + box.width / 2, box.y + box.height / 2, action.doubleClick ? 'dblclick' : 'click', action.ref || action.selector || 'element');
                void drawCausyneInteractionHighlight(state.page, { x: box.x, y: box.y, width: box.width, height: box.height });
            }
            await this.performClick(state, locator, Boolean(action.doubleClick));
            state.refs.clear();
            return { action: action.type, tabId: state.id, url: state.page.url(), output: 'Element clicked' };
        }
        if (action.type === 'hover') {
            const hasCoords = typeof action.x === 'number' && Number.isFinite(action.x)
                && typeof action.y === 'number' && Number.isFinite(action.y)
                && !action.ref && action.index === undefined && !action.selector;
            if (hasCoords) {
                const vp = typeof state.page.viewportSize === 'function' ? state.page.viewportSize() : null;
                const cx = Math.max(0, Math.min(vp?.width ?? this.cachedWidth, Math.round(action.x)));
                const cy = Math.max(0, Math.min(vp?.height ?? this.cachedHeight, Math.round(action.y)));
                this.emitAgentCursor(cx, cy, 'hover', `(${cx}, ${cy})`);
                if (typeof state.page.mouse.move === 'function') {
                    await state.page.mouse.move(cx, cy);
                }
                return { action: action.type, tabId: state.id, url: state.page.url(), output: `Hovered coordinates (${cx}, ${cy})` };
            }
            const locator = await this.locatorFor(state, action);
            const box = typeof locator.boundingBox === 'function' ? await locator.boundingBox({ timeout: 1500 }).catch(() => null) : null;
            if (box) {
                this.emitAgentCursor(box.x + box.width / 2, box.y + box.height / 2, 'hover', action.ref || action.selector || 'element');
            }
            if (typeof locator.hover === 'function') {
                await locator.hover({ timeout: ACTION_TIMEOUT_MS });
            }
            else {
                throw new Error('Browser engine cannot hover this element');
            }
            return { action: action.type, tabId: state.id, url: state.page.url(), output: 'Element hovered' };
        }
        if (action.type === 'type' || action.type === 'typeIndex' || action.type === 'fill') {
            const locator = await this.locatorFor(state, action);
            const box = typeof locator.boundingBox === 'function' ? await locator.boundingBox({ timeout: 1500 }).catch(() => null) : null;
            if (box) {
                this.emitAgentCursor(box.x + box.width / 2, box.y + box.height / 2, 'type', action.ref || action.selector || 'input');
                void drawCausyneInteractionHighlight(state.page, { x: box.x, y: box.y, width: box.width, height: box.height });
            }
            await this.performType(state, locator, action);
            return { action: action.type, tabId: state.id, url: state.page.url(), output: 'Text entered' };
        }
        if (action.type === 'selectOption' || action.type === 'select') {
            const value = action.value ?? action.option ?? action.text;
            if (typeof value !== 'string')
                throw new Error(`${action.type} requires a string value`);
            const locator = await this.locatorFor(state, action);
            await this.performSelectOption(locator, value);
            return { action: action.type, tabId: state.id, url: state.page.url(), output: 'Option selected' };
        }
        if (action.type === 'keyPress' || action.type === 'press') {
            if (typeof action.key !== 'string' || !action.key.trim()) {
                throw new Error('keyPress requires a non-empty key');
            }
            const normalizedKey = normalizeBrowserKey(action.key);
            await state.page.keyboard.press(normalizedKey);
            return { action: action.type, tabId: state.id, url: state.page.url(), output: `Pressed ${normalizedKey}` };
        }
        if (action.type === 'scroll') {
            const amount = boundedFiniteInteger(action.amount, 700, 1, 10_000);
            const direction = action.direction ?? 'down';
            if (!['up', 'down', 'left', 'right'].includes(direction))
                throw new Error('Unsupported scroll direction');
            const x = direction === 'left' ? -amount : direction === 'right' ? amount : 0;
            const y = direction === 'up' ? -amount : direction === 'down' ? amount : 0;
            await state.page.mouse.wheel(x, y);
            return { action: action.type, tabId: state.id, url: state.page.url(), output: `Scrolled ${direction} ${amount}px` };
        }
        if (action.type === 'wait') {
            const waitTimeout = boundedFiniteInteger(action.timeout ?? action.amount, 1_000, 50, 30_000);
            if (action.selector) {
                const validationErr = selectorValidationError(action.selector);
                if (validationErr)
                    throw new Error(validationErr);
                if (typeof state.page.waitForSelector === 'function') {
                    await state.page.waitForSelector(action.selector, { timeout: waitTimeout });
                }
                else {
                    const loc = state.page.locator(action.selector).first();
                    if (typeof loc.waitFor === 'function') {
                        await loc.waitFor({ timeout: waitTimeout });
                    }
                    else {
                        throw new Error('Browser engine cannot wait for selectors');
                    }
                }
            }
            else {
                if (action.waitForNetwork) {
                    await state.page.waitForLoadState('networkidle', { timeout: waitTimeout });
                }
                await state.page.evaluate(WAIT_FOR_PAGE_READY_SCRIPT).catch(() => { });
                await state.page.waitForTimeout(Math.min(waitTimeout, 2_000));
            }
            const dismissed = action.dismissConsent ? await this.dismissConsentBanner(state) : false;
            return { action: action.type, tabId: state.id, url: state.page.url(), output: dismissed ? 'Wait completed; consent banner dismissed' : 'Wait completed' };
        }
        if (action.type === 'viewport') {
            const width = Math.floor(Number(action.width ?? 1280));
            const height = Math.floor(Number(action.height ?? 800));
            if (!Number.isFinite(width) || !Number.isFinite(height) || width < 100 || width > 4000 || height < 100 || height > 4000) {
                throw new Error('viewport width and height must be between 100 and 4000 pixels');
            }
            if (typeof state.page.setViewportSize !== 'function') {
                throw new Error('Browser engine does not support viewport resizing');
            }
            await state.page.setViewportSize({ width, height });
            this.cachedWidth = width;
            this.cachedHeight = height;
            return { action: action.type, tabId: state.id, url: state.page.url(), output: `Viewport set to ${width}x${height}` };
        }
        if (action.type === 'back') {
            try {
                await state.page.goBack({ waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
            }
            catch (error) {
                if (!errorMessage(error).includes('NS_BINDING_CANCELLED') && !isRecoverableNavigationAbortError(error))
                    throw error;
            }
        }
        else if (action.type === 'forward') {
            try {
                await state.page.goForward({ waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
            }
            catch (error) {
                if (!errorMessage(error).includes('NS_BINDING_CANCELLED') && !isRecoverableNavigationAbortError(error))
                    throw error;
            }
        }
        else if (action.type === 'reload' || action.type === 'refresh') {
            try {
                await state.page.reload({ waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
            }
            catch (error) {
                if (!errorMessage(error).includes('NS_BINDING_CANCELLED') && !isRecoverableNavigationAbortError(error))
                    throw error;
            }
        }
        else if (action.type === 'extract') {
            if (action.schema) {
                const check = validateExtractSchema(action.schema);
                if (!check.ok)
                    throw new Error(`Invalid extract schema: ${check.error}`);
                if (state.refs.size === 0) {
                    await this.captureSnapshotState(state);
                }
                const extracted = extractDeterministic({ schema: action.schema, refs: state.refs });
                return {
                    action: action.type,
                    tabId: state.id,
                    url: state.page.url(),
                    output: JSON.stringify(extracted),
                    data: extracted
                };
            }
            const selector = action.selector ?? 'body';
            const validationErr = selectorValidationError(selector);
            if (validationErr)
                throw new Error(validationErr);
            const output = boundedText(await state.page.locator(selector).first().innerText({ timeout: ACTION_TIMEOUT_MS }));
            return { action: action.type, tabId: state.id, url: state.page.url(), output };
        }
        else if (action.type === 'links') {
            if (action.selector) {
                const validationErr = selectorValidationError(action.selector);
                if (validationErr)
                    throw new Error(validationErr);
            }
            const data = await state.page.evaluate(LINKS_EXTRACT_SCRIPT, { selector: action.selector, offset: boundedFiniteInteger(action.offset, 0, 0, 100_000), limit: boundedFiniteInteger(action.limit, 50, 1, 200) });
            return { action: action.type, tabId: state.id, url: state.page.url(), data };
        }
        else if (action.type === 'images') {
            const data = await state.page.evaluate(IMAGES_EXTRACT_SCRIPT, { limit: action.limit ?? 100 });
            return { action: action.type, tabId: state.id, url: state.page.url(), data };
        }
        else if (action.type === 'upload') {
            return this.performUpload(state, action, workspace);
        }
        else if (action.type === 'download') {
            return this.saveDownload(state, action, workspace);
        }
        else if (action.type === 'screenshot') {
            return this.saveScreenshot(state, action, workspace);
        }
        else {
            throw new Error(`Unsupported browser action: ${action.type}`);
        }
        state.refs.clear();
        return { action: action.type, tabId: state.id, url: state.page.url(), title: await this.safePageTitle(state.page) };
    }
    /** Reads page.title() safely even if an immediate client redirect destroyed the mid-flight execution context. */
    async safePageTitle(page) {
        try {
            return await page.title();
        }
        catch (error) {
            if (!isExecutionContextDestroyedError(error))
                throw error;
            try {
                await page.waitForLoadState('domcontentloaded', { timeout: 2000 });
                return await page.title();
            }
            catch {
                return '';
            }
        }
    }
    touch() {
        const generation = ++this.idleGeneration;
        if (this.idleTimer)
            clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => {
            void this.enqueueOperation(async () => {
                if (generation === this.idleGeneration)
                    await this.close();
            });
        }, IDLE_CLOSE_MS);
        this.idleTimer.unref?.();
    }
}
const sharedBrowsers = new Map();
export function causyneBrowser(options) {
    const workspace = canonicalWorkspacePath(options?.workspace ?? process.cwd());
    let browser = sharedBrowsers.get(workspace);
    if (!browser) {
        browser = new CausyneBrowser({ workspace });
        sharedBrowsers.set(workspace, browser);
    }
    return browser;
}
export async function closeCausyneBrowser() {
    const browsers = [...sharedBrowsers.values()];
    sharedBrowsers.clear();
    await Promise.all(browsers.map(browser => browser.close()));
}
const INTERACTIVE_BROWSER_ACTIONS = new Set([
    'click', 'clickIndex',
    'type', 'typeIndex', 'fill',
    'selectOption', 'select',
    'keyPress', 'press',
    'hover',
    'upload',
    'evaluate'
]);
export function validateBrowserActSandbox(args, workspaceRoot, isInternalUrl, isPathAllowed) {
    const actions = Array.isArray(args?.actions) ? args.actions : [];
    let hasDownload = false;
    for (const action of actions) {
        if (!action || typeof action !== 'object')
            continue;
        if (action.type === 'preview') {
            const filePath = typeof action.filePath === 'string' ? action.filePath : '';
            if (!filePath || !/\.html?$/i.test(filePath) || !isPathAllowed(path.resolve(workspaceRoot, filePath))) {
                return { allowed: false, reason: 'Preview requires an HTML file inside the selected workspace', risk: 'forbidden' };
            }
        }
        const rawUrl = typeof action.url === 'string' ? action.url.trim() : '';
        const rawMacro = typeof action.macro === 'string' ? action.macro.trim() : '';
        if (rawMacro) {
            const expanded = expandSearchMacro(rawMacro, typeof action.query === 'string' ? action.query : '');
            if (!expanded || isInternalUrl(expanded)) {
                return { allowed: false, reason: 'Cannot navigate the agent browser to an internal or invalid URL', risk: 'forbidden' };
            }
        }
        if (rawUrl) {
            let urlToCheck = rawUrl;
            if (rawUrl.startsWith('@')) {
                const spaceIdx = rawUrl.indexOf(' ');
                const macroName = spaceIdx === -1 ? rawUrl : rawUrl.slice(0, spaceIdx);
                const query = spaceIdx === -1 ? (typeof action.query === 'string' ? action.query : '') : rawUrl.slice(spaceIdx + 1).trim();
                const expanded = expandSearchMacro(macroName, query);
                if (!expanded) {
                    return { allowed: false, reason: 'Cannot navigate the agent browser to an internal or invalid URL', risk: 'forbidden' };
                }
                urlToCheck = expanded;
            }
            else if (!/^[A-Za-z][A-Za-z\d+.-]*:(?!\d+(?:[/?#]|$))/.test(rawUrl)) {
                const classified = classifyBrowserNavigationInput(rawUrl);
                if (classified.kind === 'url' && classified.url) {
                    urlToCheck = classified.url;
                }
            }
            if (isInternalUrl(urlToCheck)) {
                return { allowed: false, reason: 'Cannot navigate the agent browser to an internal or invalid URL', risk: 'forbidden' };
            }
        }
        if (action.type === 'download' || (action.type === 'screenshot' && action.inline !== true)) {
            const out = typeof action.outputFile === 'string' ? action.outputFile : '';
            if (!out || !isPathAllowed(path.resolve(workspaceRoot, out))) {
                return { allowed: false, reason: 'Browser downloads must stay inside the selected workspace', risk: 'forbidden' };
            }
            hasDownload = true;
        }
        if (action.type === 'upload') {
            const rawPaths = action.filePath ?? action.value;
            const list = Array.isArray(rawPaths) ? rawPaths : rawPaths ? [rawPaths] : [];
            if (list.length === 0) {
                return { allowed: false, reason: 'Browser uploads must specify a file inside the selected workspace', risk: 'forbidden' };
            }
            for (const item of list) {
                if (typeof item !== 'string' || !item || !isPathAllowed(path.resolve(workspaceRoot, item))) {
                    return { allowed: false, reason: 'Browser uploads must stay inside the selected workspace', risk: 'forbidden' };
                }
            }
        }
    }
    if (hasDownload) {
        return { allowed: true, risk: 'extreme', reason: 'Writes browser content to the selected workspace' };
    }
    if (actions.some(action => typeof action?.type === 'string' && (INTERACTIVE_BROWSER_ACTIONS.has(action.type) || (action.type === 'wait' && action.dismissConsent === true)))) {
        return { allowed: true, risk: 'dangerous', reason: 'Interacts with a website through the dedicated agent browser' };
    }
    return { allowed: true, risk: 'safe' };
}

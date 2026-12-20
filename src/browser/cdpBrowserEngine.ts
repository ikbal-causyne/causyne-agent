/**
 * Causyne Direct Chromium & CDP Engine Helpers
 *
 * Clean, strict-TypeScript browser launch, CDP User-Agent normalization,
 * DOM-mutation quiet settling, interaction corner-bracket highlighting,
 * human-verification gate detection, and dark search results rendering.
 *
 * Architectural notes:
 * - Spawns installed Chromium-family binaries directly with minimal standard
 *   flags and attaches over loopback CDP instead of Playwright automation pipes.
 * - Never touches or copies user Chrome profile directories or OS Keychain data.
 * - Never attempts to solve or bypass CAPTCHA or human-verification challenges;
 *   detects them cleanly and hands control back to the human in Web Studio.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { publicResultUrl, type SearchResult } from './searchProviders.js';

export interface DirectChromiumLaunchOptions {
  executablePath: string;
  userDataDir: string;
  headless: boolean;
  viewportWidth?: number | undefined;
  viewportHeight?: number | undefined;
  startupTimeoutMs?: number | undefined;
}

export interface DirectChromiumHandle {
  wsEndpoint: string;
  pid: number | undefined;
  stop: () => Promise<void>;
}

export interface VerificationGateInfo {
  detected: boolean;
  provider?: string | undefined;
  reason?: string | undefined;
}

export interface DomQuietSettleResult {
  reason: 'quiet' | 'cap' | 'error';
  elapsedMs: number;
  url?: string | undefined;
  title?: string | undefined;
  mutationCount?: number | undefined;
}

export interface ClickablePointCheck {
  ok: boolean;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  covered?: boolean | undefined;
  coveredBy?: string | undefined;
  reason?: string | undefined;
}

export interface MinimalCdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export interface MinimalEvalPage {
  evaluate<T>(expression: string | ((arg?: unknown) => T | Promise<T>), arg?: unknown): Promise<T>;
  isClosed(): boolean;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 25_000;
const activeProcesses = new Set<DirectChromiumHandle>();
let exitHookInstalled = false;

function installProcessExitCleanup(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const handle of activeProcesses) {
      if (typeof handle.pid === 'number' && handle.pid > 0) {
        try {
          if (process.platform === 'win32') {
            process.kill(handle.pid, 'SIGKILL');
          } else {
            process.kill(-handle.pid, 'SIGTERM');
          }
        } catch {
          // Process already exited.
        }
      }
    }
  });
}

/**
 * Detect Ubuntu/Linux Snap-confined Chromium binaries, which hide temp/custom
 * user-data-dirs and fail to expose a reachable DevTools port.
 */
export function isLinuxSnapChromium(candidatePath: string): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const resolved = fsSync.realpathSync(candidatePath);
    if (resolved.includes('/snap/')) return true;
    const fd = fsSync.openSync(resolved, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const bytesRead = fsSync.readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, bytesRead).toString('utf8');
      return head.startsWith('#!') && head.includes('/snap/');
    } finally {
      fsSync.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function isRunningInsideLinuxContainer(): boolean {
  if (process.platform !== 'linux') return false;
  return fsSync.existsSync('/.dockerenv') || fsSync.existsSync('/run/.containerenv');
}

/**
 * Build minimal standard Chromium launch flags without automation-pipe bloat.
 */
export function buildDirectChromiumArgs(options: DirectChromiumLaunchOptions): string[] {
  const width = Math.max(640, Math.min(2560, Math.round(options.viewportWidth ?? 1360)));
  const height = Math.max(480, Math.min(1600, Math.round(options.viewportHeight ?? 880)));
  const args = [
    `--user-data-dir=${options.userDataDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--allow-pre-commit-input',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--autoplay-policy=no-user-gesture-required',
    `--window-size=${width},${height}`
  ];

  // Isolated workspace profiles never need the OS keychain prompt.
  if (process.platform === 'darwin') {
    args.push('--use-mock-keychain');
  } else if (process.platform === 'linux') {
    args.push('--password-store=basic');
  }

  if (options.headless) {
    args.push('--headless=new');
  }

  if (
    process.platform === 'linux'
    && ((typeof process.getuid === 'function' && process.getuid() === 0) || isRunningInsideLinuxContainer())
  ) {
    args.push('--no-sandbox');
  }

  args.push('about:blank');
  return args;
}

function parseDevToolsActivePortText(raw: string): string | null {
  const lines = raw.trim().split(/\r?\n/);
  if (lines.length < 2) return null;
  const portText = (lines[0] ?? '').trim();
  const wsPath = (lines[1] ?? '').trim();
  if (!/^\d{2,5}$/.test(portText)) return null;
  const port = Number.parseInt(portText, 10);
  if (port < 1024 || port > 65535) return null;
  if (!wsPath.startsWith('/devtools/browser/')) return null;
  return `ws://127.0.0.1:${port}${wsPath}`;
}

function extractWsUrlFromStderr(stderrText: string): string | null {
  const marker = 'DevTools listening on ';
  const idx = stderrText.lastIndexOf(marker);
  if (idx === -1) return null;
  const tail = stderrText.slice(idx + marker.length).trim();
  const endIdx = tail.search(/[\s\r\n]/);
  const candidate = endIdx === -1 ? tail : tail.slice(0, endIdx);
  if (!candidate.startsWith('ws://127.0.0.1:') && !candidate.startsWith('ws://localhost:')) {
    return null;
  }
  return candidate;
}

async function sendCdpBrowserClose(wsUrl: string): Promise<boolean> {
  const WebSocketCtor = globalThis.WebSocket;
  if (typeof WebSocketCtor !== 'function') return false;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      resolve(ok);
    };
    const ws = new WebSocketCtor(wsUrl);
    const timer = setTimeout(() => finish(false), 2500);
    timer.unref?.();
    ws.onopen = () => {
      try {
        ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
      } catch {
        finish(false);
      }
    };
    ws.onmessage = () => finish(true);
    ws.onclose = () => finish(true);
    ws.onerror = () => finish(false);
  });
}

function drainStderrWithoutPipeBreak(proc: ChildProcess): void {
  const stderr = proc.stderr;
  if (!stderr) return;
  // Drain stderr instead of destroying the pipe so subsequent Chromium warnings
  // never trigger SIGPIPE/EPIPE and crash the live browser process mid-session.
  stderr.removeAllListeners('data');
  stderr.resume();
  (stderr as { unref?: () => void }).unref?.();
}

function signalProcessGroup(proc: ChildProcess, sig: NodeJS.Signals): void {
  if (typeof proc.pid !== 'number' || proc.pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/F', '/T', '/PID', String(proc.pid)], {
        stdio: 'ignore',
        windowsHide: true
      });
      killer.unref();
    } catch {
      try { proc.kill(); } catch { /* ignore */ }
    }
    return;
  }
  try {
    process.kill(-proc.pid, sig);
  } catch {
    try { proc.kill(sig); } catch { /* ignore */ }
  }
}

/**
 * Spawn Chromium directly with clean standard flags and wait until its
 * loopback DevTools WebSocket endpoint is ready.
 */
export async function launchDirectChromium(
  options: DirectChromiumLaunchOptions
): Promise<DirectChromiumHandle> {
  if (isLinuxSnapChromium(options.executablePath)) {
    throw new Error(
      `${options.executablePath} is Snap Chromium, which restricts custom profiles and DevTools sockets. `
      + 'Install Google Chrome (.deb) or non-Snap Chromium and set CAUSYNE_BROWSER_EXECUTABLE if needed.'
    );
  }

  await fs.mkdir(options.userDataDir, { recursive: true, mode: 0o700 });
  const activePortFile = path.join(options.userDataDir, 'DevToolsActivePort');
  await fs.rm(activePortFile, { force: true }).catch(() => {});

  const args = buildDirectChromiumArgs(options);
  const timeoutMs = Math.max(4000, options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);

  const proc = spawn(options.executablePath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: options.headless
  });

  let stderrBuf = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    if (stderrBuf.length < 16_384) {
      stderrBuf += chunk.toString('utf8');
    }
  });

  let exitedCode: number | null = null;
  let exitedSignal: NodeJS.Signals | null = null;
  let spawnError: Error | null = null;
  proc.once('error', (err) => { spawnError = err; });
  proc.once('exit', (code, sig) => {
    exitedCode = code;
    exitedSignal = sig;
  });

  let stopped = false;
  let resolvedWs: string | null = null;

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    activeProcesses.delete(handle);
    if (exitedCode === null && exitedSignal === null) {
      // Ask Chrome to close cleanly over CDP first so cookies and storage flush intact.
      if (resolvedWs) {
        await sendCdpBrowserClose(resolvedWs).catch(() => false);
      }
      const graceEnd = Date.now() + 2500;
      while (exitedCode === null && exitedSignal === null && Date.now() < graceEnd) {
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      if (exitedCode === null && exitedSignal === null) {
        signalProcessGroup(proc, 'SIGTERM');
        const termEnd = Date.now() + 2000;
        while (exitedCode === null && exitedSignal === null && Date.now() < termEnd) {
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
      }
      if (exitedCode === null && exitedSignal === null) {
        signalProcessGroup(proc, 'SIGKILL');
      }
    } else if (process.platform !== 'win32') {
      // Reap any stray helper processes remaining in the process group.
      signalProcessGroup(proc, 'SIGKILL');
    }
  };

  const handle: DirectChromiumHandle = {
    wsEndpoint: '',
    pid: proc.pid,
    stop
  };
  installProcessExitCleanup();
  activeProcesses.add(handle);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !stopped) {
    if (spawnError) {
      await stop();
      throw spawnError;
    }
    try {
      const raw = await fs.readFile(activePortFile, 'utf8');
      const ws = parseDevToolsActivePortText(raw);
      if (ws) {
        resolvedWs = ws;
        handle.wsEndpoint = ws;
        drainStderrWithoutPipeBreak(proc);
        proc.unref();
        return handle;
      }
    } catch {
      // File not written yet.
    }
    const fromStderr = extractWsUrlFromStderr(stderrBuf);
    if (fromStderr) {
      resolvedWs = fromStderr;
      handle.wsEndpoint = fromStderr;
      drainStderrWithoutPipeBreak(proc);
      proc.unref();
      return handle;
    }
    if (exitedCode !== null || exitedSignal !== null) {
      const tail = stderrBuf.trim().slice(-600);
      await stop();
      throw new Error(
        `Chromium exited during startup (code=${String(exitedCode)}, signal=${String(exitedSignal)})${tail ? `: ${tail}` : ''}`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  await stop();
  throw new Error(`Chromium did not open its loopback DevTools port within ${Math.round(timeoutMs / 1000)}s`);
}

/**
 * Normalize HeadlessChrome user-agent strings to standard Chrome strings over CDP
 * so modern websites do not break feature detection on headless embedded panels.
 */
export async function normalizeHeadlessUserAgent(cdp: MinimalCdpSession): Promise<void> {
  try {
    const rawInfo = await cdp.send('Browser.getVersion');
    const versionInfo = rawInfo && typeof rawInfo === 'object' ? (rawInfo as Record<string, unknown>) : {};
    const rawUa = typeof versionInfo.userAgent === 'string' ? versionInfo.userAgent : '';
    if (!rawUa || !rawUa.includes('HeadlessChrome/')) return;
    const normalizedUa = rawUa.replaceAll('HeadlessChrome/', 'Chrome/');
    const versionMatch = normalizedUa.match(/Chrome\/(\d+)\.(\d+\.\d+\.\d+)/);
    const majorVersion = versionMatch?.[1] ?? '130';
    const fullVersion = versionMatch ? `${versionMatch[1]}.${versionMatch[2]}` : `${majorVersion}.0.0.0`;
    const platform = process.platform === 'darwin'
      ? 'macOS'
      : process.platform === 'win32'
        ? 'Windows'
        : 'Linux';

    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: normalizedUa,
      acceptLanguage: 'en-US,en;q=0.9',
      userAgentMetadata: {
        brands: [
          { brand: 'Chromium', version: majorVersion },
          { brand: 'Google Chrome', version: majorVersion },
          { brand: 'Not;A=Brand', version: '99' }
        ],
        fullVersionList: [
          { brand: 'Chromium', version: fullVersion },
          { brand: 'Google Chrome', version: fullVersion },
          { brand: 'Not;A=Brand', version: '99.0.0.0' }
        ],
        fullVersion,
        platform,
        platformVersion: '',
        architecture: process.arch === 'arm64' ? 'arm' : 'x86',
        model: '',
        mobile: false
      }
    });
  } catch {
    // Non-fatal on engines or mocked CDP sessions without Browser.getVersion.
  }
}

const DOM_QUIET_PROBE_SCRIPT = `(() => {
  const w = window;
  const ownHighlight = (node) => Boolean(node && node.nodeType === 1 && node.hasAttribute && node.hasAttribute('data-causyne-interaction-highlight'));
  if (!w.__causyneDomProbeInstalled) {
    w.__causyneDomProbeInstalled = true;
    w.__causyneLastMut = performance.now();
    w.__causyneMutCount = 0;
    const styled = new WeakMap();
    const obs = new MutationObserver((records) => {
      const now = performance.now();
      let significant = false;
      for (const rec of records) {
        if (ownHighlight(rec.target)) continue;
        let skipOwn = false;
        for (const n of rec.addedNodes) { if (ownHighlight(n)) { skipOwn = true; break; } }
        if (skipOwn) continue;
        for (const n of rec.removedNodes) { if (ownHighlight(n)) { skipOwn = true; break; } }
        if (skipOwn) continue;
        if (rec.attributeName && rec.target && rec.target.nodeType === 1) {
          const cur = rec.target.getAttribute(rec.attributeName);
          if (cur === rec.oldValue) continue;
        }
        if (rec.attributeName !== 'style') {
          significant = true;
        } else if (now - (styled.get(rec.target) ?? -1e9) > 200) {
          significant = true;
        }
        if (rec.attributeName === 'style') styled.set(rec.target, now);
      }
      if (significant) {
        w.__causyneLastMut = now;
        w.__causyneMutCount += 1;
      }
    });
    if (document.documentElement) {
      obs.observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeOldValue: true,
        characterData: true
      });
    }
  }
  return {
    ready: document.readyState,
    idleMs: performance.now() - (w.__causyneLastMut || 0),
    mutations: w.__causyneMutCount || 0,
    url: location.href,
    title: document.title || ''
  };
})()`;

/**
 * Event-driven DOM quiet settle (replaces blind fixed sleeps after navigation
 * and interactions). Ignores animation loops and Causyne's own highlight overlay.
 */
export async function waitForDomQuietSettle(
  page: MinimalEvalPage,
  options: { capMs?: number | undefined; quietMs?: number | undefined } = {}
): Promise<DomQuietSettleResult> {
  const start = Date.now();
  const baseCap = Math.max(150, Math.min(4000, options.capMs ?? 700));
  const quietMs = Math.max(40, Math.min(400, options.quietMs ?? 80));
  let cap = baseCap;

  while (Date.now() - start < cap) {
    if (page.isClosed()) {
      return { reason: 'error', elapsedMs: Date.now() - start };
    }
    try {
      const probe = await page.evaluate<{
        ready?: string;
        idleMs?: number;
        mutations?: number;
        url?: string;
        title?: string;
      }>(DOM_QUIET_PROBE_SCRIPT);
      if (!probe || typeof probe !== 'object' || typeof probe.idleMs !== 'number' || !Number.isFinite(probe.idleMs)) {
        return { reason: 'quiet', elapsedMs: Date.now() - start };
      }
      if (probe.ready === 'loading') {
        cap = Math.max(cap, 1800);
      }
      const elapsed = Date.now() - start;
      const observedIdle = Math.min(probe.idleMs, elapsed);
      if (probe.ready !== 'loading' && observedIdle >= quietMs) {
        return {
          reason: 'quiet',
          elapsedMs: elapsed,
          url: probe.url,
          title: probe.title,
          mutationCount: probe.mutations
        };
      }
      const waitStep = probe.ready === 'loading'
        ? 45
        : Math.max(25, Math.min(80, Math.ceil(quietMs - observedIdle)));
      await new Promise((resolve) => setTimeout(resolve, waitStep));
    } catch {
      return { reason: 'error', elapsedMs: Date.now() - start };
    }
  }
  return { reason: 'cap', elapsedMs: Date.now() - start };
}

/**
 * Draw transient Causyne lime-green corner brackets around an element or point
 * inside a closed Shadow DOM so the human watching Web Studio sees where the
 * agent clicked or typed without affecting accessibility or page text.
 */
export async function drawCausyneInteractionHighlight(
  page: MinimalEvalPage,
  rect: { x: number; y: number; width?: number | undefined; height?: number | undefined }
): Promise<void> {
  if (page.isClosed()) return;
  if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y)) return;
  const w = Number.isFinite(rect.width) && (rect.width ?? 0) > 4 ? Math.round(rect.width!) : 34;
  const h = Number.isFinite(rect.height) && (rect.height ?? 0) > 4 ? Math.round(rect.height!) : 34;
  const left = Number.isFinite(rect.width) && (rect.width ?? 0) > 4 ? Math.round(rect.x) : Math.round(rect.x - w / 2);
  const top = Number.isFinite(rect.height) && (rect.height ?? 0) > 4 ? Math.round(rect.y) : Math.round(rect.y - h / 2);

  await page.evaluate(`(() => {
    const doc = document;
    if (!doc || !doc.documentElement) return;
    doc.querySelector('[data-causyne-interaction-highlight]')?.remove();
    const host = doc.createElement('div');
    host.setAttribute('data-causyne-interaction-highlight', 'true');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'all:initial;position:fixed;left:${left}px;top:${top}px;width:${w}px;height:${h}px;pointer-events:none;z-index:2147483647;opacity:1;transition:opacity .28s ease;';
    const shadow = host.attachShadow({ mode: 'closed' });
    const cornerSize = Math.max(8, Math.min(18, Math.round(Math.min(${w}, ${h}) * 0.35)));
    const pairs = [['top','left'],['top','right'],['bottom','left'],['bottom','right']];
    for (const [v, hor] of pairs) {
      const c = doc.createElement('div');
      c.style.cssText = 'position:absolute;width:' + cornerSize + 'px;height:' + cornerSize + 'px;'
        + v + ':-8px;' + hor + ':-8px;'
        + 'border-' + v + ':2.5px solid rgb(154,217,79);'
        + 'border-' + hor + ':2.5px solid rgb(154,217,79);'
        + 'pointer-events:none;transition:all .14s ease-out;';
      shadow.appendChild(c);
      setTimeout(() => {
        c.style.setProperty(v, '-2px');
        c.style.setProperty(hor, '-2px');
      }, 12);
    }
    doc.documentElement.appendChild(host);
    setTimeout(() => {
      host.style.opacity = '0';
      setTimeout(() => host.remove(), 300);
    }, 950);
  })()`).catch(() => {});
}

/**
 * Remove any visible Causyne interaction highlight overlay immediately before
 * taking a screenshot for the model so vision calls see pure page content.
 */
export async function clearCausyneInteractionHighlight(page: MinimalEvalPage): Promise<void> {
  if (page.isClosed()) return;
  await page.evaluate(`(() => {
    document.querySelector('[data-causyne-interaction-highlight]')?.remove();
  })()`).catch(() => {});
}

/**
 * Detect whether a page is currently presenting a human-verification gate
 * (CAPTCHA, Cloudflare Turnstile, or anti-bot interstitial).
 *
 * Strictly read-only detection for honest reporting and human handoff; never
 * solves, clicks through, or bypasses any verification challenge.
 */
export function detectVerificationGate(input: {
  url?: string | undefined;
  title?: string | undefined;
  visibleText?: string | undefined;
}): VerificationGateInfo {
  const url = String(input.url ?? '');
  let hostname = '';
  let pathname = '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      hostname = parsed.hostname;
      pathname = parsed.pathname;
    }
  } catch {
    // Text and title checks still apply when there is no valid page URL.
  }
  const title = String(input.title ?? '').toLowerCase();
  const text = String(input.visibleText ?? '').toLowerCase().slice(0, 3000);

  if (
    ((hostname === 'google.com' || hostname.endsWith('.google.com'))
      && (pathname === '/sorry' || pathname.startsWith('/sorry/')))
    || (text.includes('unusual traffic from your computer network') && (text.includes('not a robot') || text.includes('recaptcha')))
  ) {
    return {
      detected: true,
      provider: 'Google reCAPTCHA',
      reason: 'Google requested human verification before showing search results.'
    };
  }

  if (
    text.includes('unfortunately, bots use duckduckgo too')
    || ((hostname === 'duckduckgo.com' || hostname.endsWith('.duckduckgo.com'))
      && text.includes('select all squares containing'))
  ) {
    return {
      detected: true,
      provider: 'DuckDuckGo challenge',
      reason: 'DuckDuckGo requested human verification before showing results.'
    };
  }

  if (
    url.toLowerCase().includes('__cf_chl_')
    || title.includes('just a moment')
    || title.includes('attention required')
    || (text.includes('verify you are human') && text.includes('cloudflare'))
    || (text.includes("confirm you're not a robot") && text.includes('unusual traffic'))
    || (text.includes('confirm you\u2019re not a robot') && text.includes('unusual traffic'))
  ) {
    return {
      detected: true,
      provider: 'Cloudflare / Anti-bot firewall',
      reason: 'This site requested human verification before granting access.'
    };
  }

  if (
    text.includes('please complete the following challenge to confirm')
    || text.includes('solve the challenge below to show you')
    || text.includes('access to this page has been denied because we believe you are using automation')
    || (text.includes('experiencing an access issue') && text.includes('include your ip address'))
  ) {
    return {
      detected: true,
      provider: 'Site access challenge',
      reason: 'This site blocked automated access or requested human verification.'
    };
  }

  return { detected: false };
}

function escapeHtmlText(value: string): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Render a sleek, dark, interactive search results page directly inside Causyne
 * Browser using clean organic results from Causyne's search pipeline.
 * Every link is validated through `publicResultUrl` before rendering.
 */
export function renderCausyneSearchResultsHtml(query: string, results: SearchResult[]): string {
  const safeQuery = escapeHtmlText(query.trim());
  const encodedQuery = encodeURIComponent(query.trim());
  const cards: string[] = [];

  for (const item of results.slice(0, 12)) {
    const safeHref = publicResultUrl(item.url);
    if (!safeHref) continue;
    let hostLabel = safeHref;
    try {
      const u = new URL(safeHref);
      hostLabel = `${u.hostname}${u.pathname === '/' ? '' : u.pathname}`;
    } catch {
      hostLabel = safeHref;
    }
    const safeTitle = escapeHtmlText(item.title || hostLabel);
    const safeHost = escapeHtmlText(hostLabel.slice(0, 96));
    const safeSnippet = escapeHtmlText(item.snippet || '');
    cards.push(
      `<article class="card">`
      + `<div class="host">${safeHost}</div>`
      + `<a class="hit-link" href="${escapeHtmlText(safeHref)}">${safeTitle}</a>`
      + (safeSnippet ? `<p class="snip">${safeSnippet}</p>` : '')
      + `</article>`
    );
  }

  const bodyContent = cards.length > 0
    ? cards.join('\n')
    : `<div class="empty">No results found for "${safeQuery}". Try another query or open a direct URL above.</div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeQuery} - Search</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; min-height: 100%;
    background: #141614; color: #e7ebe5;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  }
  header {
    position: sticky; top: 0; z-index: 10;
    background: rgba(20, 22, 20, 0.94); backdrop-filter: blur(8px);
    border-bottom: 1px solid #242924;
    padding: 14px 20px;
    display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap;
  }
  .query-title { font-size: 14px; font-weight: 600; color: #f0f3ee; margin: 0; }
  .meta { font-size: 12px; color: #8c968a; }
  .ext { display: flex; gap: 10px; font-size: 12px; }
  .ext a { color: #9be15d; text-decoration: none; }
  .ext a:hover { text-decoration: underline; }
  main { max-width: 760px; margin: 0 auto; padding: 18px 20px 40px; display: flex; flex-direction: column; gap: 12px; }
  .card {
    padding: 14px 16px; border-radius: 10px;
    border: 1px solid #252a25; background: #191d19;
    display: flex; flex-direction: column; gap: 5px;
  }
  .card:hover { border-color: #394339; background: #1e231e; }
  .host { font-size: 11.5px; color: #869184; word-break: break-all; }
  .hit-link { font-size: 15px; font-weight: 600; color: #b7ef85; text-decoration: none; line-height: 1.35; }
  .hit-link:hover { text-decoration: underline; color: #d5f9b4; }
  .snip { margin: 2px 0 0; font-size: 13px; color: #c4ccc2; line-height: 1.5; }
  .empty { padding: 28px; border-radius: 10px; border: 1px solid #262b26; background: #191d19; color: #a7b0a4; font-size: 13.5px; }
</style>
</head>
<body>
  <header>
    <div>
      <h1 class="query-title">${safeQuery}</h1>
      <div class="meta">${cards.length} results</div>
    </div>
    <nav class="ext" aria-label="External engines">
      <a href="https://www.google.com/search?q=${encodedQuery}">Google</a>
      <a href="https://www.bing.com/search?q=${encodedQuery}">Bing</a>
      <a href="https://duckduckgo.com/?q=${encodedQuery}">DuckDuckGo</a>
    </nav>
  </header>
  <main>
    ${bodyContent}
  </main>
</body>
</html>`;
}

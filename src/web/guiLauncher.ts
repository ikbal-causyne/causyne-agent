/**
 * Window-bound standalone launcher for Causyne Local Skybridge GUI (`/gui`, `causyne web`).
 *
 * Strictly loopback-only (`127.0.0.1`), 256-bit session nonce authenticated,
 * locked to the active workspace, and decoupled from the launching terminal CLI:
 *  - Stopping or exiting the terminal CLI NEVER interrupts an open Web Studio GUI.
 *  - Closing the Web Studio browser tab/window automatically stops all active loops,
 *    ACP peers, browser sessions, preview server, and exits cleanly (no hidden daemon).
 *  - Explicit `/gui stop` or `causyne gui stop` also shuts it down immediately.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startSkybridgeServer, type SkybridgeHandle } from './skybridgeServer.js';
import { openBrowserUrl, type OpenBrowserResult } from '../utils/browserOpen.js';
import { writeClipboardSync } from '../tui/clipboardSync.js';
import { realpathNative } from '../agent/workspaceBoundary.js';
import { causyneHome } from '../utils/paths.js';

export interface ActiveGuiStatus {
  running: boolean;
  pid?: number | undefined;
  url?: string | undefined;
  origin?: string | undefined;
  port?: number | undefined;
  workspaceRoot?: string | undefined;
  previewBaseUrl?: string | undefined;
  version?: string | undefined;
}

export interface LaunchGuiOptions {
  workspaceRoot?: string | undefined;
  port?: number | undefined;
  openBrowser?: boolean | undefined;
  copyToClipboard?: boolean | undefined;
  inProcess?: boolean | undefined;
  startupGraceMs?: number | undefined;
  closeGraceMs?: number | undefined;
  opener?: ((url: string) => Promise<OpenBrowserResult> | OpenBrowserResult) | undefined;
}

export interface LaunchGuiResult {
  handle: SkybridgeHandle;
  pid?: number | undefined;
  reused: boolean;
  openedBrowser: boolean;
  browserHint?: string | undefined;
  copiedToClipboard: boolean;
}

interface PersistedGuiSession {
  pid: number;
  port: number;
  origin: string;
  url: string;
  token: string;
  workspaceRoot: string;
  previewBaseUrl: string;
  version?: string | undefined;
  packageRoot?: string | undefined;
  startedAt: number;
}

let activeInProcessHandle: SkybridgeHandle | null = null;
let activeDetachedSession: PersistedGuiSession | null = null;

const BIN_PATH = fileURLToPath(new URL('../../bin/causyne.js', import.meta.url));
const CURRENT_PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CURRENT_GUI_VERSION: string = (() => {
  try {
    const pkgPath = fileURLToPath(new URL('../../package.json', import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

export function getCurrentGuiPackageVersion(): string {
  return CURRENT_GUI_VERSION;
}

export function getCurrentGuiPackageRoot(): string {
  return normalizeWorkspacePath(CURRENT_PACKAGE_ROOT);
}

function isIsolatedTestContext(): boolean {
  return process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
}

export function getGuiSessionStateFilePath(): string {
  if (process.env.CAUSYNE_GUI_STATE_FILE) return process.env.CAUSYNE_GUI_STATE_FILE;
  if (isIsolatedTestContext() && !process.env.CAUSYNE_HOME) {
    return path.join(os.tmpdir(), `causyne-gui-session-test-${process.pid}.json`);
  }
  return path.join(causyneHome(), 'gui-session.json');
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
    return code === 'EPERM';
  }
}

export function readPersistedGuiSession(): PersistedGuiSession | null {
  const filePath = getGuiSessionStateFilePath();
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedGuiSession>;
    if (
      typeof parsed.pid === 'number'
      && typeof parsed.port === 'number'
      && typeof parsed.origin === 'string'
      && typeof parsed.url === 'string'
      && typeof parsed.token === 'string'
      && typeof parsed.workspaceRoot === 'string'
      && isPidAlive(parsed.pid)
    ) {
      return {
        pid: parsed.pid,
        port: parsed.port,
        origin: parsed.origin,
        url: parsed.url,
        token: parsed.token,
        workspaceRoot: parsed.workspaceRoot,
        previewBaseUrl: typeof parsed.previewBaseUrl === 'string' ? parsed.previewBaseUrl : '',
        version: typeof parsed.version === 'string' ? parsed.version : undefined,
        packageRoot: typeof parsed.packageRoot === 'string' ? parsed.packageRoot : undefined,
        startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : Date.now()
      };
    }
    // Stale file from a GUI process that already exited cleanly when its window closed.
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
    return null;
  } catch {
    // Unreadable or corrupt metadata can never describe a live session; remove it.
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
    return null;
  }
}

export function writePersistedGuiSession(session: PersistedGuiSession): void {
  const filePath = getGuiSessionStateFilePath();
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmpPath, `${JSON.stringify(session, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    // Non-fatal; in-memory handle still works for the current session.
  }
}

export function clearPersistedGuiSession(onlyIfPid?: number): void {
  const filePath = getGuiSessionStateFilePath();
  try {
    if (!fs.existsSync(filePath)) return;
    if (typeof onlyIfPid === 'number') {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { pid?: number };
      if (parsed.pid !== onlyIfPid) return;
    }
    fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup errors
  }
}

function normalizeWorkspacePath(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return realpathNative(resolved);
  } catch {
    return resolved;
  }
}

function makeDetachedHandle(session: PersistedGuiSession): SkybridgeHandle {
  return {
    url: session.url,
    origin: session.origin,
    port: session.port,
    token: session.token,
    workspaceRoot: session.workspaceRoot,
    previewBaseUrl: session.previewBaseUrl,
    close: async () => {
      await stopDetachedGuiSession(session);
    }
  };
}

async function stopDetachedGuiSession(session: PersistedGuiSession): Promise<boolean> {
  let stopped = false;
  if (isPidAlive(session.pid)) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 1500);
      t.unref?.();
      try {
        await fetch(`${session.origin}/api/gui/shutdown`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${session.token}` },
          signal: ctrl.signal
        });
      } finally {
        clearTimeout(t);
      }
    } catch {
      // Fall back to SIGTERM below if HTTP shutdown did not respond.
    }
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && isPidAlive(session.pid)) {
      await new Promise((r) => setTimeout(r, 60));
    }
    if (isPidAlive(session.pid)) {
      try { process.kill(session.pid, 'SIGTERM'); } catch { /* ignore */ }
      const termDeadline = Date.now() + 1500;
      while (Date.now() < termDeadline && isPidAlive(session.pid)) {
        await new Promise((r) => setTimeout(r, 60));
      }
    }
    stopped = !isPidAlive(session.pid);
    if (!stopped) {
      // Keep the state file so `causyne web status` and `stop` can still reach the live process.
      return false;
    }
  }
  clearPersistedGuiSession(session.pid);
  if (activeDetachedSession?.pid === session.pid) {
    activeDetachedSession = null;
  }
  return stopped;
}

async function spawnDetachedGuiServer(options: {
  workspaceRoot: string;
  port: number;
  startupGraceMs?: number | undefined;
  closeGraceMs?: number | undefined;
}): Promise<PersistedGuiSession> {
  const args = [
    BIN_PATH,
    'web',
    '--window-bound',
    '--no-open',
    '--json',
    '--dir', options.workspaceRoot,
    '--port', String(options.port)
  ];
  if (typeof options.startupGraceMs === 'number') {
    args.push('--startup-grace', String(Math.round(options.startupGraceMs)));
  }
  if (typeof options.closeGraceMs === 'number') {
    args.push('--close-grace', String(Math.round(options.closeGraceMs)));
  }

  return await new Promise<PersistedGuiSession>((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: options.workspaceRoot,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CAUSYNE_GUI_STATE_FILE: getGuiSessionStateFilePath()
      }
    });

    let settled = false;
    let outBuf = '';
    let errBuf = '';

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      reject(new Error(`Timed out starting Causyne Web Studio GUI.${errBuf ? ` ${errBuf.trim().slice(0, 240)}` : ''}`));
    }, 15_000);
    timer.unref?.();

    const finishSuccess = (session: PersistedGuiSession): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      resolve(session);
    };

    const finishError = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      reject(err);
    };

    child.once('error', (err) => finishError(err));
    child.once('exit', (code) => {
      finishError(new Error(`Causyne Web Studio GUI exited during startup (code ${code ?? 'unknown'}).${errBuf ? ` ${errBuf.trim().slice(0, 240)}` : ''}`));
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      errBuf += String(chunk);
      if (errBuf.length > 4000) errBuf = errBuf.slice(-4000);
    });

    child.stdout?.on('data', (chunk: Buffer | string) => {
      outBuf += String(chunk);
      const lines = outBuf.split('\n');
      outBuf = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(line) as {
            url?: string;
            origin?: string;
            port?: number;
            token?: string;
            workspaceRoot?: string;
            previewBaseUrl?: string;
            version?: string;
            packageRoot?: string;
            pid?: number;
          };
          if (parsed.url && parsed.origin && typeof parsed.port === 'number' && parsed.workspaceRoot) {
            const hashTok = parsed.url.includes('#token=') ? parsed.url.split('#token=')[1] || '' : '';
            const session: PersistedGuiSession = {
              pid: typeof parsed.pid === 'number' ? parsed.pid : (child.pid ?? 0),
              port: parsed.port,
              origin: parsed.origin,
              url: parsed.url,
              token: parsed.token || hashTok,
              workspaceRoot: parsed.workspaceRoot,
              previewBaseUrl: parsed.previewBaseUrl || '',
              version: typeof parsed.version === 'string' ? parsed.version : CURRENT_GUI_VERSION,
              packageRoot: typeof parsed.packageRoot === 'string' ? parsed.packageRoot : getCurrentGuiPackageRoot(),
              startedAt: Date.now()
            };
            finishSuccess(session);
            return;
          }
        } catch {
          // Wait for startup JSON line
        }
      }
    });
  });
}

export function getGuiServerStatus(): ActiveGuiStatus {
  if (activeInProcessHandle) {
    return {
      running: true,
      pid: process.pid,
      url: activeInProcessHandle.url,
      origin: activeInProcessHandle.origin,
      port: activeInProcessHandle.port,
      workspaceRoot: activeInProcessHandle.workspaceRoot,
      previewBaseUrl: activeInProcessHandle.previewBaseUrl,
      version: CURRENT_GUI_VERSION
    };
  }
  const detached = (activeDetachedSession && isPidAlive(activeDetachedSession.pid))
    ? activeDetachedSession
    : readPersistedGuiSession();
  if (!detached) {
    activeDetachedSession = null;
    return { running: false };
  }
  activeDetachedSession = detached;
  return {
    running: true,
    pid: detached.pid,
    url: detached.url,
    origin: detached.origin,
    port: detached.port,
    workspaceRoot: detached.workspaceRoot,
    previewBaseUrl: detached.previewBaseUrl,
    version: detached.version
  };
}

interface GuiHealthProbe {
  readonly ok: boolean;
  readonly version: string;
  readonly busy: boolean;
}

async function probeGuiHealth(origin: string, token: string, timeoutMs = 1500): Promise<GuiHealthProbe | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`${origin}/api/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctrl.signal
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null) as { ok?: unknown; version?: unknown; busy?: unknown } | null;
    if (!data || data.ok !== true) return null;
    return {
      ok: true,
      version: typeof data.version === 'string' ? data.version.trim() : '',
      busy: data.busy === true
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function recycleStaleGuiServerAfterUpdate(targetVersion: string): Promise<{
  action: 'none' | 'current' | 'stopped' | 'busy';
  previousVersion?: string | undefined;
}> {
  const session = readPersistedGuiSession();
  if (!session) return { action: 'none' };
  const health = await probeGuiHealth(session.origin, session.token, 1500);
  const runningVersion = health?.version || session.version || '';
  if (runningVersion && runningVersion === targetVersion) {
    return { action: 'current', previousVersion: runningVersion };
  }
  if (health?.busy) {
    return { action: 'busy', previousVersion: runningVersion || undefined };
  }
  await stopDetachedGuiSession(session);
  return { action: 'stopped', previousVersion: runningVersion || undefined };
}

export async function stopGuiServer(): Promise<boolean> {
  if (activeInProcessHandle) {
    const handle = activeInProcessHandle;
    activeInProcessHandle = null;
    await handle.close();
    return true;
  }
  const detached = (activeDetachedSession && isPidAlive(activeDetachedSession.pid))
    ? activeDetachedSession
    : readPersistedGuiSession();
  if (!detached) {
    activeDetachedSession = null;
    clearPersistedGuiSession();
    return false;
  }
  return await stopDetachedGuiSession(detached);
}

export async function launchGuiServer(options: LaunchGuiOptions = {}): Promise<LaunchGuiResult> {
  const targetWorkspace = normalizeWorkspacePath(options.workspaceRoot || process.cwd());
  const requestedPort = typeof options.port === 'number' && Number.isInteger(options.port) && options.port >= 0 && options.port <= 65535
    ? options.port
    : 0;
  const openFn = options.opener ?? ((url: string) => openBrowserUrl(url, { noOpen: options.openBrowser === false }));

  let handle: SkybridgeHandle;
  let pid: number | undefined;
  let reused = false;

  const existing = getGuiServerStatus();
  if (existing.running && existing.workspaceRoot && existing.url && existing.origin && typeof existing.port === 'number') {
    const sameWorkspace = normalizeWorkspacePath(existing.workspaceRoot) === targetWorkspace;
    const samePort = requestedPort === 0 || existing.port === requestedPort;
    let versionMatches = true;
    if (!activeInProcessHandle && sameWorkspace && samePort) {
      const candidate = activeDetachedSession ?? readPersistedGuiSession();
      const recordedVerOk = Boolean(candidate?.version && candidate.version === CURRENT_GUI_VERSION);
      const recordedRootOk = !candidate?.packageRoot || normalizeWorkspacePath(candidate.packageRoot) === getCurrentGuiPackageRoot();
      if (!candidate || !recordedVerOk || !recordedRootOk) {
        versionMatches = false;
      } else {
        const health = await probeGuiHealth(candidate.origin, candidate.token, 1500);
        versionMatches = Boolean(health && health.ok && health.version === CURRENT_GUI_VERSION);
      }
    }
    if (sameWorkspace && samePort && versionMatches) {
      if (activeInProcessHandle) {
        handle = activeInProcessHandle;
        pid = process.pid;
      } else if (activeDetachedSession) {
        handle = makeDetachedHandle(activeDetachedSession);
        pid = activeDetachedSession.pid;
      } else {
        const persisted = readPersistedGuiSession()!;
        activeDetachedSession = persisted;
        handle = makeDetachedHandle(persisted);
        pid = persisted.pid;
      }
      reused = true;
    } else {
      await stopGuiServer();
      const started = await startFreshGui(targetWorkspace, requestedPort, options);
      handle = started.handle;
      pid = started.pid;
    }
  } else {
    const started = await startFreshGui(targetWorkspace, requestedPort, options);
    handle = started.handle;
    pid = started.pid;
  }

  const openResult = options.openBrowser === false
    ? { opened: false as const, reason: 'disabled' as const }
    : await Promise.resolve(openFn(handle.url));

  let copiedToClipboard = false;
  if (options.copyToClipboard !== false && process.env.CI !== 'true' && process.env.CI !== '1' && process.env.NODE_ENV !== 'test') {
    try {
      copiedToClipboard = Boolean(writeClipboardSync(handle.url));
    } catch {
      copiedToClipboard = false;
    }
  }

  return {
    handle,
    pid,
    reused,
    openedBrowser: openResult.opened,
    browserHint: openResult.hint,
    copiedToClipboard
  };
}

async function startFreshGui(
  targetWorkspace: string,
  requestedPort: number,
  options: LaunchGuiOptions
): Promise<{ handle: SkybridgeHandle; pid: number }> {
  if (options.inProcess === true) {
    const handle = await startSkybridgeServer({
      workspaceRoot: targetWorkspace,
      port: requestedPort,
      windowBound: false
    });
    activeInProcessHandle = handle;
    return { handle, pid: process.pid };
  }
  const session = await spawnDetachedGuiServer({
    workspaceRoot: targetWorkspace,
    port: requestedPort,
    startupGraceMs: options.startupGraceMs,
    closeGraceMs: options.closeGraceMs
  });
  activeDetachedSession = session;
  writePersistedGuiSession(session);
  return { handle: makeDetachedHandle(session), pid: session.pid };
}

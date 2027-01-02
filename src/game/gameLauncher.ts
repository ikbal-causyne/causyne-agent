/**
 * Process-scoped launcher for Causyne Game (`/game`, `causyne game`, and Web Studio).
 *
 * Launches the separate Causyne Game browser workspace strictly on localhost
 * (`127.0.0.1`), injects `CAUSYNE_BIN` pointing directly to this Causyne Agent
 * installation so Causyne Agent operates as Causyne Game's primary agent, waits
 * for `/api/health`, opens the browser via hardened `openBrowserUrl()`, and
 * shuts down cleanly on `/game stop` or CLI exit (zero hidden daemons).
 */

import fsSync from 'node:fs';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openBrowserUrl, type OpenBrowserResult } from '../utils/browserOpen.js';
import { writeClipboardSync } from '../tui/clipboardSync.js';
import { resolveUserPath } from '../utils/paths.js';
import {
  defaultGameManifestUrl,
  gameDataDir,
  locateGameStudio,
  snapshotGameStudioLocation,
  type GameStudioLocationContext,
  type GameInstallSource,
  type LocatedGameStudio
} from './gameProvisioner.js';
import {
  startCausyneCoreBridge,
  type CausyneCoreBridgeHandle
} from './causyneCoreBridge.js';

export interface ActiveGameStudioStatus {
  running: boolean;
  url?: string | undefined;
  origin?: string | undefined;
  port?: number | undefined;
  dir?: string | undefined;
  source?: GameInstallSource | undefined;
  version?: string | undefined;
  dataDir?: string | undefined;
  pid?: number | undefined;
}

export interface LaunchGameStudioOptions {
  dir?: string | undefined;
  port?: number | undefined;
  dataDir?: string | undefined;
  openBrowser?: boolean | undefined;
  copyToClipboard?: boolean | undefined;
  startupTimeoutMs?: number | undefined;
  opener?: ((url: string) => Promise<OpenBrowserResult> | OpenBrowserResult) | undefined;
}

export interface LaunchGameStudioResult {
  url: string;
  origin: string;
  port: number;
  dir: string;
  source: GameInstallSource;
  version?: string | undefined;
  dataDir: string;
  reused: boolean;
  openedBrowser: boolean;
  browserHint?: string | undefined;
  copiedToClipboard: boolean;
}

interface ActiveGameProcess {
  child: ChildProcess;
  canonicalDir: string;
  canonicalDataDir: string;
  ready: boolean;
  coreBridge?: CausyneCoreBridgeHandle | undefined;
  url: string;
  origin: string;
  port: number;
  dir: string;
  source: GameInstallSource;
  version?: string | undefined;
  installRevision?: string | undefined;
  dataDir: string;
}

let activeGame: ActiveGameProcess | null = null;
let exitHookInstalled = false;
let launchQueue: Promise<void> = Promise.resolve();
let launchGeneration = 0;
let pendingStarts = 0;

function causyneCliBinPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'bin', 'causyne.js');
}

function isProcessAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function ensureExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    cleanupGameStudioSync();
  });
}

export function cleanupGameStudioSync(): void {
  launchGeneration++;
  const current = activeGame;
  activeGame = null;
  if (!current) return;
  try {
    if (isProcessAlive(current.child)) current.child.kill('SIGTERM');
  } catch {
    // Best-effort cleanup on process exit.
  } finally {
    void current.coreBridge?.close().catch(() => {});
  }
}

export function getGameStudioStatus(): ActiveGameStudioStatus {
  if (!activeGame || !isProcessAlive(activeGame.child)) {
    activeGame = null;
    return { running: false };
  }
  if (!activeGame.ready) return { running: false };
  return {
    running: true,
    url: activeGame.url,
    origin: activeGame.origin,
    port: activeGame.port,
    dir: activeGame.dir,
    source: activeGame.source,
    ...(activeGame.version ? { version: activeGame.version } : {}),
    dataDir: activeGame.dataDir,
    ...(typeof activeGame.child.pid === 'number' ? { pid: activeGame.child.pid } : {})
  };
}

export async function stopGameStudio(): Promise<boolean> {
  const pending = pendingStarts > 0;
  launchGeneration++;
  const stopping = stopActiveGame();
  const drained = launchQueue.then(() => stopping);
  launchQueue = drained.then(() => {}, () => {});
  return (await drained) || pending;
}

async function stopActiveGame(): Promise<boolean> {
  const current = activeGame;
  activeGame = null;
  if (!current) return false;
  try {
    if (current.child.pid !== undefined && isProcessAlive(current.child)) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(forceTimer);
          current.child.off('exit', done);
          resolve();
        };
        const forceTimer = setTimeout(() => {
          try {
            if (isProcessAlive(current.child)) current.child.kill('SIGKILL');
          } catch {
            // Ignore already-exited child.
          }
          done();
        }, 2500);
        if (typeof forceTimer.unref === 'function') forceTimer.unref();
        current.child.once('exit', done);
        try {
          current.child.kill('SIGTERM');
        } catch {
          done();
        }
      });
    }
  } finally {
    await current.coreBridge?.close().catch(() => {});
  }
  return true;
}

async function allocateLoopbackPort(preferredPort: number): Promise<number> {
  const tryBind = (port: number): Promise<number | null> =>
    new Promise((resolve) => {
      const server = net.createServer();
      server.unref();
      server.once('error', () => {
        resolve(null);
      });
      server.listen(port, '127.0.0.1', () => {
        const address = server.address();
        const bound = address && typeof address === 'object' ? address.port : null;
        server.close(() => resolve(bound));
      });
    });

  if (preferredPort > 0) {
    const bound = await tryBind(preferredPort);
    if (bound !== null) return bound;
    throw new Error(`Port ${preferredPort} is already in use on 127.0.0.1.`);
  }

  for (let candidate = 4173; candidate < 4183; candidate++) {
    const bound = await tryBind(candidate);
    if (bound !== null) return bound;
  }
  const ephemeral = await tryBind(0);
  if (ephemeral !== null) return ephemeral;
  throw new Error('Could not allocate a free loopback port on 127.0.0.1.');
}

async function waitForHealth(
  origin: string,
  child: ChildProcess,
  getStderr: () => string,
  timeoutMs: number
): Promise<void> {
  const assertAlive = () => {
    if (child.pid === undefined || !isProcessAlive(child)) {
      const detail = getStderr().trim().split('\n').filter(Boolean).slice(-4).join(' | ');
      const reason = child.signalCode ? `signal ${child.signalCode}` : child.exitCode !== null ? `code ${child.exitCode}` : '';
      const context = reason ? ` (${reason})` : '';
      throw new Error(`Causyne Game server exited during startup${context}${detail ? `: ${detail}` : '.'}`);
    }
  };
  const deadline = performance.now() + timeoutMs;
  for (let remaining = deadline - performance.now(); remaining > 0; remaining = deadline - performance.now()) {
    assertAlive();
    try {
      const res = await fetch(`${origin}/api/health`, {
        redirect: 'error',
        signal: AbortSignal.timeout(Math.ceil(Math.min(1500, remaining)))
      });
      await res.body?.cancel().catch(() => {});
      if (res.ok && res.status !== 202 && res.status !== 206 && performance.now() < deadline) return;
    } catch {
      // Server still booting.
    }
    const pause = Math.min(250, deadline - performance.now());
    if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
  }
  assertAlive();
  throw new Error(`Causyne Game did not become ready at ${origin}/api/health within ${timeoutMs} ms.`);
}

function assertRunnableInstallation(located: LocatedGameStudio | null, explicitDir?: string): LocatedGameStudio {
  if (!located) {
    const hint = explicitDir
      ? `No Causyne Game installation found at "${explicitDir}" (missing server.ts or package.json).`
      : `Causyne Game is not installed yet. Run "causyne game install --yes" (or "/game install --yes") to download it from ${defaultGameManifestUrl()}, or set CAUSYNE_GAME_DIR.`;
    throw new Error(hint);
  }
  if (!located.hasNodeModules) {
    throw new Error(`Causyne Game at "${located.dir}" is missing dependencies. Run "npm ci" inside "${located.dir}".`);
  }
  if (!located.hasStudioBuild) {
    throw new Error(`Causyne Game at "${located.dir}" has not been built yet. Run "npm run build:studio" inside "${located.dir}".`);
  }
  return located;
}

function assertCurrentLaunch(generation: number): void {
  if (generation !== launchGeneration) throw new Error('Causyne Game stopped before startup completed.');
}

async function ensureGameStudio(options: LaunchGameStudioOptions, generation: number, location: GameStudioLocationContext): Promise<{ running: ActiveGameProcess; reused: boolean }> {
  assertCurrentLaunch(generation);
  const located = assertRunnableInstallation(locateGameStudio(options.dir, location), options.dir);
  const dataDir = options.dataDir?.trim();
  const targetDataDir = dataDir ? resolveUserPath(dataDir) : gameDataDir();
  const requestedPort = options.port ?? 0;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new RangeError('Causyne Game port must be an integer from 0 to 65535.');
  }

  const startupTimeoutMs = options.startupTimeoutMs ?? 25_000;
  if (!Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs <= 0) {
    throw new RangeError('Causyne Game startup timeout must be a positive integer.');
  }
  const canonicalDir = fsSync.realpathSync(located.dir);
  fsSync.mkdirSync(targetDataDir, { recursive: true, mode: 0o700 });
  const canonicalDataDir = fsSync.realpathSync(targetDataDir);
  let checkedPort: number | undefined;
  let reused = false;
  if (activeGame && isProcessAlive(activeGame.child)) {
    const sameDir = activeGame.canonicalDir === canonicalDir;
    const samePort = requestedPort === 0 || activeGame.port === requestedPort;
    if (sameDir && samePort && activeGame.canonicalDataDir === canonicalDataDir && activeGame.version === located.version && activeGame.installRevision === located.installRevision) {
      reused = true;
    } else {
      // Check a different port before giving up the working studio.
      if (!samePort) {
        checkedPort = await allocateLoopbackPort(requestedPort);
        assertCurrentLaunch(generation);
      }
      await stopActiveGame();
      assertCurrentLaunch(generation);
    }
  } else {
    activeGame = null;
  }

  if (!activeGame) {
    const port = checkedPort ?? await allocateLoopbackPort(requestedPort);
    assertCurrentLaunch(generation);
    const origin = `http://127.0.0.1:${port}`;
    const url = `${origin}/`;
    const cliBin = causyneCliBinPath();
    const coreBridge = await startCausyneCoreBridge();

    let child: ChildProcess;
    try {
      assertCurrentLaunch(generation);
      child = spawn(process.execPath, ['--experimental-strip-types', located.serverEntry], {
        cwd: located.dir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          HOST: '127.0.0.1',
          MOTION_BIND_HOST: '127.0.0.1',
          MOTION_SHARED_EDITOR: '0',
          PORT: String(port),
          CAUSYNE_GAME_DATA_DIR: targetDataDir,
          MOTION_DATA_DIR: targetDataDir,
          CAUSYNE_BIN: cliBin,
          CAUSYNE_CORE_URL: coreBridge.url,
          CAUSYNE_CORE_TOKEN: coreBridge.token,
          MOTION_PARENT_PID: String(process.pid),
          MOTION_HEADLESS: '1'
        }
      });
    } catch (spawnErr) {
      await coreBridge.close().catch(() => {});
      throw spawnErr;
    }

    let stderrBuf = '';
    child.once('error', (error) => {
      stderrBuf = (stderrBuf + error.message).slice(-4096);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrBuf = (stderrBuf + chunk).slice(-4096);
    });
    child.stdout?.resume();

    ensureExitHook();
    const record: ActiveGameProcess = {
      child,
      canonicalDir,
      canonicalDataDir,
      ready: false,
      coreBridge,
      url,
      origin,
      port,
      dir: located.dir,
      source: located.source,
      ...(located.version ? { version: located.version } : {}),
      ...(located.installRevision ? { installRevision: located.installRevision } : {}),
      dataDir: targetDataDir
    };
    activeGame = record;
    child.once('exit', () => {
      if (activeGame === record) {
        activeGame = null;
        void record.coreBridge?.close().catch(() => {});
      }
    });

    try {
      // A failed spawn reports its OS error asynchronously, before health checks can run.
      await once(child, 'spawn');
      assertCurrentLaunch(generation);
      await waitForHealth(origin, child, () => stderrBuf, startupTimeoutMs);
      assertCurrentLaunch(generation);
      if (activeGame !== record || !isProcessAlive(child)) {
        throw new Error('Causyne Game stopped before startup completed.');
      }
      record.ready = true;
    } catch (error) {
      if (activeGame === record) await stopActiveGame();
      throw error;
    }
  }

  return { running: activeGame!, reused };
}

export async function launchGameStudio(options: LaunchGameStudioOptions = {}): Promise<LaunchGameStudioResult> {
  const dataDir = options.dataDir?.trim();
  options = {
    ...options,
    ...(options.dir?.trim() ? { dir: resolveUserPath(options.dir) } : {}),
    dataDir: dataDir ? resolveUserPath(dataDir) : gameDataDir()
  };
  // Serialize slot selection and startup, not caller-provided browser callbacks.
  const generation = launchGeneration;
  const location = snapshotGameStudioLocation();
  pendingStarts++;
  const startup = launchQueue.then(() => ensureGameStudio(options, generation, location)).finally(() => { pendingStarts--; });
  launchQueue = startup.then(() => {}, () => {});
  const { running, reused } = await startup;
  const assertStillRunning = () => {
    if (activeGame !== running || !isProcessAlive(running.child)) {
      throw new Error('Causyne Game stopped before launch completed.');
    }
  };
  assertStillRunning();
  const openFn = options.opener ?? ((url: string) => openBrowserUrl(url, { noOpen: options.openBrowser === false }));
  let openResult: OpenBrowserResult = { opened: false, reason: 'disabled' };
  if (options.openBrowser !== false) {
    try {
      const result = await openFn(running.url);
      if (typeof result?.opened !== 'boolean') {
        throw new TypeError('Invalid browser opener result');
      }
      openResult = result;
    } catch {
      openResult = { opened: false, reason: 'spawn-error', hint: 'Open the Causyne Game URL manually.' };
    }
  }

  assertStillRunning();
  let copiedToClipboard = false;
  if (options.copyToClipboard !== false && process.env.CI !== 'true' && process.env.CI !== '1' && process.env.NODE_ENV !== 'test') {
    try {
      copiedToClipboard = Boolean(writeClipboardSync(running.url));
    } catch {
      copiedToClipboard = false;
    }
  }

  return {
    url: running.url,
    origin: running.origin,
    port: running.port,
    dir: running.dir,
    source: running.source,
    ...(running.version ? { version: running.version } : {}),
    dataDir: running.dataDir,
    reused,
    openedBrowser: openResult.opened,
    browserHint: openResult.hint,
    copiedToClipboard
  };
}

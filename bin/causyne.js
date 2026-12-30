#!/usr/bin/env node
// Execute the readable modules reviewers receive in the package.
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('Causyne Agent requires Node.js 24 or newer.');
  process.exit(1);
}
// A previously interrupted version may leave terminal mouse reporting active.
// Reset on the next launch and on every exit, including errors before the TUI starts.
const { writeSync } = await import('node:fs');
const terminalReset = '\x1b[?1006l\x1b[?1000l\x1b[?1003l\x1b[?2004l\x1b[?25h';
const restoreTerminal = () => {
  const stream = process.stdout.isTTY ? process.stdout : (process.stderr.isTTY ? process.stderr : null);
  if (!stream) return;
  const recordCrashSafe = async (err, source) => {
  try {
    const { writeCrashDump } = await import('../src/diagnostics/supportBundle.js');
    writeCrashDump(err, source);
  } catch { /* never fail inside crash handler */ }
};
process.on('unhandledRejection', (reason) => {
  void recordCrashSafe(reason, 'unhandledRejection');
});

try { writeSync(stream.fd, terminalReset); } catch { /* disconnected terminal */ }
};
restoreTerminal();
process.once('exit', restoreTerminal);

function shouldSkipAutoUpdateCheck(argv) {
  const tokens = Array.isArray(argv) ? argv.slice(2) : [];
  const skipTokens = new Set([
    'acp', 'web', 'gui', 'studio', 'game', 'browser-mcp', 'remote',
    'status', 'doctor', 'diff', 'license', 'login', 'activate',
    'context', 'usage', 'checkpoints', 'undo', 'mcp', 'peers',
    'policy', 'audit', 'lsp', 'worktree', 'pr', 'rules', 'map',
    'eval', 'continuum', 'resume', 'exec', 'run', 'config', 'setup', 'update',
    '-p', '--print', '--output-format',
    '-v', '-V', '--version', '-h', '--help'
  ]);
  for (const raw of tokens) {
    const token = String(raw);
    if (token === '--') break;
    if (skipTokens.has(token) || token.startsWith('--output-format=')) {
      return true;
    }
  }
  return false;
}

const recordCrashSafe = async (err, source) => {
  try {
    const { writeCrashDump } = await import('../src/diagnostics/supportBundle.js');
    writeCrashDump(err, source);
  } catch { /* never fail inside crash handler */ }
};
process.on('unhandledRejection', (reason) => {
  void recordCrashSafe(reason, 'unhandledRejection');
});

try {
  const skipOnce = process.env.CAUSYNE_SKIP_AUTOUPDATE_ONCE === '1';
  if (skipOnce) delete process.env.CAUSYNE_SKIP_AUTOUPDATE_ONCE;

  if (!skipOnce && !shouldSkipAutoUpdateCheck(process.argv)) {
    const { startUpdateChecker } = await import('../src/autoUpdate.js');
    // A bare "causyne" checks the registry and installs a newer published version.
    // Never silently hide update errors while showing an old version in the banner.
    const update = await startUpdateChecker({
      onProgress: (ev) => {
        if (ev.stage === 'installing' && ev.latest && process.stderr.isTTY) {
          process.stderr.write(`Updating Causyne Agent ${ev.current} → ${ev.latest}...\n`);
        }
      }
    });
    if (update?.reason === 'failed') {
      const compactErr = String(update.error || 'network unavailable').replace(/[\r\n]+/g, ' ').slice(0, 140);
      process.env.CAUSYNE_STARTUP_UPDATE_STATUS = `failed:${compactErr}`;
      if (process.stderr.isTTY) {
        process.stderr.write(`Causyne automatic update unavailable: ${compactErr}. Starting installed version.\n`);
      }
    }
    if (update && update.updated) {
      delete process.env.CAUSYNE_STARTUP_UPDATE_STATUS;
      process.stderr.write(`Causyne Agent updated to ${update.latest}. Restarting...\n`);
      const { existsSync } = await import('node:fs');
      const { join } = await import('node:path');
      const { spawnSync } = await import('node:child_process');
      const updatedEntry = update.installedPackageRoot
        ? join(update.installedPackageRoot, 'bin', 'causyne.js')
        : null;
      const restartScript = updatedEntry && existsSync(updatedEntry) ? updatedEntry : process.argv[1];
      const child = spawnSync(process.execPath, [restartScript, ...process.argv.slice(2)], {
        stdio: 'inherit',
        env: { ...process.env, CAUSYNE_SKIP_AUTOUPDATE_ONCE: '1' }
      });
      process.exit(child.status ?? 0);
    }
  }
  await import('../src/entrypoint.js');
} catch (error) {
  restoreTerminal();
  await recordCrashSafe(error, 'entrypoint');
  console.error('Causyne Agent failed:', error);
  process.exitCode = 1;
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compareVersions,
  resolveNpmExecutable,
  installationInfo,
  latestPackageRelease,
  checkForUpdate,
  runSelfUpdate,
  startUpdateChecker,
  readUpdateNotice,
  diagnoseInstallation,
  formatDoctorReport
} from '../src/autoUpdate.js';
import { renderBanner } from '../src/tui/banner.js';
import { resolveCommand } from '../src/commands.js';

test('resolveNpmExecutable prioritizes explicit env and falls back to node sibling', () => {
  const custom = resolveNpmExecutable({ CAUSYNE_NPM_COMMAND: '/usr/custom/bin/npm' });
  assert.equal(custom, '/usr/custom/bin/npm');

  const resolved = resolveNpmExecutable({});
  assert.ok(resolved.length > 0);
  if (process.execPath) {
    const isWin = process.platform === 'win32';
    const sibling = path.join(path.dirname(process.execPath), isWin ? 'npm.cmd' : 'npm');
    if (fs.existsSync(sibling)) {
      assert.equal(resolved, sibling);
    }
  }
});

test('version comparison accurately sorts semver releases and prereleases', () => {
  assert.equal(compareVersions('1.20.19', '1.20.18'), 1);
  assert.equal(compareVersions('1.20.18', '1.20.19'), -1);
  assert.equal(compareVersions('1.20.19', '1.20.19'), 0);
  assert.equal(compareVersions('2.0.0', '1.99.99'), 1);
  assert.equal(compareVersions('1.20.19', '1.20.19-beta.1'), 1);
  assert.equal(compareVersions('1.20.19-beta.2', '1.20.19-beta.1'), 1);
});

test('startUpdateChecker applies 2-minute backoff on previous error instead of full lockout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-update-backoff-'));
  const stateFile = path.join(tmpDir, 'update-state.json');

  // Case 1: Last check was recent (3 minutes ago) but had an error -> should retry after 2 min
  fs.writeFileSync(stateFile, JSON.stringify({
    checkedAt: Date.now() - 3 * 60 * 1000,
    error: 'ETIMEDOUT'
  }));

  let fetchCalled = false;
  const fetchImpl = async () => {
    fetchCalled = true;
    return {
      ok: true,
      json: async () => ({ name: '@causyne/agent', version: '1.20.19' })
    };
  };

  const managedRoot = path.join(tmpDir, 'managed');
  const result = await startUpdateChecker({
    env: { CAUSYNE_INSTALL_ROOT: managedRoot, CAUSYNE_NPM_COMMAND: 'npm' },
    currentVersion: '1.20.19',
    stateFile,
    fetchImpl
  });

  assert.equal(fetchCalled, true);
  assert.equal(result.updated, false);
  assert.equal(result.reason, 'current');

  // Case 2: Explicit 1-hour check interval retains an opt-in startup cache
  fs.writeFileSync(stateFile, JSON.stringify({
    checkedAt: Date.now() - 10 * 60 * 1000,
    latest: '1.20.19'
  }));

  fetchCalled = false;
  const skipResult = await startUpdateChecker({
    env: { CAUSYNE_INSTALL_ROOT: managedRoot, CAUSYNE_NPM_COMMAND: 'npm', CAUSYNE_UPDATE_INTERVAL_MS: '3600000' },
    currentVersion: '1.20.19',
    stateFile,
    fetchImpl
  });

  assert.equal(fetchCalled, false);
  assert.equal(skipResult.reason, 'recently-checked');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('runSelfUpdate executes global installation with isolated PATH and clean state', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-update-exec-'));
  const stateFile = path.join(tmpDir, 'update-state.json');
  const managedRoot = path.join(tmpDir, 'managed');
  const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];

  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ name: '@causyne/agent', version: '1.20.20' })
  });

  const spawnSyncImpl = (command: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    return { status: 0, stdout: '', stderr: '', error: undefined, pid: 123, signal: null, output: [] };
  };

  const result = await runSelfUpdate(false, {
    env: { CAUSYNE_INSTALL_ROOT: managedRoot, CAUSYNE_NPM_COMMAND: 'npm' },
    currentVersion: '1.20.19',
    stateFile,
    fetchImpl,
    spawnSyncImpl: spawnSyncImpl as unknown as typeof import('node:child_process').spawnSync
  });

  assert.equal(result.updated, true);
  assert.equal(result.latest, '1.20.20');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.args.slice(0, 4), ['install', '--global', '--prefix', path.resolve(managedRoot)]);
  assert.ok(calls[0]?.args.includes('@causyne/agent@1.20.20'));

  const savedState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(savedState.latest, '1.20.20');
  assert.ok(Number.isFinite(savedState.installedAt));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('diagnoseInstallation and formatDoctorReport include npmCommand and update availability', async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ name: '@causyne/agent', version: '1.20.25' })
  });

  const diagnosis = await diagnoseInstallation({
    currentVersion: '1.20.19',
    fetchImpl
  });

  assert.equal(diagnosis.available, true);
  assert.equal(diagnosis.latest, '1.20.25');
  assert.ok(diagnosis.npmCommand.length > 0);

  const report = formatDoctorReport(diagnosis);
  assert.match(report, /Version\s+:\s+1\.20\.19/);
  assert.match(report, /Latest\s+:\s+1\.20\.25/);
  assert.match(report, /Update\s+:\s+available/);
});

test('bare causyne launch checks registry even if previous check was recent', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-update-on-launch-'));
  const stateFile = path.join(tmpDir, 'update-state.json');
  try {
    fs.writeFileSync(stateFile, JSON.stringify({
      checkedAt: Date.now(),
      latest: '1.20.100'
    }));
    let fetchCount = 0;
    const fetchImpl = async () => {
      fetchCount++;
      return { ok: true, json: async () => ({ name: '@causyne/agent', version: '1.20.100' }) };
    };
    const env = { CAUSYNE_INSTALL_ROOT: path.join(tmpDir, 'managed'), CAUSYNE_NPM_COMMAND: 'npm' };
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await startUpdateChecker({ env, currentVersion: '1.20.100', stateFile, fetchImpl });
      assert.equal(result.reason, 'current');
    }
    assert.equal(fetchCount, 2, 'each bare launch must check for the published version');
    const disabled = await startUpdateChecker({
      env: { ...env, CAUSYNE_DISABLE_AUTOUPDATE: '1' },
      currentVersion: '1.20.100',
      stateFile,
      fetchImpl
    });
    assert.equal(disabled.reason, 'disabled');
    assert.equal(fetchCount, 2, 'explicit auto-update opt-out must never fetch');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('latestPackageRelease falls back to IPv4 HTTPS and then npm view on transient timeout/network failures', async () => {
  // Stage 1 timeout -> Stage 2 IPv4 succeeds
  let ipv4Calls = 0;
  let npmCalls = 0;
  const viaIpv4 = await latestPackageRelease({
    allowFallbacks: true,
    fetchImpl: (async () => {
      throw new Error('The operation was aborted due to timeout');
    }) as unknown as typeof fetch,
    ipv4FallbackImpl: async () => {
      ipv4Calls++;
      return { name: '@causyne/agent', version: '1.20.133' };
    },
    npmViewFallbackImpl: () => {
      npmCalls++;
      return { name: '@causyne/agent', version: '1.20.133' };
    }
  });
  assert.equal(viaIpv4.version, '1.20.133');
  assert.equal(ipv4Calls, 1);
  assert.equal(npmCalls, 0);

  // Stage 1 + Stage 2 fail -> Stage 3 npm view (corporate proxy / custom CA) succeeds
  const viaNpm = await latestPackageRelease({
    allowFallbacks: true,
    fetchImpl: (async () => {
      throw new Error('fetch failed');
    }) as unknown as typeof fetch,
    ipv4FallbackImpl: async () => {
      throw new Error('ETIMEDOUT');
    },
    npmViewFallbackImpl: () => {
      npmCalls++;
      return { name: '@causyne/agent', version: '1.20.134' };
    }
  });
  assert.equal(viaNpm.version, '1.20.134');
  assert.equal(npmCalls, 1);

  // Permanent HTTP 404 short-circuits immediately without invoking fallbacks
  let fallbackTouched = false;
  await assert.rejects(
    () => latestPackageRelease({
      allowFallbacks: true,
      fetchImpl: (async () => ({ ok: false, status: 404 })) as unknown as typeof fetch,
      ipv4FallbackImpl: async () => {
        fallbackTouched = true;
        return { name: '@causyne/agent', version: '1.20.134' };
      }
    }),
    /HTTP 404/
  );
  assert.equal(fallbackTouched, false);
});

test('installationInfo rejects ephemeral npx/pnpm/yarn caches and project-local node_modules while supporting global prefixes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-install-kind-'));
  try {
    // npx cache -> never managed
    const npxRoot = path.join(tmpDir, '.npm', '_npx', 'abc123', 'node_modules', '@causyne', 'agent');
    assert.equal(installationInfo({ env: {}, packageRoot: npxRoot }).managed, false);

    // pnpm store -> never managed
    const pnpmRoot = path.join(tmpDir, '.pnpm', 'pkg', 'node_modules', '@causyne', 'agent');
    assert.equal(installationInfo({ env: {}, packageRoot: pnpmRoot }).managed, false);

    // Project-local dependency (prefix has package.json) -> never managed
    const projectDir = path.join(tmpDir, 'my-web-app');
    const localPkgRoot = path.join(projectDir, 'node_modules', '@causyne', 'agent');
    fs.mkdirSync(localPkgRoot, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'my-web-app' }));
    assert.equal(installationInfo({ env: {}, packageRoot: localPkgRoot }).managed, false);

    // Windows-style global npm prefix (no package.json in prefix) -> managed
    const winGlobalPrefix = path.join(tmpDir, 'AppData', 'Roaming', 'npm');
    const winPkgRoot = path.join(winGlobalPrefix, 'node_modules', '@causyne', 'agent');
    fs.mkdirSync(winPkgRoot, { recursive: true });
    const winInfo = installationInfo({ env: {}, packageRoot: winPkgRoot });
    assert.equal(winInfo.managed, true);
    assert.equal(winInfo.prefix, winGlobalPrefix);

    // Unix global prefix (lib/node_modules/@causyne/agent) -> managed
    const unixGlobalPrefix = path.join(tmpDir, '.local');
    const unixPkgRoot = path.join(unixGlobalPrefix, 'lib', 'node_modules', '@causyne', 'agent');
    const unixInfo = installationInfo({ env: {}, packageRoot: unixPkgRoot });
    assert.equal(unixInfo.managed, true);
    assert.equal(unixInfo.prefix, unixGlobalPrefix);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runSelfUpdate clears ambient npm_config_prefix, reports EACCES guidance, and emits progress callbacks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-update-env-'));
  const stateFile = path.join(tmpDir, 'update-state.json');
  const managedRoot = path.join(tmpDir, 'managed');
  try {
    const stages: string[] = [];
    let capturedEnv: Record<string, string | undefined> | null = null;
    let capturedArgs: readonly string[] = [];

    const fetchImpl = (async () => ({
      ok: true,
      json: async () => ({ name: '@causyne/agent', version: '1.20.134' })
    })) as unknown as typeof fetch;

    const okRes = await runSelfUpdate(false, {
      env: {
        CAUSYNE_INSTALL_ROOT: managedRoot,
        CAUSYNE_NPM_COMMAND: 'npm',
        npm_config_prefix: '/wrong/prefix',
        NPM_CONFIG_PREFIX: '/also/wrong'
      },
      currentVersion: '1.20.131',
      stateFile,
      fetchImpl,
      onProgress: (ev) => stages.push(`${ev.stage}:${ev.latest || ''}`),
      spawnSyncImpl: ((_cmd: string, args: readonly string[], opts: Record<string, unknown>) => {
        capturedArgs = args;
        capturedEnv = opts.env as Record<string, string | undefined>;
        return { status: 0, stdout: '', stderr: '', error: undefined, pid: 1, signal: null, output: [] };
      }) as unknown as typeof import('node:child_process').spawnSync
    });

    assert.equal(okRes.updated, true);
    assert.deepEqual(stages, ['checking:', 'installing:1.20.134']);
    assert.equal(capturedEnv?.npm_config_prefix, undefined);
    assert.equal(capturedEnv?.NPM_CONFIG_PREFIX, undefined);
    assert.ok(capturedArgs.includes('--prefer-online'));
    assert.ok(capturedArgs.includes('--fetch-retries=2'));

    // EACCES produces actionable remediation hint
    const permFail = await runSelfUpdate(false, {
      env: { CAUSYNE_INSTALL_ROOT: managedRoot, CAUSYNE_NPM_COMMAND: 'npm' },
      currentVersion: '1.20.131',
      stateFile,
      fetchImpl,
      spawnSyncImpl: (() => ({
        status: 1,
        stdout: '',
        stderr: 'npm error code EACCES\nnpm error syscall mkdir',
        error: undefined,
        pid: 2,
        signal: null,
        output: []
      })) as unknown as typeof import('node:child_process').spawnSync
    });
    assert.equal(permFail.updated, false);
    assert.equal(permFail.reason, 'failed');
    assert.match(permFail.error || '', /Permission denied updating/);
    assert.match(permFail.error || '', /--ignore-scripts/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readUpdateNotice, TUI banner, /update command, and bin/causyne.js loop guard stay aligned', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-update-notice-'));
  const stateFile = path.join(tmpDir, 'update-state.json');
  try {
    const now = Date.now();
    fs.writeFileSync(stateFile, JSON.stringify({ checkedAt: now, latest: '1.20.133' }));
    const avail = readUpdateNotice({ currentVersion: '1.20.131', stateFile, env: {}, now });
    assert.ok(avail);
    assert.equal(avail.kind, 'available');
    assert.equal(avail.latest, '1.20.133');

    const banner = renderBanner({
      version: '1.20.131',
      updateNotice: avail.bannerText,
      provider: 'acp/opencode',
      model: 'deepseek-v4.1-flash-free',
      width: 110,
      height: 30,
      color: 'none',
      unicode: true
    });
    assert.match(banner, /v1\.20\.131\s+·\s+v1\.20\.133 available \(\/update\)/);

    const startupFail = readUpdateNotice({
      currentVersion: '1.20.133',
      stateFile,
      env: { CAUSYNE_STARTUP_UPDATE_STATUS: 'failed:timeout' },
      now
    });
    assert.ok(startupFail);
    assert.equal(startupFail.kind, 'failed');
    assert.match(startupFail.bannerText, /update check failed/);

    assert.equal(readUpdateNotice({ currentVersion: '1.20.133', stateFile, env: {}, now }), null);
    assert.equal(readUpdateNotice({ currentVersion: '1.20.131', stateFile, env: { CAUSYNE_DISABLE_AUTOUPDATE: '1' }, now }), null);

    // /update and /upgrade commands resolve cleanly
    assert.equal(resolveCommand('update')?.name, 'update');
    assert.equal(resolveCommand('upgrade')?.name, 'update');

    // bin/causyne.js includes restart-loop guard
    const binSource = fs.readFileSync(new URL('../bin/causyne.js', import.meta.url), 'utf8');
    assert.match(binSource, /CAUSYNE_SKIP_AUTOUPDATE_ONCE/);
    assert.match(binSource, /CAUSYNE_STARTUP_UPDATE_STATUS/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

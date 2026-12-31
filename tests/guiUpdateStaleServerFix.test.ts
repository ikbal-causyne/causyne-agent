import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  clearPersistedGuiSession,
  getCurrentGuiPackageVersion,
  launchGuiServer,
  recycleStaleGuiServerAfterUpdate,
  stopGuiServer,
  writePersistedGuiSession
} from '../src/web/guiLauncher.js';
import { renderSkybridgeHtml } from '../src/web/skybridgeUi.js';
import { serveStaticAsset } from '../src/web/server/staticAssets.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('serveStaticAsset serves startup-snapshotted client assets with ETag so in-place updates cannot cause split-brain 404s', async () => {
  const srv = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (!serveStaticAsset(pathname, res)) {
      res.statusCode = 404;
      res.end('Not found');
    }
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as AddressInfo).port;
  try {
    for (const mod of ['main.js', 'osShortcuts.js', 'mediaPlayer.js', 'fileContextMenu.js']) {
      const res = await fetch(`http://127.0.0.1:${port}/assets/client/${mod}`);
      assert.equal(res.status, 200, `Expected 200 for ${mod}`);
      assert.ok(res.headers.get('etag'), `Expected startup snapshot ETag for ${mod}`);
      assert.equal(res.headers.get('cache-control'), 'no-cache');
      const body = await res.text();
      assert.ok(body.length > 50);
    }
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('renderSkybridgeHtml embeds CSP-nonce boot watchdog without innerHTML', () => {
  const html = renderSkybridgeHtml({ cspNonce: 'abcNonce', workspaceName: 'Demo', version: '1.20.151' });
  assert.match(html, /id="causyne-main-module" type="module" nonce="abcNonce" src="\/assets\/client\/main\.js"/);
  assert.match(html, /__causyneStudioBooted/);
  assert.match(html, /causyne-boot-error-banner/);
  assert.equal(html.includes('innerHTML'), false);
});

test('recycleStaleGuiServerAfterUpdate stops outdated idle GUI servers and preserves busy or current ones', async () => {
  const tmpDir = makeTempDir('causyne-gui-recycle-');
  const stateFile = path.join(tmpDir, 'gui-session.json');
  const prevStateFile = process.env.CAUSYNE_GUI_STATE_FILE;
  process.env.CAUSYNE_GUI_STATE_FILE = stateFile;

  let mockVersion = '1.20.148';
  let mockBusy = true;
  let shutdownCalled = false;

  const mockSrv = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/health') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, version: mockVersion, busy: mockBusy }));
      return;
    }
    if (pathname === '/api/gui/shutdown' && req.method === 'POST') {
      shutdownCalled = true;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const port = (mockSrv.address() as AddressInfo).port;

  try {
    writePersistedGuiSession({
      pid: process.pid, // live PID for test probe (busy case will never signal it)
      port,
      origin: `http://127.0.0.1:${port}`,
      url: `http://127.0.0.1:${port}/#token=testtok`,
      token: 'testtok',
      workspaceRoot: tmpDir,
      previewBaseUrl: '',
      version: '1.20.148',
      startedAt: Date.now()
    });

    // 1. Busy outdated server is preserved safely (never aborts user's active task)
    const busyRes = await recycleStaleGuiServerAfterUpdate('1.20.151');
    assert.equal(busyRes.action, 'busy');
    assert.equal(busyRes.previousVersion, '1.20.148');
    assert.equal(shutdownCalled, false);

    // 2. Current version server is left untouched
    mockVersion = '1.20.151';
    mockBusy = false;
    const curRes = await recycleStaleGuiServerAfterUpdate('1.20.151');
    assert.equal(curRes.action, 'current');
    assert.equal(shutdownCalled, false);
  } finally {
    clearPersistedGuiSession();
    if (prevStateFile === undefined) delete process.env.CAUSYNE_GUI_STATE_FILE;
    else process.env.CAUSYNE_GUI_STATE_FILE = prevStateFile;
    await new Promise<void>((resolve) => mockSrv.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('launchGuiServer replaces a stale pre-update detached GUI server instead of reusing it', async () => {
  const tmpDir = makeTempDir('causyne-gui-stale-launch-');
  const stateFile = path.join(tmpDir, 'gui-session.json');
  const prevStateFile = process.env.CAUSYNE_GUI_STATE_FILE;
  process.env.CAUSYNE_GUI_STATE_FILE = stateFile;

  // Launch a real child process simulating a stale old-version server on a mock HTTP port
  const { spawn } = await import('node:child_process');
  const staleChild = spawn(process.execPath, [
    '-e',
    `
      const http = require('node:http');
      const s = http.createServer((req, res) => {
        if (req.url === '/api/health') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true, version: '0.0.1-stale', busy: false }));
          return;
        }
        if (req.url === '/api/gui/shutdown') {
          res.end(JSON.stringify({ ok: true }));
          s.close(() => process.exit(0));
          return;
        }
        res.statusCode = 404; res.end();
      });
      s.listen(0, '127.0.0.1', () => {
        console.log(JSON.stringify({ port: s.address().port }));
      });
    `
  ], { stdio: ['ignore', 'pipe', 'ignore'] });

  const stalePort = await new Promise<number>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('stale child timeout')), 5000);
    staleChild.stdout.once('data', (chunk) => {
      clearTimeout(t);
      resolve(JSON.parse(String(chunk).trim()).port);
    });
  });

  try {
    writePersistedGuiSession({
      pid: staleChild.pid!,
      port: stalePort,
      origin: `http://127.0.0.1:${stalePort}`,
      url: `http://127.0.0.1:${stalePort}/#token=stale`,
      token: 'stale',
      workspaceRoot: tmpDir,
      previewBaseUrl: '',
      version: '0.0.1-stale',
      startedAt: Date.now()
    });

    const launched = await launchGuiServer({
      workspaceRoot: tmpDir,
      port: 0,
      openBrowser: false,
      copyToClipboard: false,
      inProcess: true
    });

    assert.equal(launched.reused, false, 'Must NOT reuse a stale pre-update GUI server');
    assert.notEqual(launched.handle.port, stalePort);

    const healthRes = await fetch(`${launched.handle.origin}/api/health`, {
      headers: { Authorization: `Bearer ${launched.handle.token}` }
    });
    const health = await healthRes.json() as { ok: boolean; version: string };
    assert.equal(health.ok, true);
    assert.equal(health.version, getCurrentGuiPackageVersion());
  } finally {
    await stopGuiServer();
    try { staleChild.kill('SIGTERM'); } catch { /* already exited cleanly */ }
    clearPersistedGuiSession();
    if (prevStateFile === undefined) delete process.env.CAUSYNE_GUI_STATE_FILE;
    else process.env.CAUSYNE_GUI_STATE_FILE = prevStateFile;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import {
  cleanupGameStudioSync, getGameStudioStatus, launchGameStudio, stopGameStudio
} from '../src/game/gameLauncher.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'game-launch-'));
  t.after(async () => {
    await stopGameStudio();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.mkdirSync(path.join(dir, 'build'));
  fs.writeFileSync(path.join(dir, 'build', 'index.html'), '<title>Game</title>');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module","version":"1.0.0"}');
  fs.writeFileSync(path.join(dir, 'server.ts'), `
    import http from 'node:http';
    http.createServer((req, res) => res.end('ready')).listen(Number(process.env.PORT), '127.0.0.1');
  `);
  return { dir, dataDir: path.join(dir, 'data'), openBrowser: false, copyToClipboard: false };
}

test('synchronous cleanup cancels starts still waiting in the launch queue', async t => {
  const options = fixture(t);
  const queued = launchGameStudio(options);
  cleanupGameStudioSync();
  await assert.rejects(queued, /stopped before startup/);
  assert.equal(getGameStudioStatus().running, false);
  assert.equal(fs.existsSync(options.dataDir), false);
});

test('an occupied replacement port leaves the existing studio running', async t => {
  const options = fixture(t);
  const busy = net.createServer();
  busy.listen(0, '127.0.0.1');
  await once(busy, 'listening');
  t.after(() => busy.close());
  const initial = await launchGameStudio(options);
  const before = getGameStudioStatus();
  await assert.rejects(launchGameStudio({ ...options, port: busy.address().port }), /already in use/);
  assert.deepEqual(getGameStudioStatus(), before);
  assert.equal((await launchGameStudio(options)).reused, true);
  assert.equal(await (await fetch(initial.url)).text(), 'ready');
});

test('the launcher waits for a ready health response after a pending start', async t => {
  const options = fixture(t);
  fs.writeFileSync(path.join(options.dir, 'server.ts'), `
    import http from 'node:http';
    let checks = 0;
    http.createServer((req, res) => {
      if (req.url === '/api/health' && ++checks === 1) res.statusCode = 202;
      res.end(String(checks));
    }).listen(Number(process.env.PORT), '127.0.0.1');
  `);
  const launched = await launchGameStudio(options);
  const count = Number(await (await fetch(launched.url)).text());
  assert.ok(count >= 2, 'should retry after HTTP 202');
});

test('a failed spawn reports the operating system error and releases the studio slot', async t => {
  const options = fixture(t);
  const executable = process.execPath;
  try {
    process.execPath = path.join(options.dir, 'missing-node-binary');
    await assert.rejects(launchGameStudio(options), { code: 'ENOENT' });
  } finally {
    process.execPath = executable;
  }
  assert.equal(getGameStudioStatus().running, false);
  assert.equal((await launchGameStudio(options)).reused, false);
});

test('a browser callback without a result still returns a usable studio URL', async t => {
  const options = fixture(t);
  const launched = await launchGameStudio({ ...options, openBrowser: true, opener: async () => undefined });
  assert.equal(launched.openedBrowser, false);
  assert.match(launched.browserHint, /manually/);
  assert.equal(getGameStudioStatus().url, launched.url);
  const reopened = await launchGameStudio({ ...options, openBrowser: true, opener: () => ({ opened: true }) });
  assert.equal(reopened.reused, true);
  assert.equal(reopened.openedBrowser, true);
});

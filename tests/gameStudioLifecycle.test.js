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

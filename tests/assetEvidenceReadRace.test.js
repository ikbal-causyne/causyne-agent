import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectRequestedImageAssets } from '../src/reliability/assetEvidence.js';
test('a missing HTML file produces unverified evidence rather than a rejected gate', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'causyne-evidence-race-'));
  const html = path.join(dir, 'index.html');
  await fs.writeFile(html, '<img src="photo.png">');
  const original = fs.readFile;
  const mock = t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (path.basename(String(file)) === 'index.html') throw Object.assign(new Error('removed'), { code: 'ENOENT' });
    return original(file, ...args);
  });
  try {
    const result = await inspectRequestedImageAssets({ prompt: 'download real photos', workspaceRoot: dir, webArtifacts: [html] });
    assert.equal(result.required, true);
    assert.equal(result.ok, false);
  } finally { mock.mock.restore(); await fs.rm(dir, { recursive: true, force: true }); }
});

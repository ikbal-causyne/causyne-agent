import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TaskBuffer } from '../src/taskBuffer.js';

test('task buffer truncates oversized UTF-8 output rather than counting UTF-16 units', async () => {
  const buffer = new TaskBuffer();
  const id = 'minor-byte-limit';
  try {
    await buffer.appendOutput(id, { output: '漢'.repeat(200_000) });
    const [entry] = await buffer.getBuffer(id);
    assert.equal(entry.truncated, true);
    assert.ok(fs.statSync(buffer.getBufferPath(id)).size < 512 * 1024);
    await buffer.appendOutput(id, { output: 'small' });
    assert.equal((await buffer.getBuffer(id))[1].output, 'small');
  } finally { await buffer.clearBuffer(id); }
});

test('task buffer returns empty when cleared between stat and read', async (t) => {
  const buffer = new TaskBuffer();
  const id = 'minor-read-race';
  await buffer.appendOutput(id, { output: 'ready' });
  const target = buffer.getBufferPath(id);
  const original = fs.readFileSync;
  const fake = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === target) throw Object.assign(new Error('removed'), { code: 'ENOENT' });
    return original(file, ...args);
  });
  try { assert.deepEqual(await buffer.getBuffer(id), []); }
  finally { fake.mock.restore(); await buffer.clearBuffer(id); }
});

test('task buffer records a recoverable error when toJSON returns undefined', async () => {
  const buffer = new TaskBuffer();
  const id = 'minor-json-result';
  try {
    await buffer.appendOutput(id, { toJSON: () => undefined });
    const [entry] = await buffer.getBuffer(id);
    assert.equal(entry.error, 'unserializable_step_data');
    assert.equal(typeof entry.ts, 'number');
  } finally { await buffer.clearBuffer(id); }
});

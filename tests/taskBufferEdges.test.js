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

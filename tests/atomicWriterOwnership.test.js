import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { atomicWriteFileSync } from '../src/infra/atomicWriter.js';
test('exclusive-open collision preserves the existing temporary file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-atomic-owner-'));
  const target = path.join(dir, 'out');
  const temp = path.join(dir, '.out.' + process.pid + '.000000000000.tmp');
  const mock = t.mock.method(crypto, 'randomBytes', () => Buffer.alloc(6));
  syncBuiltinESMExports();
  try {
    fs.writeFileSync(temp, 'other writer');
    assert.throws(() => atomicWriteFileSync(target, 'replacement'), { code: 'EEXIST' });
    assert.equal(fs.readFileSync(temp, 'utf8'), 'other writer');
    assert.equal(fs.existsSync(target), false);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); fs.rmSync(dir, { recursive: true, force: true }); }
});

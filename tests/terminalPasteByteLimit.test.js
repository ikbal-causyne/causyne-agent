import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldTreatAsAtomicPaste } from '../src/tui/terminalInputFramer.js';
test('string paste and byte paste enforce identical UTF-8 limits', () => {
  const oversized = '漢'.repeat(750_000);
  assert.equal(shouldTreatAsAtomicPaste(oversized), false);
  assert.equal(shouldTreatAsAtomicPaste(Buffer.from(oversized)), false);
  const small = '漢'.repeat(100);
  assert.equal(shouldTreatAsAtomicPaste(small), true);
});

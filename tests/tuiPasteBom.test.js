import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldTreatAsAtomicPaste } from '../src/tui/terminalInputFramer.js';

test('paste classification is identical for strings and UTF-8 buffers beginning with BOM', () => {
  const paste = '\uFEFF' + 'x'.repeat(63);
  assert.equal(shouldTreatAsAtomicPaste(paste), true);
  assert.equal(shouldTreatAsAtomicPaste(Buffer.from(paste)), true);
});

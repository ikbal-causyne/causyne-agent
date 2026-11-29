import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveSessionTitle } from '../src/continuum/sanitizer.js';
test('session title truncation preserves complete Unicode characters', () => {
  const title = '😀'.repeat(70);
  const result = deriveSessionTitle(title);
  assert.ok(result.isWellFormed());
  assert.equal(result, '😀'.repeat(57) + '…');
  assert.equal(deriveSessionTitle('😀'.repeat(40)), '😀'.repeat(40));
});

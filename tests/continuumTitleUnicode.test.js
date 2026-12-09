import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveSessionTitle } from '../src/continuum/sanitizer.js';
test('session title truncation preserves complete Unicode characters', () => {
  const title = '\u{20000}'.repeat(70);
  const result = deriveSessionTitle(title);
  assert.ok(result.isWellFormed());
  assert.equal(result, '\u{20000}'.repeat(57) + '…');
  assert.equal(deriveSessionTitle('\u{20000}'.repeat(40)), '\u{20000}'.repeat(40));
});

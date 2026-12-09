import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanAssistantText } from '../src/continuum/sanitizer.js';
test('condensed assistant text respects every code-point budget', () => {
  const text = '\u{20000}'.repeat(3000);
  for (const limit of [0, 1, 2, 3, 20, 50, 100, 2000]) {
    const result = cleanAssistantText(text, limit);
    assert.ok(Array.from(result).length <= limit);
    assert.ok(result.isWellFormed());
  }
  assert.equal(cleanAssistantText('small', 10), 'small');
  assert.match(cleanAssistantText('x'.repeat(500), 100), /output condensed/);
});

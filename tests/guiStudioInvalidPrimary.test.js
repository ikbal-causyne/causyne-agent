import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOpenTabs } from '../src/web/client/studioLayout.js';
test('invalid primary tab is replaced with start', () => {
  assert.deepEqual(normalizeOpenTabs([], 'unknown', false, 'files'), ['start']);
});

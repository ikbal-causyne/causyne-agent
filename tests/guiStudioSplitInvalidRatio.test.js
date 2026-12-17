import test from 'node:test';
import assert from 'node:assert/strict';
import { clampSplitRatio } from '../src/web/client/studioLayout.js';
test('invalid split ratios default to equal panes', () => {
  for (const value of [null, false, '', ' ', [], {}, Symbol('bad')]) assert.equal(clampSplitRatio(value), 0.5);
  assert.equal(clampSplitRatio('0.7'), 0.7);
});

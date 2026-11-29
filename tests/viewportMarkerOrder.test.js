import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureReadingAnchor, restoreReadingAnchor } from '../src/tui/viewportAnchor.js';
test('unsorted reading markers preserve the correct frame and offset', () => {
  const markers = [{ id: 3, row: 40 }, { id: 1, row: 0 }, { id: 2, row: 20 }];
  const anchor = captureReadingAnchor(markers, 30, 60);
  assert.equal(anchor.id, 2);
  assert.equal(anchor.index, 2);
  assert.equal(restoreReadingAnchor(anchor, [{ id: 3, row: 80 }, { id: 2, row: 40 }, { id: 1, row: 0 }], 120, 10), 60);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordFileObserved, checkFileStaleness, clearFileTracker } from '../src/tools/fileTracker.js';
test('recently re-observed files are not evicted as the oldest record', () => {
  clearFileTracker();
  const stat = { mtimeMs: 100, size: 1 };
  try {
    for (let i = 0; i < 1024; i++) recordFileObserved('tracked-' + i, stat);
    recordFileObserved('tracked-0', stat);
    recordFileObserved('tracked-new', stat);
    assert.equal(checkFileStaleness('tracked-0', stat).observed, true);
    assert.equal(checkFileStaleness('tracked-1', stat).observed, false);
  } finally { clearFileTracker(); }
});

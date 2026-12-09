import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windowSnapshot, MAX_SNAPSHOT_CHARS } from '../src/browser/snapshotWindow.js';
test('snapshot windows preserve complete emoji across chunk and tail boundaries', () => {
  const input = 'x' + '\u{20000}'.repeat(60_000);
  let offset = 2;
  let windows = 0;
  do {
    const result = windowSnapshot(input, offset);
    assert.ok(result.text.isWellFormed());
    assert.ok(result.text.length <= MAX_SNAPSHOT_CHARS);
    if (!result.hasMore) break;
    assert.ok(result.nextOffset > offset);
    offset = result.nextOffset;
    assert.ok(++windows < 10);
  } while (true);
});

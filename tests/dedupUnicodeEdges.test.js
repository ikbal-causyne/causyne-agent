import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenizeForDedup } from '../src/memory/nearDuplicate.js';
test('deduplication preserves Unicode identifiers and multilingual words', () => {
  assert.deepEqual(tokenizeForDedup('résumé 日本語 数据库 path.js'), ['résumé', '日本語', '数据库', 'path.js']);
  assert.deepEqual(tokenizeForDedup('the cache'), ['cache']);
});

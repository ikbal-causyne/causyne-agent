import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankObservationsByStrength } from '../src/memory/actrRanker.js';
test('corrupt observation timestamps cannot occupy the recency head', () => {
  const pool = [NaN, 10, 20, Infinity].map((createdAtEpochMs, id) => ({ id, createdAtEpochMs, reinforcedAtEpochsMs: [] }));
  assert.equal(rankObservationsByStrength(pool, 1, 100)[0].id, 2);
  assert.deepEqual(rankObservationsByStrength(pool, 4, 100).map(o => o.id), [2, 1, 3, 0]);
});

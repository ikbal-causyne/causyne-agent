import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeObservationStrength, rankObservationsByStrength } from '../src/memory/actrRanker.js';

test('memory ranking honors a finite nonnegative integer limit', () => {
  const pool = Array.from({ length: 10 }, (_, i) => ({ id: i, createdAtEpochMs: i, reinforcedAtEpochsMs: [] }));
  for (const count of [NaN, Infinity, -1, 0, 0.9]) assert.deepEqual(rankObservationsByStrength(pool, count, 100), []);
  assert.equal(rankObservationsByStrength(pool, 4.9, 100).length, 4);
  assert.equal(rankObservationsByStrength(pool, 5, 100).length, 5);
  assert.equal(rankObservationsByStrength(pool, 20, 100).length, 10);
});

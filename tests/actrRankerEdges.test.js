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

test('invalid ACT-R settings fall back to defaults and invalid creation timestamps contribute no score', () => {
  const now = 10_000;
  const normal = computeObservationStrength(1_000, [2_000], now);
  assert.equal(computeObservationStrength(1_000, [2_000], now, { decay: NaN, reinforcementAlpha: -1, timeUnitMs: 0, minTimeUnits: Infinity }), normal);
  assert.equal(computeObservationStrength(NaN, [], now), 0);
  assert.ok(computeObservationStrength(NaN, [2_000], now) > 0);
  assert.ok(Number.isFinite(computeObservationStrength(1_000, [NaN], NaN)));
});

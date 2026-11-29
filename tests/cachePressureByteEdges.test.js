import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionCachePressure } from '../src/session/cachePressure.js';
test('invalid byte estimates do not poison reclaimed byte metrics', () => {
  const pressure = new SessionCachePressure({ protectRecent: 0 });
  const result = pressure.evaluateEvictions([NaN, -20, Infinity, 50].map((estimatedBytes, i) => ({ id: String(i), estimatedBytes, lastActiveAt: i })), true);
  assert.equal(result.reclaimedBytes, 50);
  assert.equal(result.evictedSessionIds.length, 4);
});

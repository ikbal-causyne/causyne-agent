import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionCachePressure } from '../src/session/cachePressure.js';
test('invalid system memory readings use a finite threshold', () => {
  const pressure = new SessionCachePressure();
  for (const input of [NaN, Infinity, -1]) assert.equal(pressure.calculateThresholdMb(input), pressure.calculateThresholdMb());
  assert.equal(pressure.calculateThresholdMb(0), 512);
});

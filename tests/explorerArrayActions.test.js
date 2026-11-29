import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exploreStateMachine } from '../src/verification/boundedExplorer.js';
test('an array-valued action occupies exactly one trace step', () => {
  const result = exploreStateMachine({ initial: 0, actions: [[1, 2]], transition: n => n + 1, invariant: n => n < 2, maxDepth: 2 });
  assert.equal(result.status, 'counterexample');
  assert.equal(result.exploredDepth, 2);
  assert.deepEqual(result.trace, [[1, 2], [1, 2]]);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exploreStateMachine } from '../src/verification/boundedExplorer.js';
test('transition scratch objects cannot mutate previously queued states', () => {
  const scratch = { n: 0 };
  const result = exploreStateMachine({ initial: { n: 0 }, actions: [1, 2], maxDepth: 2, transition: (state, action) => {
    scratch.n = state.n === 0 ? action : state.n === 1 ? 9 : 2;
    return scratch;
  }, invariant: state => state.n !== 9 });
  assert.equal(result.status, 'counterexample');
  assert.deepEqual(result.trace, [1, 1]);
  assert.equal(result.state.n, 9);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateAndNormalizeToolArgs } from '../src/agent/toolArgValidator.js';

test('tool search requires at least one meaningful string selector', () => {
  for (const args of [{ query: [null, false, 7, {}] }, { names: [' ', null] }, { query: [Object.create(null)] }]) {
    assert.match(validateAndNormalizeToolArgs('tool_search', args), /Missing required/);
  }
  assert.equal(validateAndNormalizeToolArgs('tool_search', { query: ['browser'] }), null);
  assert.equal(validateAndNormalizeToolArgs('tool_search', { names: ['fs_read'] }), null);
  assert.equal(validateAndNormalizeToolArgs('tool_search', { pack: 'core' }), null);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyAgentError } from '../src/agent/errorClassifier.js';
test('HTTP status strings have the same classification as numeric statuses', () => {
  for (const status of [400, 401, 403, 404, 408, 413, 422, 429, 500, 529]) {
    assert.equal(classifyAgentError({ status: String(status) }), classifyAgentError({ status }));
  }
  assert.equal(classifyAgentError({ status: '429x' }), 'unknown_error');
});

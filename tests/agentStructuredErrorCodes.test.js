import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyAgentError } from '../src/agent/errorClassifier.js';
test('machine-readable provider codes override generic retryable HTTP status', () => {
  assert.equal(classifyAgentError({ status: 400, code: 'context_length_exceeded' }), 'context_overflow');
  assert.equal(classifyAgentError({ status: 429, code: 'insufficient_quota' }), 'fatal');
  assert.equal(classifyAgentError({ status: 429, code: 'context_length_exceeded', partialUsage: { promptTokens: 1 } }), 'fatal');
});

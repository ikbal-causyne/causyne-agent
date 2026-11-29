import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeHistoricalExternalAction } from '../src/tui/toolOutputNormalizer.js';
test('only terminal successful native actions render as success', () => {
  for (const status of ['running', 'pending', 'cancelled', 'failed', 'error', '', undefined]) {
    assert.equal(normalizeHistoricalExternalAction({ name: 'run_command', status }).result.success, false);
  }
  assert.equal(normalizeHistoricalExternalAction({ name: 'run_command', status: 'completed' }).result.success, true);
  assert.equal(normalizeHistoricalExternalAction({ name: 'run_command', status: 'completed', error: 'failed' }).result.success, false);
});

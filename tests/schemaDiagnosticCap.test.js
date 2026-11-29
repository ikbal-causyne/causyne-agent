import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateToolArguments } from '../src/tools/argumentValidation.js';
test('missing property diagnostics respect the documented internal cap', () => {
  const required = Array.from({ length: 200 }, (_, i) => 'field' + i);
  const errors = validateToolArguments({}, { type: 'object', required });
  assert.equal(errors.length, 12);
  assert.match(errors[11], /field11/);
});

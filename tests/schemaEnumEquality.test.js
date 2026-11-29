import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateToolArguments } from '../src/tools/argumentValidation.js';
test('object enum members ignore key order and reject unequal values', () => {
  const schema = { enum: [{ a: 1, b: [2, 3] }] };
  assert.deepEqual(validateToolArguments({ b: [2, 3], a: 1 }, schema), []);
  assert.match(validateToolArguments({ b: [3, 2], a: 1 }, schema).join(' '), /must be one of/);
  assert.match(validateToolArguments(1n, { enum: [1] }).join(' '), /must be one of/);
  const circular = {}; circular.self = circular;
  assert.match(validateToolArguments(circular, { enum: [{}] }).join(' '), /must be one of/);
});

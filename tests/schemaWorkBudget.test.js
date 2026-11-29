import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateToolArguments } from '../src/tools/argumentValidation.js';
test('branching cyclic schemas fail within a bounded work budget', () => {
  const schema = { oneOf: [] };
  schema.oneOf.push(schema, schema);
  assert.match(validateToolArguments('x', schema).join(' '), /maximum validation work/);
  assert.deepEqual(validateToolArguments(2, { oneOf: [{ type: 'number' }, { type: 'string' }] }), []);
  assert.match(validateToolArguments(2, { oneOf: [{ type: 'number' }, { type: 'integer' }] }).join(' '), /oneOf/);
});

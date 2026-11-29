import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateToolArguments } from '../src/tools/argumentValidation.js';
test('recursive alternatives fail safely rather than overflowing the stack', () => {
  const schema = { anyOf: [] };
  schema.anyOf.push(schema);
  assert.match(validateToolArguments('value', schema).join(' '), /anyOf/);
  assert.deepEqual(validateToolArguments('ok', { anyOf: [{ type: 'string' }, { type: 'number' }] }), []);
});
test('deeply nested invalid properties are not silently accepted', () => {
  let schema = { type: 'number' };
  let value = 'bad';
  for (let i = 0; i < 34; i++) { schema = { type: 'object', properties: { child: schema } }; value = { child: value }; }
  assert.match(validateToolArguments(value, schema).join(' '), /maximum schema depth/);
});

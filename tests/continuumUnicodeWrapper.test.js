import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanUserText } from '../src/continuum/sanitizer.js';
test('request wrappers are removed without corrupting Unicode prefixes', () => {
  assert.equal(cleanUserText('İstanbul <user_request>修复代码</USER_REQUEST>'), 'İstanbul 修复代码');
});

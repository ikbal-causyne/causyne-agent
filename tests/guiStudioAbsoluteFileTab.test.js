import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidStudioTab } from '../src/web/client/studioLayout.js';
test('absolute and drive-relative file tabs are rejected', () => {
  assert.equal(isValidStudioTab('file:\\server\\share'), false);
  assert.equal(isValidStudioTab('file:C:private.txt'), false);
  assert.equal(isValidStudioTab('file:src/main.ts'), true);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanUserText } from '../src/continuum/sanitizer.js';
test('metadata wrappers are matched without case sensitivity', () => {
  assert.equal(cleanUserText('keep<additional_metadata>discard'), 'keep');
  assert.equal(cleanUserText('<ENVIRONMENT_CONTEXT>discard</ENVIRONMENT_CONTEXT>keep'), 'keep');
  assert.equal(cleanUserText('<CAUSYNE_UNIVERSAL_SKILLS>discard</CAUSYNE_UNIVERSAL_SKILLS>keep'), 'keep');
});

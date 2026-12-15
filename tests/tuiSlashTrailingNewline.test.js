import test from 'node:test';
import assert from 'node:assert/strict';
import { detectInlineSlashTrigger } from '../src/tui/inlineSlash.js';

test('slash completion does not reopen on the next line', () => {
  assert.equal(detectInlineSlashTrigger('/model\n', 7), null);
  assert.equal(detectInlineSlashTrigger('/model abc\n', 11), null);
  assert.equal(detectInlineSlashTrigger('/model', 6)?.query, 'model');
  assert.equal(detectInlineSlashTrigger('/model\n/', 8)?.query, '');
});

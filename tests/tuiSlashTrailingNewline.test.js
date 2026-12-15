import test from 'node:test';
import assert from 'node:assert/strict';
import { detectInlineSlashTrigger, removeInlineSlashToken } from '../src/tui/inlineSlash.js';

test('slash completion does not reopen on the next line', () => {
  assert.equal(detectInlineSlashTrigger('/model\n', 7), null);
  assert.equal(detectInlineSlashTrigger('/model abc\n', 11), null);
  assert.equal(detectInlineSlashTrigger('/model', 6)?.query, 'model');
  assert.equal(detectInlineSlashTrigger('/model\n/', 8)?.query, '');
});

test('a stale slash selection cannot delete a token inside a path', () => {
  const trigger = detectInlineSlashTrigger(' /model', 7);
  assert.ok(trigger);
  assert.throws(() => removeInlineSlashToken('x/model', 7, trigger), /Stale inline command selection/);
  assert.deepEqual(removeInlineSlashToken(' /model', 7, trigger), { text: ' ', cursor: 1 });
});

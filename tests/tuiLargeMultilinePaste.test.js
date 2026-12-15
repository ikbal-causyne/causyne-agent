import test from 'node:test';
import assert from 'node:assert/strict';
import { LineEditor } from '../src/tui/lineEditor.js';

test('large multiline paste preserves both sides of the caret', () => {
  const editor = new LineEditor('ab', { disableClipboard: true });
  editor.moveTo(0, 1);
  const paste = '\n'.repeat(150000);
  editor.insert(paste);
  assert.equal(editor.getText(), 'a' + paste + 'b');
  assert.equal(editor.line, 150000);
  assert.equal(editor.col, 0);
});

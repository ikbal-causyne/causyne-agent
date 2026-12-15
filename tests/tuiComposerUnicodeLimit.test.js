import test from 'node:test';
import assert from 'node:assert/strict';
import { LineEditor } from '../src/tui/lineEditor.js';

test('composer truncation never leaves half an emoji', () => {
  const prefix = 'a'.repeat(2 * 1024 * 1024 - 1);
  const editor = new LineEditor(prefix + '😀', { disableClipboard: true });
  assert.equal(editor.getText(), prefix);
  editor.insert('😀');
  assert.equal(editor.getText(), prefix);
  editor.insert('b');
  assert.equal(editor.getText(), prefix + 'b');
});

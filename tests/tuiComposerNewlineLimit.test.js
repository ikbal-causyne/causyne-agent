import test from 'node:test';
import assert from 'node:assert/strict';
import { LineEditor } from '../src/tui/lineEditor.js';

test('newline respects the same composer limit as paste', () => {
  const value = 'a'.repeat(2 * 1024 * 1024);
  const editor = new LineEditor(value, { disableClipboard: true });
  editor.newline();
  assert.equal(editor.getText(), value);
  editor.backspace();
  editor.newline();
  assert.equal(editor.getText().length, value.length);
  assert.equal(editor.getText().endsWith('\n'), true);
});

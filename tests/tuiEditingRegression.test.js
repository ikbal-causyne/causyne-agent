import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatPrompt } from '../src/tui/prompt.js';
import { LineEditor } from '../src/tui/lineEditor.js';

test('Ctrl+Alt+D scrolls even when the editor is empty', () => {
  let scrolled = false;
  const prompt = new ChatPrompt({
    onExit: () => assert.fail('unexpected exit'),
    surface: { viewport: { halfPageDown() { scrolled = true; } } }
  });
  prompt.handleKey({ name: 'd', ctrl: true, alt: true });
  assert.equal(scrolled, true);
});

test('Shift+PageDown without a viewport selects to the end of the last line', () => {
  const prompt = new ChatPrompt();
  prompt.editor.setText('a\nlonger');
  prompt.editor.moveTo(0, 0);
  prompt.handleKey({ name: 'pagedown', shift: true });
  assert.equal(prompt.editor.getSelectedText(), 'a\nlonger');
  assert.equal(prompt.editor.col, 6);
});

test('moving the cursor out of a slash query cancels the obsolete picker', () => {
  const prompt = new ChatPrompt();
  prompt.flushCharBatch('/he');
  assert.ok(prompt.completion);
  prompt.handleKey({ name: 'home' });
  assert.equal(prompt.completion, null);
  assert.equal(prompt.editor.getText(), '/he');
});

test('Shift+Tab cycles the configured mode without completing a partial command', () => {
  let cycles = 0;
  const prompt = new ChatPrompt({ onCycleMode: () => { cycles++; } });
  prompt.flushCharBatch('/he');
  assert.ok(prompt.completion);
  prompt.handleKey({ name: 'tab', shift: true });
  assert.equal(cycles, 1);
  assert.equal(prompt.editor.getText(), '/he');
});

test('typing after shrinking a selection to zero leaves new text unselected', () => {
  const editor = new LineEditor('abc');
  editor.moveLeft(true);
  editor.moveRight(true);
  editor.insert('x');
  editor.insert('y');
  assert.equal(editor.getText(), 'abcxy');
  assert.equal(editor.hasSelection, false);
});

test('an empty Ctrl+K or Ctrl+U preserves the previous yank buffer', () => {
  const editor = new LineEditor('abc');
  editor.killRing = 'saved';
  editor.killToEnd();
  assert.equal(editor.killRing, 'saved');
  editor.moveHome();
  editor.killToStart();
  assert.equal(editor.killRing, 'saved');
});

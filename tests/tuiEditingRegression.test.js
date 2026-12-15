import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatPrompt } from '../src/tui/prompt.js';

test('Ctrl+Alt+D scrolls even when the editor is empty', () => {
  let scrolled = false;
  const prompt = new ChatPrompt({
    onExit: () => assert.fail('unexpected exit'),
    surface: { viewport: { halfPageDown() { scrolled = true; } } }
  });
  prompt.handleKey({ name: 'd', ctrl: true, alt: true });
  assert.equal(scrolled, true);
});

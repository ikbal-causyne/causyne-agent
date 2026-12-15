import test from 'node:test';
import assert from 'node:assert/strict';
import { wrappedChatRows } from '../src/tui/textLayout.js';
import { stripAnsi } from '../src/tui/text.js';

test('chat labels do not retain terminal cursor controls', () => {
  const rows = wrappedChatRows('message', 80, '\x1b[2Jtag\n', 'muted');
  assert.equal(rows.some(row => row.includes('\x1b[2J')), false);
  assert.equal(stripAnsi(rows[0]), 'tag message');
});

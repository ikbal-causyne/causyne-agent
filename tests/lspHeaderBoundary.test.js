import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LspMessageParser } from '../src/lsp/lspProtocol.js';
test('maximum-sized header can be followed by a fragmented terminator', () => {
  const parser = new LspMessageParser();
  const prefix = 'Content-Length: 2\r\nX-Fill: ';
  const header = prefix + 'a'.repeat(16 * 1024 - prefix.length);
  assert.deepEqual(parser.feed(Buffer.from(header + '\r\n\r')), []);
  assert.deepEqual(parser.feed(Buffer.from('\n{}')), [{}]);
  assert.throws(() => parser.feed(Buffer.from(header + 'a\r\n\r\n{}')), /header block exceeded/);
});

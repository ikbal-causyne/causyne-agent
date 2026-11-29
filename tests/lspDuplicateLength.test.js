import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LspMessageParser, encodeLspMessage } from '../src/lsp/lspProtocol.js';
test('ambiguous Content-Length headers are rejected and parser can recover', () => {
  const parser = new LspMessageParser();
  for (const second of [2, 3]) assert.throws(() => parser.feed(Buffer.from('Content-Length: 2\r\ncontent-length: ' + second + '\r\n\r\n{}')), /Content-Length/);
  assert.equal(parser.feed(encodeLspMessage({ id: 1 })).length, 1);
});

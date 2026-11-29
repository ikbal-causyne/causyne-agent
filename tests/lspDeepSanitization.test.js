import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LspMessageParser, encodeLspMessage } from '../src/lsp/lspProtocol.js';
test('deep language server responses are sanitized without losing ordinary data', () => {
  let result = JSON.parse('{"__proto__":{"polluted":true},"constructor":1,"prototype":2,"ok":42}');
  for (let i = 0; i < 50; i++) result = { child: result };
  const [message] = new LspMessageParser().feed(encodeLspMessage({ jsonrpc: '2.0', id: 1, result }));
  let node = message.result;
  for (let i = 0; i < 50; i++) node = node.child;
  assert.deepEqual(node, { ok: 42 });
});

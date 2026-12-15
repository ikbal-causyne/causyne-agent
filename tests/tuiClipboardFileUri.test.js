import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { extractPastedFilePath } from '../src/tui/clipboardImage.js';

test('decoded file URLs are not shell-unescaped again', { skip: process.platform === 'win32' }, () => {
  const file = '/tmp/a\\b.png';
  assert.equal(extractPastedFilePath(pathToFileURL(file).href), file);
});

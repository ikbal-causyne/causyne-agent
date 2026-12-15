import test from 'node:test';
import assert from 'node:assert/strict';
import { detectImageMimeType } from '../src/tui/clipboardImage.js';

test('only GIF87a and GIF89a headers are accepted', () => {
  assert.equal(detectImageMimeType(Buffer.from('GIF8xx')), null);
  assert.equal(detectImageMimeType(Buffer.from('GIF87a')), 'image/gif');
  assert.equal(detectImageMimeType(Buffer.from('GIF89a')), 'image/gif');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { detectImageMimeType } from '../src/tui/clipboardImage.js';

test('PNG detection validates all eight signature bytes', () => {
  assert.equal(detectImageMimeType(Buffer.from([137,80,78,71,0,0,0,0])), null);
  assert.equal(detectImageMimeType(Buffer.from([137,80,78,71,13,10,26,10])), 'image/png');
});

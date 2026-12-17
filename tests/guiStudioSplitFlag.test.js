import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPersistedStudioLayout } from '../src/web/client/studioLayout.js';
test('malformed split flag does not open a split panel', () => {
  const original = globalThis.window;
  try {
    globalThis.window = { localStorage: { getItem: () => JSON.stringify({ splitActive: 'false' }) } };
    assert.equal(loadPersistedStudioLayout().splitActive, false);
  } finally { if (original === undefined) delete globalThis.window; else globalThis.window = original; }
});

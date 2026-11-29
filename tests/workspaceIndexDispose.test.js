import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { WorkspaceFileIndex } from '../src/tui/workspaceFileIndex.js';
test('disposing an in-flight workspace index clears the build indicator', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'causyne-index-dispose-'));
  try {
    const index = new WorkspaceFileIndex(dir);
    const pending = index.ensure();
    assert.equal(index.isBuilding, true);
    index.dispose();
    assert.equal(index.isBuilding, false);
    await pending;
    assert.equal(index.isBuilding, false);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

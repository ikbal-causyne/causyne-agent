import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { locateGameStudio, installGameStudio } from '../src/game/gameProvisioner.js';
test('a file named node_modules does not count as installed dependencies', () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'game-deps-'));
 try {
   fs.writeFileSync(path.join(dir, 'server.ts'), '');
   fs.writeFileSync(path.join(dir, 'package.json'), '{}');
   fs.writeFileSync(path.join(dir, 'node_modules'), '');
   assert.equal(locateGameStudio(dir)?.hasNodeModules, false);
 } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

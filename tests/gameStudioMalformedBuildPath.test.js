import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { locateGameStudio } from '../src/game/gameProvisioner.js';
test('malformed studio build paths do not crash status lookup', () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'game-malformed-'));
 try {
   fs.writeFileSync(path.join(dir, 'server.ts'), '');
   fs.writeFileSync(path.join(dir, 'package.json'), '{}');
   fs.writeFileSync(path.join(dir, 'studio'), 'not a directory');
   assert.equal(locateGameStudio(dir)?.hasStudioBuild, false);
 } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

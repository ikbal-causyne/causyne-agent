import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { locateGameStudio, installGameStudio } from '../src/game/gameProvisioner.js';
test('studio build requires an actual index file', () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'game-build-'));
 try {
   fs.writeFileSync(path.join(dir, 'server.ts'), '');
   fs.writeFileSync(path.join(dir, 'package.json'), '{}');
   fs.mkdirSync(path.join(dir, 'studio', 'build', 'index.html'), { recursive: true });
   assert.equal(locateGameStudio(dir)?.hasStudioBuild, false);
 } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

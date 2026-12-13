import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isSamePhysicalPath,
  isWithinPhysicalPath,
  normalizePathForCompare,
  physicalPath,
  realpathNative,
  stripWindowsExtendedPrefix
} from '../src/agent/workspaceBoundary.js';
import { fsRead } from '../src/tools/fsRead.js';
import { documentForgeTool } from '../src/tools/documentForge.js';
import { uiForge } from '../src/tools/uiForge.js';
import { ToolOutputStore } from '../src/tools/toolOutputStore.js';
import { isOutputRecoveryRead } from '../src/outputRecovery.js';
import { captureBeforeMutation, undoStep } from '../src/checkpoints.js';
import { causyneHome } from '../src/utils/paths.js';

function trySymlink(target: string, linkPath: string, type: 'file' | 'dir' = 'file'): boolean {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      return false;
    }
    throw err;
  }
}

test('workspaceBoundary helpers normalize Windows extended prefixes and case-insensitive equality', () => {
  assert.equal(stripWindowsExtendedPrefix('\\\\?\\C:\\Users\\Demo\\repo'), 'C:\\Users\\Demo\\repo');
  assert.equal(stripWindowsExtendedPrefix('\\\\?\\UNC\\server\\share\\file.txt'), '\\\\server\\share\\file.txt');
  assert.equal(
    normalizePathForCompare('\\\\?\\C:\\Users\\Demo\\Repo', 'win32'),
    'c:\\users\\demo\\repo'
  );
  assert.equal(
    isSamePhysicalPath('C:\\Users\\Demo\\Repo', '\\\\?\\c:\\users\\demo\\repo', 'win32'),
    true
  );
  assert.equal(
    isSamePhysicalPath('/Users/Demo/Repo', '/Users/demo/Repo', 'darwin'),
    false
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-boundary-'));
  try {
    const real = realpathNative(tmp);
    assert.equal(real.startsWith('\\\\?\\'), false);
    assert.equal(isSamePhysicalPath(real, physicalPath(tmp) || ''), true);
    assert.equal(isWithinPhysicalPath(path.join(real, 'nested', 'file.ts'), real), true);
    assert.equal(isWithinPhysicalPath(path.dirname(real), real), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('tsconfig.runtime.json contains no duplicate include entries', () => {
  const raw = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'tsconfig.runtime.json'), 'utf8')
  ) as { include?: string[] };
  const entries = raw.include ?? [];
  assert.ok(entries.length > 0);
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const entry of entries) {
    if (seen.has(entry)) duplicates.push(entry);
    seen.add(entry);
  }
  assert.deepEqual(duplicates, []);
});

test('fs_read allows symlinked workspace alias and blocks symlink escape outside workspace', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-fsread-'));
  try {
    const workspace = path.join(base, 'workspace');
    const outside = path.join(base, 'outside');
    const alias = path.join(base, 'ws-alias');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const insideFile = path.join(workspace, 'note.txt');
    const secretFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(insideFile, 'hello-inside\n', 'utf8');
    fs.writeFileSync(secretFile, 'secret-outside\n', 'utf8');

    const hasAlias = trySymlink(workspace, alias, 'dir');
    const escapeLink = path.join(workspace, 'escape.txt');
    const hasEscape = trySymlink(secretFile, escapeLink, 'file');

    if (hasAlias) {
      const ok = await fsRead.execute({ path: path.join(alias, 'note.txt') }, { workspaceRoot: workspace });
      assert.equal(ok.success, true);
      assert.match(ok.output || '', /hello-inside/);
    }

    if (hasEscape) {
      const denied = await fsRead.execute({ path: escapeLink }, { workspaceRoot: workspace });
      assert.equal(denied.success, false);
      assert.match(denied.error || '', /outside the selected workspace/i);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('document_forge and ui_forge reject dangling symlink overwrite targets inside workspace', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-forge-'));
  try {
    const workspace = path.join(base, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    const missingOutside = path.join(base, 'never-created-outside.html');
    const danglingDoc = path.join(workspace, 'dangling-doc.html');
    const danglingUi = path.join(workspace, 'dangling-ui.html');

    if (trySymlink(missingOutside, danglingDoc, 'file')) {
      const docRes = await documentForgeTool.execute(
        {
          action: 'compile_document',
          documentSpec: {
            title: 'Boundary Check',
            sections: [{ heading: 'Intro', paragraphs: ['Verified scope test.'] }]
          },
          outputPath: danglingDoc
        },
        { workspaceRoot: workspace }
      );
      assert.equal(docRes.success, false);
      assert.match(docRes.error || '', /symbolic link|outside/i);
      assert.equal(fs.existsSync(missingOutside), false);
    }

    if (trySymlink(missingOutside, danglingUi, 'file')) {
      const uiRes = await uiForge.execute(
        {
          framework: 'html',
          spec: {
            type: 'card',
            title: 'Boundary Card',
            items: [{ label: 'Status', value: 'Protected' }]
          },
          outputPath: danglingUi
        },
        { workspaceRoot: workspace }
      );
      assert.equal(uiRes.success, false);
      assert.match(uiRes.error || '', /symbolic link|outside/i);
      assert.equal(fs.existsSync(missingOutside), false);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('ToolOutputStore.readSlice and outputRecovery enforce canonical native boundaries', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-store-'));
  try {
    const storeDir = path.join(base, 'tool-output');
    const aliasDir = path.join(base, 'tool-output-alias');
    fs.mkdirSync(storeDir, { recursive: true });
    const store = new ToolOutputStore({ storageDir: storeDir, maxChars: 20, maxLines: 2 });
    const stored = store.processToolOutput('sess1', 'shell', 'line1\nline2\nline3\nline4\n');
    assert.equal(stored.isTruncated, true);
    assert.ok(stored.diskPath);

    assert.equal(store.readSlice(stored.diskPath, 2, 3), 'line2\nline3');
    assert.throws(() => store.readSlice(storeDir, 1, 1), /outside the output store/i);

    if (trySymlink(storeDir, aliasDir, 'dir')) {
      const aliasedFile = path.join(aliasDir, path.relative(storeDir, stored.diskPath));
      assert.equal(store.readSlice(aliasedFile, 1, 2), 'line1\nline2');
    }

    const spillDir = path.join(causyneHome(), 'outputs');
    fs.mkdirSync(spillDir, { recursive: true });
    const spillFile = path.join(spillDir, `recovery-${Date.now()}.txt`);
    fs.writeFileSync(spillFile, 'spill-data\n', 'utf8');
    const known = new Set<string>([spillFile]);
    assert.equal(isOutputRecoveryRead('fs_read', spillFile, known), true);
    assert.equal(isOutputRecoveryRead('fs_read', spillDir, new Set<string>([spillDir])), false);
    fs.rmSync(spillFile, { force: true });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('checkpoints.undoStep matches workspace edits across symlinked workspace roots', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-undo-'));
  try {
    const workspace = path.join(base, 'real-ws');
    const alias = path.join(base, 'alias-ws');
    fs.mkdirSync(workspace, { recursive: true });
    const target = path.join(workspace, 'sample.txt');
    fs.writeFileSync(target, 'original\n', 'utf8');

    captureBeforeMutation(
      'fs_write',
      { path: realpathNative(target) },
      { taskId: `task_${Date.now().toString(36)}` }
    );
    fs.writeFileSync(target, 'modified\n', 'utf8');

    const rootForUndo = trySymlink(workspace, alias, 'dir') ? alias : workspace;
    const preview = undoStep({ dryRun: true, workspaceRoot: rootForUndo });
    assert.equal(preview.ok, true);
    assert.equal(preview.results[0]?.action, 'would restore');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

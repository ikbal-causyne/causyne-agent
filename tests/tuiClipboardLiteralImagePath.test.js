import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LineEditor } from '../src/tui/lineEditor.js';
import { pasteIntoChatbox } from '../src/tui/chatboxClipboard.js';

test('file URI paste attaches an image with a literal backslash in its name', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tui-clip-'));
  try {
    const file = path.join(dir, 'a\\b.png');
    fs.writeFileSync(file, Buffer.from([137,80,78,71,13,10,26,10]));
    const prompt = { editor: new LineEditor(), notice: '', scheduleDraw() {} };
    assert.equal(pasteIntoChatbox(prompt, pathToFileURL(file).href).isImage, true);
    assert.equal(prompt.pendingAttachments[0].path, file);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

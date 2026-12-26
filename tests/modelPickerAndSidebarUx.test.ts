import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSkybridgeServer } from '../src/web/skybridgeServer.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('Web Studio Model Picker Overflow Drawer & Left Sidebar Animation', () => {
  test('modelPicker.ts guards clicks from closing popover, uses zero innerHTML, and animates overflow drawer in place', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/web/client/modelPicker.ts'), 'utf8');
    assert.equal(src.includes('innerHTML'), false, 'modelPicker.ts must never use innerHTML');
    assert.match(src, /dom\.modelPopover\.addEventListener\('click',\s*\(e\)\s*=>\s*\{\s*e\.stopPropagation\(\);/);
    assert.match(src, /function\s+togglePeerExpanded\(/);
    assert.match(src, /function\s+applyPeerDrawerState\(/);
    assert.match(src, /mp-overflow-drawer/);
    assert.match(src, /mp-overflow-inner/);
    assert.match(src, /mp-toggle-chevron/);
    assert.match(src, /aria-expanded/);
    assert.match(src, /dataset\.renderSig/);

    const mainSrc = fs.readFileSync(path.join(ROOT, 'src/web/client/main.ts'), 'utf8');
    assert.match(mainSrc, /composedPath\(\)\.includes\(el\)/);
    assert.match(mainSrc, /syncSidebarAriaState/);
  });

  test('overlays.css defines smooth grid-rows transition and rotating chevron for model picker overflow drawer', () => {
    const css = fs.readFileSync(path.join(ROOT, 'src/web/styles/overlays.css'), 'utf8');
    assert.match(css, /\.mp-overflow-drawer\s*\{[\s\S]*?display:\s*grid;[\s\S]*?grid-template-rows:\s*0fr;/);
    assert.match(css, /\.mp-overflow-drawer\.is-open\s*\{[\s\S]*?grid-template-rows:\s*1fr;/);
    assert.match(css, /\.mp-overflow-inner\s*\{[\s\S]*?overflow:\s*hidden;[\s\S]*?min-height:\s*0;/);
    assert.match(css, /\.mp-row\.toggle\.is-expanded\s+\.mp-toggle-chevron\s*\{[\s\S]*?transform:\s*rotate\(180deg\);/);
  });

  test('shell.css and overlays.css animate left sidebar flex-basis, prevent inner reflow, and fade mobile backdrop', () => {
    const shellCss = fs.readFileSync(path.join(ROOT, 'src/web/styles/shell.css'), 'utf8');
    assert.match(
      shellCss,
      /\.sidebar\s*\{[\s\S]*?transition:[\s\S]*?width\s+260ms\s+cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)[\s\S]*?flex-basis\s+260ms\s+cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/
    );
    assert.match(
      shellCss,
      /\.sidebar\s*>\s*\*\s*\{[\s\S]*?width:\s*var\(--sidebar-w\);[\s\S]*?min-width:\s*var\(--sidebar-w\);/
    );
    assert.match(
      shellCss,
      /\.app\.sidebar-collapsed\s+\.sidebar\s*\{[\s\S]*?width:\s*0;[\s\S]*?flex-basis:\s*0;[\s\S]*?visibility:\s*hidden;/
    );
    assert.match(
      shellCss,
      /#open-sidebar-btn\s*\{[\s\S]*?width:\s*0;[\s\S]*?opacity:\s*0;[\s\S]*?visibility:\s*hidden;/
    );
    assert.match(
      shellCss,
      /\.app\.sidebar-collapsed\s+#open-sidebar-btn\s*\{[\s\S]*?width:\s*32px;[\s\S]*?opacity:\s*1;[\s\S]*?visibility:\s*visible;/
    );

    const overlaysCss = fs.readFileSync(path.join(ROOT, 'src/web/styles/overlays.css'), 'utf8');
    assert.match(
      overlaysCss,
      /@media\s*\(max-width:\s*960px\)\s*\{[\s\S]*?\.sidebar-backdrop\s*\{[\s\S]*?opacity:\s*0;[\s\S]*?transition:\s*opacity\s+220ms\s+ease/
    );
    assert.match(
      overlaysCss,
      /@media\s*\(max-width:\s*960px\)\s*\{[\s\S]*?\.sidebar\s*>\s*\*\s*\{[\s\S]*?width:\s*272px;[\s\S]*?min-width:\s*272px;/
    );
  });

  test('Skybridge serves compiled modelPicker.js, main.js, shell.css, and overlays.css with drawer and sidebar animation rules', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-picker-sidebar-'));
    const server = await startSkybridgeServer({ workspaceRoot: tmp, port: 0 });
    try {
      const [pickerRes, mainRes, shellCssRes, overlaysCssRes] = await Promise.all([
        fetch(`${server.origin}/assets/client/modelPicker.js`),
        fetch(`${server.origin}/assets/client/main.js`),
        fetch(`${server.origin}/assets/styles/shell.css`),
        fetch(`${server.origin}/assets/styles/overlays.css`)
      ]);
      assert.equal(pickerRes.status, 200);
      assert.equal(mainRes.status, 200);
      assert.equal(shellCssRes.status, 200);
      assert.equal(overlaysCssRes.status, 200);

      const pickerJs = await pickerRes.text();
      assert.equal(pickerJs.includes('innerHTML'), false);
      assert.match(pickerJs, /mp-overflow-drawer/);
      assert.match(pickerJs, /togglePeerExpanded/);

      const mainJs = await mainRes.text();
      assert.match(mainJs, /composedPath/);

      const shellCss = await shellCssRes.text();
      assert.match(shellCss, /flex-basis\s+260ms\s+cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/);

      const overlaysCss = await overlaysCssRes.text();
      assert.match(overlaysCss, /\.mp-overflow-drawer/);
    } finally {
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

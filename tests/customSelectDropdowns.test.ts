import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifySelectVariant,
  computePopoverPosition,
  computeSelectMenuPosition
} from '../src/web/client/customSelect.js';
import { startSkybridgeServer } from '../src/web/skybridgeServer.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('Web Studio Custom Select Dropdowns & Popover Positioning', () => {
  test('computeSelectMenuPosition aligns flush below trigger when viewport has space', () => {
    const pos = computeSelectMenuPosition({
      anchor: { left: 620, right: 804, top: 180, bottom: 212, width: 184, height: 32 },
      menuWidth: 184,
      menuHeight: 112,
      viewportWidth: 1280,
      viewportHeight: 800
    });
    assert.equal(pos.placement, 'bottom');
    assert.equal(pos.left, 620);
    assert.equal(pos.top, 217);
    assert.equal(pos.minWidth, 184);
    assert.ok(pos.maxHeight >= 112 && pos.maxHeight <= 280);
  });

  test('computeSelectMenuPosition snaps flush-right when alignRight is set or menu overflows right edge', () => {
    const overflowPos = computeSelectMenuPosition({
      anchor: { left: 1150, right: 1260, top: 120, bottom: 148, width: 110, height: 28 },
      menuWidth: 196,
      menuHeight: 110,
      viewportWidth: 1280,
      viewportHeight: 800
    });
    assert.equal(overflowPos.left, 1064);
    assert.equal(overflowPos.left + 196, 1260);
    assert.equal(overflowPos.placement, 'bottom');

    const rightAlignedPos = computeSelectMenuPosition({
      anchor: { left: 1020, right: 1152, top: 200, bottom: 228, width: 132, height: 28 },
      menuWidth: 184,
      menuHeight: 100,
      viewportWidth: 1440,
      viewportHeight: 900,
      alignRight: true
    });
    assert.equal(rightAlignedPos.left, 1152 - 184);
    assert.equal(rightAlignedPos.left + 184, 1152);
  });

  test('computeSelectMenuPosition flips above trigger near bottom edge without overlapping trigger', () => {
    const pos = computeSelectMenuPosition({
      anchor: { left: 500, right: 684, top: 720, bottom: 752, width: 184, height: 32 },
      menuWidth: 184,
      menuHeight: 160,
      viewportWidth: 1280,
      viewportHeight: 800
    });
    assert.equal(pos.placement, 'top');
    assert.equal(pos.top, 720 - 160 - 5);
    assert.ok(pos.top + 160 <= 720, 'Flipped menu must never overlap trigger');
  });

  test('computeSelectMenuPosition clamps long menus and narrow mobile viewports safely', () => {
    const pos = computeSelectMenuPosition({
      anchor: { left: 16, right: 344, top: 240, bottom: 272, width: 328, height: 32 },
      menuWidth: 420,
      menuHeight: 460,
      viewportWidth: 360,
      viewportHeight: 640
    });
    assert.ok(pos.left >= 10);
    assert.ok(pos.minWidth <= 340);
    assert.ok(pos.maxHeight <= 280);
    assert.ok(pos.top + pos.maxHeight <= 640 - 10);
  });

  test('computePopoverPosition flips cleanly above anchor when bottom space is tight', () => {
    const pos = computePopoverPosition({
      anchor: { left: 820, right: 856, top: 680, bottom: 712, width: 36, height: 32 },
      popWidth: 260,
      popHeight: 240,
      viewportWidth: 1280,
      viewportHeight: 760,
      preferUp: false
    });
    assert.equal(pos.placement, 'top');
    assert.ok(pos.top + 240 <= 680, 'Flipped popover must sit cleanly above anchor');
  });

  test('classifySelectVariant assigns tailored variants for every Web Studio select', () => {
    assert.equal(classifySelectVariant('settings-perm-select', 'pop-select', false, true), 'settings');
    assert.equal(classifySelectVariant('settings-os-sandbox-select', 'pop-select', false, true), 'settings');
    assert.equal(classifySelectVariant('settings-effort-select', 'pop-select', false, true), 'settings');
    assert.equal(classifySelectVariant('license-plan-select', '', true, false), 'vault-wide');
    assert.equal(classifySelectVariant('vault-provider-select', '', true, false), 'vault-provider');
    assert.equal(classifySelectVariant('browser-engine-select', 'pop-select', false, false), 'compact');
    assert.equal(classifySelectVariant('studio-secondary-select', 'pop-select', false, false), 'compact');
    assert.equal(classifySelectVariant('artifact-version-select', 'pop-select', false, false), 'compact');
    assert.equal(classifySelectVariant('term-shell-select', 'pop-select', false, false), 'compact');
    assert.equal(classifySelectVariant('start-shell-select', 'start-shell-select', false, false), 'micro');
  });

  test('all Web Studio selects are covered, served cleanly with zero innerHTML, and stacked above modals', async () => {
    const modalsSrc = fs.readFileSync(path.join(ROOT, 'src/web/ui/modalsTemplate.ts'), 'utf8');
    const studioSrc = fs.readFileSync(path.join(ROOT, 'src/web/ui/studioTemplate.ts'), 'utf8');
    const selectIds = [...`${modalsSrc}\n${studioSrc}`.matchAll(/<select\s+id="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(selectIds.sort(), [
      'artifact-version-select',
      'browser-engine-select',
      'license-plan-select',
      'settings-effort-select',
      'settings-os-sandbox-select',
      'settings-perm-select',
      'start-shell-select',
      'studio-secondary-select',
      'term-shell-select',
      'vault-provider-select'
    ]);

    const customSelectTs = fs.readFileSync(path.join(ROOT, 'src/web/client/customSelect.ts'), 'utf8');
    assert.equal(customSelectTs.includes('innerHTML'), false, 'customSelect.ts must not use innerHTML');

    const overlaysCss = fs.readFileSync(path.join(ROOT, 'src/web/styles/overlays.css'), 'utf8');
    assert.match(overlaysCss, /\.c-select-menu\s*\{[\s\S]*?z-index:\s*160;/);
    assert.match(overlaysCss, /#perm-confirm-modal\s*\{\s*z-index:\s*180;\s*\}/);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-custom-select-'));
    const server = await startSkybridgeServer({ workspaceRoot: tmp, port: 0 });
    try {
      const modRes = await fetch(`${server.origin}/assets/client/customSelect.js`);
      assert.equal(modRes.status, 200);
      const js = await modRes.text();
      assert.equal(js.includes('innerHTML'), false);
      assert.match(js, /enhanceAllCustomSelects/);
    } finally {
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

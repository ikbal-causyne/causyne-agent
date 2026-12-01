import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startSkybridgeServer } from '../src/web/skybridgeServer.js';
import {
  canCoexistInSplit,
  filePathFromTabId,
  isFileTabId,
  isValidStudioTab,
  makeFileTabId,
  normalizeOpenTabs,
  pickDistinctSecondaryTab
} from '../src/web/client/studioLayout.js';
import { classifyFileKind, isKnownUnpreviewableBinary, languageLabelForPath } from '../src/web/client/fileIcons.js';
import { buildSharedBrowserAwarenessPrompt } from '../src/agentLoop.js';
import { selfRepairToolCall } from '../src/tools/toolSelfRepair.js';
import { CAUSYNE_BROWSER_MCP_TOOLS } from '../src/web/skybridgeBrowserMcp.js';

describe('Causyne Studio Right Panel — Multi-Tab Dock, Workspace Files, Preview & Browser', () => {
  test('Skybridge exposes workspace tree, recursive search, binary detection, raw streaming, stat, and Causyne Start Deck without innerHTML', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-studio-panel-'));
    fs.mkdirSync(path.join(tmp, 'src', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.hidden-note.txt'), 'secret dotfile\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'README.md'), '---\ntitle: Demo\n---\n# Hello\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'file2.ts'), 'export const two = 2;\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'file10.ts'), 'export const ten = 10;\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'src', 'nested', 'app.ts'), 'line1\nline2\nline3\nline4\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'dist', 'bundle.js'), 'console.log(1);\n', 'utf8');
    // Minimal valid 1x1 PNG header bytes with NUL bytes
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
    ]);
    fs.writeFileSync(path.join(tmp, 'logo.png'), pngBytes);
    fs.writeFileSync(path.join(tmp, 'data.csv'), 'name,score\nCausyne,100\n', 'utf8');

    const handle = await startSkybridgeServer({ workspaceRoot: tmp, port: 0 });
    const headers = { Authorization: `Bearer ${handle.token}` };

    try {
      // 1. HTML serves clean Start Deck without redundant brand/compass chrome and updated CSP
      const rootRes = await fetch(`${handle.origin}/`);
      assert.equal(rootRes.status, 200);
      const csp = String(rootRes.headers.get('content-security-policy') || '');
      assert.match(csp, /img-src 'self' data: blob:/);
      assert.match(csp, /frame-src http: https: blob:/);
      const html = await rootRes.text();
      assert.match(html, /start-deck-bento/);
      assert.doesNotMatch(html, /start-deck-header/);
      assert.doesNotMatch(html, /CAUSYNE STUDIO/);
      assert.doesNotMatch(html, /16\.24 7\.76 14\.12 14\.12/);
      assert.equal(html.includes('innerHTML'), false);

      // 2. All new client modules are served and contain zero innerHTML
      for (const mod of ['fileIcons.js', 'codeHighlight.js', 'fileTreePanel.js', 'documentPreview.js', 'browserPanel.js', 'studioShell.js']) {
        const res = await fetch(`${handle.origin}/assets/client/${mod}`);
        assert.equal(res.status, 200, `Expected 200 for ${mod}`);
        const js = await res.text();
        assert.equal(js.includes('innerHTML'), false, `${mod} must not use innerHTML`);
      }

      // 3. /api/files natural numeric sorting + hidden dotfile omission & toggle
      const listDefault = await fetch(`${handle.origin}/api/files`, { headers }).then((r) => r.json()) as any;
      assert.equal(listDefault.ok, true);
      assert.ok(listDefault.hiddenCount >= 1);
      const defaultNames = (listDefault.entries || []).map((e: any) => e.name);
      assert.ok(!defaultNames.includes('.hidden-note.txt'));
      assert.ok(defaultNames.indexOf('file2.ts') < defaultNames.indexOf('file10.ts'), 'natural numeric sort places file2 before file10');
      assert.ok(defaultNames.indexOf('src') < defaultNames.indexOf('file2.ts'), 'directories sort before files');

      const listWithHidden = await fetch(`${handle.origin}/api/files?showHidden=1`, { headers }).then((r) => r.json()) as any;
      assert.ok((listWithHidden.entries || []).some((e: any) => e.name === '.hidden-note.txt'));

      // 4. /api/files/search finds deeply nested files while honoring default exclusions (dist/)
      const searchNested = await fetch(`${handle.origin}/api/files/search?q=app.ts`, { headers }).then((r) => r.json()) as any;
      assert.equal(searchNested.ok, true);
      assert.deepEqual((searchNested.matches || []).map((m: any) => m.path), ['src/nested/app.ts']);

      const searchExcluded = await fetch(`${handle.origin}/api/files/search?q=bundle.js`, { headers }).then((r) => r.json()) as any;
      assert.equal(searchExcluded.ok, true);
      assert.deepEqual(searchExcluded.matches, []);

      // 5. /api/file returns line-paged UTF-8 text with version, and rejects binary files cleanly with 415 not-text
      const paged = await fetch(`${handle.origin}/api/file?path=src%2Fnested%2Fapp.ts&offset=2&limit=2`, { headers }).then((r) => r.json()) as any;
      assert.equal(paged.ok, true);
      assert.equal(paged.content, 'line2\nline3');
      assert.equal(paged.offset, 2);
      assert.equal(paged.eof, false);
      assert.equal(typeof paged.version, 'string');

      const binaryTextAttempt = await fetch(`${handle.origin}/api/file?path=logo.png`, { headers });
      assert.equal(binaryTextAttempt.status, 415);
      const binaryBody = await binaryTextAttempt.json() as any;
      assert.equal(binaryBody.code, 'not-text');

      // 6. /api/file/raw streams binary images with strict sandbox CSP and exact MIME type
      const rawPng = await fetch(`${handle.origin}/api/file/raw?path=logo.png`, { headers });
      assert.equal(rawPng.status, 200);
      assert.equal(rawPng.headers.get('content-type'), 'image/png');
      assert.match(String(rawPng.headers.get('content-security-policy') || ''), /sandbox/);
      const rawBuf = Buffer.from(await rawPng.arrayBuffer());
      assert.deepEqual(rawBuf, pngBytes);

      // 7. /api/file/stat tracks file version and reports missing files cleanly
      const statOk = await fetch(`${handle.origin}/api/file/stat?path=data.csv`, { headers }).then((r) => r.json()) as any;
      assert.equal(statOk.ok, true);
      assert.equal(statOk.exists, true);
      assert.equal(statOk.mimeType, 'text/csv; charset=utf-8');

      const statMissing = await fetch(`${handle.origin}/api/file/stat?path=nope.txt`, { headers }).then((r) => r.json()) as any;
      assert.equal(statMissing.ok, true);
      assert.equal(statMissing.exists, false);

      // 8. Browser close endpoint succeeds immediately without hanging
      const closeRes = await fetch(`${handle.origin}/api/browser/action`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'close' })
      });
      assert.equal(closeRes.status, 200);
      const closeBody = await closeRes.json() as any;
      assert.equal(closeBody.ok, true);
      assert.equal(closeBody.active, false);
    } finally {
      await handle.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Studio multi-file dock layout & file classifier enforce distinct split hosts and tab deduplication', () => {
    const tabA = makeFileTabId('./src/index.ts');
    const tabB = makeFileTabId('README.md');
    assert.equal(tabA, 'file:src/index.ts');
    assert.equal(isFileTabId(tabA), true);
    assert.equal(filePathFromTabId(tabA), 'src/index.ts');
    assert.equal(isValidStudioTab(tabA), true);
    assert.equal(isValidStudioTab('file:bad\0name'), false);

    // Two file tabs share the canvas host so split enforces distinct host kinds
    assert.equal(canCoexistInSplit(tabA, tabB), false);
    assert.equal(canCoexistInSplit(tabA, 'files'), true);
    assert.equal(canCoexistInSplit(tabA, 'browser'), true);
    assert.equal(canCoexistInSplit(tabA, 'terminal'), true);

    const secondary = pickDistinctSecondaryTab(tabA, tabB, [tabA, tabB, 'browser']);
    assert.equal(secondary, 'browser');

    const normalized = normalizeOpenTabs([tabA, tabB, tabA, 'files'], tabA, true, 'files');
    assert.deepEqual(normalized, [tabA, tabB, 'files']);

    // File type classifier & unpreviewable binary checks
    assert.equal(classifyFileKind('src/app.ts'), 'code');
    assert.equal(classifyFileKind('docs/guide.md'), 'markdown');
    assert.equal(classifyFileKind('banner.png'), 'image');
    assert.equal(classifyFileKind('icon.svg'), 'svg');
    assert.equal(classifyFileKind('report.pdf'), 'pdf');
    assert.equal(classifyFileKind('metrics.csv'), 'table');
    assert.equal(isKnownUnpreviewableBinary('archive.zip'), true);
    assert.equal(isKnownUnpreviewableBinary('icon.svg'), false);
    assert.equal(languageLabelForPath('src/app.tsx'), 'TSX');
  });

  test('Shared human+agent browser wires fleet-wide tool routing, live awareness prompt, and MCP batch/tools cleanly', async () => {
    // 1. Non-ACP direct providers receive accurate browser_act instructions (never nonexistent MCP-only tool names)
    const liveCtx = {
      active: true,
      visible: false,
      engine: 'chromium' as const,
      activeTabId: 'tab-1',
      url: 'http://localhost:3000/dashboard',
      title: 'Dashboard',
      viewport: { width: 1280, height: 800 },
      tabs: [{ tabId: 'tab-1', url: 'http://localhost:3000/dashboard', title: 'Dashboard', active: true }],
      lastHumanAction: 'User clicked (420, 180) on http://localhost:3000/dashboard',
      recentErrors: ['[console.error] TypeError: null ref'],
      networkErrorCount: 2,
      pageTextExcerpt: 'Revenue Overview Q4',
      refsCount: 14
    };
    const directPrompt = buildSharedBrowserAwarenessPrompt(liveCtx, false);
    assert.match(directPrompt, /browser_act/);
    assert.match(directPrompt, /Recent human activity: User clicked \(420, 180\)/);
    assert.match(directPrompt, /Revenue Overview Q4/);
    assert.match(directPrompt, /TypeError: null ref/);
    assert.match(directPrompt, /Failed\/4xx\/5xx network requests on active tab: 2/);
    assert.doesNotMatch(directPrompt, /call `browser_screenshot`/);

    const mcpPrompt = buildSharedBrowserAwarenessPrompt(liveCtx, true);
    assert.match(mcpPrompt, /causyne-browser/);
    assert.match(mcpPrompt, /browser_inspect/);
    assert.match(mcpPrompt, /browser_console/);
    assert.match(mcpPrompt, /browser_network/);
    assert.match(mcpPrompt, /browser_evaluate/);

    // 2. Self-repair seamlessly routes browser_* MCP tool names into browser_act for non-ACP providers
    const readRepaired = selfRepairToolCall({ name: 'browser_read_page', arguments: { tabId: 't1', maxChars: 4000 } });
    assert.equal(readRepaired.name, 'browser_act');
    assert.deepEqual(readRepaired.args.actions, [{ type: 'read_page', tabId: 't1', maxChars: 4000 }]);

    const interactRepaired = selfRepairToolCall({
      name: 'browser_interact',
      arguments: { action: 'click', ref: '@e3', tabId: 't1' }
    });
    assert.equal(interactRepaired.name, 'browser_act');
    assert.deepEqual(interactRepaired.args.actions, [{ type: 'click', tabId: 't1', ref: 'e3' }]);

    const shotRepaired = selfRepairToolCall({ name: 'browser_screenshot', arguments: { fullPage: true } });
    assert.equal(shotRepaired.name, 'browser_act');
    assert.equal((shotRepaired.args.actions as any[])[0]?.type, 'screenshot');
    assert.equal((shotRepaired.args.actions as any[])[0]?.inline, true);

    const inspectRepaired = selfRepairToolCall({
      name: 'browser_inspect',
      arguments: { selector: 'button.primary', styles: ['color'] }
    });
    assert.equal(inspectRepaired.name, 'browser_act');
    assert.deepEqual(inspectRepaired.args.actions, [{ type: 'inspect', selector: 'button.primary', styles: ['color'] }]);

    // 3. MCP tool registry exposes full shared browser tool surface including inspect/console/network/evaluate
    const mcpNames = new Set(CAUSYNE_BROWSER_MCP_TOOLS.map((t) => t.name));
    for (const required of ['browser_tabs', 'browser_read_page', 'browser_screenshot', 'browser_navigate', 'browser_interact', 'browser_extract', 'browser_inspect', 'browser_console', 'browser_network', 'browser_evaluate']) {
      assert.ok(mcpNames.has(required), `Missing MCP tool ${required}`);
    }

    // 4. Skybridge /api/mcp/browser supports JSON-RPC batch arrays and /api/browser/action surfaces actionable errors
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-browser-mcp-batch-'));
    const handle = await startSkybridgeServer({ workspaceRoot: tmp, port: 0 });
    const headers = { Authorization: `Bearer ${handle.token}`, 'Content-Type': 'application/json' };
    try {
      const batchRes = await fetch(`${handle.origin}/api/mcp/browser`, {
        method: 'POST',
        headers,
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_tabs', arguments: {} } }
        ])
      });
      assert.equal(batchRes.status, 200);
      const batchJson = await batchRes.json() as any[];
      assert.equal(Array.isArray(batchJson), true);
      assert.equal(batchJson.length, 2);
      assert.equal(batchJson[0].id, 1);
      assert.ok(batchJson[0].result.tools.length >= 10);

      const emptyGoto = await fetch(`${handle.origin}/api/browser/action`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'goto', url: '' })
      });
      assert.equal(emptyGoto.status, 400);
      const emptyErr = await emptyGoto.json() as any;
      assert.match(emptyErr.error, /Enter a URL/i);
    } finally {
      await handle.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

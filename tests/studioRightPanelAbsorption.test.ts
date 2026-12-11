import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startSkybridgeServer } from '../src/web/skybridgeServer.js';
import { toWorkspaceRelativePath } from '../src/agent/workspaceBoundary.js';
import { codeProgressFromAction, NativeCodeObserver } from '../src/tui/codeProgress.js';
import { packLocalHtmlPreview, resolveWorkspaceRelativePath } from '../src/web/server/workspaceFiles.js';
import { extractSessionDisplayMessages, normalizeWorkspaceRelCandidate } from '../src/web/server/sessionTranscript.js';
import { UiSurfaceStore } from '../src/web/client/uiSurface/store.js';
import { startsWithSvgDocument } from '../src/web/client/validators.js';
import { buildArtifactDeckSurface, buildServerLaunchSurface } from '../src/web/client/uiSurface/catalog.js';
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
import {
  classifyBrowserNavigationInput,
  isDeadContextError,
  isExecutionContextDestroyedError,
  isRecoverableNavigationAbortError,
  resolveBrowserNavigationInput,
  sanitizeChromiumProfileForLaunch
} from '../src/browser/causyneBrowser.js';
import {
  buildDirectChromiumArgs,
  detectVerificationGate,
  normalizeHeadlessUserAgent,
  renderCausyneSearchResultsHtml
} from '../src/browser/cdpBrowserEngine.js';
import { BUILTIN_PEER_PRESETS } from '../src/acp/agentCatalog.js';
import { analyzeTask } from '../src/taskShape.js';

describe('Causyne Studio Right Panel: Multi-Tab Dock, Workspace Files, Preview & Browser', () => {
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
      assert.doesNotMatch(html, /browser-start-native-btn/);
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

  test('Chromium profile sanitizer, URL/search resolver, and ERR_ABORTED recovery prevent Chrome Finch deadlocks', async () => {
    // 1. Profile sanitizer removes root Finch variation seeds while preserving Default/ cookies & storage
    const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-prof-sanitize-'));
    try {
      fs.mkdirSync(path.join(prof, 'Default'), { recursive: true });
      fs.writeFileSync(path.join(prof, 'VariationsSeedV2'), 'stale-seed', 'utf8');
      fs.writeFileSync(path.join(prof, 'VariationsSafeSeedV2'), 'stale-safe', 'utf8');
      fs.writeFileSync(path.join(prof, 'Variations'), 'stale-var', 'utf8');
      fs.writeFileSync(path.join(prof, 'Local State'), '{"variations_crash_streak":4}', 'utf8');
      fs.writeFileSync(path.join(prof, 'Default', 'Cookies'), 'user-session-cookie', 'utf8');
      fs.writeFileSync(path.join(prof, 'Default', 'Preferences'), '{"ok":true}', 'utf8');

      await sanitizeChromiumProfileForLaunch(prof);

      assert.equal(fs.existsSync(path.join(prof, 'VariationsSeedV2')), false);
      assert.equal(fs.existsSync(path.join(prof, 'VariationsSafeSeedV2')), false);
      assert.equal(fs.existsSync(path.join(prof, 'Variations')), false);
      assert.equal(fs.existsSync(path.join(prof, 'Local State')), false);
      assert.equal(fs.readFileSync(path.join(prof, 'Default', 'Cookies'), 'utf8'), 'user-session-cookie');
      assert.equal(fs.readFileSync(path.join(prof, 'Default', 'Preferences'), 'utf8'), '{"ok":true}');
    } finally {
      fs.rmSync(prof, { recursive: true, force: true });
    }

    // 2. Canonical URL & bare-query resolution works identically across human address bar, MCP, and agent actions
    assert.equal(resolveBrowserNavigationInput('youtube'), 'https://duckduckgo.com/?q=youtube');
    assert.equal(resolveBrowserNavigationInput('causyne agent github'), 'https://duckduckgo.com/?q=causyne%20agent%20github');
    assert.equal(resolveBrowserNavigationInput('google.com'), 'https://google.com');
    assert.equal(resolveBrowserNavigationInput('localhost:3000/app'), 'http://localhost:3000/app');
    assert.equal(resolveBrowserNavigationInput('https://www.youtube.com/watch?v=123'), 'https://www.youtube.com/watch?v=123');
    assert.equal(resolveBrowserNavigationInput('@youtube_search lofi'), 'https://www.youtube.com/results?search_query=lofi');

    // 3. Detached-frame & ERR_ABORTED errors are classified for automatic session self-healing
    assert.equal(isRecoverableNavigationAbortError(new Error('page.goto: net::ERR_ABORTED; maybe frame was detached?')), true);
    assert.equal(isExecutionContextDestroyedError(new Error('page.goto: net::ERR_ABORTED; maybe frame was detached?')), true);
    assert.equal(isDeadContextError(new Error('Target closed')), true);
  });

  test('Direct Chromium CDP engine args, UA normalization, verification gate detection, and search results safety', async () => {
    // 1. Clean direct Chromium flags omit AutomationControlled and respect headless toggle
    const headlessArgs = buildDirectChromiumArgs({
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      userDataDir: '/tmp/causyne-test-prof',
      headless: true,
      viewportWidth: 1280,
      viewportHeight: 800
    });
    assert.ok(headlessArgs.includes('--remote-debugging-port=0'));
    assert.ok(headlessArgs.includes('--headless=new'));
    assert.ok(headlessArgs.includes('--allow-pre-commit-input'));
    assert.equal(headlessArgs.some((a) => /AutomationControlled/i.test(a)), false);

    const headedArgs = buildDirectChromiumArgs({
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      userDataDir: '/tmp/causyne-test-prof',
      headless: false
    });
    assert.equal(headedArgs.includes('--headless=new'), false);

    // 2. HeadlessChrome UA normalization over CDP
    const sentCommands: Array<{ method: string; params?: Record<string, unknown> }> = [];
    await normalizeHeadlessUserAgent({
      async send(method, params) {
        sentCommands.push({ method, ...(params ? { params } : {}) });
        if (method === 'Browser.getVersion') {
          return { userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 HeadlessChrome/158.0.1.2 Safari/537.36' };
        }
        return {};
      }
    });
    assert.equal(sentCommands.length, 2);
    assert.equal(sentCommands[1]?.method, 'Emulation.setUserAgentOverride');
    assert.equal(String(sentCommands[1]?.params?.userAgent).includes('HeadlessChrome'), false);
    assert.equal(String(sentCommands[1]?.params?.userAgent).includes('Chrome/158.0.1.2'), true);

    // 3. Verification-gate detection accurately identifies CAPTCHA/anti-bot pages and ignores normal pages
    assert.equal(
      detectVerificationGate({
        url: 'https://www.google.com/sorry/index?continue=https://www.google.com/search?q=test',
        title: 'Sorry',
        visibleText: 'Our systems have detected unusual traffic from your computer network.'
      }).detected,
      true
    );
    assert.equal(
      detectVerificationGate({
        url: 'https://duckduckgo.com/?q=seafood',
        title: 'DuckDuckGo',
        visibleText: 'Unfortunately, bots use DuckDuckGo too. Select all squares containing a duck:'
      }).detected,
      true
    );
    assert.equal(
      detectVerificationGate({
        url: 'https://www.ecosia.org/search?q=test&__cf_chl_rt_tk=abc',
        title: 'Ecosia Firewall',
        visibleText: 'Confirm you\u2019re not a robot'
      }).detected,
      true
    );
    assert.equal(
      detectVerificationGate({
        url: 'https://www.youtube.com/',
        title: 'YouTube',
        visibleText: 'Home Shorts Subscriptions Trending videos'
      }).detected,
      false
    );

    // 4. Bare search queries vs URLs classification
    const searchInput = classifyBrowserNavigationInput('boil seafood recipe');
    assert.equal(searchInput.kind, 'search');
    assert.equal(searchInput.query, 'boil seafood recipe');
    const urlInput = classifyBrowserNavigationInput('google.com');
    assert.equal(urlInput.kind, 'url');
    assert.equal(urlInput.url, 'https://google.com');

    // 5. Native Causyne search results HTML escapes XSS, filters private/unsafe URLs, and contains zero em-dashes
    const html = renderCausyneSearchResultsHtml('<script>alert(1)</script> boil', [
      { title: '<b>Safe Recipe</b>', url: 'https://example.org/seafood', snippet: 'Garlic & butter', engine: 'duckduckgo-html' },
      { title: 'Private Leak', url: 'http://127.0.0.1:8080/secret', snippet: 'bad', engine: 'duckduckgo-html' },
      { title: 'JS XSS', url: 'javascript:alert(1)', snippet: 'bad', engine: 'duckduckgo-html' }
    ]);
    assert.equal(html.includes('<script>alert(1)</script>'), false);
    assert.equal(html.includes('127.0.0.1'), false);
    assert.equal(html.includes('javascript:alert'), false);
    const hrefs = Array.from(html.matchAll(/\bhref="([^"]+)"/g), ([, href]) => href);
    assert.ok(hrefs.some((href) => href === 'https://example.org/seafood'));
    assert.equal(html.includes('—'), false);
  });

  test('artifact previews recognize SVG roots after XML and comments', () => {
    assert.equal(startsWithSvgDocument('<?xml version="1.0"?>\n<!-- First --><!-- Second -->\n<svg/>'), true);
    assert.equal(startsWithSvgDocument('<!-- Preview --><html><svg/></html>'), false);
    assert.equal(startsWithSvgDocument('<!-- Incomplete comment <svg/>'), false);
  });

  test('Fleet-wide ACP presets avoid 180s mid-task timeout traps and browse tasks never trigger fake Scaffold plans', () => {
    // 1. All built-in ACP peer presets give active multi-step turns >= 900s nominal window
    for (const [id, preset] of Object.entries(BUILTIN_PEER_PRESETS)) {
      assert.ok(
        typeof preset.timeoutSeconds === 'number' && preset.timeoutSeconds >= 900,
        `ACP preset "${id}" must have timeoutSeconds >= 900, got ${preset.timeoutSeconds}`
      );
    }

    // 2. Interactive browser & web-game prompts classify as "browse" instead of coding "build_app" (Scaffold/Implement)
    const marioShape = analyzeTask('play this game for me untik win https://supermarioplay.com/');
    assert.equal(marioShape.archetype, 'browse');
    assert.equal(marioShape.phases.some((p) => /scaffold/i.test(p.name)), false);

    const searchShape = analyzeTask('di browser tolong searching boil seafood recipe');
    assert.equal(searchShape.archetype, 'browse');

    // 3. Genuine build-from-scratch requests still classify as "build_app"
    const codingShape = analyzeTask('build me a retro platformer game from scratch');
    assert.equal(codingShape.archetype, 'build_app');
  });

  test('Isolated HTTP preview server, cross-OS workspace path normalization, code_progress patch hydration, and Causyne declarative UI surfaces', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-preview-iso-'));
    try {
      fs.mkdirSync(path.join(tmp, 'games', 'notes'), { recursive: true });
      const htmlPath = path.join(tmp, 'games', 'tetris.html');
      const fullHtml = [
        '<!doctype html><html><head><title>Tetris Test</title></head><body>',
        '<canvas id="c" width="200" height="200"></canvas>',
        '<script>',
        '// don\'t break HTML scanner with apostrophe or string "<base href=\'/bad\'>"',
        'const fakeBase = "<base href=\\"/\\">";',
        'localStorage.setItem("tetris_test", "ok");',
        '</script></body></html>'
      ].join('\n');
      fs.writeFileSync(htmlPath, fullHtml, 'utf8');
      fs.writeFileSync(path.join(tmp, 'games', 'notes', 'readme.txt'), 'notes ok', 'utf8');
      fs.writeFileSync(path.join(tmp, '.env'), 'SECRET_KEY=topsecret', 'utf8');
      fs.writeFileSync(path.join(tmp, '.causyneignore'), 'ignored.html\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'ignored.html'), '<h1>Secret</h1>', 'utf8');

      // 1. Cross-OS workspace path normalization handles absolute paths, file:// URIs, and Windows \n path segments safely
      assert.equal(toWorkspaceRelativePath(htmlPath, tmp), 'games/tetris.html');
      assert.equal(toWorkspaceRelativePath(`file://${htmlPath}#L10-L20`, tmp), 'games/tetris.html');
      assert.equal(toWorkspaceRelativePath('games\\notes\\readme.txt', tmp), 'games/notes/readme.txt');
      assert.equal(normalizeWorkspaceRelCandidate(tmp, 'games\\notes\\readme.txt'), 'games/notes/readme.txt');
      assert.equal(toWorkspaceRelativePath('/etc/passwd', tmp), null);
      assert.equal(toWorkspaceRelativePath('../outside.html', tmp), null);
      assert.ok(resolveWorkspaceRelativePath(tmp, htmlPath));
      assert.equal(resolveWorkspaceRelativePath(tmp, '/etc/passwd'), null);

      // 2. codeProgressFromAction sets codeScope='patch' for edits (never mistaking 3-line snippet for full file) and normalizes paths
      const editEv = codeProgressFromAction(
        'fs_edit',
        { path: htmlPath, newString: 'score += dist * 2;\nupdateHUD();\nlock();' },
        'tc-edit-1',
        'working',
        'provider',
        tmp
      );
      assert.ok(editEv);
      assert.equal(editEv!.path, 'games/tetris.html');
      assert.equal(editEv!.codeScope, 'patch');
      assert.equal(editEv!.fileLineCount, undefined);

      // NativeCodeObserver MUST still hydrate full post-edit file + line count on done even when codeScope==='patch'
      const emitted: Array<Record<string, unknown>> = [];
      const observer = new NativeCodeObserver(tmp, (ev) => emitted.push(ev));
      observer.handle(editEv!);
      observer.handle({ ...editEv!, phase: 'done' });
      observer.dispose();
      assert.ok(emitted.length >= 1, 'Expected NativeCodeObserver to hydrate full file on patch done');
      const lastHydrated = emitted[emitted.length - 1]!;
      assert.equal(lastHydrated.path, 'games/tetris.html');
      assert.equal(lastHydrated.codeScope, 'full');
      assert.equal(lastHydrated.fileLineCount, 7);
      assert.equal(String(lastHydrated.code).includes('<!doctype html>'), true);

      // 3. packLocalHtmlPreview skips inline <script> strings/comments and enforces .causyneignore on entry HTML
      const packed = packLocalHtmlPreview(tmp, htmlPath);
      assert.equal(packed.html.includes('localStorage.setItem'), true);
      assert.throws(() => packLocalHtmlPreview(tmp, 'ignored.html'), /excluded by workspace ignore rules/);

      // 4. Isolated HTTP workspace preview server runs on a distinct port from Skybridge Studio with strict guards
      const sky = await startSkybridgeServer({ workspaceRoot: tmp, port: 0 });
      try {
        assert.ok(sky.previewBaseUrl.startsWith('http://127.0.0.1:'));
        const studioUrl = new URL(sky.origin);
        const previewOriginUrl = new URL(sky.previewBaseUrl);
        assert.notEqual(previewOriginUrl.port, studioUrl.port, 'Preview server must run on distinct origin/port from Studio');

        // Health endpoint exposes previewBaseUrl
        const healthRes = await fetch(`${sky.origin}/api/health`, {
          headers: { Authorization: `Bearer ${sky.token}` }
        });
        assert.equal(healthRes.status, 200);
        const healthJson = await healthRes.json() as { previewBaseUrl?: string };
        assert.equal(healthJson.previewBaseUrl, sky.previewBaseUrl);

        // Valid workspace HTML serves with frame-ancestors for Studio and NO X-Frame-Options: DENY
        const htmlRes = await fetch(`${sky.previewBaseUrl}/games/tetris.html`);
        assert.equal(htmlRes.status, 200);
        assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
        assert.equal(htmlRes.headers.get('x-frame-options'), null);
        assert.match(htmlRes.headers.get('content-security-policy') || '', new RegExp(`frame-ancestors .*http://127\\.0\\.0\\.1:${sky.port}`));
        const body = await htmlRes.text();
        assert.equal(body.includes('localStorage.setItem'), true);

        // Invalid token, .env, .causyneignore, and traversal are strictly rejected
        const badTokRes = await fetch(`${previewOriginUrl.origin}/p/wrongtoken/games/tetris.html`);
        assert.equal(badTokRes.status, 403);
        const envRes = await fetch(`${sky.previewBaseUrl}/.env`);
        assert.equal(envRes.status, 403);
        const ignRes = await fetch(`${sky.previewBaseUrl}/ignored.html`);
        assert.equal(ignRes.status, 403);
        const travRes = await fetch(`${sky.previewBaseUrl}/..%2F..%2Fetc%2Fpasswd`);
        assert.ok(travRes.status === 400 || travRes.status === 403);
      } finally {
        await sky.close();
      }

      // 5. Session transcript restoration emits normalized workspace-relative artifacts with real disk line count
      const restored = extractSessionDisplayMessages([
        { role: 'user', content: 'make tetris' },
        {
          role: 'assistant',
          content: 'Done!',
          external_actions: [
            { id: 'acp:1', name: 'fs_write', status: 'completed', detail: htmlPath, parameters: { path: htmlPath } },
            { id: 'acp:2', name: 'fs_edit', status: 'completed', detail: htmlPath, parameters: { path: htmlPath } }
          ]
        }
      ], tmp);
      const assistantMsg = restored.find((m) => m.role === 'assistant');
      assert.ok(assistantMsg?.blocks);
      const artBlk = assistantMsg!.blocks!.find((b) => b.kind === 'artifacts');
      assert.ok(artBlk && artBlk.kind === 'artifacts');
      assert.equal(artBlk.artifacts.length, 1);
      assert.equal(artBlk.artifacts[0]?.path, 'games/tetris.html');
      assert.equal(artBlk.artifacts[0]?.existsOnDisk, true);
      assert.equal(artBlk.artifacts[0]?.lines, 7);

      // 6. Causyne Declarative UI Surface store blocks prototype pollution and builds clean specs
      const deckSpec = buildArtifactDeckSurface('artifact-deck', [{
        path: 'games/tetris.html',
        filename: 'tetris.html',
        directory: 'games/',
        badge: 'HTML',
        kindLabel: 'Interactive HTML',
        statusLabel: 'Ready',
        statusTone: 'ok',
        metaSummary: 'Created · Interactive HTML · 7 lines',
        canPreview: true,
        canOpenCode: true,
        isWorking: false,
        snippetTail: ''
      }]);
      const store = new UiSurfaceStore(deckSpec);
      assert.equal(store.resolvePointer('/items/0/filename'), 'tetris.html');
      assert.equal(store.resolvePointer('filename', '/items/0'), 'tetris.html');
      store.updateDataModel('/__proto__/polluted', true);
      store.updateDataModel('/constructor/polluted', true);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);

      const launchSpec = buildServerLaunchSurface('server-launch', [{
        url: 'http://localhost:8099/tetris.html',
        hostLabel: 'localhost:8099',
        pathLabel: '/tetris.html'
      }]);
      const launchStore = new UiSurfaceStore(launchSpec);
      assert.equal(launchStore.resolvePointer('/servers/0/hostLabel'), 'localhost:8099');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Inline comments, preview element inspector injection, full-file awareness, and emulator status endpoint', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-inline-emu-'));
    try {
      const sampleHtml = [
        '<!doctype html><html><head><title>Bottle</title></head><body>',
        '<h1>Pure Hydration</h1>',
        '<button id="cta-order">Order Now</button>',
        '</body></html>'
      ].join('\n');
      fs.writeFileSync(path.join(tmp, 'index.html'), sampleHtml, 'utf8');

      const capturedPrompts: string[] = [];
      const sky = await startSkybridgeServer({
        workspaceRoot: tmp,
        port: 0,
        loopFactory: (conn, _taskId, effectivePrompt) => ({
          async run() {
            capturedPrompts.push(String(effectivePrompt || ''));
            conn.send(JSON.stringify({ type: 'agent_chunk', delta: 'ok' }));
            conn.send(JSON.stringify({ type: 'idle' }));
          },
          abort() {}
        })
      });

      try {
        // 1. Plain workspace preview HTML stays unmodified; ?_inspect=1 injects dormant origin-locked inspector
        const plainRes = await fetch(`${sky.previewBaseUrl}/index.html`);
        assert.equal(plainRes.status, 200);
        const plainBody = await plainRes.text();
        assert.equal(plainBody.includes('data-causyne-inspector="1"'), false);

        const inspectRes = await fetch(`${sky.previewBaseUrl}/index.html?_inspect=1`);
        assert.equal(inspectRes.status, 200);
        const inspectBody = await inspectRes.text();
        assert.equal(inspectBody.includes('data-causyne-inspector="1"'), true);
        assert.equal(inspectBody.includes('causyne:element-picked'), true);

        // 2. GET /api/emulator/status exposes web device emulator + host probes
        const emuRes = await fetch(`${sky.origin}/api/emulator/status`, {
          headers: { Authorization: `Bearer ${sky.token}` }
        });
        assert.equal(emuRes.status, 200);
        const emuJson = await emuRes.json() as {
          ok?: boolean;
          webDeviceEmulator?: boolean;
          android?: { available?: boolean; devices?: unknown[] };
          ios?: { available?: boolean; simulators?: unknown[] };
        };
        assert.equal(emuJson.ok, true);
        assert.equal(emuJson.webDeviceEmulator, true);
        assert.equal(typeof emuJson.android?.available, 'boolean');
        assert.equal(Array.isArray(emuJson.android?.devices), true);
        assert.equal(typeof emuJson.ios?.available, 'boolean');
        assert.equal(Array.isArray(emuJson.ios?.simulators), true);

        // 3. POST /api/chat with inlineComments auto-attaches FULL surrounding file + structured selection & visual context
        const chatRes = await fetch(`${sky.origin}/api/chat`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${sky.token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            prompt: 'Apply my inline notes',
            attachments: [],
            inlineComments: [
              {
                kind: 'code',
                path: 'index.html',
                startLine: 2,
                endLine: 2,
                snippet: '<h1>Pure Hydration</h1>',
                comment: 'Change heading to Mineral Water'
              },
              {
                kind: 'element',
                path: 'index.html',
                selector: '#cta-order',
                tag: 'button',
                snippet: '<button id="cta-order">Order Now</button>',
                styles: { backgroundColor: 'rgb(38, 107, 94)', fontSize: '15px' },
                comment: 'Make button pill shaped'
              }
            ]
          })
        });
        assert.equal(chatRes.status, 200);
        await chatRes.text();
        assert.equal(capturedPrompts.length, 1);
        const sent = capturedPrompts[0] || '';
        assert.equal(sent.includes('--- Attached workspace file: index.html ---'), true);
        assert.equal(sent.includes('<!doctype html>'), true);
        assert.equal(sent.includes('Highlighted code in index.html (Lines 2)'), true);
        assert.equal(sent.includes('Change heading to Mineral Water'), true);
        assert.equal(sent.includes('Visual Preview Element in index.html'), true);
        assert.equal(sent.includes('#cta-order'), true);
        assert.equal(sent.includes('backgroundColor=rgb(38, 107, 94)'), true);
        assert.equal(sent.includes('Make button pill shaped'), true);
      } finally {
        await sky.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

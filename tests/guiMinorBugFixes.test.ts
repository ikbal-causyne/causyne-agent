import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseMarkdownBlocks } from '../src/web/client/markdownParse.js';
import { formatMultiStepDecisionSummary } from '../src/web/client/decisionCard.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const originalFetch = globalThis.fetch;
const originalDocument = (globalThis as Record<string, unknown>).document;
const originalWindow = (globalThis as Record<string, unknown>).window;

function installMinimalBrowserGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  g.document = {
    getElementById: () => null,
    documentElement: {
      getAttribute: () => 'dark',
      setAttribute: () => {}
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => []
  };
  g.window = Object.assign(new EventTarget(), {
    location: new URL('http://localhost/#token=gui-minor-test'),
    innerWidth: 1280,
    innerHeight: 800,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; }
  });
}

installMinimalBrowserGlobals();

const { dom } = await import('../src/web/client/dom.js');
const { state } = await import('../src/web/client/state.js');
const { parseFiniteSettingNumber } = await import('../src/web/client/settingsModal.js');
const { formatInlineChipLabel } = await import('../src/web/client/composer.js');
const { formatLocationLabel } = await import('../src/web/client/inlineComments.js');
const { bindCliPanelEvents } = await import('../src/web/client/cliPanel.js');
const { closeTerminalSession } = await import('../src/web/client/terminalPanel.js');
const { isRewindPopoverOpen } = await import('../src/web/client/turnView.js');

after(() => {
  globalThis.fetch = originalFetch;
  const g = globalThis as Record<string, unknown>;
  if (originalDocument === undefined) delete g.document;
  else g.document = originalDocument;
  if (originalWindow === undefined) delete g.window;
  else g.window = originalWindow;
});

function readClientSource(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, 'src/web/client', rel), 'utf8');
}

describe('Web Studio GUI minor bug regression tests', () => {
  it('preserves ordered list start=0 and bare blockquote continuation lines in markdownParse', () => {
    const listBlocks = parseMarkdownBlocks('0. Zero item\n1. First item');
    assert.equal(listBlocks.length, 1);
    const listBlock = listBlocks[0];
    assert.equal(listBlock?.kind, 'list');
    if (listBlock?.kind === 'list') {
      assert.equal(listBlock.ordered, true);
      assert.equal(listBlock.start, 0);
      assert.equal(listBlock.items.length, 2);
    }

    const quoteBlocks = parseMarkdownBlocks('> First paragraph\n>\n> Second paragraph');
    assert.equal(quoteBlocks.length, 1);
    const quoteBlock = quoteBlocks[0];
    assert.equal(quoteBlock?.kind, 'blockquote');
    if (quoteBlock?.kind === 'blockquote') {
      assert.deepEqual(quoteBlock.lines, ['First paragraph', '', 'Second paragraph']);
    }
  });

  it('preserves original question headers when earlier multi-step decision questions are skipped', () => {
    const questions = [
      { header: 'Database' },
      { header: 'Auth' },
      { header: '' }
    ];
    const answers = [
      { skipped: true, label: '' },
      { skipped: false, label: 'OAuth2' },
      { skipped: false, label: 'Local cache' }
    ];
    assert.equal(
      formatMultiStepDecisionSummary(questions, answers),
      'Auth: OAuth2 | Q3: Local cache'
    );
    assert.equal(
      formatMultiStepDecisionSummary(questions, [
        { skipped: true, label: '' },
        { skipped: true, label: '' },
        { skipped: true, label: '' }
      ]),
      ''
    );
  });

  it('parses finite numeric configuration values without dropping zero or passing NaN', () => {
    assert.equal(parseFiniteSettingNumber('0', 5, 0), 0);
    assert.equal(parseFiniteSettingNumber('0', 150000, 1), 150000);
    assert.equal(parseFiniteSettingNumber('-10', 78, 1), 78);
    assert.equal(parseFiniteSettingNumber('abc', 5, 0), 5);
    assert.equal(parseFiniteSettingNumber('', 1000000, 1), 1000000);
    assert.equal(parseFiniteSettingNumber('42.5', 5, 0), 42.5);
  });

  it('extracts basenames for both POSIX and Windows paths in inline comment chips and labels', () => {
    assert.equal(
      formatInlineChipLabel({
        id: 'c1',
        kind: 'code',
        path: 'C:\\workspace\\src\\web\\client\\app.ts',
        startLine: 10,
        endLine: 15,
        snippet: 'const x = 1;'
      }),
      'app.ts:L10-L15'
    );
    assert.equal(
      formatLocationLabel({
        kind: 'code',
        path: 'src\\web\\client\\composer.ts',
        startLine: 22
      }),
      'composer.ts:L22'
    );
    assert.equal(
      formatLocationLabel({
        kind: 'element',
        path: 'C:\\site\\index.html',
        selector: '#hero-title',
        tag: 'h1'
      }),
      'index.html · #hero-title'
    );
  });

  it('preserves CLI input while a command is already running and ignores composing Enter', () => {
    const runBtn = Object.assign(new EventTarget(), { disabled: true }) as unknown as HTMLButtonElement;
    const cmdInput = Object.assign(new EventTarget(), { value: '/status' }) as unknown as HTMLInputElement;
    const probeBtn = Object.assign(new EventTarget(), { disabled: false }) as unknown as HTMLButtonElement;
    dom.cliRunBtn = runBtn;
    dom.cliCmdInput = cmdInput;
    dom.cliProbeBtn = probeBtn;

    bindCliPanelEvents();

    runBtn.dispatchEvent(new Event('click'));
    assert.equal(cmdInput.value, '/status');

    const enterWhileBusy = Object.assign(new Event('keydown'), {
      key: 'Enter',
      isComposing: false,
      preventDefault: () => {}
    });
    cmdInput.dispatchEvent(enterWhileBusy);
    assert.equal(cmdInput.value, '/status');

    runBtn.disabled = false;
    const composingEnter = Object.assign(new Event('keydown'), {
      key: 'Enter',
      isComposing: true,
      preventDefault: () => {}
    });
    cmdInput.dispatchEvent(composingEnter);
    assert.equal(cmdInput.value, '/status');
  });

  it('deduplicates concurrent terminal closes and selects the adjacent neighbor tab', async () => {
    const deleteCalls: string[] = [];
    let releaseDelete: (() => void) | null = null;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (init?.method === 'DELETE') {
        deleteCalls.push(target);
        await new Promise<void>((resolve) => { releaseDelete = resolve; });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    dom.termTabs = null;
    dom.termNewBtn = null;
    dom.termViewport = null;
    dom.termEmpty = null;
    dom.termSigintBtn = null;
    dom.termClearBtn = null;
    dom.termControlBanner = null;
    dom.termStatus = null;
    dom.termMeta = null;

    state.terminalSessions = [
      { id: 't1', name: 'Shell 1', shellLabel: 'zsh', transport: 'pty', control: 'user', status: 'running', cols: 80, rows: 24 },
      { id: 't2', name: 'Shell 2', shellLabel: 'zsh', transport: 'pty', control: 'user', status: 'running', cols: 80, rows: 24 },
      { id: 't3', name: 'Shell 3', shellLabel: 'zsh', transport: 'pty', control: 'user', status: 'running', cols: 80, rows: 24 }
    ];
    state.activeTerminalId = 't3';

    const firstClose = closeTerminalSession('t3');
    const duplicateClose = closeTerminalSession('t3');
    assert.equal(deleteCalls.length, 1);
    releaseDelete?.();
    await Promise.all([firstClose, duplicateClose]);

    assert.equal(deleteCalls.length, 1);
    assert.deepEqual(state.terminalSessions.map((s) => s.id), ['t1', 't2']);
    assert.equal(state.activeTerminalId, 't2');
  });

  it('verifies client wiring for modelPicker vault handoff, rewind timer cleanup, Escape priority, and cross-OS polish', () => {
    assert.equal(isRewindPopoverOpen(), false);

    const modelPickerSrc = readClientSource('modelPicker.ts');
    assert.match(modelPickerSrc, /openVaultSettings\?\(\): void;/);
    assert.match(modelPickerSrc, /callbacks\.openVaultSettings\(\);/);
    assert.match(modelPickerSrc, /dom\.modelTriggerBtn\.focus\(\);/);

    const turnViewSrc = readClientSource('turnView.ts');
    assert.match(turnViewSrc, /window\.clearTimeout\(docClickTimer\);/);
    assert.match(turnViewSrc, /if \(!anchor\.isConnected\)/);

    const mainSrc = readClientSource('main.ts');
    assert.match(mainSrc, /openVaultSettings: \(\) => openSettingsModal\('vault'\)/);
    assert.match(mainSrc, /if \(e\.defaultPrevented\) return;/);
    assert.match(mainSrc, /if \(isRewindPopoverOpen\(\)\)/);
    assert.match(mainSrc, /\.decision-card:not\(\.is-settled\)/);

    const settingsSrc = readClientSource('settingsModal.ts');
    assert.match(settingsSrc, /const projectDirty = draftInstructions\.project !== savedInstructions\.project;/);
    assert.match(settingsSrc, /if \(activeSection !== 'billing'\)/);

    const markdownSrc = readClientSource('markdown.ts');
    assert.match(markdownSrc, /lineCount === 1 \? 'line' : 'lines'/);
    assert.match(markdownSrc, /\^\[A-Za-z\]:/);

    const docPreviewSrc = readClientSource('documentPreview.ts');
    assert.match(docPreviewSrc, /return isMac \? '⌘S' : 'Ctrl\+S';/);
    assert.match(docPreviewSrc, /rec\.dirty = true;/);

    const fileTreeSrc = readClientSource('fileTreePanel.ts');
    assert.match(fileTreeSrc, /searchExpandedDirs\.clear\(\);/);
    assert.match(fileTreeSrc, /if \(activeSearchAbort === ctrl\) activeSearchAbort = null;/);
  });
});

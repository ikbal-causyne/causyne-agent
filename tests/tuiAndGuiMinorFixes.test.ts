import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractRowLinks, resolveFullUrlFromMessage } from '../src/tui/smartLinkClick.js';
import { TextLayer, DecisionLayer, InputLayer } from '../src/tui/dialogs.js';
import { fallbackQuestion } from '../src/tui/ask.js';
import { renderBanner, fitHints } from '../src/tui/banner.js';
import { visibleWidth, stripAnsi } from '../src/tui/text.js';
import { LineEditor } from '../src/tui/lineEditor.js';
import { pasteIntoChatbox, runPasteCommand } from '../src/tui/chatboxClipboard.js';
import { runInteractiveModelPicker } from '../src/tui/modelPicker.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('TUI and GUI minor bug regression tests', () => {
  it('smartLinkClick preserves balanced parentheses in URLs and supports port on bare domains', () => {
    const wiki = 'See https://en.wikipedia.org/wiki/Rust_(programming_language) for details.';
    const links = extractRowLinks(wiki, 0);
    assert.equal(links.length, 1);
    assert.equal(links[0]?.url, 'https://en.wikipedia.org/wiki/Rust_(programming_language)');

    const wrapped = '(https://en.wikipedia.org/wiki/Rust_(programming_language)) and (https://example.com)';
    const wrappedLinks = extractRowLinks(wrapped, 0);
    assert.deepEqual(
      wrappedLinks.map((item) => item.url),
      ['https://en.wikipedia.org/wiki/Rust_(programming_language)', 'https://example.com']
    );

    const bareWithPort = extractRowLinks('API at staging.example.com:8080/health ready', 0);
    assert.equal(bareWithPort.length, 1);
    assert.equal(bareWithPort[0]?.url, 'https://staging.example.com:8080/health');

    const resolved = resolveFullUrlFromMessage(
      'https://en.wikipedia.org/wiki/Rust_(programming…',
      'Ref: https://en.wikipedia.org/wiki/Rust_(programming_language) done'
    );
    assert.equal(resolved, 'https://en.wikipedia.org/wiki/Rust_(programming_language)');
  });

  it('dialogs TextLayer closes on bare q, DecisionLayer caret uses code points, and InputLayer strips ANSI on paste', () => {
    const textLayer = new TextLayer({ lines: ['hello', 'world'] });
    assert.equal(textLayer.key({ name: 'q', ctrl: true, alt: false, shift: false, text: '' }), 'handled');
    assert.equal(textLayer.key({ name: 'char', ctrl: false, alt: false, shift: false, text: 'q' }), 'close');

    const decision = new DecisionLayer({
      request: { id: 'd1', question: 'Pick one', options: [{ id: 'a', label: 'Alpha' }] }
    });
    decision.selected = decision.customIndex;
    decision.customMode = true;
    const wideAstral = '\u{20000}';
    decision.editor.insert(`${wideAstral}a`);
    decision.editor.moveLeft(); // cursor after 2-column astral glyph (code-point col 1, UTF-16 length 2)
    decision.body(60, 20);
    assert.equal(decision.cursor?.x, 4); // arrow prefix (2 cols) + astral glyph (2 cols)

    const inputLayer = new InputLayer({ title: 'Key' });
    inputLayer.key({ name: 'paste', text: '\x1b[31msk-live-test\x1b[0m\n' });
    assert.equal(inputLayer.editor.getText(), 'sk-live-test');
  });

  it('theme safeLink avoids %25 double-encoding, rejects C1 controls, and fileLink encodes # ? %', () => {
    const probeScript = `
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      const { safeLink, fileLink, link } = await import('./src/tui/theme.js');
      const out = {
        encodedUrl: safeLink('q', 'https://example.com/search?q=hello%20world&a=%2Ftest'),
        c1Blocked: safeLink('q', 'https://example.com/ok\\u009cpwn'),
        c1LinkBlocked: link('q', 'https://example.com/ok\\u009cpwn'),
        posixFile: fileLink('f', '/tmp/a#b?c%20d.txt'),
        winFile: fileLink('w', 'C:\\\\Users\\\\dev\\\\a#1.ts')
      };
      console.log(JSON.stringify(out));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: REPO_ROOT,
      env: { ...process.env, FORCE_COLOR: '1', TERM: 'xterm-256color', TERM_PROGRAM: 'iTerm.app', NO_COLOR: '', CAUSYNE_NO_COLOR: '' },
      encoding: 'utf8'
    });
    const parsed = JSON.parse(stdout.trim()) as Record<string, string>;
    assert.equal(
      parsed.encodedUrl,
      '\x1b]8;;https://example.com/search?q=hello%20world&a=%2Ftest\x1b\\q\x1b]8;;\x1b\\'
    );
    assert.equal(parsed.c1Blocked, 'q');
    assert.equal(parsed.c1LinkBlocked, 'q');
    assert.equal(
      parsed.posixFile,
      '\x1b]8;;file:///tmp/a%23b%3Fc%2520d.txt\x1b\\f\x1b]8;;\x1b\\'
    );
    assert.equal(
      parsed.winFile,
      '\x1b]8;;file:///C:/Users/dev/a%231.ts\x1b\\w\x1b]8;;\x1b\\'
    );
  });

  it('ask fallbackQuestion with mask never echoes secret text even with empty or matching prompt', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let echoed = '';
    output.on('data', (chunk) => { echoed += String(chunk); });

    const pending = fallbackQuestion('', { mask: true, input, output });
    input.write('super-secret-token\n');
    const answer = await pending;
    assert.equal(answer, 'super-secret-token');
    assert.equal(echoed.includes('super-secret-token'), false);
    assert.ok(echoed.includes('\n'));
  });

  it('banner renderBanner and fitHints stay within column width without splitting surrogate pairs', () => {
    const wideAstral = '\u{20000}';
    const wideHint = fitHints([`${wideAstral} launch agent`], 5, `${wideAstral} fallback text`);
    assert.ok(visibleWidth(wideHint) <= 5, `expected <= 5 cols, got ${visibleWidth(wideHint)}`);
    assert.equal(hasLoneSurrogate(wideHint), false);

    const rendered = renderBanner({
      variant: 'compact',
      width: 56,
      height: 24,
      color: 'none',
      unicode: true,
      provider: 'openai',
      model: 'gpt-5',
      cwd: `/Users/dev/日本語フォルダ/${wideAstral}project`
    });
    for (const line of rendered.split('\n')) {
      assert.equal(hasLoneSurrogate(line), false);
      assert.ok(visibleWidth(stripAnsi(line)) <= 56, `banner line exceeded width 56: ${visibleWidth(stripAnsi(line))}`);
    }
  });

  it('chatboxClipboard preserves >2 MiB paste error notice and bounds killRing fallback', () => {
    const huge = 'x'.repeat(2 * 1024 * 1024 + 64);
    const mockPrompt = {
      editor: new LineEditor(),
      notice: '',
      scheduleDraw() {}
    };
    const cmdRes = runPasteCommand([huge], { prompt: mockPrompt });
    assert.equal(cmdRes.ok, false);
    assert.match(cmdRes.output, /exceeds 2 MiB/i);

    const fullEditor = new LineEditor('a'.repeat(2 * 1024 * 1024));
    const fullPrompt = {
      editor: fullEditor,
      notice: '',
      scheduleDraw() {}
    };
    const pasteRes = pasteIntoChatbox(fullPrompt, 'extra bytes that overflow limit');
    assert.equal(pasteRes.success, false);
    assert.match(pasteRes.notice, /exceeds 2 MiB/i);

    const clipboardSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/tui/chatboxClipboard.ts'), 'utf8');
    assert.ok(clipboardSrc.includes('if (!fits(prompt.editor.killRing))'));
  });

  it('modelPicker runInteractiveModelPicker clears stale baseUrl when switching providers', async () => {
    let savedConfig: Record<string, unknown> = {
      provider: 'ollama',
      model: 'llama3.2',
      baseUrl: 'http://127.0.0.1:11434/api/chat',
      providerKeys: { openai: 'sk-test-1234567890' }
    };
    const fakeStore = {
      loadConfig: () => ({ ...savedConfig }),
      saveConfig: (next: Record<string, unknown>) => { savedConfig = { ...next }; }
    };
    const fakePrompt = {
      notice: '',
      openLayer(layer: { onPick?: ((item: unknown) => void) | null }) {
        queueMicrotask(() => {
          layer.onPick?.({
            value: {
              kind: 'byok',
              providerId: 'openai',
              providerLabel: 'OpenAI',
              modelId: 'gpt-5',
              envVar: 'OPENAI_API_KEY'
            }
          });
        });
      },
      scheduleDraw() {},
      updateModel() {}
    };
    const msg = await runInteractiveModelPicker(fakePrompt as never, fakeStore as never);
    assert.match(msg, /OpenAI \/ gpt-5/);
    assert.equal(savedConfig.provider, 'openai');
    assert.equal(savedConfig.baseUrl, undefined);
  });

  it('Web Studio codeHighlight does not treat https:// inside CSS url() as a JS line comment', async () => {
    type FakeNode = {
      kind: 'text' | 'el';
      className?: string;
      textContent: string;
      children?: FakeNode[];
      classList?: { toggle(name: string, force?: boolean): void };
      setAttribute?(name: string, value: string): void;
      appendChild?(child: FakeNode): void;
    };
    const makeEl = (): FakeNode => ({
      kind: 'el',
      className: '',
      textContent: '',
      children: [],
      classList: { toggle() {} },
      setAttribute() {},
      appendChild(child: FakeNode) {
        this.children!.push(child);
      }
    });
    const collectByClass = (node: FakeNode, cls: string): FakeNode[] => {
      const out: FakeNode[] = [];
      if (node.className === cls) out.push(node);
      for (const child of node.children || []) out.push(...collectByClass(child, cls));
      return out;
    };
    const prevDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      createTextNode: (text: string): FakeNode => ({ kind: 'text', textContent: text }),
      createElement: (): FakeNode => makeEl(),
      createDocumentFragment: (): FakeNode => makeEl()
    };
    try {
      const { renderHighlightedCodeInto } = await import('../src/web/client/codeHighlight.js');
      const urlContainer = makeEl();
      renderHighlightedCodeInto(
        urlContainer as unknown as HTMLElement,
        'background: url(https://cdn.example.com/a.png);',
        'styles/app.css',
        { wrap: false }
      );
      assert.equal(collectByClass(urlContainer, 'hl-comment').length, 0);

      const commentContainer = makeEl();
      renderHighlightedCodeInto(
        commentContainer as unknown as HTMLElement,
        '/* header note */ color: red;',
        'styles/app.css',
        { wrap: false }
      );
      const blockComments = collectByClass(commentContainer, 'hl-comment');
      assert.equal(blockComments.length, 1);
      assert.equal(blockComments[0]?.textContent, '/* header note */');
    } finally {
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = prevDocument;
      }
    }
  });

  it('Web Studio client fixes preserve race guards, IME guards, Diagnostics routing, and light-theme polish', () => {
    const read = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

    const sessionsSrc = read('src/web/client/sessions.ts');
    assert.ok(sessionsSrc.includes('titleBtn.title = next;'));
    assert.ok(sessionsSrc.includes("announceAlert('Failed to rename chat.');"));
    assert.ok(sessionsSrc.includes("ev.key === 'Enter' && !ev.isComposing"));

    const composerSrc = read('src/web/client/composer.ts');
    assert.ok(composerSrc.includes('cancelPendingMentionFetch'));
    assert.ok(composerSrc.includes('signal: controller.signal'));

    const cliSrc = read('src/web/client/cliPanel.ts');
    assert.ok(cliSrc.includes("'/update'"));
    assert.ok(cliSrc.includes('dom.cliRunBtn.disabled = true;'));
    assert.ok(cliSrc.includes("dom.cliStatusEl.textContent = 'Connection test failed';"));

    const filesSrc = read('src/web/client/fileTreePanel.ts');
    assert.ok(filesSrc.includes('let dirLoadEpoch = 0;'));
    assert.ok(filesSrc.includes("existing.status === 'loading'"));

    const diffSrc = read('src/web/client/diffPanel.ts');
    assert.ok(diffSrc.includes('let diffLoadSeq = 0;'));
    assert.ok(diffSrc.includes('loadSeq !== diffLoadSeq'));

    const commentsSrc = read('src/web/client/inlineComments.ts');
    assert.ok(commentsSrc.includes("e.key === 'Enter' && !e.shiftKey && !e.isComposing"));

    const decisionSrc = read('src/web/client/decisionCard.ts');
    assert.ok(decisionSrc.includes("iconWrap.setAttribute('aria-hidden', 'true');"));
    assert.ok(decisionSrc.includes("e.key === 'Enter' && !e.isComposing"));

    const mainSrc = read('src/web/client/main.ts');
    assert.ok(mainSrc.includes("openSettingsModal('diagnostics');"));

    const composerCss = read('src/web/styles/composer.css');
    assert.ok(composerCss.includes(':root[data-theme="light"] .composer-pill'));
    assert.ok(composerCss.includes('.send-btn:focus-visible'));

    const surfaceCss = read('src/web/styles/uiSurface.css');
    assert.ok(surfaceCss.includes(':root[data-theme="light"] .cui-card-accent'));
  });
});

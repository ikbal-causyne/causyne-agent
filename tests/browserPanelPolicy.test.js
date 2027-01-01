import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { dom, element, noop, state } from './helpers/browserPanelFixture.js';

const panelUrl = new URL('../src/web/client/browserPanel.js', import.meta.url);
const fixture = new URL('./helpers/browserPanelFixture.js', import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === panelUrl.href && specifier.startsWith('./')) {
      return { url: fixture.href, shortCircuit: true };
    }
    return next(specifier, context);
  }
});
const panel = await import(panelUrl);
hooks.deregister();

test('browser address length applies to the final serialized URL', () => {
  const parse = input => panel.parseBrowserAddress(input, 'https://studio.example');
  const prefix = 'https://example.org/';
  assert.equal(parse(prefix + 'a'.repeat(16384 - prefix.length)).ok, true);
  assert.equal(parse(prefix + 'é'.repeat(3000)).reason, 'too-long');
  assert.equal(parse(prefix + 'é').url, prefix + '%C3%A9');
});

const storage = new Map();
globalThis.window = {
  location: { origin: 'https://studio.example' }, addEventListener: noop,
  localStorage: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key)
  }
};
globalThis.document = { createElement: element, querySelectorAll: () => [] };
panel.bindBrowserPanelEvents();

function navigate(url) {
  dom.browserUrlInput.value = url;
  dom.browserGoBtn.click();
  return dom.browserFrame;
}

test('embedded websites do not receive clipboard permissions', () => {
  const frame = navigate('https://example.org/docs');
  const rules = frame.getAttribute('allow').split('; ');
  assert.ok(rules.includes("clipboard-read 'none'"));
  assert.ok(rules.includes("clipboard-write 'none'"));
  assert.ok(rules.includes('fullscreen'));
  assert.equal(frame.referrerPolicy, 'no-referrer');
});

test('a temporary sandbox exception ends on navigation and history traversal', () => {
  navigate('https://example.org/one');
  dom.browserSandboxBtn.click();
  assert.equal(dom.browserFrame.getAttribute('sandbox'), null);
  dom.browserReloadBtn.click();
  assert.equal(dom.browserFrame.getAttribute('sandbox'), null);
  assert.ok(navigate('https://example.com/two').getAttribute('sandbox'));
  dom.browserSandboxBtn.click();
  dom.browserBackBtn.click();
  assert.equal(dom.browserFrame.src, 'https://example.org/one');
  assert.ok(dom.browserFrame.getAttribute('sandbox'));
});

test('query strings and fragments stay in memory, never in persistent restore data', () => {
  const key = 'causyne/web/frameLastUrl/v2';
  for (const suffix of ['?q=research', '#section']) {
    navigate('https://example.org/plain');
    assert.equal(storage.get(key), 'https://example.org/plain');
    const url = 'https://example.org/docs' + suffix;
    assert.equal(navigate(url).src, url);
    assert.equal(storage.has(key), false);
    dom.browserBackBtn.click();
    dom.browserFwdBtn.click();
    assert.equal(dom.browserFrame.src, url);
  }
});

test('restoring a frame resets permissions and preserves the saved preview policy', () => {
  navigate('https://example.org/before');
  dom.browserSandboxBtn.click();
  const restore = snapshot => panel.restoreSessionBrowserState({ browserEngine: 'frame', ...snapshot });
  restore({ browserMode: 'url', browserUrl: 'https://example.org/after' });
  assert.ok(dom.browserFrame.getAttribute('sandbox'));
  assert.equal(dom.browserBackBtn.disabled, true);
  restore({ browserMode: 'url', browserUrl: 'invalid url' });
  assert.equal(panel.getClientBrowserContext().url, '');
  assert.equal(dom.browserFrameHost.hidden, true);
  const preview = { browserMode: 'srcdoc', browserSrcdoc: '<p>Preview</p>' };
  for (const strict of [false, true]) {
    restore({ ...preview, browserFrameStrictSandbox: strict });
    assert.equal(dom.browserFrame.getAttribute('sandbox'), strict ? '' : 'allow-scripts');
    assert.equal(state.browserFrameStrictSandbox, strict);
  }
  restore(preview);
  assert.equal(dom.browserFrame.getAttribute('sandbox'), '');
});

test('browser imports and discovery reject redirects and skip HTTP caching', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options });
    throw new Error('Request stopped');
  });
  dom.browserImportInput.value = 'https://example.org/';
  dom.browserImportBtn.click();
  dom.cdpScanBtn.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests.map(r => r.url), ['/api/browser/import', '/api/browser/cdp/tabs?port=9222']);
  for (const { options } of requests) {
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
  }
});

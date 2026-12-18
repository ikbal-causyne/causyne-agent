import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';

const originalFetch = globalThis.fetch;
globalThis.document = { getElementById: () => null };
globalThis.window = Object.assign(new EventTarget(), { location: new URL('http://localhost/#token=ui-test') });
const { dom } = await import('../src/web/client/dom.js');
const { state } = await import('../src/web/client/state.js');
const { bindGameLauncherEvents, launchCausyneGameFromUi: launch, loadGameStatus: refresh } =
  await import('../src/web/client/gameLauncherUi.js');

function button() {
  const attrs = new Map();
  return Object.assign(new EventTarget(), {
    disabled: false, title: '', classList: new Set(),
    setAttribute: (name, value) => attrs.set(name, value),
    getAttribute: name => attrs.get(name),
    removeAttribute: name => attrs.delete(name)
  });
}

const url = 'http://127.0.0.1:4173/';
const live = { ok: true, running: true, installed: true, ready: true, url };
const setup = { ok: true, running: false, installed: false };
const opened = [];
beforeEach(() => {
  dom.navGameBtn = button();
  dom.navGameBtn.classList.remove = dom.navGameBtn.classList.delete;
  dom.startGameBtn = button();
  dom.navGameBadge = { textContent: 'Setup' };
  dom.ariaAlertEl = { textContent: '' };
  dom.ariaStatusEl = { textContent: '' };
  state.gameStatus = null;
  state.gameLaunching = false;
  opened.length = 0;
  window.open = (...args) => opened.push(args);
  globalThis.fetch = async () => Response.json({ ok: true, url, openedBrowser: true });
});
after(() => {
  globalThis.fetch = originalFetch;
  delete globalThis.document;
  delete globalThis.window;
});

test('rapid clicks issue one authenticated launch and avoid a duplicate browser tab', async () => {
  const requests = [];
  globalThis.fetch = async (...args) => {
    requests.push(args);
    return Response.json({ ok: true, url, openedBrowser: true });
  };
  await Promise.all([launch(), launch()]);
  assert.equal(requests.length, 1);
  const [endpoint, options] = requests[0];
  assert.equal(endpoint, '/api/game/launch');
  assert.equal(options.method, 'POST');
  assert.equal(options.headers.Authorization, 'Bearer ui-test');
  assert.deepEqual(JSON.parse(options.body), { openBrowser: true });
  assert.equal(opened.length, 0);
  assert.equal(dom.navGameBadge.textContent, 'Live');
});

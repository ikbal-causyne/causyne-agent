import assert from 'node:assert/strict';
import test from 'node:test';
import { installGameStudio } from '../src/game/gameProvisioner.js';

// All requests use a mock. A literal address avoids DNS lookups in URL validation.
const manifestUrl = 'https://1.1.1.1/causyne-game.json';
const manifest = JSON.stringify({
  schema: 1,
  product: 'causyne-game',
  version: '1.2.3',
  archive: { url: './game.tar.gz', sha256: '0'.repeat(64) }
});

test('only boolean confirmation permits a game archive download', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    return new Response(manifest);
  });
  const result = await installGameStudio({ confirm: 'false', manifestUrl });
  assert.deepEqual(requests, [manifestUrl]);
  assert.equal(result.requiresConsent, true);
  assert.equal(result.version, '1.2.3');
});

test('partial HTTP downloads are cancelled before parsing the game manifest', async t => {
  let cancelled = 0;
  const pending = [{ status: 206 }, { headers: { 'Content-Range': 'bytes 0-9/20' } }];
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(manifest)); },
    pull(controller) { controller.close(); },
    cancel() { cancelled++; }
  }), pending.shift()));
  for (let i = 1; i <= 2; i++) {
    const result = await installGameStudio({ manifestUrl, confirm: false });
    assert.match(result.error ?? '', /partial/i);
    assert.equal(result.requiresConsent, undefined);
    assert.equal(cancelled, i);
  }
});

test('a 304 response with a Location header is not a game download redirect', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) return new Response(null, { status: 304, headers: { Location: '/other' } });
    return new Response(manifest);
  });
  const result = await installGameStudio({ manifestUrl, confirm: false });
  assert.equal(calls, 1);
  assert.match(result.error ?? '', /HTTP 304/);
});

test('a game download keeps one timeout budget across valid redirects', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, signal: init.signal });
    if (requests.length === 1) return new Response(null, { status: 307, headers: { Location: '/latest' } });
    return new Response(manifest);
  });
  const result = await installGameStudio({ manifestUrl, confirm: false });
  assert.equal(result.requiresConsent, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, new URL('/latest', manifestUrl).href);
  assert.ok(requests[0].signal instanceof AbortSignal);
  assert.equal(requests[1].signal, requests[0].signal);
});

test('cancelling a game install discards a late response without following it', async t => {
  const controller = new AbortController();
  let calls = 0;
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls > 1) return new Response(manifest);
    controller.abort(new Error('Install stopped'));
    return new Response(new ReadableStream({
      cancel() { cancelled = true; }
    }), { status: 302, headers: { Location: '/next' } });
  });
  const result = await installGameStudio({ manifestUrl, confirm: false, signal: controller.signal });
  assert.equal(calls, 1);
  assert.equal(cancelled, true);
  assert.equal(result.error, 'Install stopped');
});

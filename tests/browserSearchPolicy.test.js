import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchPublicWeb } from '../src/browser/searchProviders.js';

const rss = '<item><title>Docs</title><link>https://example.org/docs</link></item>';
const html = '<a class="result__a" href="https://example.org/page">Page</a>';

test('search redirects use standard HTTPS endpoints and redirect statuses', async () => {
  for (const [status, location, allowed] of [
    [302, 'https://html.duckduckgo.com:443/results', true],
    [307, '/results', true],
    [302, 'https://html.duckduckgo.com:8443/results', false],
    [304, '/results', false]
  ]) {
    const requests = [];
    const results = await searchPublicWeb('documentation', {
      fetchImpl: async url => {
        requests.push(new URL(url));
        if (requests.length === 1) return new Response(null, { status, headers: { location } });
        return new Response(allowed ? html : rss);
      }
    });
    assert.equal(requests.length, 2);
    assert.equal(requests[1].hostname, allowed ? 'html.duckduckgo.com' : 'www.bing.com');
    assert.equal(results[0].title, allowed ? 'Page' : 'Docs');
  }
});

test('partial search results are discarded and cancelled before fallback', async () => {
  for (const init of [{ status: 206 }, { headers: { 'Content-Range': 'bytes 0-99/200' } }]) {
    let cancelled = false;
    let calls = 0;
    const results = await searchPublicWeb('documentation', {
      fetchImpl: async () => {
        if (++calls > 1) {
          assert.equal(cancelled, true);
          return new Response(rss);
        }
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode(html)); },
          cancel() { cancelled = true; }
        }), init);
      }
    });
    assert.equal(calls, 2);
    assert.equal(results[0].title, 'Docs');
  }
});

test('a late provider response after cancellation is released without further requests', async () => {
  const controller = new AbortController();
  let calls = 0;
  let cancelled = false;
  await assert.rejects(searchPublicWeb('documentation', {
    signal: controller.signal,
    fetchImpl: async () => {
      calls++;
      controller.abort(new Error('Search stopped'));
      return new Response(new ReadableStream({
        cancel() { cancelled = true; }
      }), { status: 302, headers: { location: '/results' } });
    }
  }), /Search stopped/);
  assert.equal(calls, 1);
  assert.equal(cancelled, true);
});

test('a search cancelled while reading cannot publish late results', async () => {
  const controller = new AbortController();
  await assert.rejects(searchPublicWeb('documentation', {
    signal: controller.signal,
    fetchImpl: async () => new Response(new ReadableStream({
      pull(stream) {
        stream.enqueue(new TextEncoder().encode(html));
        stream.close();
        controller.abort(new Error('Read stopped'));
      }
    }, { highWaterMark: 0 }))
  }), /Read stopped/);
});

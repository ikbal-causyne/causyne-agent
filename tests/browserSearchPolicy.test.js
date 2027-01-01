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

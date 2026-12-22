import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  annotateAriaSnapshot,
  BrowserBatchError,
  BrowserCapabilityError,
  CausyneBrowser,
  classifyBrowserNavigationInput,
  cleanupStaleChromiumSingletonLock,
  isNavigationTimeoutError,
  isRecoverableNavigationAbortError,
  parseAriaRefs,
  validateBrowserActSandbox
} from '../src/browser/causyneBrowser.js';
import {
  clearUrlPolicyCache,
  resolveHostAddressesCached
} from '../src/browser/urlPolicy.js';
import {
  parseDuckDuckGoLite,
  searchPublicWeb
} from '../src/browser/searchProviders.js';
import { selfRepairToolCall } from '../src/tools/toolSelfRepair.js';
import { Sandbox } from '../src/sandbox.js';
import {
  CAUSYNE_BROWSER_MCP_TOOLS,
  handleBrowserMcpRpc
} from '../src/web/skybridgeBrowserMcp.js';
import { classifyBrowserRouteError } from '../src/web/server/routesBrowser.js';

test('cleanupStaleChromiumSingletonLock removes dead-PID locks and preserves live-PID locks', async () => {
  if (process.platform === 'win32') return;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'causyne-singleton-lock-'));
  try {
    const lockPath = path.join(dir, 'SingletonLock');
    const sockPath = path.join(dir, 'SingletonSocket');
    await fs.symlink('host.local-999991', lockPath);
    await fs.writeFile(sockPath, '');

    // Live PID check returns false -> lock must be preserved.
    const preserved = await cleanupStaleChromiumSingletonLock(dir, () => false);
    assert.equal(preserved, false);
    assert.equal(await fs.readlink(lockPath), 'host.local-999991');

    // Confirmed dead PID check returns true -> stale lock and socket are removed.
    const cleaned = await cleanupStaleChromiumSingletonLock(dir, (pid) => pid === 999991);
    assert.equal(cleaned, true);
    await assert.rejects(() => fs.lstat(lockPath));
    await assert.rejects(() => fs.lstat(sockPath));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('resolveHostAddressesCached deduplicates concurrent DNS lookups and enforces timeout', async () => {
  clearUrlPolicyCache();
  let calls = 0;
  const lookupImpl = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 25));
    return [{ address: '93.184.216.34', family: 4 }];
  };
  const [a, b, c] = await Promise.all([
    resolveHostAddressesCached('Example.COM.', { lookupImpl }),
    resolveHostAddressesCached('example.com', { lookupImpl }),
    resolveHostAddressesCached('EXAMPLE.com', { lookupImpl })
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(a, ['93.184.216.34']);
  assert.deepEqual(b, ['93.184.216.34']);
  assert.deepEqual(c, ['93.184.216.34']);

  // Timeout check for hanging DNS resolver
  await assert.rejects(
    () => resolveHostAddressesCached('slow-timeout-host.invalid', {
      timeoutMs: 60,
      lookupImpl: () => new Promise(() => {})
    }),
    /DNS lookup timed out/i
  );
  clearUrlPolicyCache();
});

test('classifyBrowserNavigationInput keeps dotted filenames and versions as searches while normalizing URLs', () => {
  assert.deepEqual(classifyBrowserNavigationInput('github.com/ikbal-causyne'), {
    kind: 'url',
    url: 'https://github.com/ikbal-causyne'
  });
  assert.deepEqual(classifyBrowserNavigationInput('localhost:3000/api'), {
    kind: 'url',
    url: 'http://localhost:3000/api'
  });
  assert.equal(classifyBrowserNavigationInput('node.js').kind, 'search');
  assert.equal(classifyBrowserNavigationInput('package.json').kind, 'search');
  assert.equal(classifyBrowserNavigationInput('v1.20.138').kind, 'search');
  assert.equal(classifyBrowserNavigationInput('1.2.3').kind, 'search');
  assert.equal(classifyBrowserNavigationInput('best mechanical keyboard').kind, 'search');
});

test('navigation error helpers identify recoverable aborts and timeouts', () => {
  assert.equal(isRecoverableNavigationAbortError(new Error('page.goto: net::ERR_ABORTED at https://example.com')), true);
  assert.equal(isRecoverableNavigationAbortError(new Error('Navigation interrupted by another navigation')), true);
  assert.equal(isRecoverableNavigationAbortError(new Error('net::ERR_NAME_NOT_RESOLVED')), false);

  assert.equal(isNavigationTimeoutError(new Error('page.goto: Timeout 30000ms exceeded.')), true);
  assert.equal(isNavigationTimeoutError(new Error('Navigation timed out waiting for load')), true);
  assert.equal(isNavigationTimeoutError(new Error('net::ERR_CONNECTION_REFUSED')), false);
});

test('ARIA snapshot parser preserves escaped quotes and annotates refs accurately', () => {
  const snapshot = [
    '- button "Say \\"Hello\\" now"',
    '- textbox "Search: products \\\\ deals"'
  ].join('\n');
  const refs = parseAriaRefs(snapshot);
  assert.equal(refs.size, 2);
  assert.equal(refs.get('e1')?.role, 'button');
  assert.equal(refs.get('e1')?.name, 'Say "Hello" now');
  assert.equal(refs.get('e2')?.role, 'textbox');
  assert.equal(refs.get('e2')?.name, 'Search: products \\ deals');

  const annotated = annotateAriaSnapshot(snapshot, refs);
  assert.match(annotated, /\[e1\]/);
  assert.match(annotated, /\[e2\]/);
});

test('searchPublicWeb safely follows same-engine redirects and falls back to DuckDuckGo Lite', async () => {
  const liteHtml = `
    <table>
      <tr>
        <td><a class="result-link" href="https://example.org/docs">Example Docs</a></td>
      </tr>
      <tr>
        <td class="result-snippet">Official documentation snippet for testing.</td>
      </tr>
    </table>
  `;
  const parsedLite = parseDuckDuckGoLite(liteHtml);
  assert.equal(parsedLite.length, 1);
  assert.equal(parsedLite[0]?.url, 'https://example.org/docs');
  assert.equal(parsedLite[0]?.title, 'Example Docs');

  const parseHttpsHost = (raw: string): string => {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' ? parsed.hostname.toLowerCase() : '';
  };

  const seenUrls: string[] = [];
  const results = await searchPublicWeb('causyne browser test', {
    fetchImpl: (async (input: string | URL) => {
      const url = String(input);
      seenUrls.push(url);
      const host = parseHttpsHost(url);
      if (host === 'html.duckduckgo.com') {
        // Simulate same-engine HTTPS redirect followed by empty HTML
        if (seenUrls.filter((u) => parseHttpsHost(u) === 'html.duckduckgo.com').length === 1) {
          return new Response('', {
            status: 302,
            headers: { location: 'https://html.duckduckgo.com/html/?q=causyne+browser+test&kl=wt-wt' }
          });
        }
        return new Response('<html><body>No results</body></html>', { status: 200 });
      }
      if (host === 'bing.com' || host === 'www.bing.com') {
        return new Response('<rss><channel></channel></rss>', { status: 200 });
      }
      if (host === 'lite.duckduckgo.com') {
        return new Response(liteHtml, { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch
  });

  assert.equal(results.length, 1);
  assert.equal(results[0]?.url, 'https://example.org/docs');
  assert.ok(seenUrls.some((u) => new URL(u).searchParams.get('kl') === 'wt-wt'), 'must follow same-engine redirect');
  assert.ok(seenUrls.some((u) => parseHttpsHost(u) === 'lite.duckduckgo.com'), 'must fall back to DuckDuckGo Lite');
});

test('inline browser_screenshot avoids workspace file clutter and schemeless URLs pass sandbox without weakening SSRF blocks', async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'causyne-browser-sandbox-'));
  try {
    const inlineCall = selfRepairToolCall({
      name: 'browser_screenshot',
      arguments: {}
    }, undefined, { cwd: workspace });
    const inlineAction = (inlineCall.args.actions as Array<Record<string, unknown>>)[0];
    assert.equal(inlineAction?.type, 'screenshot');
    assert.equal(inlineAction?.inline, true);
    assert.equal(inlineAction?.outputFile, undefined);

    const sandbox = new Sandbox({ workspaceRoot: workspace });
    assert.equal(sandbox.validate('browser_act', inlineCall.args).risk, 'safe');

    // Schemeless public and loopback URLs normalize and validate cleanly.
    const publicGoto = selfRepairToolCall({
      name: 'browser_act',
      arguments: { actions: [{ type: 'goto', url: 'github.com/ikbal-causyne' }] }
    }, undefined, { cwd: workspace });
    assert.equal((publicGoto.args.actions as Array<Record<string, unknown>>)[0]?.url, 'https://github.com/ikbal-causyne');
    assert.equal(sandbox.validate('browser_act', publicGoto.args).allowed, true);

    const directSchemeless = validateBrowserActSandbox(
      { actions: [{ type: 'goto', url: 'localhost:3000/app' }] },
      workspace,
      (url) => sandbox.isInternalUrl(url, { allowLoopback: true }),
      (p) => sandbox.isPathAllowed(p)
    );
    assert.equal(directSchemeless.allowed, true);

    // Private IPs and dangerous schemes remain strictly forbidden.
    for (const blockedUrl of ['169.254.169.254/latest/meta-data', '192.168.1.1', 'file:///etc/passwd', 'javascript:alert(1)']) {
      const verdict = validateBrowserActSandbox(
        { actions: [{ type: 'goto', url: blockedUrl }] },
        workspace,
        (url) => sandbox.isInternalUrl(url, { allowLoopback: true }),
        (p) => sandbox.isPathAllowed(p)
      );
      assert.equal(verdict.allowed, false, `${blockedUrl} must stay forbidden`);
      assert.equal(verdict.risk, 'forbidden');
    }
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test('browser MCP tool schema exposes interact options and routesBrowser classifies errors accurately', async () => {
  const interactTool = CAUSYNE_BROWSER_MCP_TOOLS.find((t) => t.name === 'browser_interact');
  assert.ok(interactTool);
  const props = interactTool.inputSchema.properties as Record<string, unknown>;
  assert.ok('submit' in props);
  assert.ok('pressEnter' in props);
  assert.ok('doubleClick' in props);
  assert.ok('button' in props);

  const capMapped = classifyBrowserRouteError(new BrowserCapabilityError('No Chromium found', true));
  assert.equal(capMapped.status, 503);
  assert.equal(capMapped.body.requiresConsent, true);

  const batchMapped = classifyBrowserRouteError(new BrowserBatchError(new Error('timeout'), [], 0, 'goto'));
  assert.equal(batchMapped.status, 502);
  assert.equal(batchMapped.body.failedActionType, 'goto');

  const invalidMapped = classifyBrowserRouteError(new Error('Invalid URL provided'));
  assert.equal(invalidMapped.status, 400);

  // Verify JSON-RPC error envelope on missing required argument
  const rpcReply = await handleBrowserMcpRpc({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: { name: 'browser_navigate', arguments: { action: 'search' } }
  }, { workspaceRoot: process.cwd(), version: '1.0.0' });
  assert.ok(rpcReply && 'result' in rpcReply);
  const resObj = rpcReply.result as { isError?: boolean };
  assert.equal(resObj.isError, true);
});

test('CausyneBrowser recovers from navigation timeout when DOM already rendered interactive content', async () => {
  let currentUrl = 'about:blank';
  const fakePage = {
    url: () => currentUrl,
    title: async () => 'Rendered Shop',
    isClosed: () => false,
    setDefaultTimeout: () => {},
    setDefaultNavigationTimeout: () => {},
    viewportSize: () => ({ width: 1280, height: 800 }),
    on: () => {},
    goto: async (url: string) => {
      currentUrl = url;
      throw new Error('page.goto: Timeout 30000ms exceeded.');
    },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    evaluate: async (expr: unknown) => {
      const s = String(expr);
      if (s.includes('document.readyState')) return true;
      if (s.includes('requestAnimationFrame')) return true;
      if (s.includes('MutationObserver')) return { settled: true, quietMs: 80, elapsedMs: 100 };
      return 'Shop products loaded';
    },
    locator: () => ({ first: () => ({}) }),
    keyboard: { press: async () => {}, type: async () => {} },
    mouse: { wheel: async () => {}, click: async () => {} },
    screenshot: async () => Buffer.from(''),
    close: async () => {}
  };
  const fakeSession = {
    pages: () => [fakePage],
    newPage: async () => fakePage,
    route: async () => {},
    on: () => {},
    close: async () => {}
  };
  const tmpWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), 'causyne-browser-timeout-'));
  const browser = new CausyneBrowser({
    workspace: tmpWorkspace,
    profileDirectory: path.join(tmpWorkspace, '.profile'),
    ensureBrowserCapability: async () => ({ ok: true }),
    resolveRuntime: () => ({
      installDirectory: '/fake/causyne-browser',
      resourceDirectory: '/fake/resources',
      source: 'environment'
    }),
    loadBrowserEngine: async () => ({ Camoufox: async () => fakeSession as never }),
    validateUrl: async (value: string) => new URL(value)
  });
  try {
    const res = await browser.run([{ type: 'goto', url: 'https://example.com/slow-tracker' }]);
    assert.equal(res.length, 1);
    assert.equal(res[0]?.url, 'https://example.com/slow-tracker');
    assert.equal(res[0]?.title, 'Rendered Shop');
  } finally {
    await browser.close();
    await fs.rm(tmpWorkspace, { recursive: true, force: true });
  }
});

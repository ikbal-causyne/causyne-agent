import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  createSession,
  getSession,
  saveSessionMessages
} from '../src/sessionJournal.js';
import { cleanUserText } from '../src/continuum/sanitizer.js';
import { getSessionFeedback } from '../src/web/server/messageFeedback.js';
import { extractSessionDisplayMessages } from '../src/web/server/sessionTranscript.js';
import { startSkybridgeServer } from '../src/web/skybridgeServer.js';
import { parseMarkdownBlocks, toSafeExternalHref } from '../src/web/client/markdownParse.js';

function rawHttpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method || 'GET',
        path: options.path,
        headers: options.headers || {}
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('Chat UX Redesign, Incremental Markdown & Session Fork/Feedback APIs', () => {
  test('POST /api/sessions/:id/fork creates a truncated workspace branch and isolates permissions/feedback', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-fork-ws-'));
    const otherWs = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-fork-other-'));
    const handle = await startSkybridgeServer({
      workspaceRoot: tmpWs,
      port: 0,
      loopFactory: () => ({ async run() {} })
    });

    try {
      const authHeaders = { Authorization: `Bearer ${handle.token}` };
      const sess = createSession(tmpWs, 'Multi-turn Architecture Session', false);
      saveSessionMessages(sess.id, [
        { role: 'user', content: 'Inspect repo structure' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'tc_1', function: { name: 'fs_list', arguments: JSON.stringify({ path: '.' }) } }]
        },
        { role: 'tool', tool_call_id: 'tc_1', content: JSON.stringify({ output: 'src/ README.md' }) },
        { role: 'assistant', content: 'Turn 1 complete: repository has src and README.md.' },
        { role: 'user', content: 'Second question that should be omitted on early fork' },
        { role: 'assistant', content: 'Turn 2 answer.' }
      ]);

      const unauthFork = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(sess.id)}/fork`,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upToMessageIndex: 3 })
      });
      assert.equal(unauthFork.status, 401);

      const badIdxRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(sess.id)}/fork`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ upToMessageIndex: -2 })
      });
      assert.equal(badIdxRes.status, 400);

      const display = extractSessionDisplayMessages(getSession(sess.id)!.messages);
      assert.equal(display.length, 4);
      assert.equal(display[1]?.role, 'assistant');
      assert.equal(display[1]?.sourceMessageIndex, 3);

      const forkRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(sess.id)}/fork`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ upToMessageIndex: display[1]!.sourceMessageIndex })
      });
      assert.equal(forkRes.status, 201);
      const forkPayload = JSON.parse(forkRes.body) as any;
      assert.equal(forkPayload.ok, true);
      assert.equal(forkPayload.forkedFrom, sess.id);
      assert.match(forkPayload.session.id, /^s_/);
      assert.notEqual(forkPayload.session.id, sess.id);
      assert.equal(forkPayload.session.messageCount, 4);
      assert.equal(forkPayload.session.messages.length, 2);
      assert.match(forkPayload.session.messages[1].content, /Turn 1 complete/);

      // Original session remains untouched
      assert.equal(getSession(sess.id)?.messages.length, 6);

      // Cross-workspace session fork attempt is rejected with 404
      const foreign = createSession(otherWs, 'Other Workspace', false);
      const foreignRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(foreign.id)}/fork`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      assert.equal(foreignRes.status, 404);
    } finally {
      await handle.close();
      fs.rmSync(tmpWs, { recursive: true, force: true });
      fs.rmSync(otherWs, { recursive: true, force: true });
    }
  });

  test('POST /api/sessions/:id/feedback persists ratings, hydrates GET /api/sessions/:id, and clears on DELETE', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-fb-ws-'));
    const handle = await startSkybridgeServer({
      workspaceRoot: tmpWs,
      port: 0,
      loopFactory: (sink, _taskId, prompt) => ({
        async run() {
          sink.send(JSON.stringify({ type: 'agent_chunk', delta: `Answer to: ${prompt}` }));
        }
      })
    });

    try {
      const authHeaders = { Authorization: `Bearer ${handle.token}` };
      const created = createSession(tmpWs, 'Feedback Test Session', false);

      // Live chat run returns displayIndex & sourceMessageIndex on `done`
      const chatRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/chat',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: created.id, prompt: 'Explain capability bar' })
      });
      assert.equal(chatRes.status, 200);
      const frames = chatRes.body.trim().split('\n').map((l) => JSON.parse(l));
      const doneFrame = frames.find((f) => f.type === 'done');
      assert.ok(doneFrame);
      assert.equal(doneFrame.sessionId, created.id);
      assert.equal(doneFrame.displayIndex, 1);
      assert.equal(doneFrame.sourceMessageIndex, 1);

      // Reject invalid rating & out-of-range messageIndex
      const badRating = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(created.id)}/feedback`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIndex: 1, rating: 'invalid' })
      });
      assert.equal(badRating.status, 400);

      const badIdx = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(created.id)}/feedback`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIndex: 99, rating: 'up' })
      });
      assert.equal(badIdx.status, 400);

      // Record 'up' rating
      const upRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(created.id)}/feedback`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIndex: 1, rating: 'up' })
      });
      assert.equal(upRes.status, 200);
      assert.equal(JSON.parse(upRes.body).rating, 'up');

      // Hydrated via GET /api/sessions/:id
      const detailUp = await rawHttpRequest({
        port: handle.port,
        path: `/api/sessions/${encodeURIComponent(created.id)}`,
        headers: authHeaders
      });
      assert.equal(detailUp.status, 200);
      const parsedUp = JSON.parse(detailUp.body) as any;
      assert.equal(parsedUp.session.messages[1].feedback, 'up');
      assert.equal(parsedUp.session.messages[1].sourceMessageIndex, 1);

      // Switch to 'down' then clear with null
      const downRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(created.id)}/feedback`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIndex: 1, rating: 'down' })
      });
      assert.equal(downRes.status, 200);
      assert.deepEqual(getSessionFeedback(created.id), { 1: 'down' });

      const clearRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(created.id)}/feedback`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIndex: 1, rating: null })
      });
      assert.equal(clearRes.status, 200);
      assert.deepEqual(getSessionFeedback(created.id), {});

      // Deleting session purges persisted feedback
      await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(created.id)}/feedback`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIndex: 1, rating: 'up' })
      });
      assert.deepEqual(getSessionFeedback(created.id), { 1: 'up' });
      const delRes = await rawHttpRequest({
        port: handle.port,
        method: 'DELETE',
        path: `/api/sessions/${encodeURIComponent(created.id)}`,
        headers: authHeaders
      });
      assert.equal(delRes.status, 200);
      assert.deepEqual(getSessionFeedback(created.id), {});
    } finally {
      await handle.close();
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  test('Incremental markdown parser separates structured bold items, Unicode bullets, tasks, and open fences cleanly', () => {
    const wallRegressionSource = [
      '**Code & files** — read/write/edit files, repo maps',
      '**Shell & git** — run commands, isolated worktrees',
      '**Web** — live shared browser, screenshots'
    ].join('\n');
    const blocks = parseMarkdownBlocks(wallRegressionSource);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0]?.kind, 'paragraph');
    if (blocks[0]?.kind === 'paragraph') {
      assert.equal(blocks[0].segments.length, 3);
      assert.match(blocks[0].segments[1] ?? '', /^\*\*Shell & git\*\*/);
    }

    const richDoc = [
      '# Title',
      '',
      '• First Unicode item',
      '• Second Unicode item',
      '',
      '- [x] Completed check',
      '- [ ] Pending check',
      '',
      '```ts',
      'const value = 42;'
    ].join('\n');
    const richBlocks = parseMarkdownBlocks(richDoc);
    assert.equal(richBlocks[0]?.kind, 'heading');
    assert.equal(richBlocks[1]?.kind, 'list');
    assert.equal(richBlocks[2]?.kind, 'list');
    if (richBlocks[2]?.kind === 'list') {
      assert.equal(richBlocks[2].items[0]?.checked, true);
      assert.equal(richBlocks[2].items[1]?.checked, false);
    }
    assert.equal(richBlocks[3]?.kind, 'code');
    if (richBlocks[3]?.kind === 'code') {
      assert.equal(richBlocks[3].closed, false);
      assert.equal(richBlocks[3].lang, 'ts');
    }
  });

  test('Web chat client/CSS enforces single assistant mark, removes orphan cursor dot, and wires icon actions', () => {
    const turnViewTs = fs.readFileSync(path.join(process.cwd(), 'src/web/client/turnView.ts'), 'utf8');
    const markdownTs = fs.readFileSync(path.join(process.cwd(), 'src/web/client/markdown.ts'), 'utf8');
    const threadCss = fs.readFileSync(path.join(process.cwd(), 'src/web/styles/thread.css'), 'utf8');
    const agentCss = fs.readFileSync(path.join(process.cwd(), 'src/web/styles/agent.css'), 'utf8');
    const shellCss = fs.readFileSync(path.join(process.cwd(), 'src/web/styles/shell.css'), 'utf8');

    // Single live looping aperture indicator with shimmer label and elapsed clock
    assert.match(turnViewTs, /turn-live-mark/);
    assert.match(turnViewTs, /turn-live-clock/);
    assert.match(turnViewTs, /turn-live-dot/);
    assert.match(turnViewTs, /action:\s*'copy'/);
    assert.match(turnViewTs, /action:\s*'like'/);
    assert.match(turnViewTs, /action:\s*'dislike'/);
    assert.match(turnViewTs, /action:\s*'fork'/);
    assert.match(turnViewTs, /action:\s*'retry'/);
    assert.match(turnViewTs, /action:\s*'canvas'/);

    // No orphan floating streaming-cursor dot or innerHTML
    assert.ok(!markdownTs.includes('streaming-cursor'));
    assert.ok(!markdownTs.includes('innerHTML'));
    assert.ok(!turnViewTs.includes('innerHTML'));
    assert.ok(!agentCss.includes('.streaming-cursor'));

    // Smooth word reveal & calm non-wobbling CSS
    assert.match(threadCss, /stream-word-in/);
    assert.match(agentCss, /\.msg-action-icon-btn/);
    assert.ok(!shellCss.includes('.turn-live-mark'));
    assert.ok(!shellCss.includes('scale(1.03)'));
  });

  test('Markdown blocks handle tables, blockquotes, nested lists, safe links, and sanitizer preserves Unicode with nested tags', () => {
    const doc = [
      '> Line 1',
      '> Line 2',
      '',
      '| Name | Role |',
      '| ---- | ---- |',
      '| Alex | Dev  |',
      '',
      '3. Third ordered item',
      '  - Nested child item',
      '4. Fourth ordered item'
    ].join('\n');
    const blocks = parseMarkdownBlocks(doc);
    assert.equal(blocks[0]?.kind, 'blockquote');
    assert.equal(blocks[1]?.kind, 'table');
    if (blocks[1]?.kind === 'table') {
      assert.deepEqual(blocks[1].headers, ['Name', 'Role']);
      assert.deepEqual(blocks[1].rows, [['Alex', 'Dev']]);
    }
    assert.equal(blocks[2]?.kind, 'list');
    if (blocks[2]?.kind === 'list') {
      assert.equal(blocks[2].ordered, true);
      assert.equal(blocks[2].start, 3);
      assert.equal(blocks[2].items[0]?.children.length, 1);
    }

    assert.equal(toSafeExternalHref('javascript:alert(1)'), null);
    assert.equal(toSafeExternalHref('data:text/html,hi'), null);
    assert.equal(toSafeExternalHref('https://causyne.com/docs'), 'https://causyne.com/docs');

    assert.equal(
      cleanUserText('İstanbul <user_<USER_REQUEST>request>修复代码</USER_REQUEST>'),
      'İstanbul 修复代码'
    );
  });
});

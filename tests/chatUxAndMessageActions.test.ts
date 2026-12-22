import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  beginTask as beginCheckpointTask,
  captureBeforeMutation
} from '../src/checkpoints.js';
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
import { extractLoopbackUrls, parseWorkspaceFileHref } from '../src/web/client/validators.js';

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

    // Smooth word reveal, in-place tail reconciliation, and zero-jitter streaming pipeline
    assert.match(threadCss, /stream-word-in/);
    assert.match(threadCss, /overflow-anchor:\s*none/);
    assert.match(threadCss, /contain:\s*layout style/);
    assert.match(markdownTs, /function patchElementChildrenInPlace/);
    assert.match(markdownTs, /md-link-pending/);
    assert.match(turnViewTs, /function sealActiveProseSegment/);
    assert.match(turnViewTs, /function ensureActiveProseSegment/);
    const smootherTs = fs.readFileSync(path.join(process.cwd(), 'src/web/client/streamSmoother.ts'), 'utf8');
    const stateTs = fs.readFileSync(path.join(process.cwd(), 'src/web/client/state.ts'), 'utf8');
    const chatStreamTs = fs.readFileSync(path.join(process.cwd(), 'src/web/client/chatStream.ts'), 'utf8');
    assert.match(smootherTs, /Math\.min\(0\.05/);
    assert.match(stateTs, /function scheduleThreadViewportSync/);
    assert.match(chatStreamTs, /assistant\.setText\(ev\.content, Boolean\(ev\.streaming\), ev\.streamId \?\? null\)/);
    assert.match(agentCss, /\.msg-action-icon-btn/);
    assert.ok(!turnViewTs.includes('assistant-avatar'));
    assert.ok(!threadCss.includes('.assistant-avatar'));
    assert.match(threadCss, /causyne-rotor-breathe/);
    assert.match(shellCss, /rotate\(60deg\)/);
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

  test('GET /api/checkpoints and POST /api/checkpoints/undo|redo isolate workspaces and support clean Undo -> Redo -> Undo cycles', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-cp-ws-'));
    const otherWs = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-cp-other-'));
    const targetFile = path.join(tmpWs, 'app.txt');
    const foreignFile = path.join(otherWs, 'foreign.txt');
    fs.writeFileSync(targetFile, 'original-v1\n', 'utf8');
    fs.writeFileSync(foreignFile, 'foreign-v1\n', 'utf8');

    const handle = await startSkybridgeServer({
      workspaceRoot: tmpWs,
      port: 0,
      loopFactory: () => ({ async run() {} })
    });

    try {
      const authHeaders = { Authorization: `Bearer ${handle.token}` };
      const sess = createSession(tmpWs, 'Checkpoint Undo Session', false);

      // Record a foreign workspace checkpoint to verify strict workspace isolation
      const foreignTaskId = `task_foreign_${Date.now().toString(36)}`;
      await beginCheckpointTask({ taskId: foreignTaskId, prompt: 'Edit foreign file', workspaceRoots: [otherWs] });
      captureBeforeMutation('fs_write', { path: foreignFile }, { taskId: foreignTaskId });
      fs.writeFileSync(foreignFile, 'foreign-v2\n', 'utf8');

      // Record a workspace checkpoint in tmpWs
      const localTaskId = `task_local_${Date.now().toString(36)}`;
      await beginCheckpointTask({
        taskId: localTaskId,
        prompt: 'Update app greeting',
        sessionId: sess.id,
        workspaceRoots: [tmpWs]
      });
      captureBeforeMutation('fs_write', { path: targetFile }, { taskId: localTaskId });
      fs.writeFileSync(targetFile, 'updated-v2\n', 'utf8');

      const cpListRes = await rawHttpRequest({
        port: handle.port,
        path: '/api/checkpoints',
        headers: authHeaders
      });
      assert.equal(cpListRes.status, 200);
      const cpList = JSON.parse(cpListRes.body) as any;
      assert.equal(cpList.ok, true);
      assert.equal(cpList.canUndo, true);
      assert.equal(cpList.canRedo, false);
      assert.ok(cpList.undoable.some((item: any) => item.taskId === localTaskId));
      assert.ok(!cpList.undoable.some((item: any) => item.taskId === foreignTaskId));

      // Cross-workspace taskId undo must be rejected with 404
      const foreignUndo = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/checkpoints/undo',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: foreignTaskId, dryRun: false, scope: 'code' })
      });
      assert.equal(foreignUndo.status, 404);
      assert.equal(fs.readFileSync(foreignFile, 'utf8'), 'foreign-v2\n');

      // Dry-run undo previews app.txt without modifying disk
      const dryUndo = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/checkpoints/undo',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true, scope: 'code' })
      });
      assert.equal(dryUndo.status, 200);
      const dryUndoData = JSON.parse(dryUndo.body) as any;
      assert.equal(dryUndoData.dryRun, true);
      assert.ok(dryUndoData.results.some((r: any) => r.path === 'app.txt' && r.action === 'would restore'));
      assert.equal(fs.readFileSync(targetFile, 'utf8'), 'updated-v2\n');

      // Execute Undo restores original-v1 on disk and enables Redo
      const execUndo = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/checkpoints/undo',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false, scope: 'code' })
      });
      assert.equal(execUndo.status, 200);
      const execUndoData = JSON.parse(execUndo.body) as any;
      assert.equal(execUndoData.ok, true);
      assert.equal(fs.readFileSync(targetFile, 'utf8'), 'original-v1\n');
      assert.equal(execUndoData.checkpoints.canRedo, true);

      // Execute Redo reapplies updated-v2 and empties redo stack cleanly (no stale undo_ marker pollution)
      const execRedo = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/checkpoints/redo',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false, scope: 'code' })
      });
      assert.equal(execRedo.status, 200);
      const execRedoData = JSON.parse(execRedo.body) as any;
      assert.equal(execRedoData.ok, true);
      assert.equal(fs.readFileSync(targetFile, 'utf8'), 'updated-v2\n');
      assert.equal(execRedoData.checkpoints.canUndo, true);
      assert.equal(execRedoData.checkpoints.canRedo, false);

      // Second Undo still works after Undo -> Redo cycle
      const secondUndo = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/checkpoints/undo',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false, scope: 'code' })
      });
      assert.equal(secondUndo.status, 200);
      assert.equal(fs.readFileSync(targetFile, 'utf8'), 'original-v1\n');
    } finally {
      await handle.close();
      fs.rmSync(tmpWs, { recursive: true, force: true });
      fs.rmSync(otherWs, { recursive: true, force: true });
    }
  });

  test('POST /api/sessions/:id/rewind truncates history, prunes stale feedback, optionally restores files, and blocks active runs', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-rewind-ws-'));
    const editedFile = path.join(tmpWs, 'feature.ts');
    fs.writeFileSync(editedFile, 'export const v = 1;\n', 'utf8');

    let releaseActiveRun: (() => void) | null = null;
    const handle = await startSkybridgeServer({
      workspaceRoot: tmpWs,
      port: 0,
      loopFactory: (sink) => ({
        async run() {
          sink.send(JSON.stringify({ type: 'status', message: 'Holding active run' }));
          await new Promise<void>((resolve) => {
            releaseActiveRun = resolve;
          });
        }
      })
    });

    try {
      const authHeaders = { Authorization: `Bearer ${handle.token}` };
      const sess = createSession(tmpWs, 'Rewind Test Session', false);
      saveSessionMessages(sess.id, [
        { role: 'user', content: 'First prompt kept' },
        { role: 'assistant', content: 'First answer kept' },
        { role: 'user', content: 'Edit feature constant to version 2' },
        { role: 'assistant', content: 'Updated feature.ts to version 2.' }
      ]);

      // Rate both assistant replies so we can verify feedback beyond rewind index is pruned
      await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(sess.id)}/feedback`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIndex: 1, rating: 'up' })
      });
      await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(sess.id)}/feedback`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIndex: 3, rating: 'down' })
      });
      assert.deepEqual(getSessionFeedback(sess.id), { 1: 'up', 3: 'down' });

      // Record checkpoint linked to Turn 2
      const turn2TaskId = `task_rewind_${Date.now().toString(36)}`;
      await beginCheckpointTask({
        taskId: turn2TaskId,
        prompt: 'Edit feature constant to version 2',
        sessionId: sess.id,
        workspaceRoots: [tmpWs]
      });
      captureBeforeMutation('fs_write', { path: editedFile }, { taskId: turn2TaskId });
      fs.writeFileSync(editedFile, 'export const v = 2;\n', 'utf8');

      // Dry-run preview before Turn 2 shows affected file and rewoundPrompt without mutating
      const previewRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(sess.id)}/rewind`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ beforeMessageIndex: 2, dryRun: true, scope: 'both' })
      });
      assert.equal(previewRes.status, 200);
      const preview = JSON.parse(previewRes.body) as any;
      assert.equal(preview.ok, true);
      assert.equal(preview.removedCount, 2);
      assert.equal(preview.rewoundPrompt, 'Edit feature constant to version 2');
      assert.ok(preview.filePreview.some((f: any) => f.path === 'feature.ts'));
      assert.equal(fs.readFileSync(editedFile, 'utf8'), 'export const v = 2;\n');

      // Execute rewind with scope: 'both' restores feature.ts, truncates session, and prunes index 3 feedback
      const rewindRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(sess.id)}/rewind`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ beforeMessageIndex: 2, dryRun: false, scope: 'both' })
      });
      assert.equal(rewindRes.status, 200);
      const rewound = JSON.parse(rewindRes.body) as any;
      assert.equal(rewound.ok, true);
      assert.equal(rewound.keepCount, 2);
      assert.equal(rewound.removedCount, 2);
      assert.equal(rewound.rewoundPrompt, 'Edit feature constant to version 2');
      assert.equal(rewound.session.messages.length, 2);
      assert.equal(fs.readFileSync(editedFile, 'utf8'), 'export const v = 1;\n');
      assert.deepEqual(getSessionFeedback(sess.id), { 1: 'up' });

      // While a run is active on this session, rewind must reject with 409 Conflict
      const activeReq = http.request({
        host: '127.0.0.1',
        port: handle.port,
        method: 'POST',
        path: '/api/chat',
        headers: { ...authHeaders, 'Content-Type': 'application/json' }
      });
      activeReq.write(JSON.stringify({ sessionId: sess.id, prompt: 'Hold open run' }));
      activeReq.end();
      await new Promise((r) => setTimeout(r, 80));

      const conflictRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(sess.id)}/rewind`,
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ beforeMessageIndex: 0, dryRun: false, scope: 'conversation' })
      });
      assert.equal(conflictRes.status, 409);

      if (releaseActiveRun) (releaseActiveRun as () => void)();
      activeReq.destroy();

      // Verify GUI Undo, Redo, Rewind, and Fork controls exist cleanly without innerHTML
      const diffPanelTs = fs.readFileSync(path.join(process.cwd(), 'src/web/client/diffPanel.ts'), 'utf8');
      const sessionsTs = fs.readFileSync(path.join(process.cwd(), 'src/web/client/sessions.ts'), 'utf8');
      const studioTplTs = fs.readFileSync(path.join(process.cwd(), 'src/web/ui/studioTemplate.ts'), 'utf8');
      const mainTs = fs.readFileSync(path.join(process.cwd(), 'src/web/client/main.ts'), 'utf8');
      const cliPanelTs = fs.readFileSync(path.join(process.cwd(), 'src/web/client/cliPanel.ts'), 'utf8');
      const fileTreeTs = fs.readFileSync(path.join(process.cwd(), 'src/web/client/fileTreePanel.ts'), 'utf8');
      const studioCss = fs.readFileSync(path.join(process.cwd(), 'src/web/styles/studio.css'), 'utf8');
      assert.match(studioTplTs, /id="diff-undo-btn"/);
      assert.match(studioTplTs, /id="diff-redo-btn"/);
      assert.match(studioTplTs, /id="diff-checkpoint-bar"/);
      assert.match(diffPanelTs, /\/api\/checkpoints\/undo/);
      assert.match(diffPanelTs, /\/api\/checkpoints\/redo/);
      assert.match(diffPanelTs, /\/api\/diff\/revert/);
      assert.match(diffPanelTs, /export function isCheckpointPreviewBarOpen/);
      assert.match(mainTs, /isInlineCommentPopoverOpen\(\)/);
      assert.match(mainTs, /isCheckpointPreviewBarOpen\(\)/);
      assert.match(cliPanelTs, /onWorkspaceStateChanged/);
      assert.match(fileTreeTs, /ensureWorkspaceSearchPrefsLoaded/);
      assert.match(sessionsTs, /Rename conversation/);
      assert.match(sessionsTs, /Delete conversation/);
      assert.match(studioCss, /:root\[data-theme="light"\] \.diff-revert-btn:hover/);
      assert.match(sessionsTs, /data-session-action|dataset\.sessionAction\s*=\s*'fork'/);
      assert.ok(!diffPanelTs.includes('innerHTML'));
      assert.ok(!sessionsTs.includes('innerHTML'));
    } finally {
      if (releaseActiveRun) (releaseActiveRun as () => void)();
      await handle.close();
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  test('Full-tree Undo/Redo reverts shell/ACP unannounced drift and POST /api/diff/revert discards single files safely with Undo recovery', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-fullundo-ws-'));
    execFileSync('git', ['init', '-q'], { cwd: tmpWs });
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: tmpWs });
    execFileSync('git', ['config', 'user.email', 'test@causyne.local'], { cwd: tmpWs });
    execFileSync('git', ['config', 'user.name', 'Causyne Test'], { cwd: tmpWs });
    const trackedFile = path.join(tmpWs, 'tracked.ts');
    const createdFile = path.join(tmpWs, 'generated.ts');
    fs.writeFileSync(trackedFile, 'export const state = "head";\n', 'utf8');
    execFileSync('git', ['add', 'tracked.ts'], { cwd: tmpWs });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: tmpWs });

    const handle = await startSkybridgeServer({
      workspaceRoot: tmpWs,
      port: 0,
      loopFactory: () => ({ async run() {} })
    });

    try {
      const authHeaders = { Authorization: `Bearer ${handle.token}` };
      const sess = createSession(tmpWs, 'Shell and ACP Drift Session', false);

      // Start checkpoint WITHOUT any captureBeforeMutation calls (simulates shell_exec / terminal_pty / ACP peer direct writes)
      const driftTaskId = `task_drift_${Date.now().toString(36)}`;
      await beginCheckpointTask({
        taskId: driftTaskId,
        prompt: 'Run generator script and edit tracked.ts',
        sessionId: sess.id,
        workspaceRoots: [tmpWs]
      });
      fs.writeFileSync(trackedFile, 'export const state = "shell-edited";\n', 'utf8');
      fs.writeFileSync(createdFile, 'export const generated = true;\n', 'utf8');

      // Dry-run Undo defaults to full=true and surfaces BOTH shell-edited and newly created files
      const dryRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/checkpoints/undo',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true, scope: 'code' })
      });
      assert.equal(dryRes.status, 200);
      const dryData = JSON.parse(dryRes.body) as any;
      assert.equal(dryData.ok, true);
      assert.ok(dryData.results.some((r: any) => r.path === 'tracked.ts' && r.action === 'would restore'));
      assert.ok(dryData.results.some((r: any) => r.path === 'generated.ts' && r.action === 'would remove'));

      // Execute full Undo: restores tracked.ts AND removes generated.ts
      const undoRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/checkpoints/undo',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false, scope: 'code' })
      });
      assert.equal(undoRes.status, 200);
      assert.equal(fs.readFileSync(trackedFile, 'utf8'), 'export const state = "head";\n');
      assert.equal(fs.existsSync(createdFile), false);

      // Execute full Redo: reapplies shell-edited tracked.ts AND recreates generated.ts!
      const redoRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/checkpoints/redo',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false, scope: 'code' })
      });
      assert.equal(redoRes.status, 200);
      assert.equal(fs.readFileSync(trackedFile, 'utf8'), 'export const state = "shell-edited";\n');
      assert.equal(fs.existsSync(createdFile), true);
      assert.equal(fs.readFileSync(createdFile, 'utf8'), 'export const generated = true;\n');

      // Single-file diff revert rejects traversal and .git paths
      const badTraversal = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/diff/revert',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '../escape.txt', dryRun: false })
      });
      assert.equal(badTraversal.status, 400);

      const badGit = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/diff/revert',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '.git/config', dryRun: false })
      });
      assert.equal(badGit.status, 400);

      // Single-file diff revert restores tracked.ts to HEAD while leaving generated.ts untouched
      const revertTracked = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/diff/revert',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'tracked.ts', dryRun: false })
      });
      assert.equal(revertTracked.status, 200);
      const revPayload = JSON.parse(revertTracked.body) as any;
      assert.equal(revPayload.ok, true);
      assert.equal(revPayload.action, 'restored');
      assert.equal(fs.readFileSync(trackedFile, 'utf8').replace(/\r\n/g, '\n'), 'export const state = "head";\n');
      assert.equal(fs.existsSync(createdFile), true);

      // Because revert snapshots pre-revert bytes into checkpoints, Undo can recover tracked.ts!
      const recoverRevert = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/checkpoints/undo',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false, scope: 'code', full: false })
      });
      assert.equal(recoverRevert.status, 200);
      assert.equal(fs.readFileSync(trackedFile, 'utf8'), 'export const state = "shell-edited";\n');

      // Single-file diff revert on untracked created file removes it cleanly
      const revertUntracked = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/diff/revert',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'generated.ts', dryRun: false })
      });
      assert.equal(revertUntracked.status, 200);
      assert.equal(JSON.parse(revertUntracked.body).action, 'removed');
      assert.equal(fs.existsSync(createdFile), false);
    } finally {
      await handle.close();
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  test('validators strip trailing markdown punctuation from loopback URLs and normalize file://localhost paths', () => {
    const urls = extractLoopbackUrls(
      'Server ready at **http://localhost:3000/app** and `http://127.0.0.1:8080/health` or _http://[::1]:5173_.'
    );
    assert.deepEqual(urls, [
      'http://localhost:3000/app',
      'http://127.0.0.1:8080/health',
      'http://[::1]:5173/'
    ]);

    const parsed = parseWorkspaceFileHref('file://localhost/tmp/demo-ws/src/index.ts#L12-L20', '/tmp/demo-ws');
    assert.ok(parsed);
    assert.equal(parsed.relPath, 'src/index.ts');
    assert.equal(parsed.lineBadge, ':12-20');
  });

  test('Web Studio client guards network errors, button double-submit, terminal chrome, and context-menu focus', () => {
    const clientDir = path.resolve(process.cwd(), 'src/web/client');
    const modelSrc = fs.readFileSync(path.join(clientDir, 'modelPicker.ts'), 'utf8');
    const permSrc = fs.readFileSync(path.join(clientDir, 'permissionPresetsUi.ts'), 'utf8');
    const gameSrc = fs.readFileSync(path.join(clientDir, 'gameLauncherUi.ts'), 'utf8');
    const termSrc = fs.readFileSync(path.join(clientDir, 'terminalPanel.ts'), 'utf8');
    const browserSrc = fs.readFileSync(path.join(clientDir, 'browserPanel.ts'), 'utf8');
    const settingsSrc = fs.readFileSync(path.join(clientDir, 'settingsModal.ts'), 'utf8');
    const docSrc = fs.readFileSync(path.join(clientDir, 'documentPreview.ts'), 'utf8');
    const shellSrc = fs.readFileSync(path.join(clientDir, 'studioShell.ts'), 'utf8');

    assert.match(modelSrc, /dom\.wsNameEl\.title\s*=/);
    assert.match(modelSrc, /announceAlert\(err\?\.error \|\| 'Could not switch model/);
    assert.match(permSrc, /state\.defaultPermissionPreset = prevDefault/);
    assert.match(gameSrc, /if \(state\.gameLaunching \|\| !d/);
    assert.match(termSrc, /dom\.termSigintBtn\.disabled = !isRunning/);
    assert.match(browserSrc, /\^\(\?:localhost\|127\\\.0\\\.0\\\.1\|\\\[::1\\\]\)\(\?:\$\|\[:\/\?#\]\)/);
    assert.match(settingsSrc, /dom\.vaultSaveBtn\.disabled = true/);
    assert.match(docSrc, /if \(dom\.saveFileBtn\?\.disabled\) return;/);
    assert.match(shellSrc, /handleStudioContextMenuKeydown/);
  });
});

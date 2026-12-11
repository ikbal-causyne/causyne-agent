import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startSkybridgeServer } from '../src/web/skybridgeServer.js';
import { createRunFramePusher } from '../src/web/server/activeRuns.js';
import { IdempotencyLedger, hashIdempotencyPayload } from '../src/web/server/idempotencyLedger.js';
import { WorkspaceRegistry } from '../src/web/server/workspaceRegistry.js';
import type { SessionActiveRun, SkybridgeLoopFactory } from '../src/web/server/types.js';

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('Phase 0 Skybridge Multi-Client Hardening', () => {
  test('per-session standing approvals stay isolated across sessions, never leak into forks, and support revocation', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-p0-approvals-'));
    const scopeBySession = new Map<string, { grantAlways(t: string): void; isAlwaysAllowed(t: string): boolean }>();
    const releaseGates = new Map<string, ReturnType<typeof createDeferred<boolean>>>();

    const loopFactory: SkybridgeLoopFactory = (sink, _taskId, _prompt, opts) => {
      const sid = opts.sessionId || '';
      if (sid && opts.approvalScope) scopeBySession.set(sid, opts.approvalScope);
      const gate = createDeferred<boolean>();
      releaseGates.set(sid, gate);
      return {
        run: async () => {
          sink.send(JSON.stringify({
            type: 'approval_request',
            toolCallId: `tc_${sid}`,
            tool: 'sys_run',
            args: { command: 'echo ok' },
            risk: 'medium'
          }));
          const approved = await gate.promise;
          sink.send(JSON.stringify({
            type: 'agent_chunk',
            delta: approved ? 'approved' : 'denied'
          }));
        },
        resolveApproval: (_toolCallId, approved) => {
          gate.resolve(approved);
        },
        grantAlways: (toolName) => {
          opts.approvalScope?.grantAlways(toolName);
        }
      };
    };

    const server = await startSkybridgeServer({ workspaceRoot: tmp, port: 0, loopFactory });
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    };

    try {
      // Create Session A and Session B
      const sA = (await fetch(`${server.origin}/api/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Session A' })
      }).then((r) => r.json()) as any).session.id as string;

      const sB = (await fetch(`${server.origin}/api/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Session B' })
      }).then((r) => r.json()) as any).session.id as string;

      // Start chat in Session A (emits approval_request)
      const chatARes = await fetch(`${server.origin}/api/chat`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sessionId: sA, prompt: 'run command' })
      });
      assert.equal(chatARes.status, 200);

      // Wait briefly until Session A reports pending approval in GET /api/sessions/:id
      let sessionASnap: any = null;
      for (let i = 0; i < 40; i += 1) {
        sessionASnap = await fetch(`${server.origin}/api/sessions/${sA}`, { headers }).then((r) => r.json());
        if (sessionASnap.session?.activeRun?.pendingApprovals?.length === 1) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(sessionASnap.session.activeRun.pendingApprovals.length, 1);
      assert.equal(sessionASnap.session.activeRun.pendingApprovals[0].toolCallId, `tc_${sA}`);
      assert.ok(sessionASnap.session.activeRun.latestSeq >= 2);

      // First approve settles with remember=true and returns 200
      const firstApprove = await fetch(`${server.origin}/api/approve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sessionId: sA,
          toolCallId: `tc_${sA}`,
          approved: true,
          remember: true,
          tool: 'sys_run',
          actorDeviceId: 'android-pixel-1'
        })
      });
      assert.equal(firstApprove.status, 200);
      const firstBody = await firstApprove.json() as any;
      assert.equal(firstBody.remembered, true);
      assert.equal(firstBody.actorDeviceId, 'android-pixel-1');

      // Drain chat A stream and verify approval_resolved frame was broadcast with seq
      const streamAText = await chatARes.text();
      const framesA = streamAText.trim().split('\n').map((l) => JSON.parse(l));
      const resolvedFrame = framesA.find((f) => f.type === 'approval_resolved');
      assert.ok(resolvedFrame, 'Expected approval_resolved broadcast frame');
      assert.equal(resolvedFrame.actorDeviceId, 'android-pixel-1');
      assert.ok(typeof resolvedFrame.seq === 'number' && resolvedFrame.seq > 0);

      // Verify standing approval exists ONLY in Session A, NOT Session B, NOT Fork of A
      const apprA = await fetch(`${server.origin}/api/sessions/${sA}/approvals`, { headers }).then((r) => r.json()) as any;
      assert.deepEqual(apprA.standingApprovals, ['sys_run']);

      const apprB = await fetch(`${server.origin}/api/sessions/${sB}/approvals`, { headers }).then((r) => r.json()) as any;
      assert.deepEqual(apprB.standingApprovals, []);

      const forkRes = await fetch(`${server.origin}/api/sessions/${sA}/fork`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Fork of A' })
      }).then((r) => r.json()) as any;
      const forkedId = forkRes.session.id as string;
      const apprFork = await fetch(`${server.origin}/api/sessions/${forkedId}/approvals`, { headers }).then((r) => r.json()) as any;
      assert.deepEqual(apprFork.standingApprovals, [], 'Fork must never inherit standing approvals');

      // Revoke single tool in Session A
      const revokeRes = await fetch(`${server.origin}/api/sessions/${sA}/approvals?tool=sys_run`, {
        method: 'DELETE',
        headers
      }).then((r) => r.json()) as any;
      assert.equal(revokeRes.revokedCount, 1);
      assert.deepEqual(revokeRes.standingApprovals, []);
    } finally {
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('duplicate approval and decision settlements return 409 Conflict atomically', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-p0-race-'));
    const approvalGate = createDeferred<boolean>();
    const decisionGate = createDeferred<unknown>();

    const loopFactory: SkybridgeLoopFactory = (sink) => ({
      run: async () => {
        sink.send(JSON.stringify({ type: 'approval_request', toolCallId: 'tc_race', tool: 'fs_write' }));
        await approvalGate.promise;
        sink.send(JSON.stringify({
          type: 'decision_request',
          request: { id: 'dec_race', title: 'Choose option', options: [{ id: 'a', label: 'Alpha' }] }
        }));
        await decisionGate.promise;
        sink.send(JSON.stringify({ type: 'agent_chunk', delta: 'done' }));
      },
      resolveApproval: (_id, approved) => { approvalGate.resolve(approved); },
      resolveDecision: (_id, answer) => { decisionGate.resolve(answer); }
    });

    const server = await startSkybridgeServer({ workspaceRoot: tmp, port: 0, loopFactory });
    const headers = { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' };

    try {
      const sId = (await fetch(`${server.origin}/api/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Race test' })
      }).then((r) => r.json()) as any).session.id as string;

      const chatPromise = fetch(`${server.origin}/api/chat`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sessionId: sId, prompt: 'start race' })
      });

      // Wait for approval_request
      for (let i = 0; i < 40; i += 1) {
        const snap = await fetch(`${server.origin}/api/sessions/${sId}`, { headers }).then((r) => r.json()) as any;
        if (snap.session?.activeRun?.pendingApprovals?.length === 1) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const [r1, r2] = await Promise.all([
        fetch(`${server.origin}/api/approve`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ sessionId: sId, toolCallId: 'tc_race', approved: true, actorDeviceId: 'dev-1' })
        }),
        fetch(`${server.origin}/api/approve`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ sessionId: sId, toolCallId: 'tc_race', approved: false, actorDeviceId: 'dev-2' })
        })
      ]);
      const statuses = [r1.status, r2.status].sort();
      assert.deepEqual(statuses, [200, 409]);

      // Wait for decision_request
      for (let i = 0; i < 40; i += 1) {
        const snap = await fetch(`${server.origin}/api/sessions/${sId}`, { headers }).then((r) => r.json()) as any;
        if (snap.session?.activeRun?.pendingDecisions?.length === 1) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const [d1, d2] = await Promise.all([
        fetch(`${server.origin}/api/decision`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ sessionId: sId, requestId: 'dec_race', optionId: 'a', label: 'Alpha', actorDeviceId: 'dev-1' })
        }),
        fetch(`${server.origin}/api/decision`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ sessionId: sId, requestId: 'dec_race', optionId: 'a', label: 'Alpha', actorDeviceId: 'dev-2' })
        })
      ]);
      assert.deepEqual([d1.status, d2.status].sort(), [200, 409]);

      const chatRes = await chatPromise;
      await chatRes.text();
    } finally {
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('ring buffer evicts oldest frames (never newest) and multiplexed /api/v2/events supports afterSeq resume', async () => {
    const pusher = createRunFramePusher(undefined, { maxFrames: 4, maxBytes: 64 * 1024 });
    const fakeRun: SessionActiveRun = {
      key: 'sess_1',
      sessionId: 'sess_1',
      taskId: 't1',
      prompt: 'hi',
      startedAt: Date.now(),
      status: 'running',
      userStopped: false,
      loop: { run: async () => {} },
      nextSeq: 1,
      oldestBufferedSeq: 0,
      frames: [],
      bufferedBytes: 0,
      pendingApprovals: new Map(),
      settledApprovals: new Map(),
      pendingDecisions: new Map(),
      settledDecisions: new Map(),
      subscribers: new Set(),
      doneSubscribers: new Set()
    };

    for (let i = 1; i <= 6; i += 1) {
      pusher(fakeRun, JSON.stringify({ type: 'agent_chunk', delta: `c${i}` }));
    }
    assert.equal(fakeRun.frames.length, 4);
    assert.equal(fakeRun.oldestBufferedSeq, 3);
    assert.deepEqual(fakeRun.frames.map((f) => f.seq), [3, 4, 5, 6]);

    // End-to-end /api/v2/events catch-up with afterSeq=0
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-p0-events-'));
    const server = await startSkybridgeServer({ workspaceRoot: tmp, port: 0 });
    const headers = { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' };
    try {
      await fetch(`${server.origin}/api/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Event Bus Test' })
      });
      const ctrl = new AbortController();
      const evRes = await fetch(`${server.origin}/api/v2/events?afterSeq=0&scopes=workspace`, {
        headers: { Authorization: `Bearer ${server.token}` },
        signal: ctrl.signal
      });
      assert.equal(evRes.status, 200);
      const reader = evRes.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      const parsed: any[] = [];
      for (let i = 0; i < 6 && parsed.length < 2; i += 1) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += dec.decode(chunk.value, { stream: true });
        for (const line of buf.split('\n')) {
          if (line.trim()) parsed.push(JSON.parse(line));
        }
        buf = '';
      }
      ctrl.abort();
      assert.equal(parsed[0].type, 'connected');
      assert.equal(parsed[1].scope, 'workspace');
      assert.equal(parsed[1].event.type, 'session_created');
      assert.equal(parsed[1].seq, 1);
    } finally {
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('idempotency ledger deduplicates retries, rejects payload mismatches with 409, and persists across reloads', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-p0-idem-'));
    const ledgerPath = path.join(tmp, 'idem.json');
    const ledger1 = new IdempotencyLedger({ persistPath: ledgerPath });
    const h1 = hashIdempotencyPayload({ title: 'Same' });
    assert.equal(ledger1.begin('POST /api/sessions', 'req_12345678', h1).kind, 'miss');
    ledger1.commit('POST /api/sessions', 'req_12345678', h1, 201, { ok: true, id: 's_1' });

    const ledger2 = new IdempotencyLedger({ persistPath: ledgerPath });
    const replay = ledger2.begin('POST /api/sessions', 'req_12345678', h1);
    assert.equal(replay.kind, 'replay');
    if (replay.kind === 'replay') {
      assert.equal(replay.status, 201);
      assert.equal(replay.body.id, 's_1');
    }
    const conflict = ledger2.begin('POST /api/sessions', 'req_12345678', hashIdempotencyPayload({ title: 'Different' }));
    assert.equal(conflict.kind, 'conflict');

    // Live HTTP test on POST /api/sessions
    const server = await startSkybridgeServer({ workspaceRoot: tmp, port: 0 });
    try {
      const key = 'mobile_req_00001';
      const first = await fetch(`${server.origin}/api/sessions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${server.token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': key
        },
        body: JSON.stringify({ title: 'Idempotent Session' })
      });
      assert.equal(first.status, 201);
      const firstData = await first.json() as any;

      const second = await fetch(`${server.origin}/api/sessions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${server.token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': key
        },
        body: JSON.stringify({ title: 'Idempotent Session' })
      });
      assert.equal(second.status, 201);
      const secondData = await second.json() as any;
      assert.equal(secondData.replayed, true);
      assert.equal(secondData.session.id, firstData.session.id);

      const mismatch = await fetch(`${server.origin}/api/sessions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${server.token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': key
        },
        body: JSON.stringify({ title: 'Changed Title' })
      });
      assert.equal(mismatch.status, 409);
    } finally {
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('workspace registry exposes opaque projectIds and POST /api/command never mutates process.cwd()', async () => {
    const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-p0-ws1-'));
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-p0-ws2-'));
    const reg = new WorkspaceRegistry(tmp1, [tmp2]);
    const list = reg.listWorkspaces();
    assert.equal(list.length, 2);
    assert.match(list[0]!.id, /^proj_[a-f0-9]{12}$/);
    assert.equal(reg.resolveWorkspaceRoot('proj_deadbeef0000'), null);
    assert.equal(reg.resolveWorkspaceRoot('../etc'), null);
    assert.equal(reg.resolveWorkspaceRoot(list[1]!.id), list[1]!.root);

    const server = await startSkybridgeServer({
      workspaceRoot: tmp1,
      allowedWorkspaces: [tmp2],
      port: 0
    });
    const cwdBefore = process.cwd();
    try {
      const info = await fetch(`${server.origin}/api/v2/info`, {
        headers: { Authorization: `Bearer ${server.token}` }
      }).then((r) => r.json()) as any;
      assert.equal(info.apiVersion, 2);
      assert.equal(info.workspaces.length, 2);
      assert.equal(info.capabilities.perSessionApprovals, true);
      assert.equal(info.capabilities.multiplexedEvents, true);

      const cdRes = await fetch(`${server.origin}/api/command`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${server.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ input: `/cd ${tmp2}` })
      }).then((r) => r.json()) as any;
      assert.equal(cdRes.ok, false);
      assert.equal(process.cwd(), cwdBefore, 'POST /api/command must never mutate process.cwd()');
    } finally {
      await server.close();
      fs.rmSync(tmp1, { recursive: true, force: true });
      fs.rmSync(tmp2, { recursive: true, force: true });
    }
  });
});

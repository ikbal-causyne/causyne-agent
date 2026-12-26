import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpClient, AcpPromptEchoFilter } from '../src/acp/client.js';
import { AcpServer } from '../src/acp/server.js';
import { createLinkedAcpTransports, scrubGatewayEnv, StdioAcpTransport } from '../src/acp/transport.js';
import { BUILTIN_PEER_PRESETS, testPeerHandshake } from '../src/acp/agentCatalog.js';
import { AgentLoop } from '../src/agentLoop.js';
import { createSession, getSession, saveSessionMessages } from '../src/sessionJournal.js';
import { peerAgentTool } from '../src/tools/peerAgent.js';
import { peerProfilesPath, peerEnvironment } from '../src/acp/peerProfiles.js';
import { extractAcpSessionVariants, normalizeAcpMcpServers } from '../src/acp/protocol.js';
import { classifyAcpFailure } from '../src/acp/resilience.js';
import { fileURLToPath } from 'node:url';
import type { RequestDecisionRequest, RequestPermissionRequest, SessionUpdate } from '../src/acp/protocol.js';

const fixturePeerPath = fileURLToPath(new URL('./fixtures/fakeAcpAgent.js', import.meta.url));

test('scrubGatewayEnv strips vault, gateway, relay, remote, and push secrets case-insensitively while preserving normal provider env', () => {
  const scrubbed = scrubGatewayEnv({
    PATH: '/usr/bin',
    OPENAI_API_KEY: 'sk-provider-keep',
    ANTHROPIC_API_KEY: 'sk-ant-keep',
    CAUSYNE_VAULT_KEY: 'secret-vault',
    causyne_gateway_token: 'secret-gw',
    CAUSYNE_REMOTE_SIGNING_SECRET: 'secret-remote',
    CAUSYNE_RELAY_AUTH_TOKEN: 'secret-relay',
    CAUSYNE_FCM_SERVICE_ACCOUNT: '{"type":"service_account"}',
    CAUSYNE_PUSH_SECRET: 'push-secret'
  });

  assert.equal(scrubbed.PATH, '/usr/bin');
  assert.equal(scrubbed.OPENAI_API_KEY, 'sk-provider-keep');
  assert.equal(scrubbed.ANTHROPIC_API_KEY, 'sk-ant-keep');
  assert.equal('CAUSYNE_VAULT_KEY' in scrubbed, false);
  assert.equal('causyne_gateway_token' in scrubbed, false);
  assert.equal('CAUSYNE_REMOTE_SIGNING_SECRET' in scrubbed, false);
  assert.equal('CAUSYNE_RELAY_AUTH_TOKEN' in scrubbed, false);
  assert.equal('CAUSYNE_FCM_SERVICE_ACCOUNT' in scrubbed, false);
  assert.equal('CAUSYNE_PUSH_SECRET' in scrubbed, false);
});

test('AcpServer and AcpClient communicate over linked FrameAcpTransport with multi-workspace isolation and no process.chdir mutation', async (t) => {
  const originalCwd = process.cwd();
  const realpath = fs.realpathSync.native ?? fs.realpathSync;
  const dirA = realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-acp-ws-a-')));
  const dirB = realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-acp-ws-b-')));
  const dirForbidden = realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-acp-ws-blocked-')));
  t.after(() => {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(dirForbidden, { recursive: true, force: true });
  });

  const { clientTransport, serverTransport } = createLinkedAcpTransports();
  const receivedUpdates: Array<{ sessionId: string; update: SessionUpdate }> = [];
  const receivedDecisions: RequestDecisionRequest[] = [];

  const server = new AcpServer({
    transport: serverTransport,
    allowMultiWorkspace: true,
    allowedWorkspaces: [dirA, dirB],
    includePersistedSessions: true,
    authMethods: [{ id: 'causyne-token', name: 'Causyne Token' }],
    authVerifier: (req) => req.methodId === 'causyne-token' && req.params?.token === 'valid-secret',
    loopFactory: ({ cwd, sink, userPrompt }) => ({
      setAutonomyMode() {},
      waitForDecision: async () => null,
      handleApprovalResponse() {},
      abort() {},
      async run() {
        sink.send(JSON.stringify({ type: 'agent_reasoning', content: 'Analyzing request', streaming: false }));
        sink.send(JSON.stringify({
          type: 'step_start',
          tool: 'fs_edit',
          toolCallId: 'edit-1',
          args: { path: path.join(cwd, 'app.ts'), line: 12 }
        }));
        const decision = await (this as unknown as { waitForDecision: (r: unknown) => Promise<{ optionId: string; label: string } | null> }).waitForDecision({
          id: 'dec-1',
          question: 'Proceed with database migration?',
          context: 'Adds non-null index',
          options: [
            { id: 'yes', label: 'Apply migration' },
            { id: 'no', label: 'Skip migration' }
          ]
        });
        sink.send(JSON.stringify({
          type: 'step_complete',
          tool: 'fs_edit',
          toolCallId: 'edit-1',
          result: {
            success: true,
            path: path.join(cwd, 'app.ts'),
            oldText: 'const v = 1;\n',
            newText: 'const v = 2;\n'
          }
        }));
        sink.send(JSON.stringify({
          type: 'usage',
          usage: { inputTokens: 120, outputTokens: 45, cachedReadTokens: 30 }
        }));
        sink.send(JSON.stringify({
          type: 'agent_message',
          content: `Ran in ${path.basename(cwd)} for "${userPrompt}" (decision=${decision?.optionId ?? 'none'})`
        }));
      }
    }) as any
  });
  server.start();

  const client = new AcpClient({
    cwd: dirA,
    transport: clientTransport,
    allowConcurrentPrompts: true,
    decisionHandler: async (req) => {
      receivedDecisions.push(req);
      return { optionId: 'yes', label: 'Apply migration' };
    },
    onUpdate: (sessionId, update) => {
      receivedUpdates.push({ sessionId, update });
    }
  });
  t.after(async () => {
    await client.close();
    await server.stop();
  });

  const init = await client.start();
  assert.equal(init.protocolVersion, 1);
  assert.ok(init.agentCapabilities.sessionCapabilities?.resume);
  assert.ok(init.agentCapabilities.sessionCapabilities?.delete);

  await assert.rejects(() => client.listSessions({ cwd: dirA }), /Authentication required/);

  await assert.rejects(
    () => client.authenticate('causyne-token', { token: 'wrong' }),
    /Authentication rejected/
  );
  const authOk = await client.authenticate('causyne-token', { token: 'valid-secret' }) as { authenticated?: boolean };
  assert.equal(authOk.authenticated, true);

  const sessionA = await client.newSession(dirA, []);
  const sessionB = await client.newSession(dirB, []);
  assert.equal(process.cwd(), originalCwd, 'Multi-workspace ACP server must never mutate process.cwd()');

  await assert.rejects(
    () => client.newSession(dirForbidden, []),
    /outside|allowed/i
  );

  const [promptA, promptB] = await Promise.all([
    client.prompt(sessionA, 'task A'),
    client.prompt(sessionB, 'task B')
  ]);
  assert.equal(promptA.stopReason, 'end_turn');
  assert.match(promptA.text, /decision=yes/);
  assert.equal(promptA.usage?.inputTokens, 120);
  assert.equal(promptA.usage?.outputTokens, 45);
  assert.equal(promptB.stopReason, 'end_turn');
  assert.match(promptB.text, /task B/);
  assert.equal(receivedDecisions.length, 2, 'Structured _causyne/request_decision must be used when advertised');

  const diffUpdates = receivedUpdates.filter((entry) =>
    entry.update.sessionUpdate === 'tool_call_update'
    && Array.isArray(entry.update.content)
    && entry.update.content.some((c) => c.type === 'diff' && c.newText === 'const v = 2;\n')
  );
  assert.ok(diffUpdates.length >= 2, 'Structured ToolCallContentDiff must be emitted on file edits');

  const listed = await client.listSessions({ cwd: dirA });
  assert.ok(listed.sessions.some((s) => s.sessionId === sessionA));
  assert.ok(listed.sessions.every((s) => s.cwd === dirA));

  const otherSession = createSession(dirForbidden, 'Other workspace', false);
  const visible = await client.listSessions({ includePersisted: true });
  assert.ok(!visible.sessions.some((s) => s.sessionId === otherSession.id));
  await assert.rejects(() => client.deleteSession(otherSession.id), /available workspace/);
  assert.ok(getSession(otherSession.id));

  const resumed = await client.loadOrResumeSession(sessionA, dirA);
  assert.ok(resumed.modes?.currentModeId);
  assert.ok(Array.isArray(resumed.configOptions));

  const forked = await client.forkSession(sessionA, dirA);
  assert.notEqual(forked.sessionId, sessionA);
  assert.ok(forked.modes?.currentModeId);

  saveSessionMessages(sessionA, [
    { role: 'user', content: 'first prompt' },
    {
      role: 'assistant',
      content: 'edited file',
      reasoning: 'planned edit',
      tool_calls: [{ id: 'tc-hist-1', function: { name: 'fs_edit', arguments: '{"path":"app.ts"}' } }]
    },
    { role: 'tool', tool_call_id: 'tc-hist-1', content: 'ok' }
  ]);
  await client.closeSession(sessionA);
  receivedUpdates.length = 0;
  const loaded = await client.loadSession(sessionA, dirA, undefined, []);
  assert.ok(loaded.modes?.currentModeId);
  assert.ok(loaded.configOptions && loaded.configOptions.length > 0);
  assert.ok(receivedUpdates.some((u) => u.update.sessionUpdate === 'agent_thought_chunk'));
  assert.ok(receivedUpdates.some((u) => u.update.sessionUpdate === 'tool_call' && u.update.toolCallId === 'tc-hist-1'));
  assert.ok(receivedUpdates.some((u) => u.update.sessionUpdate === 'tool_call_update' && u.update.toolCallId === 'tc-hist-1'));

  const deleted = await client.deleteSession(forked.sessionId);
  assert.equal(deleted.deleted, true);
  await client.deleteSession(sessionA);
  await client.deleteSession(sessionB);
});

test('AcpServer handles mid-turn _session/steering and AcpPromptEchoFilter suppresses only exact leading prompt echo', async (t) => {
  const dir = (fs.realpathSync.native ?? fs.realpathSync)(fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-acp-steer-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { clientTransport, serverTransport } = createLinkedAcpTransports();
  let releaseTurn: (() => void) | null = null;
  const turnStarted = new Promise<void>((resolve) => {
    const server = new AcpServer({
      transport: serverTransport,
      allowMultiWorkspace: true,
      allowedWorkspaces: [dir],
      loopFactory: ({ sink }) => ({
        setAutonomyMode() {},
        waitForDecision: async () => null,
        handleApprovalResponse() {},
        abort() { releaseTurn?.(); },
        async run() {
          resolve();
          await new Promise<void>((done) => { releaseTurn = done; });
          sink.send(JSON.stringify({ type: 'agent_message', content: 'steered result' }));
        }
      }) as any
    });
    server.start();
    t.after(() => server.stop());
  });

  const client = new AcpClient({ cwd: dir, transport: clientTransport });
  t.after(() => client.close());
  await client.start();
  const sid = await client.newSession(dir, []);

  const promptPromise = client.prompt(sid, 'initial task');
  await turnStarted;
  const steerRes = await client.steerSession(sid, 'focus on tests first');
  assert.equal(steerRes.accepted, true);
  releaseTurn?.();
  const result = await promptPromise;
  assert.equal(result.stopReason, 'end_turn');
  await client.deleteSession(sid);

  const echoFilter = new AcpPromptEchoFilter();
  echoFilter.expect('hello world');
  assert.equal(echoFilter.shouldSuppress({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello ' } }), true);
  assert.equal(echoFilter.shouldSuppress({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'world' } }), true);
  assert.equal(echoFilter.shouldSuppress({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'second message' } }), false);
});

test('AcpClient preserves cached-login presets, settles unfinished activity cleanly, and streams peerAgentTool updates with inherited MCPs', async (t) => {
  assert.equal(BUILTIN_PEER_PRESETS.antigravity?.authenticate, false);
  assert.equal(BUILTIN_PEER_PRESETS.opencode?.authenticate, false);
  assert.equal(BUILTIN_PEER_PRESETS.codex?.authenticate, false);

  const settledUpdates: SessionUpdate[] = [];
  const client = new AcpClient({
    cwd: process.cwd(),
    onUpdate: (_sid, update) => settledUpdates.push(update)
  });
  (client as any).trackToolCall('s-open', {
    sessionUpdate: 'tool_call',
    toolCallId: 'tool-99',
    title: 'Long build',
    status: 'in_progress'
  });
  const synthesized = client.settleUnfinishedActivity('s-open', 'Interrupted');
  assert.equal(synthesized.length, 1);
  assert.equal(settledUpdates[0]?.sessionUpdate, 'tool_call_update');

  const backup = fs.existsSync(peerProfilesPath()) ? fs.readFileSync(peerProfilesPath(), 'utf8') : null;
  t.after(() => {
    if (backup !== null) fs.writeFileSync(peerProfilesPath(), backup, 'utf8');
  });
  fs.writeFileSync(peerProfilesPath(), JSON.stringify({
    schemaVersion: 1,
    peers: [{ id: 'stream-peer', command: process.execPath, args: [fixturePeerPath], policy: 'workspace', timeoutSeconds: 30 }]
  }, null, 2));

  const progressEvents: Array<Record<string, unknown>> = [];
  const delegated = await peerAgentTool.execute(
    { peer: 'stream-peer', prompt: 'hello streaming peer' },
    {
      workspaceRoot: process.cwd(),
      mcpServers: [{ name: 'local-mcp', command: process.execPath, args: ['-e', 'process.exit(0)'], env: [] }],
      emitEvent: (ev) => progressEvents.push(ev)
    }
  );
  assert.equal(delegated.success, true);
  assert.ok(progressEvents.some((ev) => ev.type === 'peer_progress' && ev.peer === 'stream-peer'));
});

test('AcpClient delivers concurrent session/load replays, scopes permission stall-pause per session, and avoids fallback error masking', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-acp-bugs123-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { clientTransport, serverTransport } = createLinkedAcpTransports();
  const seenMethods: string[] = [];
  const origReceive = serverTransport.receiveFrame.bind(serverTransport);
  serverTransport.receiveFrame = (frame) => {
    try {
      const parsed = typeof frame === 'string' ? JSON.parse(frame) : frame;
      if (parsed && typeof parsed === 'object' && 'method' in parsed && typeof (parsed as { method?: unknown }).method === 'string') {
        seenMethods.push((parsed as { method: string }).method);
      }
    } catch {
      // ignore non-JSON test frames
    }
    origReceive(frame);
  };

  let releaseA: (() => void) | null = null;
  let releaseB: (() => void) | null = null;
  let releasePermA: (() => void) | null = null;
  const server = new AcpServer({
    transport: serverTransport,
    allowMultiWorkspace: true,
    allowedWorkspaces: [dir],
    loopFactory: ({ sink, userPrompt }) => ({
      setAutonomyMode() {},
      waitForDecision: async () => null,
      handleApprovalResponse() { releaseA?.(); },
      abort() {
        if (userPrompt.includes('sessionA')) releaseA?.();
        if (userPrompt.includes('sessionB')) releaseB?.();
      },
      async run() {
        if (userPrompt.includes('sessionA')) {
          sink.send(JSON.stringify({
            type: 'approval_request',
            toolCallId: 'perm-a',
            tool: 'sysRun',
            args: { command: 'echo ok' }
          }));
          await new Promise<void>((r) => { releaseA = r; });
          sink.send(JSON.stringify({ type: 'agent_message', content: 'A done' }));
        } else {
          await new Promise<void>((r) => { releaseB = r; });
        }
      }
    }) as any
  });
  server.start();
  t.after(() => server.stop());

  const replayedForB: SessionUpdate[] = [];
  const foreignUpdates: SessionUpdate[] = [];
  let sidB = '';
  const client = new AcpClient({
    cwd: dir,
    transport: clientTransport,
    allowConcurrentPrompts: true,
    inactivityTimeoutMs: 120,
    promptTimeoutMs: 2_000,
    extendWhileActive: false,
    permissionHandler: async () => {
      await new Promise<void>((r) => { releasePermA = r; });
      return { outcome: 'selected', optionId: 'allow_once' };
    },
    onUpdate: (sid, upd) => {
      if (sid === sidB) replayedForB.push(upd);
      if (sid === 'rogue-session-id') foreignUpdates.push(upd);
    }
  });
  t.after(() => client.close());

  await client.start();
  const sidA = await client.newSession(dir, []);
  sidB = await client.newSession(dir, []);
  saveSessionMessages(sidB, [
    { role: 'user', content: 'persisted question' },
    { role: 'assistant', content: 'persisted answer' }
  ]);
  await client.closeSession(sidB);

  // Bug #3: INVALID_PARAMS on set_config_option must NOT issue a redundant set_model call.
  seenMethods.length = 0;
  await assert.rejects(
    () => client.setSessionModel(sidA, 'x'.repeat(250)),
    /set_config_option failed/i
  );
  assert.deepEqual(seenMethods, ['session/set_config_option']);

  // Bug #1 & #2: While sidA is prompting and paused on a permission request:
  // - loadSession(sidB) still receives its replayed transcript updates
  // - rogue unknown session updates are still dropped
  // - a stalled prompt on sidB still fires its own 120ms inactivity timeout
  const promptA = client.prompt(sidA, 'sessionA');
  await new Promise((r) => setTimeout(r, 30));

  await client.loadSession(sidB, dir);
  serverTransport.send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'rogue-session-id',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'rogue' } }
    }
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(replayedForB.length >= 2, `expected replayed updates for sidB, got ${replayedForB.length}`);
  assert.equal(foreignUpdates.length, 0);

  const startedB = Date.now();
  await assert.rejects(
    () => client.prompt(sidB, 'sessionB'),
    /stalled/i
  );
  const elapsedB = Date.now() - startedB;
  assert.ok(elapsedB < 1000, `stalled sidB should time out on inactivity (~120ms), took ${elapsedB}ms`);

  releasePermA?.();
  releaseA?.();
  releaseB?.();
  const resA = await promptA;
  assert.equal(resA.stopReason, 'end_turn');
});

test('StdioAcpTransport clears stale Turn-1 stderr on Turn 2 and inspectPeerDiagnostics detects closed transport', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-acp-bug4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const script = `
    process.stdin.setEncoding('utf8');
    let buf = '';
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'stderr-peer', version: '1.0' } } }) + '\\n');
        } else if (msg.method === 'session/new') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } }) + '\\n');
        } else if (msg.method === 'session/prompt') {
          const text = msg.params?.prompt?.[0]?.text || '';
          if (text === 'turn1') {
            process.stderr.write('STALE_TURN1_STDERR\\n');
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok1' } } } }) + '\\n');
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
          } else {
            process.exit(1);
          }
        }
      }
    });
  `;
  const transport = new StdioAcpTransport({
    command: process.execPath,
    args: ['-e', script],
    cwd: dir
  });
  const client = new AcpClient({ transport, cwd: dir });
  t.after(() => client.close());

  await client.start();
  const sid = await client.newSession(dir, []);
  const res1 = await client.prompt(sid, 'turn1');
  assert.equal(res1.text, 'ok1');
  // Wait for fd 2 (stderr) pipe chunk from Turn 1 to arrive before invoking Turn 2 so Linux epoll ordering cannot deliver it after clearStderrTail().
  if (!transport.stderrTail.includes('STALE_TURN1_STDERR')) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      const off = transport.onStderr(() => {
        if (transport.stderrTail.includes('STALE_TURN1_STDERR')) {
          clearTimeout(timer);
          off();
          resolve();
        }
      });
    });
  }
  assert.ok(transport.stderrTail.includes('STALE_TURN1_STDERR'));

  await assert.rejects(
    () => client.prompt(sid, 'turn2'),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.equal(msg.includes('STALE_TURN1_STDERR'), false, `stale Turn-1 stderr leaked: ${msg}`);
      assert.match(msg, /exit code 1/i);
      return true;
    }
  );
  const diag = client.inspectPeerDiagnostics(sid);
  assert.ok(diag && /exited/i.test(diag));
});

test('AcpServer accumulates AgentLoop usage_update fields, preserves fork config, validates list cursor, includes approval locations, and supports live AgentLoop steering', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-acp-bugs567-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { clientTransport, serverTransport } = createLinkedAcpTransports();
  const seenPermReqs: RequestPermissionRequest[] = [];
  const sampleFile = path.join(dir, 'target.txt');
  const server = new AcpServer({
    transport: serverTransport,
    allowMultiWorkspace: true,
    allowedWorkspaces: [dir],
    loopFactory: ({ sink }) => ({
      setAutonomyMode() {},
      waitForDecision: async () => null,
      handleApprovalResponse() {},
      abort() {},
      async run() {
        sink.send(JSON.stringify({
          type: 'usage_update',
          inputTokens: 1000,
          outputTokens: 150,
          cachedTokens: 300
        }));
        sink.send(JSON.stringify({
          type: 'usage_update',
          usage: {
            promptTokens: 600,
            completionTokens: 90,
            cachedPromptTokens: 200
          }
        }));
        sink.send(JSON.stringify({
          type: 'approval_request',
          toolCallId: 'perm-loc-1',
          tool: 'fs_write',
          args: { path: sampleFile, content: 'hello' }
        }));
        await new Promise((r) => setTimeout(r, 25));
        sink.send(JSON.stringify({ type: 'agent_message', content: 'completed' }));
      }
    }) as any
  });
  server.start();
  t.after(() => server.stop());

  const client = new AcpClient({
    cwd: dir,
    transport: clientTransport,
    permissionHandler: async (req) => {
      seenPermReqs.push(req);
      return { outcome: 'selected', optionId: 'allow_once' };
    }
  });
  t.after(() => client.close());

  await client.start();
  const sid = await client.newSession(dir, []);
  await client.setSessionModel(sid, 'gpt-5');
  await client.setSessionConfigOption(sid, 'thought_level', 'high');

  const forked = await client.forkSession(sid, dir);
  assert.equal(forked.models?.currentModelId, 'gpt-5');
  assert.equal(
    forked.configOptions?.find((c) => c.id === 'thought_level')?.currentValue,
    'high'
  );

  await assert.rejects(
    () => client.listSessions({ cwd: dir, cursor: '0abc' }),
    /Invalid pagination cursor/i
  );

  const promptRes = await client.prompt(sid, 'run turn');
  assert.equal(promptRes.stopReason, 'end_turn');
  assert.deepEqual(promptRes.usage, {
    inputTokens: 1600,
    outputTokens: 240,
    cachedReadTokens: 500
  });
  assert.equal(seenPermReqs.length, 1);
  assert.deepEqual(seenPermReqs[0]?.toolCall.locations, [{ path: sampleFile }]);

  // Bug #6: Real AgentLoop implements bounded injectSteering()
  const realLoop = new AgentLoop(null, 'steer-unit', 'initial', { workspaceRoot: dir, ephemeralSession: true });
  assert.equal(typeof realLoop.injectSteering, 'function');
  assert.equal(realLoop.injectSteering('   '), false);
  assert.equal(realLoop.injectSteering('prioritize unit tests'), true);
  assert.deepEqual(realLoop._steeringQueue, ['prioritize unit tests']);
});

test('testPeerHandshake scrubs extended gateway, relay, and remote secrets from child env', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-acp-bug8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const script = `
    process.stdin.setEncoding('utf8');
    let buf = '';
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          const leaked = Object.keys(process.env).filter((k) =>
            /^(causyne_gateway_token|causyne_remote_secret|causyne_relay_token|causyne_skybridge_token)$/i.test(k)
          );
          if (leaked.length > 0) {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'leaked: ' + leaked.join(',') } }) + '\\n');
          } else {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'env-clean', version: '1.0' } } }) + '\\n');
          }
        } else if (msg.method === 'session/new') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-env' } }) + '\\n');
        }
      }
    });
  `;
  const res = await testPeerHandshake({
    command: process.execPath,
    args: ['-e', script],
    cwd: dir,
    timeoutMs: 5_000,
    env: {
      CAUSYNE_GATEWAY_TOKEN: 'secret-gw',
      CAUSYNE_REMOTE_SECRET: 'secret-remote',
      CAUSYNE_RELAY_TOKEN: 'secret-relay',
      CAUSYNE_SKYBRIDGE_TOKEN: 'secret-sky'
    }
  });
  assert.equal(res.ready, true, res.error || 'expected handshake to succeed without leaked secrets');
  assert.equal(res.agentInfo?.name, 'env-clean');
});

test('peerEnvironment, protocol normalizers, and resilience classifier harden secrets, prototype keys, and pluggable transport drops', () => {
  const env = peerEnvironment({
    id: 'custom-peer',
    label: 'Custom',
    command: 'custom-cli',
    args: ['acp'],
    cwd: null,
    policy: 'workspace',
    timeoutSeconds: 60,
    env: {
      OPENAI_API_KEY: 'sk-keep',
      CAUSYNE_GATEWAY_TOKEN: 'secret-gw',
      CAUSYNE_REMOTE_SECRET: 'secret-remote',
      CAUSYNE_RELAY_TOKEN: 'secret-relay'
    }
  });
  assert.equal(env.OPENAI_API_KEY, 'sk-keep');
  assert.equal(env.CAUSYNE_GATEWAY_TOKEN, undefined);
  assert.equal(env.CAUSYNE_REMOTE_SECRET, undefined);
  assert.equal(env.CAUSYNE_RELAY_TOKEN, undefined);

  const normalizedMcp = normalizeAcpMcpServers([
    {
      name: 'stdio-srv',
      command: 'node',
      args: ['server.js'],
      env: [
        { name: 'GOOD_KEY', value: 'ok' },
        { name: '__proto__', value: 'polluted' },
        { name: 'BAD\0KEY', value: 'x' },
        { name: 'BAD_VAL', value: 'a\0b' }
      ]
    }
  ]);
  assert.equal(normalizedMcp.length, 1);
  assert.deepEqual(normalizedMcp[0]?.env, [{ name: 'GOOD_KEY', value: 'ok' }]);

  const variants = extractAcpSessionVariants({
    configOptions: [
      {
        id: 'thought_level',
        category: 'thought_level',
        currentValue: '__proto__',
        options: [{ value: 'low' }, { value: 'high' }]
      }
    ]
  });
  assert.equal(variants?.currentValue, undefined);
  assert.deepEqual(variants?.options.map((o) => o.value), ['low', 'high']);

  const authErr = Object.assign(new Error('Sign in required'), { code: -32000 });
  assert.equal(classifyAcpFailure(authErr).category, 'auth');
  assert.equal(classifyAcpFailure(authErr).transient, false);

  const socketErr32000 = Object.assign(new Error('AI_APICallError: Cannot connect to API: The socket connection was closed unexpectedly.'), { code: -32000 });
  assert.equal(classifyAcpFailure(socketErr32000).category, 'stream_closed');
  assert.equal(classifyAcpFailure(socketErr32000).transient, true);

  const frameDrop = classifyAcpFailure(new Error('ACP frame transport is closed'));
  assert.equal(frameDrop.category, 'transport');
  assert.equal(frameDrop.transient, true);

  const peerDrop = classifyAcpFailure(new Error('peer closed transport'));
  assert.equal(peerDrop.category, 'transport');
  assert.equal(peerDrop.transient, true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpClient, AcpPromptEchoFilter } from '../src/acp/client.js';
import { AcpServer } from '../src/acp/server.js';
import { createLinkedAcpTransports, scrubGatewayEnv } from '../src/acp/transport.js';
import { BUILTIN_PEER_PRESETS } from '../src/acp/agentCatalog.js';
import { createSession, getSession, saveSessionMessages } from '../src/sessionJournal.js';
import { peerAgentTool } from '../src/tools/peerAgent.js';
import { peerProfilesPath } from '../src/acp/peerProfiles.js';
import { fileURLToPath } from 'node:url';
import type { RequestDecisionRequest, SessionUpdate } from '../src/acp/protocol.js';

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

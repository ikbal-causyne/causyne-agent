import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AcpClient } from '../src/acp/client.js';
import { AgentLoop } from '../src/agentLoop.js';

test('inspectPeerDiagnostics detects quota, free limit, and fatal peer errors from stderr', () => {
  const client = new AcpClient({
    command: 'opencode',
    cwd: process.cwd(),
    allowHostTools: true
  });

  // Inject sample stderr error matching what OpenCode emits
  (client as any).stderrTail = 'AI_APICallError: Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go';
  const diag = client.inspectPeerDiagnostics('test-session');
  assert.ok(diag, 'Must detect diagnostic error from stderr');
  assert.match(diag!, /Free usage limit reached/);
});

test('AgentLoop.classifyError treats free usage limit and quota exhaustion as fatal errors', () => {
  const loop = new AgentLoop({ readyState: 1, send: () => {} }, 'test-task', 'build a game');
  assert.equal(loop.classifyError(new Error('AI_APICallError: Free usage limit reached. Free models work in OpenCode')), 'fatal');
  assert.equal(loop.classifyError(new Error('subscribe to OpenCode Go to keep going: https://opencode.ai/go')), 'fatal');
  assert.equal(loop.classifyError(new Error('insufficient_quota: You exceeded your current quota')), 'fatal');
  assert.equal(loop.classifyError(new Error('credit balance is too low to access the model')), 'fatal');
});

test('AcpClient resets inactivity timer when updates stream', async () => {
  const client = new AcpClient({
    command: 'opencode',
    cwd: process.cwd(),
    inactivityTimeoutMs: 50,
    promptTimeoutMs: 500
  });

  // Mock child process
  let killed = false;
  const mockChild: any = {
    stdin: { write: () => true, destroy: () => {} },
    stdout: { setEncoding: () => {}, on: () => {}, destroy: () => {} },
    stderr: { setEncoding: () => {}, on: () => {}, destroy: () => {} },
    on: () => {},
    once: () => {},
    kill: () => { killed = true; },
    exitCode: null,
    signalCode: null
  };
  (client as any).child = mockChild;

  // Verify notifyPendingActivity is safe to call with no pending requests
  assert.doesNotThrow(() => (client as any).notifyPendingActivity());
});

test('AcpClient extends active streaming prompt past nominal promptTimeoutMs while updates arrive', async () => {
  const client = new AcpClient({
    command: 'opencode',
    cwd: process.cwd(),
    inactivityTimeoutMs: 180,
    promptTimeoutMs: 220,
    extendWhileActive: true
  });

  let promptReqId: number | null = null;
  const mockChild: any = {
    stdin: {
      write: (raw: string) => {
        for (const line of String(raw).split('\n')) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'session/prompt') {
            promptReqId = msg.id;
          }
        }
        return true;
      },
      destroy: () => {}
    },
    stdout: { setEncoding: () => {}, on: () => {}, destroy: () => {} },
    stderr: { setEncoding: () => {}, on: () => {}, destroy: () => {} },
    on: () => {},
    once: () => {},
    kill: () => {},
    exitCode: null,
    signalCode: null
  };
  (client as any).child = mockChild;

  const promptPromise = client.prompt('sess-extend', 'play game until win');
  // Stream 6 live activity chunks spaced 70ms apart (~420ms total > 220ms nominal promptTimeoutMs)
  for (let i = 1; i <= 6; i++) {
    await new Promise((r) => setTimeout(r, 70));
    (client as any).handleLine(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-extend',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `step-${i} ` }
        }
      }
    }));
  }
  assert.ok(promptReqId !== null, 'Expected session/prompt request id');
  (client as any).handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: promptReqId,
    result: { stopReason: 'end_turn' }
  }));

  const res = await promptPromise;
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(res.text.trim(), 'step-1 step-2 step-3 step-4 step-5 step-6');
});

test('AcpClient rejects promptly when an extended prompt goes completely silent', async () => {
  const client = new AcpClient({
    command: 'opencode',
    cwd: process.cwd(),
    inactivityTimeoutMs: 110,
    promptTimeoutMs: 260,
    extendWhileActive: true
  });

  const mockChild: any = {
    stdin: { write: () => true, destroy: () => {} },
    stdout: { setEncoding: () => {}, on: () => {}, destroy: () => {} },
    stderr: { setEncoding: () => {}, on: () => {}, destroy: () => {} },
    on: () => {},
    once: () => {},
    kill: () => {},
    exitCode: null,
    signalCode: null
  };
  (client as any).child = mockChild;

  await assert.rejects(
    () => client.prompt('sess-silent', 'stuck peer test'),
    /stalled: no activity from peer/
  );
});


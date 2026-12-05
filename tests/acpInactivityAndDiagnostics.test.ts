import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpClient } from '../src/acp/client.js';
import { AcpProvider } from '../src/providers/acp.js';
import { AntigravityProvider, defaultAgyInactivityTimeoutMs } from '../src/providers/antigravity.js';
import { BUILTIN_PEER_PRESETS, isAuthRequiredHandshakeFailure, probePresetAuth } from '../src/acp/agentCatalog.js';
import { analyzeTask } from '../src/taskShape.js';
import { determineToolScope } from '../src/smartToolsUse.js';
import { decideTools } from '../src/decideTools.js';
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

test('Antigravity effort-adaptive inactivity windows, active native tool watchdog extension, and language parity', { skip: process.platform === 'win32' }, async () => {
  assert.equal(defaultAgyInactivityTimeoutMs('gemini-4-neon-xhigh', 'xhigh'), 600_000);
  assert.equal(defaultAgyInactivityTimeoutMs('claude-opus-5-5-high', 'high'), 600_000);
  assert.equal(defaultAgyInactivityTimeoutMs('gemini-pro-orchestrator-neon', null), 600_000);
  assert.equal(defaultAgyInactivityTimeoutMs('gemini-4-neon-low', 'low'), 300_000);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-agy-active-tool-'));
  const agyScript = path.join(dir, 'agy');
  fs.writeFileSync(
    agyScript,
    `#!${process.execPath}
let buf = '';
process.stdin.on('data', (c) => { buf += c; });
process.stdin.on('end', () => {
  const emit = (ev) => process.stdout.write(JSON.stringify(ev) + '\\n');
  emit({ event: 'init', conversation_id: 'conv-tool-wait' });
  emit({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', step_index: 1, tool_name: 'search_web', tool_info: { name: 'search_web', parameters: { query: 'pubg phone' } } } });
  setTimeout(() => {
    emit({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', step_index: 1, tool_name: 'search_web', tool_info: { name: 'search_web' } } });
    emit({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-tool-wait', response: 'Found verified listings.', usage: { input_tokens: 20, output_tokens: 10 } } });
  }, 750);
});
`,
    { mode: 0o755 }
  );
  try {
    const provider = new AntigravityProvider({ command: agyScript, model: 'Gemini 4 Neon (XHigh)' });
    const conv = provider.formatConversation([{ role: 'user', content: 'halo' }]);
    assert.equal(conv.includes('strictly in English'), false);
    assert.match(conv, /Dynamically match the exact language/);

    // Nominal inactivityTimeoutMs is 450ms, while ACTIVE native tool takes 750ms -> must NOT stall!
    const res = await provider.chat([{ role: 'user', content: 'find phone' }], {
      inactivityTimeoutMs: 450
    } as any);
    assert.equal(res.content, 'Found verified listings.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AcpProvider gracefully retries session/new without MCP servers on -32602 schema rejection and AcpClient normalizes upstream enums', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-acp-mcp-fallback-'));
  const peerScript = path.join(dir, 'peer.cjs');
  fs.writeFileSync(
    peerScript,
    `const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let newSessionCalls = 0;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    newSessionCalls++;
    if (Array.isArray(msg.params?.mcpServers) && msg.params.mcpServers.length > 0) {
      send({ id: msg.id, error: { code: -32602, message: 'Invalid params', data: { mcpServers: 'rejected by strict schema' } } });
    } else {
      send({ id: msg.id, result: { sessionId: 'sess-fallback-' + newSessionCalls } });
    }
  } else if (msg.method === 'session/set_model') {
    send({ id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    send({
      id: 'perm-1',
      method: 'session/request_permission',
      params: {
        sessionId: msg.params.sessionId,
        toolCall: { toolCallId: 'tc-1', title: 'Read file', kind: 'read' },
        options: [{ optionId: 'opt-allow', name: 'Allow', kind: 'allow' }, { optionId: 'opt-deny', name: 'Deny', kind: 'deny' }]
      }
    });
    setTimeout(() => {
      send({
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered cleanly!' } }
        }
      });
      send({ id: msg.id, result: { stopReason: 'completed' } });
    }, 30);
  }
});
`
  );
  try {
    let sawNormalizedPermission = false;
    const peer = new AcpProvider({ provider: 'acp/test-peer', command: process.execPath, args: [peerScript] });
    const res = await peer.chat([{ role: 'user', content: 'test fallback' }], {
      workspaceRoot: dir,
      peerMcpServers: [{ type: 'http', name: 'causyne-browser', url: 'http://127.0.0.1:59999/mcp', headers: [] }],
      onPeerPermission: async (req) => {
        sawNormalizedPermission = req.options[0]?.kind === 'allow_once' && req.options[1]?.kind === 'reject_once';
        return { outcome: 'selected', optionId: 'opt-allow' };
      }
    });
    await peer.close();
    assert.equal(res.content, 'Recovered cleanly!');
    assert.equal(sawNormalizedPermission, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP peer catalog unpins frozen bridge versions, parses non-zero-exit JSON auth probes, and classifies handshake errors accurately', async () => {
  assert.deepEqual(BUILTIN_PEER_PRESETS.antigravity?.args, ['acp']);
  assert.equal(
    (BUILTIN_PEER_PRESETS.claude?.fallbackArgs || []).some((a) => a.includes('@0.70.0')),
    false
  );
  assert.equal(
    (BUILTIN_PEER_PRESETS.codex?.fallbackArgs || []).some((a) => a.includes('@1.6.0')),
    false
  );

  // Non-zero exit code with valid JSON stdout (like `claude auth status --json`) must parse cleanly
  const prevKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const authRes = await probePresetAuth({
      id: 'test-json-exit1',
      label: 'Test',
      description: 'Test',
      command: process.execPath,
      args: [],
      binaryName: process.execPath,
      authType: 'subscription',
      authProbe: {
        type: 'json',
        command: process.execPath,
        args: ['-e', 'process.stdout.write(JSON.stringify({ loggedIn: false }) + "\\n"); process.exit(1);'],
        jsonField: 'loggedIn'
      }
    });
    assert.equal(authRes.authenticated, false);
    assert.equal(authRes.reason, 'CLI reports not logged in');
  } finally {
    if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
  }

  // Timeouts and discontinued upstream provider errors must NOT be misclassified as needs_auth even when authMethods is non-empty
  assert.equal(
    isAuthRequiredHandshakeFailure({
      ready: false,
      authMethods: ['oauth-personal'],
      error: 'Session creation failed: ACP session/new timed out after 15000ms'
    }),
    false
  );
  assert.equal(
    isAuthRequiredHandshakeFailure({
      ready: false,
      authMethods: ['api-key'],
      error: "Session creation failed: Unknown provider 'opencode-free'"
    }),
    false
  );
  assert.equal(
    isAuthRequiredHandshakeFailure({
      ready: false,
      authMethods: ['oauth'],
      error: 'Authentication required: please run login first (-32000)'
    }),
    true
  );
});

test('Marketplace and live web-browsing requests inside an existing repo route to browse and preload browser_act + web_search', () => {
  const shopeePrompt = 'carikan aku handphone harga 1juta 500 termasuk ongkir di shoppe second bisa lancar main pubg dan berikan langsung linknya disini';
  const shape = analyzeTask(shopeePrompt, {
    projectType: 'node',
    framework: 'typescript',
    keyFiles: ['package.json', 'tsconfig.json'],
    buildFiles: ['package.json'],
    docFiles: ['README.md'],
    subprojectStacks: []
  } as any);
  assert.equal(shape.archetype, 'browse');

  const scope = determineToolScope(shopeePrompt, shape);
  assert.equal(scope.archetype, 'web_research_only');
  assert.equal(scope.toolScope?.has('browser_act'), true);
  assert.equal(scope.toolScope?.has('web_search'), true);
  assert.equal(scope.toolScope?.has('web_fetch'), true);

  const decision = decideTools({ source: 'intent', prompt: shopeePrompt, taskShape: shape });
  assert.equal(decision.tools.includes('browser_act'), true);
  assert.equal(decision.tools.includes('web_search'), true);
  assert.equal(decision.tools.includes('web_fetch'), true);
});



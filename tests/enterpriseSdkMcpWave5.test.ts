import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import {
  CausyneAgent,
  runTask,
  streamTask,
  getPackageVersion,
  evaluateEnterprisePolicy
} from '../src/sdk.js';
import { CausyneMcpServer } from '../src/mcp/mcpServer.js';
import { extractAndValidateStructuredOutput } from '../src/headlessCli.js';
import { loadWorkspaceSkills, writeUserSkill, projectSkillsRoot } from '../src/userSkills.js';
import { clearEnterprisePolicyCache } from '../src/enterprisePolicy.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Programmatic SDK exports typed runTask, streamTask, CausyneAgent, and ships src/sdk.d.ts', async () => {
  assert.equal(fs.existsSync(path.resolve('src/sdk.d.ts')), true, 'src/sdk.d.ts declaration must exist');
  assert.ok(getPackageVersion().length > 0);
  assert.equal(typeof evaluateEnterprisePolicy, 'function');

  const fakeLoopFactory = (sink: any) => ({
    config: { provider: 'bedrock', model: 'claude-sonnet-4-5' },
    llm: { model: 'claude-sonnet-4-5' },
    memoryManager: { sessionId: 's_sdk_1' },
    stepsCompleted: 1,
    _causyneTaskOutcome: 'completed',
    async run() {
      sink.send(JSON.stringify({ type: 'agent_message', streaming: true, content: '{"status":"ok","score":98}' }));
      sink.send(JSON.stringify({ type: 'agent_message', streaming: false, content: '{"status":"ok","score":98}' }));
      sink.send(JSON.stringify({ type: 'usage_update', inputTokens: 50, outputTokens: 12 }));
    }
  });

  const agent = new CausyneAgent({
    provider: 'bedrock',
    model: 'claude-sonnet-4-5',
    loopFactory: fakeLoopFactory as any
  });
  const res = await agent.run('Return status JSON', {
    jsonSchema: {
      type: 'object',
      required: ['status', 'score'],
      properties: {
        status: { enum: ['ok', 'fail'] },
        score: { type: 'integer', minimum: 0, maximum: 100 }
      }
    }
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.structuredOutput, { status: 'ok', score: 98 });

  const events: any[] = [];
  const gen = streamTask('Stream check', { loopFactory: fakeLoopFactory as any });
  let step = await gen.next();
  while (!step.done) {
    events.push(step.value);
    step = await gen.next();
  }
  assert.ok(events.some((e) => e.type === 'start'));
  assert.ok(events.some((e) => e.type === 'delta'));
  assert.ok(events.some((e) => e.type === 'message'));
  assert.ok(events.some((e) => e.type === 'result'));
  assert.equal(step.value.ok, true);

  const direct = await runTask('Direct check', { loopFactory: fakeLoopFactory as any });
  assert.equal(direct.ok, true);
});

test('CausyneMcpServer serves JSON-RPC tools over stdio, enforces readOnly and enterprise policy', async () => {
  clearEnterprisePolicyCache();
  const ws = makeTempDir('causyne-mcp-srv-');
  try {
    fs.writeFileSync(path.join(ws, 'hello.txt'), 'world\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'secret.env'), 'TOKEN=123\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'causyne.policy.json'), JSON.stringify({
      version: 1,
      paths: { deny: ['*secret.env'] }
    }), 'utf8');

    const server = new CausyneMcpServer({ workspaceRoot: ws, readOnly: true });
    const init = await server.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) as any;
    assert.equal(init.result.serverInfo.name, 'causyne-agent');

    const list = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) as any;
    const names = list.result.tools.map((t: any) => t.name);
    assert.ok(names.includes('fs_read'));
    assert.equal(names.includes('fs_edit'), false, 'readOnly mode must omit write tools');

    const okRead = await server.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'fs_read', arguments: { path: 'hello.txt' } }
    }) as any;
    assert.equal(okRead.result.isError, undefined);
    assert.ok(String(okRead.result.content[0].text).includes('world'));

    const deniedRead = await server.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'fs_read', arguments: { path: 'secret.env' } }
    }) as any;
    assert.equal(deniedRead.result.isError, true);
    assert.match(String(deniedRead.result.content[0].text), /enterprise policy/i);

    // Verify stdio Content-Length framing end-to-end
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (c) => chunks.push(c.toString('utf8')));
    const stdioSrv = new CausyneMcpServer({ workspaceRoot: ws, readOnly: true, input, output });
    const donePromise = stdioSrv.start();
    const reqJson = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' });
    input.write(`Content-Length: ${Buffer.byteLength(reqJson)}\r\n\r\n${reqJson}`);
    input.end();
    await donePromise;
    assert.ok(chunks.join('').includes('"id":9'));
  } finally {
    clearEnterprisePolicyCache();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('extractAndValidateStructuredOutput supports $ref, oneOf, anyOf, allOf, bounds, and string formats', () => {
  const schema = {
    type: 'object',
    $defs: {
      severity: { type: 'string', enum: ['low', 'high'] }
    },
    required: ['id', 'email', 'severity', 'score', 'items'],
    properties: {
      id: { type: 'string', format: 'uuid' },
      email: { type: 'string', format: 'email' },
      severity: { $ref: '#/$defs/severity' },
      score: { type: 'number', minimum: 1, maximum: 10 },
      items: { type: 'array', minItems: 1, maxItems: 3, items: { oneOf: [{ type: 'string' }, { type: 'integer' }] } }
    },
    additionalProperties: false
  };

  const ok = extractAndValidateStructuredOutput(JSON.stringify({
    id: '123e4567-e89b-12d3-a456-426614174000',
    email: 'sec@acme.example',
    severity: 'high',
    score: 9,
    items: ['finding', 42]
  }), schema);
  assert.equal(ok.ok, true);

  const badEmail = extractAndValidateStructuredOutput(JSON.stringify({
    id: '123e4567-e89b-12d3-a456-426614174000',
    email: 'not-an-email',
    severity: 'high',
    score: 9,
    items: ['x']
  }), schema);
  assert.equal(badEmail.ok, false);

  const badScore = extractAndValidateStructuredOutput(JSON.stringify({
    id: '123e4567-e89b-12d3-a456-426614174000',
    email: 'sec@acme.example',
    severity: 'high',
    score: 99,
    items: ['x']
  }), schema);
  assert.equal(badScore.ok, false);
});

test('loadWorkspaceSkills discovers project-scoped .causyne/skills and prefers project overrides over user skills', () => {
  const ws = makeTempDir('causyne-proj-skills-');
  const userDir = makeTempDir('causyne-user-skills-');
  try {
    writeUserSkill({
      domain: 'deploy',
      name: 'release-check',
      content: '---\nname: release-check\ndescription: User default release check\n---\nUser instructions',
      overwrite: true
    }, userDir);
    writeUserSkill({
      domain: 'deploy',
      name: 'release-check',
      content: '---\nname: release-check\ndescription: Repo-specific release check\n---\nProject instructions',
      overwrite: true
    }, projectSkillsRoot(ws));

    const loaded = loadWorkspaceSkills(ws, userDir);
    assert.equal(loaded.skills.length, 1);
    assert.equal(loaded.skills[0]!.source, 'project');
    assert.equal(loaded.skills[0]!.description, 'Repo-specific release check');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(userDir, { recursive: true, force: true });
  }
});

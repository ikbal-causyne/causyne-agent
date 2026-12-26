import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SmartTools } from '../src/SmartTools.js';
import { isCoreTool } from '../src/toolPacks.js';
import { selfRepairToolCall } from '../src/tools/toolSelfRepair.js';
import { applyDeterministicEdit } from '../src/tools/fsEdit.js';
import { applyHunksToText, parsePatchText } from '../src/tools/applyPatch.js';
import { shortenOversizedToolObservations } from '../src/historyPruner.js';
import { stripAnsi, isFinalCommandSearch, isPersistentServerCommand, getEnhancedEnv } from '../src/tools/sysRun.js';
import { outcomeFromResult, scanMutation } from '../src/observer/evidence.js';
import { assessVerification } from '../src/verificationPlan.js';
import { ColdObserver } from '../src/observer/coldObserver.js';
import { compileToolObservation } from '../src/memory/episodicStore.js';
import { TurnProgressGuard } from '../src/core/turnProgressGuard.js';
import { StallGuardController } from '../src/stallGuard.js';
import { buildCompactionWorkingSetBlock } from '../src/core/compactionWorkingSet.js';
import { compactSessionMessages } from '../src/core/contextCompactor.js';
import { BUILTIN_SPECIALIST_PROFILES } from '../src/agentProfiles.js';
import { TOOL_DEFINITIONS } from '../src/tools/registry.js';
import { AnthropicProvider } from '../src/providers/anthropic.js';
import { GeminiProvider } from '../src/providers/gemini.js';
import { normalizeOpenAIChatChoiceResponse } from '../src/providers/wireNormalizer.js';
import { collectFastSyntaxDiagnostics } from '../src/lsp/lspClient.js';

describe('Frontier Engine Hardening Suite', () => {
  test('SmartTools.schemas partitions core tools ahead of non-core tools so Anthropic never defers sysRun or fs_list', () => {
    const smart = new SmartTools();
    const eligible = [
      { name: 'apply_patch' },
      { name: 'creative_apps' },
      { name: 'fs_read' },
      { name: 'fs_list' },
      { name: 'sysRun' },
      { name: 'tool_search' }
    ];
    const ordered = smart.schemas(
      eligible,
      new Set(['apply_patch', 'creative_apps', 'fs_read', 'fs_list', 'sysRun']),
      new Set()
    );
    const coreCount = ordered.filter((t) => isCoreTool(t.name)).length;
    for (let i = 0; i < coreCount; i++) {
      assert.equal(isCoreTool(ordered[i]!.name), true, `index ${i} (${ordered[i]!.name}) must be a core tool`);
    }
    const sysRunIdx = ordered.findIndex((t) => t.name === 'sysRun');
    assert.ok(sysRunIdx >= 0 && sysRunIdx < coreCount, 'sysRun must appear inside non-deferred core slice');
  });

  test('toolSelfRepair parses stringified JSON edits before alias mapping and resolves patch/filePath aliases', () => {
    const editRepair = selfRepairToolCall(
      {
        id: 'tc1',
        function: {
          name: 'fs_edit',
          arguments: JSON.stringify({
            path: 'demo.ts',
            edits: JSON.stringify([{ old_string: 'const a = 1;', replacement: 'const a = 2;' }])
          })
        }
      },
      {
        type: 'object',
        properties: {
          path: { type: 'string' },
          edits: { type: 'array' }
        },
        required: ['path', 'edits']
      }
    );
    assert.equal(editRepair.error, undefined);
    assert.ok(Array.isArray(editRepair.args.edits));
    const first = (editRepair.args.edits as Array<Record<string, unknown>>)[0]!;
    assert.equal(first.searchContent, 'const a = 1;');
    assert.equal(first.replaceContent, 'const a = 2;');
    assert.equal('old_string' in first, false);
    assert.equal('replacement' in first, false);

    const patchRepair = selfRepairToolCall(
      {
        id: 'tc2',
        function: {
          name: 'apply_patch',
          arguments: JSON.stringify({ diff: '*** Begin Patch\n*** End Patch' })
        }
      },
      {
        type: 'object',
        properties: { patch: { type: 'string' } },
        required: ['patch']
      }
    );
    assert.equal(patchRepair.args.patch, '*** Begin Patch\n*** End Patch');
  });

  test('fsEdit and applyPatch preserve relative nested indentation under Tier-3 / relaxed matching', () => {
    const py = [
      'def run(flag):',
      '    if flag:',
      '        return 1',
      '    return 0',
      ''
    ].join('\n');
    const res = applyDeterministicEdit(
      py,
      'if flag:\n    return 1',
      'if flag:\n    x = 2\n    return x',
      false,
      0
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.ok(res.nextContent.includes('    if flag:\n        x = 2\n        return x'));
    }

    const patchOps = parsePatchText([
      '*** Begin Patch',
      '*** Update File: demo.py',
      '@@',
      ' if flag:',
      '-    return 1',
      '+    x = 3',
      '+    return x',
      '*** End Patch'
    ].join('\n'));
    const updateOp = patchOps[0];
    assert.ok(updateOp && updateOp.type === 'update');
    const patched = applyHunksToText(py, updateOp.hunks, 'demo.py');
    assert.ok(patched.includes('    if flag:\n        x = 3\n        return x'));
  });

  test('shortenOversizedToolObservations honors preserveRecent, fsReadThreshold, and skipRecoveryReads', () => {
    const mediumRead = 'line\n'.repeat(1200); // ~6000 chars
    const msgs = [
      { role: 'tool', name: 'fs_read', content: mediumRead, tool_call_id: 'old-read' },
      { role: 'tool', name: 'sysRun', content: 'x'.repeat(6000), tool_call_id: 'recovery', isRecoveryRead: true },
      { role: 'tool', name: 'sysRun', content: 'y'.repeat(6000), tool_call_id: 'fresh-sysrun' }
    ];
    const result = shortenOversizedToolObservations(msgs, {
      taskId: 'frontier-test',
      preserveRecent: 1,
      fsReadThreshold: 16000,
      skipRecoveryReads: true
    });
    assert.equal(result.pruned, 0);
    assert.equal(msgs[0]!.content, mediumRead);
    assert.equal(msgs[1]!.content.length, 6000);
    assert.equal(msgs[2]!.content.length, 6000);
  });

  test('sysRun strips ST-terminated OSC-8 ANSI, treats rg exit-1 as search, narrows server heuristic, and sets non-interactive env', () => {
    const osc8 = '\u001B]8;;https://example.com\u001B\\Click\u001B]8;;\u001B\\';
    assert.equal(stripAnsi(osc8), 'Click');
    assert.equal(isFinalCommandSearch('rg TODO src/'), true);
    assert.equal(isPersistentServerCommand('python3 main.py'), false);
    assert.equal(isPersistentServerCommand('node server.js'), true);
    const env = getEnhancedEnv({ PATH: '/usr/bin' });
    assert.equal(env.CI, 'true');
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(env.PAGER, 'cat');
    assert.equal(env.NO_COLOR, '1');
  });

  test('apply_patch integrates with ColdObserver, VerificationPlan, and Episodic Memory', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-patch-gate-'));
    try {
      const patch = [
        '*** Begin Patch',
        '*** Update File: package.json',
        '@@',
        '-"version": "1.0.0"',
        '+"version": "1.0.1"',
        '*** Update File: src/core.ts',
        '@@',
        '-export const n = 1;',
        '+export const n = 2;',
        '*** End Patch'
      ].join('\n');

      const scan = scanMutation('apply_patch', { patch }, { workspaceRoot: tmp });
      assert.ok(scan.evidence.some((e) => e.code === 'write-critical-config'), 'ColdObserver must flag package.json inside apply_patch');

      const outcome = outcomeFromResult('apply_patch', { patch }, { success: true }, Date.now());
      assert.deepEqual(outcome.paths, ['package.json', 'src/core.ts']);
      const plan = assessVerification({ outcomes: [outcome] });
      assert.ok(plan.gaps.some((g) => g.domain === 'code'));

      const observer = new ColdObserver({ mode: 'deterministic', strictness: 'standard' });
      const audit = await observer.auditTurnVerification({
        taskId: 't1',
        userPrompt: 'Fix core.ts',
        toolHistory: [outcome],
        agentClaim: 'All tests passed and the build is clean!'
      });
      assert.equal(audit.overconfident, true);

      const obs = compileToolObservation({
        taskId: 't1',
        workspace: tmp,
        toolName: 'apply_patch',
        args: { patch },
        result: { success: true }
      });
      assert.ok(obs);
      assert.deepEqual(obs.filesModified, ['package.json', 'src/core.ts']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('TurnProgressGuard catches interleaved read/edit loops and StallGuard catches failing cycles', () => {
    const guard = new TurnProgressGuard();
    let sawNudge = false;
    let sawStop = false;
    for (let i = 0; i < 12; i++) {
      // Interleave a read step between every failing edit step
      guard.recordStep([{ toolName: 'fs_read', args: { path: 'a.ts' }, resultText: `read ${i}`, failed: false }]);
      const decision = guard.recordStep([
        { toolName: 'fs_edit', args: { path: 'a.ts', attempt: i }, resultText: 'not found', failed: true }
      ]);
      if (decision.action === 'nudge') sawNudge = true;
      if (decision.action === 'stop') sawStop = true;
    }
    assert.equal(sawNudge, true);
    assert.equal(sawStop, true);

    const stall = new StallGuardController({ warningsEnabled: true, hardStopEnabled: false });
    let cycleNotice: string | null = null;
    for (let lap = 0; lap < 4; lap++) {
      stall.observeCall('fs_edit', { path: 'a.ts' }, { success: false, error: 'mismatch' }, `e${lap}`, true);
      const obs = stall.observeCall('sysRun', { command: 'npm test' }, { success: false, error: 'exit 1' }, `t${lap}`, true);
      if (obs.notice && obs.notice.includes('failing cycle')) cycleNotice = obs.notice;
    }
    assert.ok(cycleNotice, 'StallGuard must detect repeating multi-step failing cycles');
  });

  test('BUILTIN_SPECIALIST_PROFILES only reference valid canonical tools from TOOL_DEFINITIONS', () => {
    const catalogue = new Set((TOOL_DEFINITIONS as Array<{ name: string }>).map((t) => t.name));
    for (const profile of Object.values(BUILTIN_SPECIALIST_PROFILES)) {
      for (const toolName of profile.toolScope) {
        assert.equal(catalogue.has(toolName), true, `Profile "${profile.name}" contains unknown tool "${toolName}"`);
      }
    }
  });

  test('Anthropic & Gemini preserve prefix caching on mid-conversation system notices and propagate finishReason', async () => {
    const origFetch = globalThis.fetch;
    let anthropicBody: any = null;
    let geminiBody: any = null;
    try {
      globalThis.fetch = (async (input: any, init: any) => {
        const parsedUrl = new URL(typeof input === 'string' ? input : input.url);
        if (parsedUrl.hostname === 'api.anthropic.com') {
          anthropicBody = JSON.parse(init.body);
          return new Response(JSON.stringify({
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'max_tokens',
            usage: { input_tokens: 100, output_tokens: 50 }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        geminiBody = JSON.parse(init.body);
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'MAX_TOKENS' }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch;

      const anthropic = new AnthropicProvider({ apiKey: 'sk-ant-test', model: 'claude-sonnet-4-6' });
      const aRes = await anthropic.chat([
        { role: 'system', content: 'Base static prompt', cacheAnchor: true },
        { role: 'system', content: 'Tools catalog', cacheAnchor: true },
        { role: 'system', content: 'Large workspace static context', cacheAnchor: true },
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi' },
        { role: 'system', content: '[STALL GUARD] mid-turn reminder' },
        { role: 'user', content: 'Continue' }
      ]);
      assert.equal(aRes.finishReason, 'max_tokens');
      assert.equal(anthropicBody.system.length, 3, 'Mid-conversation system notice must not hoist into top system array');
      assert.equal(anthropicBody.system[0].cache_control?.type, 'ephemeral');
      assert.equal(anthropicBody.system[2].cache_control?.type, 'ephemeral', 'Last cacheAnchor system block must be cached');

      const gemini = new GeminiProvider({ apiKey: 'test-gemini-key', model: 'gemini-2.5-flash' });
      const gRes = await gemini.chat([
        { role: 'system', content: 'Top system instruction' },
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi' },
        { role: 'system', content: '[STALL GUARD] mid-turn notice' },
        { role: 'user', content: 'Continue' }
      ]);
      assert.equal(gRes.finishReason, 'max_tokens');
      assert.equal(geminiBody.systemInstruction.parts.length, 1, 'Mid-turn system notice must not mutate Gemini systemInstruction');
    } finally {
      globalThis.fetch = origFetch;
    }

    const norm = normalizeOpenAIChatChoiceResponse({
      choices: [{ message: { content: 'hi' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 }
    });
    assert.equal(norm.finishReason, 'length');
  });

  test('compactionWorkingSet marks apply_patch targets stale and ignores decayed stubs; fast syntax check works', async () => {
    const block = buildCompactionWorkingSetBlock([
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'r1', function: { name: 'fs_read', arguments: JSON.stringify({ path: 'src/a.ts' }) } }]
      },
      {
        role: 'tool',
        name: 'fs_read',
        tool_call_id: 'r1',
        content: JSON.stringify({ success: true, output: 'export function alpha() {\n  return 1;\n}\n// extra padding line\n' })
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'p1', function: { name: 'apply_patch', arguments: JSON.stringify({ patch: '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch' }) } }]
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'r2', function: { name: 'fs_read', arguments: JSON.stringify({ path: 'src/b.ts' }) } }]
      },
      {
        role: 'tool',
        name: 'fs_read',
        tool_call_id: 'r2',
        content: '[decayed] Earlier fs_read output was archived to /tmp/spill.txt and elided from active context.'
      }
    ]);
    assert.ok(block.includes('edited after read'), 'apply_patch target must be marked edited after read');
    assert.equal(block.includes('src/b.ts'), false, 'decayed stub must not produce fake working-set entry');

    const compacted = compactSessionMessages([
      { role: 'user', content: 'Fix bug' },
      { role: 'assistant', content: '', tool_calls: [{ id: 's1', function: { name: 'sysRun', arguments: '{"command":"npm test"}' } }] },
      { role: 'tool', name: 'sysRun', tool_call_id: 's1', content: JSON.stringify({ success: false, error: 'Command exited with code 1', output: 'FAIL: expected 42 got 0' }) },
      { role: 'assistant', content: 'Checking' },
      { role: 'user', content: 'Next' },
      { role: 'assistant', content: 'Fixing' }
    ], { keepRecentTurns: 2, activePlan: [{ step: 'Fix math', status: 'in_progress' }] });
    assert.equal(compacted.compacted, true);
    assert.ok(compacted.summaryText.includes('expected 42 got 0'));
    assert.ok(compacted.summaryText.includes('Fix math'));

    const syntaxErrs = await collectFastSyntaxDiagnostics('/tmp/bad.json', '{ "a": }');
    assert.equal(syntaxErrs.length, 1);
  });
});

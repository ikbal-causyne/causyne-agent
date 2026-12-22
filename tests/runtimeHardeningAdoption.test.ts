import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  detectTruncatedRewrite,
  extractPathFromPartialJson,
  formatTruncatedToolCallError,
  isFileMutatingTool,
  isTruncatedJsonPrefix,
  netOpenBrackets
} from '../src/tools/truncatedWriteGuard.js';
import { repairJsonArguments, selfRepairToolCall } from '../src/tools/toolSelfRepair.js';
import { fsWrite } from '../src/tools/fsWrite.js';
import {
  createPinnedLookup,
  pinnedHttpFetch,
  resolvePinnedPublicAddresses
} from '../src/browser/pinnedFetch.js';
import {
  buildCompactionWorkingSetBlock,
  buildLeanContextGuidance,
  extractFileDeclarationOutline,
  getProviderCacheTtlMs,
  shouldDeferInPlacePruning
} from '../src/core/compactionWorkingSet.js';
import { buildCodexStyleSummary } from '../src/core/contextCompactor.js';
import {
  ThinkTagStream,
  stripInlineThinkBlocksLinear
} from '../src/providers/thinkTagStream.js';
import {
  buildReasoningCompatRetryPayload,
  clearByokReasoningCompatCache,
  shouldOmitReasoningEffort,
  shouldOmitReasoningReplay,
  stripReasoningReplayFromMessages
} from '../src/providers/byokReasoningCompat.js';
import {
  MAX_CONSECUTIVE_STREAM_RECOVERIES,
  classifyStreamEndRecovery,
  shouldNudgeEmptyFinalReply
} from '../src/providers/streamRecovery.js';
import {
  FILE_EDIT_IDENTICAL_NUDGE,
  FILE_EDIT_IDENTICAL_STOP,
  FILE_EDIT_VARIED_NUDGE,
  FILE_EDIT_VARIED_STOP,
  MAX_UNFINISHED_PLAN_NUDGES,
  NO_PROGRESS_STOP_THRESHOLD,
  TurnProgressGuard,
  evaluateUnfinishedPlanNudge
} from '../src/core/turnProgressGuard.js';
import { detectShellMismatchHint } from '../src/tools/shellMismatchHint.js';
import {
  BOUNDED_DIFF_MAX_LINES,
  createBoundedUnifiedDiff,
  createSpanPatch
} from '../src/utils/boundedDiff.js';
import {
  RACY_WINDOW_MS,
  buildFileFingerprint,
  isFingerprintStorable,
  loadRepoMapDiskCache,
  saveRepoMapDiskCache
} from '../src/codebase/repoMapCache.js';
import { buildRepoMap } from '../src/codebase/repoMap.js';
import {
  BUILTIN_SPECIALIST_PROFILES,
  resolveBuiltinSpecialistProfile
} from '../src/agentProfiles.js';
import {
  buildSafeParentPrefix,
  subagentOrchestrator
} from '../src/tools/subagentOrchestrator.js';
import { startSkybridgeServer } from '../src/web/skybridgeServer.js';
import { createDefaultLoopFactory } from '../src/web/server/activeRuns.js';
import { createApprovalScope } from '../src/approvalGrants.js';
import { isServerGranted, removeServer } from '../src/mcp/mcpRegistry.js';

describe('Sprint 1: Truncated-Write Guard, Pinned Fetch, & Cache-Preserving Compaction', () => {
  test('isTruncatedJsonPrefix & extractPathFromPartialJson detect cut-off JSON writes', () => {
    const partial = '{"path": "src/app.ts", "content": "export function main() {\\n  return 1;';
    assert.equal(isFileMutatingTool('fs_write'), true);
    assert.equal(isFileMutatingTool('fs_read'), false);
    assert.equal(isTruncatedJsonPrefix(partial), true);
    assert.equal(isTruncatedJsonPrefix('{"path":"src/app.ts","content":"ok"}'), false);
    assert.equal(extractPathFromPartialJson(partial), 'src/app.ts');
    assert.match(formatTruncatedToolCallError('fs_write', 'src/app.ts'), /cut off/i);

    const refused = repairJsonArguments(partial, { allowTruncatedBalance: false, toolName: 'fs_write' });
    assert.equal(refused.repaired, false);
    assert.match(String(refused.error || ''), /cut off/i);

    const callResult = selfRepairToolCall({
      name: 'fs_write',
      arguments: partial
    });
    assert.equal(callResult.repaired, false);
    assert.match(String(callResult.error || ''), /cut off/i);
  });

  test('fsWrite refuses truncated full-file rewrites without touching disk, while allowing valid shorter refactors', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-trunc-guard-'));
    try {
      const target = path.join(tmp, 'module.ts');
      const existingLines = [
        'export function alpha() {',
        ...Array.from({ length: 38 }, (_, i) => `  const v${i} = ${i};`),
        '  return v0;',
        '}'
      ];
      const original = existingLines.join('\n') + '\n';
      fs.writeFileSync(target, original, 'utf8');

      const brokenShort = [
        'export function alpha() {',
        '  const v0 = 1;',
        '  if (v0 > 0) {'
      ].join('\n');
      assert.ok(netOpenBrackets(brokenShort) > 0);
      assert.ok(detectTruncatedRewrite(original, brokenShort));

      const blocked = await fsWrite.execute(
        { path: target, content: brokenShort },
        { workspaceRoot: tmp }
      );
      assert.equal(blocked.success, false);
      assert.match(String(blocked.error || ''), /cut-off file rewrite/i);
      assert.equal(fs.readFileSync(target, 'utf8'), original);

      // A balanced shorter refactor must still succeed.
      const cleanShort = 'export function alpha() {\n  return 42;\n}\n';
      assert.equal(detectTruncatedRewrite(original, cleanShort), null);
      const allowed = await fsWrite.execute(
        { path: target, content: cleanShort },
        { workspaceRoot: tmp }
      );
      assert.equal(allowed.success, true);
      assert.equal(fs.readFileSync(target, 'utf8'), cleanShort);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('pinnedFetch rejects private/loopback IPs and pins validated IP on the actual socket', async () => {
    await assert.rejects(
      () => resolvePinnedPublicAddresses('rebind.example', {
        resolveAddresses: async () => ['93.184.216.34', '127.0.0.1']
      }),
      /private or reserved/i
    );

    const validated = await resolvePinnedPublicAddresses('public.example', {
      resolveAddresses: async () => ['93.184.216.34']
    });
    assert.deepEqual(validated, ['93.184.216.34']);

    const lookup = createPinnedLookup({
      resolveAddresses: async () => ['93.184.216.34']
    });
    const pinnedResult = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      lookup('public.example', {}, (err, address, family) => {
        if (err) reject(err);
        else resolve({ address: String(address), family: Number(family) });
      });
    });
    assert.deepEqual(pinnedResult, { address: '93.184.216.34', family: 4 });

    const server = http.createServer((req, res) => {
      if (req.url === '/gzip') {
        const body = zlib.gzipSync(Buffer.from('hello pinned fetch', 'utf8'));
        res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
        res.end(body);
        return;
      }
      if (req.url === '/redir') {
        res.writeHead(302, { location: '/gzip' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const gzipRes = await pinnedHttpFetch(`http://127.0.0.1:${addr.port}/gzip`, {
        isBlocked: () => false
      });
      assert.equal(gzipRes.status, 200);
      assert.equal(await gzipRes.text(), 'hello pinned fetch');

      const redirRes = await pinnedHttpFetch(`http://127.0.0.1:${addr.port}/redir`, {
        isBlocked: () => false
      });
      assert.equal(redirRes.status, 302);
      assert.equal(redirRes.headers.get('location'), '/gzip');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('compactionWorkingSet defers warm-cache pruning and builds declaration outline stubs', () => {
    assert.equal(getProviderCacheTtlMs('anthropic', 'claude-sonnet-4'), 5 * 60 * 1000);
    assert.equal(getProviderCacheTtlMs('deepseek', 'deepseek-chat'), 15 * 60 * 1000);
    assert.equal(getProviderCacheTtlMs('ollama', 'qwen3'), 0);

    const now = 1_000_000;
    assert.equal(shouldDeferInPlacePruning({
      providerName: 'anthropic',
      lastModelTurnAtMs: now - 60_000,
      nowMs: now,
      currentChars: 50_000,
      compactionCeilingChars: 100_000
    }), true);
    assert.equal(shouldDeferInPlacePruning({
      providerName: 'anthropic',
      lastModelTurnAtMs: now - 60_000,
      nowMs: now,
      currentChars: 90_000,
      compactionCeilingChars: 100_000
    }), false);
    assert.equal(shouldDeferInPlacePruning({
      providerName: 'anthropic',
      lastModelTurnAtMs: now - 6 * 60 * 1000,
      nowMs: now,
      currentChars: 50_000,
      compactionCeilingChars: 100_000
    }), false);

    const extracted = extractFileDeclarationOutline(
      [
        'export interface Config {',
        '  port: number;',
        '}',
        'export class Server {',
        '  start() {}',
        '}',
        'export async function boot(cfg: Config) {',
        '  return cfg.port;',
        '}'
      ].join('\n')
    );
    assert.equal(extracted.lines, 9);
    assert.match(extracted.outline, /L1 export interface Config/);
    assert.match(extracted.outline, /L4 export class Server/);
    assert.match(extracted.outline, /L7 export async function boot/);

    const msgs = [
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', function: { name: 'fs_read', arguments: JSON.stringify({ path: 'src/a.ts' }) } }]
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: 'export interface HelperOptions {\n  strict: boolean;\n}\nexport function helper(opts: HelperOptions) {\n  return opts.strict ? 1 : 0;\n}\n'
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c2', function: { name: 'fs_edit', arguments: JSON.stringify({ path: 'src/a.ts' }) } }]
      },
      { role: 'tool', tool_call_id: 'c2', content: '{"success":true}' }
    ];
    const workingSet = buildCompactionWorkingSetBlock(msgs);
    assert.match(workingSet, /src\/a\.ts/);
    assert.match(workingSet, /edited after read/i);
    assert.match(workingSet, /L4 export function helper/);

    const summary = buildCodexStyleSummary(msgs, 'Update helper');
    assert.match(summary, /Working-set file outlines/i);
    assert.match(buildLeanContextGuidance(128_000), /100k token compaction budget/);
  });
});

describe('Sprint 2: ThinkTagStream, Adaptive BYOK Reasoning Compat, & Stream Recovery', () => {
  test('ThinkTagStream splits chunked think tags, flushes unclosed leading tags, and handles orphan close tags', () => {
    assert.equal(stripInlineThinkBlocksLinear('a<think>secret</think>b'), 'ab');

    const s1 = new ThinkTagStream();
    const out1 = [
      ...s1.push('<thi'),
      ...s1.push('nk>plan step 1'),
      ...s1.push('</thi'),
      ...s1.push('nk>Final answer'),
      ...s1.flush({ stepCompleted: true })
    ];
    const reasoning1 = out1.filter((s) => s.type === 'reasoning').map((s) => s.text).join('');
    const text1 = out1.filter((s) => s.type === 'text').map((s) => s.text).join('');
    assert.equal(reasoning1, 'plan step 1');
    assert.equal(text1, 'Final answer');

    const s2 = new ThinkTagStream();
    const out2 = [...s2.push('<think>actually visible reply'), ...s2.flush({ stepCompleted: true })];
    assert.equal(out2.filter((s) => s.type === 'text').map((s) => s.text).join(''), 'actually visible reply');

    const s3 = new ThinkTagStream();
    const out3 = [...s3.push('Use the <think> tag carefully.'), ...s3.flush({ stepCompleted: true })];
    assert.equal(out3.filter((s) => s.type === 'text').map((s) => s.text).join(''), 'Use the <think> tag carefully.');

    const s4 = new ThinkTagStream({ implicitOpen: true });
    const out4 = [...s4.push('hidden thought</think>Visible'), ...s4.flush({ stepCompleted: true })];
    assert.equal(out4.filter((s) => s.type === 'reasoning').map((s) => s.text).join(''), 'hidden thought');
    assert.equal(out4.filter((s) => s.type === 'text').map((s) => s.text).join(''), 'Visible');
  });

  test('byokReasoningCompat caches rejecting endpoints, pre-strips Groq, and never strips DeepSeek required thinking', () => {
    clearByokReasoningCompatCache();
    assert.equal(shouldOmitReasoningReplay('https://api.groq.com/openai/v1', 'llama-3.3-70b'), true);
    assert.equal(shouldOmitReasoningReplay('https://api.deepseek.com/v1', 'deepseek-reasoner'), false);

    const msgs = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok', reasoning_content: 'chain', reasoning_details: [{ type: 'text' }] }
    ];
    const stripped = stripReasoningReplayFromMessages(msgs);
    assert.equal(stripped.changed, true);
    assert.equal('reasoning_content' in (stripped.messages[1] as Record<string, unknown>), false);

    const endpoint = 'https://gateway.example.test/v1';
    const model = 'custom-reasoner';
    const plan1 = buildReasoningCompatRetryPayload({
      endpoint,
      model,
      status: 400,
      errorMessage: 'Extra inputs are not permitted: reasoning_content',
      payload: { model, messages: msgs }
    });
    assert.ok(plan1);
    assert.equal(plan1.kind, 'strip_reasoning_replay');
    assert.equal(shouldOmitReasoningReplay(endpoint, model), true);

    const plan2 = buildReasoningCompatRetryPayload({
      endpoint,
      model,
      status: 400,
      errorMessage: 'Unsupported parameter: reasoning_effort',
      payload: { model, messages: msgs, reasoning_effort: 'high' }
    });
    assert.ok(plan2);
    assert.equal(plan2.kind, 'strip_reasoning_effort');
    assert.equal('reasoning_effort' in plan2.nextPayload, false);
    assert.equal(shouldOmitReasoningEffort(endpoint, model), true);

    // Must NOT strip when DeepSeek explicitly requires reasoning_content.
    const deepseekRequired = buildReasoningCompatRetryPayload({
      endpoint: 'https://api.deepseek.com/v1',
      model: 'deepseek-reasoner',
      status: 400,
      errorMessage: 'Missing reasoning_content field in the assistant message',
      payload: { model: 'deepseek-reasoner', messages: msgs }
    });
    assert.equal(deepseekRequired, null);
    clearByokReasoningCompatCache();
  });

  test('streamRecovery classifies silent cuts, output limits, reasoning-only stops, and empty final replies', () => {
    assert.equal(MAX_CONSECUTIVE_STREAM_RECOVERIES, 3);

    const cut = classifyStreamEndRecovery({
      aborted: false,
      finishReason: null,
      hasUsage: false,
      receivedReasoning: false,
      yieldedText: true,
      yieldedToolCalls: false
    });
    assert.equal(cut?.kind, 'stream-interrupted');

    const truncatedReasoningOnly = classifyStreamEndRecovery({
      aborted: false,
      finishReason: 'length',
      hasUsage: true,
      receivedReasoning: true,
      yieldedText: false,
      yieldedToolCalls: false
    });
    assert.equal(truncatedReasoningOnly?.kind, 'output-limit');

    const reasoningOnlyStop = classifyStreamEndRecovery({
      aborted: false,
      finishReason: 'stop',
      hasUsage: true,
      receivedReasoning: true,
      yieldedText: false,
      yieldedToolCalls: false
    });
    assert.equal(reasoningOnlyStop?.kind, 'output-limit');

    const normal = classifyStreamEndRecovery({
      aborted: false,
      finishReason: 'stop',
      hasUsage: true,
      receivedReasoning: false,
      yieldedText: true,
      yieldedToolCalls: false
    });
    assert.equal(normal, null);

    const aborted = classifyStreamEndRecovery({
      aborted: true,
      finishReason: null,
      hasUsage: false,
      receivedReasoning: false,
      yieldedText: false,
      yieldedToolCalls: false
    });
    assert.equal(aborted, null);

    assert.equal(shouldNudgeEmptyFinalReply({
      responseText: '<think>only thoughts</think>',
      hasToolCalls: false,
      alreadyNudgedThisTurn: false
    }), true);
    assert.equal(shouldNudgeEmptyFinalReply({
      responseText: '',
      hasToolCalls: false,
      alreadyNudgedThisTurn: true
    }), false);
  });
});

describe('Sprint 3: Turn-Progress Guard, Shell Mismatch Hints, & Bounded Unified Diffs', () => {
  test('TurnProgressGuard detects identical/varied file-edit loops and 40-step zero-progress streaks', () => {
    const g1 = new TurnProgressGuard();
    for (let i = 1; i < FILE_EDIT_IDENTICAL_NUDGE; i++) {
      assert.equal(
        g1.recordStep([{ toolName: 'fs_edit', args: { path: 'a.ts', old_str: 'x' }, resultText: 'not found', failed: true }]).action,
        'continue'
      );
    }
    const nudge1 = g1.recordStep([{ toolName: 'fs_edit', args: { path: 'a.ts', old_str: 'x' }, resultText: 'not found', failed: true }]);
    assert.equal(nudge1.action, 'nudge');
    let stop1 = nudge1;
    for (let i = FILE_EDIT_IDENTICAL_NUDGE + 1; i <= FILE_EDIT_IDENTICAL_STOP; i++) {
      stop1 = g1.recordStep([{ toolName: 'fs_edit', args: { path: 'a.ts', old_str: 'x' }, resultText: 'not found', failed: true }]);
    }
    assert.equal(stop1.action, 'stop');

    const g2 = new TurnProgressGuard();
    let variedNudge = false;
    let variedStop = false;
    for (let i = 1; i <= FILE_EDIT_VARIED_STOP; i++) {
      const dec = g2.recordStep([{ toolName: 'fs_edit', args: { path: 'b.ts', old_str: `try-${i}` }, resultText: `miss-${i}`, failed: true }]);
      if (i === FILE_EDIT_VARIED_NUDGE && dec.action === 'nudge') variedNudge = true;
      if (i === FILE_EDIT_VARIED_STOP && dec.action === 'stop') variedStop = true;
    }
    assert.equal(variedNudge, true);
    assert.equal(variedStop, true);

    // 40-step zero-progress stop using repeated outcomes, reset by an accepted file mutation.
    const g3 = new TurnProgressGuard();
    // Seed a single read outcome first (counts as progress once), then repeat it 39 times.
    assert.equal(g3.recordStep([{ toolName: 'fs_read', args: { path: 'f1.ts' }, resultText: 'same', failed: false }]).action, 'continue');
    for (let i = 1; i < NO_PROGRESS_STOP_THRESHOLD; i++) {
      const dec = g3.recordStep([{ toolName: 'fs_read', args: { path: 'f1.ts' }, resultText: 'same', failed: false }]);
      assert.equal(dec.action, 'continue');
    }
    // Accepted mutation resets the streak immediately.
    assert.equal(g3.recordStep([{ toolName: 'fs_write', args: { path: 'out.ts' }, resultText: 'ok', failed: false }]).action, 'continue');
    assert.equal(g3.noProgressStreak, 0);

    // Now repeat the already-seen read outcome NO_PROGRESS_STOP_THRESHOLD times -> stop!
    let stoppedAt40 = false;
    for (let i = 1; i <= NO_PROGRESS_STOP_THRESHOLD; i++) {
      const dec = g3.recordStep([{ toolName: 'fs_read', args: { path: 'f1.ts' }, resultText: 'same', failed: false }]);
      if (i === NO_PROGRESS_STOP_THRESHOLD && dec.action === 'stop') stoppedAt40 = true;
    }
    assert.equal(stoppedAt40, true);
  });

  test('evaluateUnfinishedPlanNudge nudges bounded times and stops if plan does not advance', () => {
    const state = { nudges: 0, lastPlanKey: '' };
    const plan = [
      { step: 'Read files', status: 'completed' },
      { step: 'Apply patch', status: 'in_progress' }
    ];
    const first = evaluateUnfinishedPlanNudge(plan, state);
    assert.equal(first.action, 'nudge');
    assert.equal(state.nudges, 1);

    // Same plan key -> stops immediately without wasting a second nudge.
    const stalled = evaluateUnfinishedPlanNudge(plan, state);
    assert.equal(stalled.action, 'end');

    // Advanced plan -> second nudge allowed, then cap reached.
    const planAdvanced = [
      { step: 'Read files', status: 'completed' },
      { step: 'Apply patch', status: 'completed' },
      { step: 'Run tests', status: 'pending' }
    ];
    const second = evaluateUnfinishedPlanNudge(planAdvanced, state);
    assert.equal(second.action, 'nudge');
    assert.equal(state.nudges, MAX_UNFINISHED_PLAN_NUDGES);

    const capped = evaluateUnfinishedPlanNudge([
      ...planAdvanced,
      { step: 'Final check', status: 'pending' }
    ], state);
    assert.equal(capped.action, 'end');
  });

  test('detectShellMismatchHint diagnoses cross-OS shell dialect mismatches accurately', () => {
    assert.equal(detectShellMismatchHint({
      platform: 'darwin',
      shell: '/bin/bash',
      command: 'ls -la',
      output: '',
      exitCode: 0
    }), undefined);

    const psHint = detectShellMismatchHint({
      platform: 'win32',
      shell: 'powershell.exe',
      command: 'npm run build && npm test',
      output: "The token '&&' is not a valid statement separator in this version.",
      exitCode: 1
    });
    assert.match(String(psHint || ''), /PowerShell 5\.1/i);

    const bashCmdletHint = detectShellMismatchHint({
      platform: 'win32',
      shell: 'bash.exe',
      command: 'Get-ChildItem -Force',
      output: 'bash: Get-ChildItem: command not found',
      exitCode: 127
    });
    assert.match(String(bashCmdletHint || ''), /PowerShell cmdlet/i);

    const cmdUnixHint = detectShellMismatchHint({
      platform: 'win32',
      shell: 'cmd.exe',
      command: 'ls -la',
      output: "'ls' is not recognized as an internal or external command",
      exitCode: 1
    });
    assert.match(String(cmdUnixHint || ''), /cmd\.exe/i);

    const pythonStubHint = detectShellMismatchHint({
      platform: 'win32',
      shell: 'bash.exe',
      command: 'python3 -V',
      output: 'Python was not found; run without arguments to install from the Microsoft Store',
      exitCode: 9009
    });
    assert.match(String(pythonStubHint || ''), /Windows Store stub/i);
  });

  test('createSpanPatch and createBoundedUnifiedDiff generate clean diffs with linear fallback for huge files', () => {
    const patch = createSpanPatch('demo.ts', 'line1\nold2\nline3\n', 'line1\nnew2\nline3\n');
    assert.match(patch, /^--- demo\.ts/m);
    assert.match(patch, /^\+\+\+ demo\.ts/m);
    assert.match(patch, /^-old2$/m);
    assert.match(patch, /^\+new2$/m);

    const bigOld = Array.from({ length: BOUNDED_DIFF_MAX_LINES + 50 }, (_, i) => `row-${i}`).join('\n') + '\n';
    const bigNew = bigOld.replace('row-1000', 'row-1000-updated');
    const bounded = createBoundedUnifiedDiff('big.ts', bigOld, bigNew);
    assert.match(bounded, /^-row-1000$/m);
    assert.match(bounded, /^\+row-1000-updated$/m);
  });
});

describe('Sprint 4: Persistent RepoMap Cache, Built-in Specialists, Live Steering, & Project MCP Trust', () => {
  test('repoMapCache persists racy-clean fingerprints and hydrates buildRepoMap across reloads', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-repomap-cache-'));
    const cacheDir = path.join(tmp, '.cache');
    const repoDir = path.join(tmp, 'workspace');
    fs.mkdirSync(repoDir, { recursive: true });
    try {
      const srcFile = path.join(repoDir, 'index.ts');
      fs.writeFileSync(srcFile, 'export function computeScore(x: number) { return x * 2; }\n', 'utf8');
      const past = new Date(Date.now() - RACY_WINDOW_MS - 5_000);
      fs.utimesSync(srcFile, past, past);

      const st = fs.lstatSync(srcFile);
      assert.equal(isFingerprintStorable(st.mtimeMs), true);
      assert.equal(isFingerprintStorable(Date.now()), false);

      const fp = buildFileFingerprint(st);
      saveRepoMapDiskCache(repoDir, new Map([
        ['index.ts', {
          fingerprint: fp,
          language: 'ts',
          symbols: [{ kind: 'function', name: 'computeScore', line: 1, exported: true }],
          imports: []
        }]
      ]), cacheDir);

      const loaded = loadRepoMapDiskCache(repoDir, cacheDir);
      assert.equal(loaded.size, 1);
      assert.equal(loaded.get('index.ts')?.symbols[0]?.name, 'computeScore');

      const map = buildRepoMap(repoDir);
      assert.equal(map.mappedFiles, 1);
      assert.match(map.rendered, /computeScore/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('built-in specialist profiles and buildSafeParentPrefix preserve valid tool-call boundaries', async () => {
    assert.ok(BUILTIN_SPECIALIST_PROFILES['explore']);
    assert.ok(BUILTIN_SPECIALIST_PROFILES['review']);
    assert.ok(BUILTIN_SPECIALIST_PROFILES['research']);
    assert.equal(resolveBuiltinSpecialistProfile('EXPLORE')?.routeClass, 'utility');
    assert.equal(resolveBuiltinSpecialistProfile('review')?.routeClass, 'utility');
    assert.equal(resolveBuiltinSpecialistProfile('unknown-xyz'), null);

    const listed = await subagentOrchestrator.execute({ action: 'list_profiles' });
    assert.equal(listed.success, true);
    const parsed = JSON.parse(String(listed.output || '{}')) as { profiles: Array<{ name: string }> };
    const names = parsed.profiles.map((p) => p.name);
    assert.ok(names.includes('explore'));
    assert.ok(names.includes('review'));
    assert.ok(names.includes('research'));

    const parentMessages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'Inspect repo' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'tc1', function: { name: 'fs_list', arguments: '{}' } }]
      },
      { role: 'tool', tool_call_id: 'tc1', content: '{"success":true}' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'tc2', function: { name: 'agent_subagent_orchestrate', arguments: '{}' } }]
      }
    ];
    const prefix = buildSafeParentPrefix(parentMessages, 24);
    assert.equal(prefix.length, 3);
    assert.equal(prefix[0]?.role, 'user');
    assert.equal(prefix[1]?.role, 'assistant');
    assert.equal(prefix[2]?.role, 'tool');
  });

  test('Skybridge supports live POST /api/chat/steer and one-click POST /api/settings/mcp/trust', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-sprint4-skybridge-'));
    const mcpServerName = `test_proj_mcp_${Date.now()}`;
    fs.writeFileSync(path.join(tmp, '.mcp.json'), JSON.stringify({
      mcpServers: {
        [mcpServerName]: {
          command: 'node',
          args: ['-e', 'process.exit(0)']
        }
      }
    }, null, 2), 'utf8');

    const steeredMessages: string[] = [];
    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => { releaseRun = resolve; });

    const handle = await startSkybridgeServer({
      workspaceRoot: tmp,
      port: 0,
      loopFactory: (sink) => ({
        async run() {
          sink.send(JSON.stringify({ type: 'agent_chunk', delta: 'working...' }));
          await runGate;
          sink.send(JSON.stringify({ type: 'done' }));
        },
        injectSteering(message: string) {
          steeredMessages.push(message);
          return true;
        },
        abort() {
          releaseRun();
        }
      })
    });

    const headers = {
      Authorization: `Bearer ${handle.token}`,
      'Content-Type': 'application/json'
    };

    try {
      const idleSteer = await fetch(`${handle.origin}/api/chat/steer`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: 'switch focus' })
      });
      assert.equal(idleSteer.status, 409);

      const chatPromise = fetch(`${handle.origin}/api/chat`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ prompt: 'Run long analysis' })
      });
      await new Promise((r) => setTimeout(r, 80));

      const steerRes = await fetch(`${handle.origin}/api/chat/steer`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: 'Focus only on TypeScript files' })
      });
      assert.equal(steerRes.status, 200);
      const steerJson = await steerRes.json() as { ok: boolean; steered: boolean };
      assert.equal(steerJson.ok, true);
      assert.equal(steerJson.steered, true);
      assert.deepEqual(steeredMessages, ['Focus only on TypeScript files']);

      releaseRun();
      const chatRes = await chatPromise;
      const streamBody = await chatRes.text();
      assert.match(streamBody, /Steering queued: Focus only on TypeScript files/);

      const unknownTrust = await fetch(`${handle.origin}/api/settings/mcp/trust`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'nonexistent_server' })
      });
      assert.equal(unknownTrust.status, 404);

      const trustRes = await fetch(`${handle.origin}/api/settings/mcp/trust`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: mcpServerName })
      });
      assert.equal(trustRes.status, 200);
      const trustJson = await trustRes.json() as { ok: boolean; trusted: string };
      assert.equal(trustJson.ok, true);
      assert.equal(trustJson.trusted, mcpServerName);
      assert.equal(isServerGranted(mcpServerName), true);

      // Verify the production default loopFactory also exposes live injectSteering.
      const defaultFactory = createDefaultLoopFactory(() => createApprovalScope(), () => 0, 'test-token');
      const defaultLoop = defaultFactory(
        { readyState: 1, send: () => {} },
        'steer-check',
        'test prompt',
        { workspaceRoot: tmp, mode: 'C' }
      );
      assert.equal(typeof defaultLoop.injectSteering, 'function');
      assert.equal(defaultLoop.injectSteering?.('live steering update'), true);
    } finally {
      removeServer(mcpServerName);
      await handle.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

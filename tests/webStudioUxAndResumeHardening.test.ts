import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseMarkdownLinkAt } from '../src/web/client/markdownParse.js';
import {
  isInternalScratchArtifactPath,
  parseWorkspaceFileHref,
  resolveCumulativeProseUpdate,
  type CumulativeProseState
} from '../src/web/client/validators.js';
import { buildArtifactDeckSurface } from '../src/web/client/uiSurface/catalog.js';
import { UiSurfaceStore } from '../src/web/client/uiSurface/store.js';
import {
  extractFileUrlsLinear,
  extractSessionDisplayMessages
} from '../src/web/server/sessionTranscript.js';
import { buildSessionResumePrompt } from '../src/web/server/routesChat.js';
import { startSkybridgeServer } from '../src/web/skybridgeServer.js';
import { AgentLoop } from '../src/agentLoop.js';
import { createSession, saveSessionMessages } from '../src/sessionJournal.js';

test('parseMarkdownLinkAt handles file:// URLs with parentheses in folder and file names cleanly', () => {
  const line = 'Against [Wahyu Zein - Ini my kisah (Mastered).wav](file:///Users/demo/Music/Song%20(Stems)/Wahyu%20Zein%20-%20Ini%20my%20kisah%20(Mastered).wav).';
  const start = line.indexOf('[');
  const parsed = parseMarkdownLinkAt(line, start, false);
  assert.ok(parsed);
  assert.equal(parsed.pending, false);
  assert.equal(parsed.label, 'Wahyu Zein - Ini my kisah (Mastered).wav');
  assert.equal(
    parsed.href,
    'file:///Users/demo/Music/Song%20(Stems)/Wahyu%20Zein%20-%20Ini%20my%20kisah%20(Mastered).wav'
  );
  assert.equal(line.slice(parsed.endIndex + 1), '.');

  const info = parseWorkspaceFileHref(parsed.href, '/Users/demo/Music');
  assert.ok(info);
  assert.equal(info.relPath, 'Song (Stems)/Wahyu Zein - Ini my kisah (Mastered).wav');

  // Folder file:// URL with parenthesized parent directory
  const folderLine = 'Folder: [Guitar_Stems](file:///Users/demo/Music/Song%20(Stems)/Guitar_Stems)';
  const folderParsed = parseMarkdownLinkAt(folderLine, folderLine.indexOf('['), false);
  assert.ok(folderParsed);
  assert.equal(folderParsed.href, 'file:///Users/demo/Music/Song%20(Stems)/Guitar_Stems');
  assert.equal(folderLine.slice(folderParsed.endIndex + 1), '');

  // Streaming pending link with %20 and ( does not leak raw URL
  const pendingLine = 'Checking [Guitar (Melody).wav](file:///Users/demo/Music/Song%20(Stems)/Guitar%20(Melody';
  const pendingParsed = parseMarkdownLinkAt(pendingLine, pendingLine.indexOf('['), true);
  assert.ok(pendingParsed);
  assert.equal(pendingParsed.pending, true);
  assert.equal(pendingParsed.label, 'Guitar (Melody).wav');

  // Session transcript URL extractor preserves balanced parens too
  const extracted = extractFileUrlsLinear(line);
  assert.deepEqual(extracted, ['file:///Users/demo/Music/Song%20(Stems)/Wahyu%20Zein%20-%20Ini%20my%20kisah%20(Mastered).wav']);
});

test('resolveCumulativeProseUpdate strips previously sealed prose across interleaved native tool steps', () => {
  const proseState: CumulativeProseState = { streamKey: null, snapshot: '', segmentOffset: 0 };
  const committed: string[] = [];

  // Step 1 streams T1
  const r1 = resolveCumulativeProseUpdate({
    incoming: 'Completed stereo analysis.',
    streaming: true,
    streamId: 1,
    hasActiveSegment: false,
    activeSegmentText: '',
    committedSegments: committed,
    state: proseState
  });
  assert.equal(r1.skip, false);
  assert.equal(r1.segmentText, 'Completed stereo analysis.');

  // Native tool runs -> turnView seals segment 1
  committed.push(r1.segmentText);

  // Step 2 streams cumulative T1 + T2 under same streamId=1
  const r2 = resolveCumulativeProseUpdate({
    incoming: 'Completed stereo analysis.\n\nHTDemucs finished cleanly.',
    streaming: true,
    streamId: 1,
    hasActiveSegment: false,
    activeSegmentText: '',
    committedSegments: committed,
    state: proseState
  });
  assert.equal(r2.skip, false);
  assert.equal(r2.segmentText, 'HTDemucs finished cleanly.');

  // Native tool runs -> turnView seals segment 2
  committed.push(r2.segmentText);

  // Final non-streaming event repeats full T1 + T2 with different whitespace
  const r3 = resolveCumulativeProseUpdate({
    incoming: 'Completed stereo analysis. HTDemucs finished cleanly.',
    streaming: false,
    streamId: 1,
    hasActiveSegment: false,
    activeSegmentText: '',
    committedSegments: committed,
    state: proseState
  });
  assert.equal(r3.skip, true);
});

test('scratch artifact paths are filtered and multi-file artifact deck groups cleanly into a compact collapsible container', () => {
  assert.equal(isInternalScratchArtifactPath('.gemini/antigravity-cli/brain/99ca128e-4861-414b-a56c-5269418899ea/scratch/guitar_split/run.py'), true);
  assert.equal(isInternalScratchArtifactPath('/tmp/scratch_runner.py'), true);
  assert.equal(isInternalScratchArtifactPath('.causyne/tmp/out.json'), true);
  assert.equal(isInternalScratchArtifactPath('src/audio/export_stems.py'), false);

  // Restored transcript skips scratch files and deduplicates cumulative assistant text blocks
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-transcript-dedup-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'app.ts'), 'export const ok = true;\n', 'utf8');
    const restored = extractSessionDisplayMessages([
      { role: 'user', content: 'Separate guitar stems' },
      {
        role: 'assistant',
        content: 'Step 1 analysis complete.',
        external_actions: [
          { name: 'write_file', detail: '.gemini/antigravity-cli/brain/99ca128e-4861-414b-a56c-5269418899ea/scratch/run.py', status: 'completed' },
          { name: 'write_file', detail: 'src/app.ts', status: 'completed' }
        ]
      },
      {
        role: 'assistant',
        content: 'Step 1 analysis complete. Step 2 export verified.'
      }
    ], tmp);

    const assistant = restored.find((m) => m.role === 'assistant');
    assert.ok(assistant);
    assert.equal(assistant.content, 'Step 1 analysis complete.\n\nStep 2 export verified.');
    const textBlocks = (assistant.blocks || []).filter((b) => b.kind === 'text');
    assert.deepEqual(textBlocks.map((b) => b.content), ['Step 1 analysis complete.', 'Step 2 export verified.']);
    const artBlocks = (assistant.blocks || []).filter((b) => b.kind === 'artifacts');
    assert.equal(artBlocks.length, 1);
    assert.deepEqual(artBlocks[0]!.artifacts.map((a) => a.path), ['src/app.ts']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // Multi-file deck (3+ files) collapses cleanly by default and preserves /items data contract
  const items = ['a.ts', 'b.ts', 'c.ts', 'd.ts'].map((name) => ({
    path: `src/${name}`,
    filename: name,
    directory: 'src/',
    badge: 'TS',
    kindLabel: 'Source File',
    statusLabel: 'Ready',
    statusTone: 'ok' as const,
    metaSummary: 'Created · Source File · 42 lines',
    canPreview: false,
    canOpenCode: true,
    isWorking: false,
    snippetTail: ''
  }));
  const spec = buildArtifactDeckSurface('artifact-deck', items);
  const store = new UiSurfaceStore(spec);
  assert.equal(store.resolvePointer('/items/0/filename'), 'a.ts');
  assert.equal(store.resolvePointer('/deckSummary'), '4 files created');
  const collapsible = spec.components.find((c) => c.component === 'Collapsible');
  assert.ok(collapsible && collapsible.component === 'Collapsible');
  assert.equal(collapsible.openByDefault, false);
});

test('AgentLoop.persistUnfinishedCheckpoint and POST /api/chat resume=true continue from saved checkpoint without restarting', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-resume-ckpt-'));
  try {
    fs.writeFileSync(path.join(tmp, 'step1_output.wav'), 'RIFF-stub', 'utf8');

    // 1. AgentLoop persists structured checkpoint when work is in progress
    const loop = new AgentLoop({ readyState: 1, send: () => {} } as any, 'task-resume-1', 'Separate guitar melody and rhythm stems', {
      workspaceRoot: tmp
    });
    loop.stepsCompleted = 4;
    (loop as any)._implementationPlan = [
      { step: 'Analyze spectrum', status: 'completed' },
      { step: 'Export 24-bit WAV stems', status: 'in_progress' }
    ];
    const saved = loop.persistUnfinishedCheckpoint('Provider connection dropped mid-turn', {
      completedActions: ['run_command (analyze.py)', 'write_file (step1_output.wav)']
    });
    assert.equal(saved, true);
    const ckptMsg = loop.messages.find((m: any) => m.role === 'system' && String(m.content).startsWith('[UNFINISHED_TASK_CHECKPOINT]'));
    assert.ok(ckptMsg);
    assert.match(String(ckptMsg.content), /\[done\] Analyze spectrum/);
    assert.match(String(ckptMsg.content), /\[in_progress\] Export 24-bit WAV stems/);
    assert.match(String(ckptMsg.content), /Do NOT restart from step 1/);

    // 2. buildSessionResumePrompt surfaces verified on-disk files and checkpoint directive
    const resumePrompt = buildSessionResumePrompt([
      { role: 'user', content: 'Separate guitar melody and rhythm stems' },
      {
        role: 'assistant',
        content: 'Completed step 1.',
        external_actions: [{ name: 'write_file', detail: 'step1_output.wav', status: 'completed' }]
      },
      { role: 'system', content: String(ckptMsg.content) }
    ], tmp, 'Separate guitar melody and rhythm stems');
    assert.match(resumePrompt, /Continue from where you stopped/i);
    assert.match(resumePrompt, /step1_output\.wav/);
    assert.match(resumePrompt, /Export 24-bit WAV stems/);

    // 3. End-to-end Skybridge /api/chat with resume: true passes checkpoint continuation prompt
    const session = createSession(tmp, 'Resume test', false);
    saveSessionMessages(session.id, [
      { role: 'user', content: 'Separate guitar melody and rhythm stems' },
      {
        role: 'assistant',
        content: 'Step 1 finished.',
        external_actions: [{ name: 'write_file', detail: 'step1_output.wav', status: 'completed' }]
      },
      { role: 'system', content: String(ckptMsg.content) }
    ]);

    const capturedPrompts: string[] = [];
    const sky = await startSkybridgeServer({
      workspaceRoot: tmp,
      port: 0,
      loopFactory: (conn, _taskId, effectivePrompt) => ({
        async run() {
          capturedPrompts.push(String(effectivePrompt || ''));
          conn.send(JSON.stringify({ type: 'agent_message', content: 'Resumed and finished remaining step.', streaming: false }));
          conn.send(JSON.stringify({ type: 'idle' }));
        },
        abort() {}
      })
    });
    try {
      const res = await fetch(new URL('/api/chat', sky.url), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sky.token}`
        },
        body: JSON.stringify({
          prompt: 'Separate guitar melody and rhythm stems',
          sessionId: session.id,
          resume: true
        })
      });
      assert.equal(res.status, 200);
      await res.text();
      assert.equal(capturedPrompts.length, 1);
      assert.match(capturedPrompts[0]!, /Do NOT restart from scratch/i);
      assert.match(capturedPrompts[0]!, /step1_output\.wav/);
      assert.match(capturedPrompts[0]!, /Export 24-bit WAV stems/);
    } finally {
      await sky.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

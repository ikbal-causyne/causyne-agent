import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  classifyFileKind,
  languageLabelForPath,
  resolveFileIconId,
  type FileIconId
} from '../src/web/client/fileIcons.js';
import { toggleExpandedPathSet } from '../src/web/client/studioLayout.js';
import {
  classifyAcpFailure,
  computeAcpRetryDelayMs,
  formatErrorChain,
  summarizeAcpTurnActions
} from '../src/acp/resilience.js';
import { AcpClient } from '../src/acp/client.js';
import { AcpProvider } from '../src/providers/acp.js';
import { AgentLoop } from '../src/agentLoop.js';

describe('Web Studio file tree toggle, language/file-type icons, and ACP resilience', () => {
  test('toggleExpandedPathSet supports unlimited expand -> collapse -> re-expand cycles', () => {
    const expanded = new Set<string>();
    assert.equal(toggleExpandedPathSet(expanded, 'src/web'), true);
    assert.equal(expanded.has('src/web'), true);
    assert.equal(toggleExpandedPathSet(expanded, 'src/web'), false);
    assert.equal(expanded.has('src/web'), false);
    assert.equal(toggleExpandedPathSet(expanded, 'src/web'), true);
    assert.equal(expanded.has('src/web'), true);
    assert.equal(toggleExpandedPathSet(expanded, 'src/web'), false);
    assert.equal(expanded.has('src/web'), false);
    assert.equal(toggleExpandedPathSet(expanded, 'src/web'), true);
    assert.equal(expanded.has('src/web'), true);

    // Source verification: toggleDirectory always re-renders before cached fetchDirectoryLevel returns
    const src = fs.readFileSync(path.resolve('src/web/client/fileTreePanel.ts'), 'utf8');
    assert.match(src, /const nowExpanded = toggleExpandedPathSet\(set, dirPath\);\s*renderAllTrees\(\);/);
    assert.match(src, /if \(!existing \|\| existing\.status === 'error'\)/);
  });

  test('resolveFileIconId maps all major programming languages, office docs, media, and binaries safely', () => {
    const cases: ReadonlyArray<readonly [string, FileIconId]> = [
      // Programming languages & web ecosystems
      ['src/app.js', 'javascript'],
      ['src/app.mjs', 'javascript'],
      ['src/app.cjs', 'javascript'],
      ['src/app.ts', 'typescript'],
      ['src/types.d.ts', 'typescript'],
      ['src/Button.jsx', 'react'],
      ['src/Button.tsx', 'react-ts'],
      ['scripts/train.py', 'python'],
      ['src/main.rs', 'rust'],
      ['cmd/server/main.go', 'go'],
      ['go.mod', 'go'],
      ['Main.java', 'java'],
      ['App.kt', 'kotlin'],
      ['View.swift', 'swift'],
      ['kernel.c', 'c'],
      ['engine.cpp', 'cpp'],
      ['Program.cs', 'csharp'],
      ['AppDelegate.m', 'objc'],
      ['index.php', 'php'],
      ['Rakefile', 'ruby'],
      ['main.dart', 'dart'],
      ['init.lua', 'lua'],
      ['Main.scala', 'scala'],
      ['model.r', 'r'],
      ['solve.jl', 'julia'],
      ['build.zig', 'zig'],
      ['router.ex', 'elixir'],
      ['server.erl', 'erlang'],
      ['Main.hs', 'haskell'],
      ['core.clj', 'clojure'],
      ['parse.pl', 'perl'],
      ['Token.sol', 'solidity'],
      ['fast.nim', 'nim'],
      ['schema.sql', 'sql'],
      ['api.graphql', 'graphql'],
      ['events.proto', 'protobuf'],
      ['index.html', 'html'],
      ['styles.css', 'css'],
      ['theme.scss', 'scss'],
      ['App.vue', 'vue'],
      ['Counter.svelte', 'svelte'],
      ['index.astro', 'astro'],
      ['hero.component.ts', 'angular'],
      ['config.json', 'json'],
      ['workflow.yml', 'yaml'],
      ['pyproject.toml', 'toml'],
      ['Info.plist', 'xml'],
      ['settings.ini', 'ini'],
      ['.env.local', 'env'],
      ['README.md', 'markdown'],
      ['deploy.sh', 'shell'],
      ['setup.ps1', 'powershell'],
      ['Dockerfile', 'docker'],
      ['docker-compose.yml', 'docker'],
      ['Makefile', 'makefile'],
      ['CMakeLists.txt', 'cmake'],
      ['.gitignore', 'git'],
      ['package.json', 'node'],
      ['yarn.lock', 'lock'],
      ['analysis.ipynb', 'notebook'],
      ['codec.wasm', 'wasm'],
      ['infra.tf', 'terraform'],
      ['player.gd', 'godot'],
      ['water.glsl', 'shader'],
      // Office, PDF, media, design, archives, fonts, databases, 3D, certs, executables
      ['report.pdf', 'pdf'],
      ['proposal.docx', 'word'],
      ['legacy.doc', 'word'],
      ['budget.xlsx', 'excel'],
      ['sheet.xls', 'excel'],
      ['metrics.csv', 'csv'],
      ['pitch.pptx', 'powerpoint'],
      ['slides.key', 'powerpoint'],
      ['promo.mp4', 'video'],
      ['capture.mov', 'video'],
      ['clip.webm', 'video'],
      ['soundtrack.mp3', 'audio'],
      ['voice.wav', 'audio'],
      ['hero.png', 'image'],
      ['photo.jpeg', 'image'],
      ['mark.svg', 'svg'],
      ['layout.fig', 'design'],
      ['poster.psd', 'design'],
      ['release.zip', 'archive'],
      ['installer.dmg', 'archive'],
      ['inter.woff2', 'font'],
      ['app.sqlite', 'database'],
      ['scene.glb', 'model3d'],
      ['character.blend', 'model3d'],
      ['tls.pem', 'certificate'],
      ['runner.exe', 'executable'],
      ['server.log', 'log'],
      ['notes.txt', 'text']
    ];

    for (const [filePath, expected] of cases) {
      assert.equal(resolveFileIconId(filePath, false, false), expected, `Expected ${filePath} -> ${expected}`);
    }

    assert.equal(resolveFileIconId('src', true, false), 'folder');
    assert.equal(resolveFileIconId('src', true, true), 'folder-open');

    // Prototype pollution safety
    for (const tricky of ['constructor', '__proto__', 'toString', 'valueOf']) {
      assert.equal(resolveFileIconId(tricky, false, false), 'text');
    }

    // Preserve backward-compatible coarse FileKind and labels
    assert.equal(classifyFileKind('src/app.ts'), 'code');
    assert.equal(languageLabelForPath('report.docx'), 'Word Document');
    assert.equal(languageLabelForPath('budget.xlsx'), 'Excel Spreadsheet');
    assert.equal(languageLabelForPath('promo.mp4'), 'MP4 Video');
    assert.equal(languageLabelForPath('Dockerfile'), 'Dockerfile');

    // Ensure zero innerHTML in fileIcons.ts
    const iconsSrc = fs.readFileSync(path.resolve('src/web/client/fileIcons.ts'), 'utf8');
    assert.equal(iconsSrc.includes('innerHTML'), false);
  });

  test('classifyAcpFailure and computeAcpRetryDelayMs separate transient transport errors from terminal failures', () => {
    const socketErr = new Error(
      'AI_APICallError: Cannot connect to API: The socket connection was closed unexpectedly.'
    );
    const socketClass = classifyAcpFailure(socketErr);
    assert.equal(socketClass.category, 'stream_closed');
    assert.equal(socketClass.transient, true);

    const rateLimitClass = classifyAcpFailure(new Error('HTTP 429 rate limit exceeded, retry after 4s'));
    assert.equal(rateLimitClass.category, 'rate_limit');
    assert.equal(rateLimitClass.transient, true);
    assert.equal(rateLimitClass.retryAfterMs, 4000);

    const quotaClass = classifyAcpFailure(new Error('AI_APICallError: Free usage limit reached. Subscribe to OpenCode Go'));
    assert.equal(quotaClass.category, 'quota');
    assert.equal(quotaClass.transient, false);

    const authClass = classifyAcpFailure(new Error('HTTP 401 Unauthorized: invalid api key'));
    assert.equal(authClass.category, 'auth');
    assert.equal(authClass.transient, false);

    const overflowClass = classifyAcpFailure(new Error('Request rejected: prompt is too long for this model'));
    assert.equal(overflowClass.category, 'context_overflow');
    assert.equal(overflowClass.transient, false);

    const oversizeClass = classifyAcpFailure(new Error('ACP peer text exceeded the maximum supported turn size'));
    assert.equal(oversizeClass.category, 'oversize');
    assert.equal(oversizeClass.transient, false);

    const abortErr = new Error('User cancelled');
    abortErr.name = 'AbortError';
    assert.equal(classifyAcpFailure(abortErr).category, 'aborted');
    assert.equal(classifyAcpFailure(abortErr).transient, false);

    // Error chain renders nested cause cleanly without cycle crashes
    const rootCause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
    const wrapper = new Error('fetch failed', { cause: rootCause });
    assert.match(formatErrorChain(wrapper), /fetch failed: other side closed/);

    // Backoff grows exponentially with jitter and honors retryAfterMs
    assert.equal(computeAcpRetryDelayMs(1, { initialDelayMs: 500, maxDelayMs: 8000, jitterRatio: 0 }), 500);
    assert.equal(computeAcpRetryDelayMs(2, { initialDelayMs: 500, maxDelayMs: 8000, jitterRatio: 0 }), 1000);
    assert.equal(computeAcpRetryDelayMs(3, { initialDelayMs: 500, maxDelayMs: 8000, jitterRatio: 0 }), 2000);
    assert.equal(computeAcpRetryDelayMs(1, { initialDelayMs: 500, maxDelayMs: 8000, retryAfterMs: 3500 }), 3500);

    // Action summarizer compacts completed and unfinished actions
    const summary = summarizeAcpTurnActions([
      { id: '1', name: 'fs_write', status: 'completed', detail: 'promo/render.html', parameters: {} },
      { id: '2', name: 'fs_write', status: 'completed', detail: 'promo/render.html', parameters: {} },
      { id: '3', name: 'sysRun', status: 'running', detail: 'ffmpeg -i in.mp4 out.mp4', parameters: {} }
    ]);
    assert.deepEqual(summary.completed, ['fs_write promo/render.html']);
    assert.deepEqual(summary.unfinished, ['sysRun ffmpeg -i in.mp4 out.mp4 (running)']);
  });

  test('AcpClient uses session/set_config_option directly when advertised and ignores unrelated stderr text', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-acp-cfgopt-'));
    const script = path.join(dir, 'peer.cjs');
    fs.writeFileSync(script, `
const readline = require('node:readline');
const send = v => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...v})+'\\n');
const seen = [];
readline.createInterface({input:process.stdin}).on('line', line => {
  const r = JSON.parse(line);
  seen.push(r.method);
  if (r.method === 'initialize') send({id:r.id,result:{protocolVersion:1,agentCapabilities:{}}});
  if (r.method === 'session/new') {
    send({id:r.id,result:{sessionId:'cfg-sess',configOptions:[{id:'model',category:'model',currentValue:'m1',options:[{value:'m1'},{value:'m2'}]}]}});
  }
  if (r.method === 'session/set_config_option') {
    send({id:r.id,result:{configOptions:[{id:'model',category:'model',currentValue:r.params.value,options:[{value:'m1'},{value:'m2'}]}]}});
  }
  if (r.method === 'session/prompt') {
    send({method:'session/update',params:{sessionId:'cfg-sess',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:seen.join(',')}}}});
    send({id:r.id,result:{stopReason:'end_turn'}});
  }
});
`);
    const client = new AcpClient({ command: process.execPath, args: [script], cwd: dir });
    try {
      await client.start();
      const sid = await client.newSession(dir);
      await client.setSessionModel(sid, 'm2');
      const res = await client.prompt(sid, 'check');
      assert.equal(res.text.includes('session/set_config_option'), true);
      assert.equal(res.text.includes('session/set_model'), false, 'must not call deprecated set_model when configOptions model is advertised');

      // Unrelated stderr mentioning bare "unauthorized" must not trigger terminal kill
      (client as any).stderrTail = 'test suite: verified unauthorized route returns 401 cleanly';
      assert.equal(client.inspectPeerDiagnostics(sid, Date.now(), true), null);

      // Genuine API auth error still triggers terminal diagnostic
      (client as any).stderrTail = 'AI_APICallError: 401 Unauthorized — invalid api key';
      assert.match(client.inspectPeerDiagnostics(sid, Date.now(), true) || '', /401 Unauthorized/i);
    } finally {
      await client.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('AcpProvider reconnects with backoff on zero-progress transient socket drops and tags partial-turn metadata', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-acp-zero-retry-'));
    const counterFile = path.join(dir, 'count.txt');
    const script = path.join(dir, 'peer.cjs');
    fs.writeFileSync(script, `
const fs = require('node:fs');
const readline = require('node:readline');
const counterFile = ${JSON.stringify(counterFile)};
const send = v => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...v})+'\\n');
readline.createInterface({input:process.stdin}).on('line', line => {
  const r = JSON.parse(line);
  if (r.method === 'initialize') send({id:r.id,result:{protocolVersion:1,agentCapabilities:{}}});
  if (r.method === 'session/new') send({id:r.id,result:{sessionId:'retry-sess'}});
  if (r.method === 'session/set_model') send({id:r.id,result:{}});
  if (r.method === 'session/prompt') {
    const n = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) + 1 : 1;
    fs.writeFileSync(counterFile, String(n));
    if (n === 1) {
      send({id:r.id,error:{code:-32000,message:'AI_APICallError: Cannot connect to API: The socket connection was closed unexpectedly.'}});
    } else {
      send({method:'session/update',params:{sessionId:'retry-sess',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Recovered on clean reconnect.'}}}});
      send({id:r.id,result:{stopReason:'end_turn'}});
    }
  }
});
`);
    const provider = new AcpProvider({ provider: 'acp/test-peer', command: process.execPath, args: [script] });
    try {
      const res = await provider.chat([{ role: 'user', content: 'ping' }], { workspaceRoot: dir });
      assert.equal(res.content, 'Recovered on clean reconnect.');
      assert.equal(fs.readFileSync(counterFile, 'utf8'), '2');
    } finally {
      await provider.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('AgentLoop auto-continues transient ACP_PARTIAL_TURN with checkpoint evidence and stops on non-transient quota failure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-acp-loop-resume-'));
    try {
      // 1. Transient mid-turn drop -> checkpoint-guided auto-continuation succeeds cleanly
      const events1: any[] = [];
      const loop1 = new AgentLoop(
        { readyState: 1, send: (raw: string) => { events1.push(JSON.parse(raw)); } },
        'acp-transient-resume',
        'Build promo pipeline',
        { provider: 'acp/opencode', model: 'opencode/demo', workspaceRoot: dir }
      );
      let callCount1 = 0;
      let seenSecondPrompt = '';
      const mockLlm1 = {
        supportsVision: false,
        supportsToolSearch: () => false,
        chat: async (messages: any[]) => {
          callCount1 += 1;
          if (callCount1 === 1) {
            throw Object.assign(
              new Error('ACP Peer Agent (opencode) interrupted after partial progress: AI_APICallError: Cannot connect to API: The socket connection was closed unexpectedly.'),
              {
                code: 'ACP_PARTIAL_TURN',
                peerId: 'opencode',
                transient: true,
                failureCategory: 'stream_closed',
                retryAfterMs: 10,
                completedNativeActions: 2,
                unfinishedNativeActions: 0,
                completedActionSummaries: ['fs_write promo/render.html', 'fs_write promo/capture.js'],
                unfinishedActionSummaries: [],
                partialText: 'Created render.html and capture.js.'
              }
            );
          }
          seenSecondPrompt = messages.map((m: any) => String(m.content || '')).join('\n');
          return {
            content: 'Verified existing files on disk and finished remaining export step.',
            externalActions: [
              { id: 'acp:write2', name: 'fs_write', status: 'completed', detail: 'promo/export.js', parameters: { path: 'promo/export.js' } }
            ],
            usage: { promptTokens: 40, completionTokens: 20 }
          };
        },
        abort: () => {},
        close: async () => {}
      };
      (loop1 as any).initializeProvider = () => mockLlm1;
      (loop1 as any).llm = mockLlm1;
      (loop1 as any).backoff = async () => {};

      await loop1.run();
      assert.equal(callCount1, 2, 'Loop should auto-resume once after transient ACP_PARTIAL_TURN');
      assert.match(seenSecondPrompt, /Unfinished ACP task checkpoint — automatic continuation 1\/3/);
      assert.match(seenSecondPrompt, /fs_write promo\/render\.html/);
      assert.equal(events1.some((ev) => ev.type === 'notice' && /auto-resuming remaining work/i.test(String(ev.message || ''))), true);
      assert.equal(events1.some((ev) => ev.type === 'error'), false, 'Recovered transient partial turn must not emit a fatal error');

      // 2. Non-transient quota partial turn -> stops immediately with error and never auto-resumes
      const events2: any[] = [];
      const loop2 = new AgentLoop(
        { readyState: 1, send: (raw: string) => { events2.push(JSON.parse(raw)); } },
        'acp-quota-stop',
        'Build promo pipeline',
        { provider: 'acp/opencode', model: 'opencode/demo', workspaceRoot: dir }
      );
      let callCount2 = 0;
      const mockLlm2 = {
        supportsVision: false,
        supportsToolSearch: () => false,
        chat: async () => {
          callCount2 += 1;
          throw Object.assign(
            new Error('ACP Peer Agent (opencode) interrupted after partial progress: Free usage limit reached.'),
            {
              code: 'ACP_PARTIAL_TURN',
              peerId: 'opencode',
              transient: false,
              failureCategory: 'quota',
              completedNativeActions: 1,
              unfinishedNativeActions: 0,
              completedActionSummaries: ['fs_write promo/render.html'],
              unfinishedActionSummaries: [],
              partialText: ''
            }
          );
        },
        abort: () => {},
        close: async () => {}
      };
      (loop2 as any).initializeProvider = () => mockLlm2;
      (loop2 as any).llm = mockLlm2;
      (loop2 as any).backoff = async () => {};

      await loop2.run();
      assert.equal(callCount2, 1, 'Non-transient quota ACP_PARTIAL_TURN must stop immediately');
      assert.equal(events2.some((ev) => ev.type === 'error' && /Free usage limit reached/.test(String(ev.message || ''))), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

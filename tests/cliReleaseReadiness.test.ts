import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runCommand, resolveCommand } from '../src/commands.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { openBrowserUrl } from '../src/utils/browserOpen.js';
import { getGuiServerStatus, launchGuiServer, stopGuiServer } from '../src/web/guiLauncher.js';
import { startSkybridgeServer } from '../src/web/skybridgeServer.js';
import { renderSkybridgeHtml, getCausyneFaviconSvg } from '../src/web/skybridgeUi.js';
import { StatusLine } from '../src/tui/statusLine.js';
import { ChatPrompt } from '../src/tui/prompt.js';
import { sessionSidebarRows } from '../src/tui/sessionSidebar.js';
import { cycleModeControl, cycleVariantControl } from '../src/tui/composerControls.js';
import { stripAnsi } from '../src/tui/text.js';
import { parseVariantOption, runHeadlessTask } from '../src/headlessCli.js';
import { PRIMARY_ACTIONS } from '../src/tui/home.js';
import { suggest } from '../src/tui/completion.js';

const BIN_PATH = fileURLToPath(new URL('../bin/causyne.js', import.meta.url));

describe('CLI Public Release Readiness — /gui, Variant Pill, Shortcuts, Doctor, Headless', () => {
  test('/gui command launches, reuses, reports status, and stops cleanly with zero orphan server', async () => {
    assert.equal(resolveCommand('gui')?.name, 'gui');
    assert.equal(resolveCommand('web')?.name, 'gui');
    assert.equal(resolveCommand('studio')?.name, 'gui');
    assert.ok(PRIMARY_ACTIONS.some((a) => a.id === 'gui' && a.command === '/gui'));

    const { items } = suggest('/', 1);
    assert.ok(items.some((item) => item.label === '/gui'));

    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-gui-cmd-'));
    try {
      const startRes = await runCommand('gui', ['--no-open'], {
        loop: { workspaceRoot: tmpWs }
      });
      assert.equal(startRes.ok, true);
      assert.match(startRes.output || '', /http:\/\/127\.0\.0\.1:\d+\/#token=/);

      const running = getGuiServerStatus();
      assert.equal(running.running, true);
      const expectedRoot = typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(tmpWs)
        : fs.realpathSync(tmpWs);
      assert.equal(running.workspaceRoot, expectedRoot);

      // Re-invoking on same workspace reuses the same port without spawning a second server
      const reuseRes = await runCommand('gui', ['--no-open'], {
        loop: { workspaceRoot: tmpWs }
      });
      assert.equal(reuseRes.ok, true);
      assert.match(reuseRes.output || '', /already running/i);
      assert.equal(getGuiServerStatus().port, running.port);

      const statusRes = await runCommand('gui', ['status'], {});
      assert.equal(statusRes.ok, true);
      assert.match(statusRes.output || '', /Running/);

      const stopRes = await runCommand('gui', ['stop'], {});
      assert.equal(stopRes.ok, true);
      assert.equal(getGuiServerStatus().running, false);
    } finally {
      await stopGuiServer();
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  test('Decoupled window-bound GUI runs in separate process, survives reload, and aborts active loops on window close', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-gui-window-'));
    try {
      // 1. Detached GUI launches in an independent PID (not tied to CLI process) and exits cleanly after window close
      const launched = await launchGuiServer({
        workspaceRoot: tmpWs,
        openBrowser: false,
        copyToClipboard: false,
        startupGraceMs: 10_000,
        closeGraceMs: 250
      });
      assert.ok(launched.pid && launched.pid !== process.pid, `Expected separate GUI PID, got ${launched.pid}`);
      const presenceCtrl = new AbortController();
      const presenceRes = await fetch(`${launched.handle.origin}/api/gui/presence?clientId=tab-1`, {
        headers: { Authorization: `Bearer ${launched.handle.token}` },
        signal: presenceCtrl.signal
      });
      assert.equal(presenceRes.status, 200);
      // Read initial SSE frame so registration is confirmed
      const reader = presenceRes.body!.getReader();
      await reader.read();

      // Simulate browser tab close -> window-closing beacon + stream abort
      await fetch(`${launched.handle.origin}/api/gui/window-closing`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${launched.handle.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ clientId: 'tab-1' })
      });
      presenceCtrl.abort();

      // Standalone GUI process must self-terminate promptly with zero zombie
      const exitDeadline = Date.now() + 4000;
      let exited = false;
      while (Date.now() < exitDeadline) {
        if (!getGuiServerStatus().running) {
          exited = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(exited, true, 'Window-bound GUI server must shut down automatically after window closes');

      // 2. Verify active running loop is preserved across page reload reconnect, then force-aborted on real window close
      let loopAborted = false;
      let autoShutdownReason = '';
      const sky = await startSkybridgeServer({
        workspaceRoot: tmpWs,
        port: 0,
        windowBound: true,
        startupGraceMs: 5000,
        closeGraceMs: 250,
        onAutoShutdown: (reason) => { autoShutdownReason = reason; },
        loopFactory: (sink) => ({
          run: () => new Promise<void>((resolve) => {
            sink.send(JSON.stringify({ type: 'status', message: 'Thinking' }));
            const t = setInterval(() => {
              if (loopAborted) {
                clearInterval(t);
                resolve();
              }
            }, 20);
            t.unref?.();
          }),
          abort: () => { loopAborted = true; }
        })
      });
      try {
        const tabA = new AbortController();
        const resA = await fetch(`${sky.origin}/api/gui/presence?clientId=reload-1`, {
          headers: { Authorization: `Bearer ${sky.token}` },
          signal: tabA.signal
        });
        await resA.body!.getReader().read();

        // Start a chat loop
        const chatCtrl = new AbortController();
        void fetch(`${sky.origin}/api/chat`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${sky.token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ prompt: 'long loop test' }),
          signal: chatCtrl.signal
        }).catch(() => {});
        await new Promise((r) => setTimeout(r, 60));

        // Simulate quick page reload: close reload-1 then immediately open reload-2 inside closeGraceMs
        tabA.abort();
        const tabB = new AbortController();
        const resB = await fetch(`${sky.origin}/api/gui/presence?clientId=reload-2`, {
          headers: { Authorization: `Bearer ${sky.token}` },
          signal: tabB.signal
        });
        await resB.body!.getReader().read();
        await new Promise((r) => setTimeout(r, 350));
        assert.equal(loopAborted, false, 'Quick browser reload must NOT abort active loop');

        // Now close the last tab for real -> must abort the running loop and trigger autoShutdown
        tabB.abort();
        chatCtrl.abort();
        const abortDeadline = Date.now() + 2000;
        while (Date.now() < abortDeadline && (!loopAborted || !autoShutdownReason)) {
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.equal(loopAborted, true, 'Closing GUI window must abort active running agent loops');
        assert.equal(autoShutdownReason, 'gui_window_closed');
      } finally {
        await sky.close();
      }
    } finally {
      await stopGuiServer();
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  test('openBrowserUrl blocks invalid URLs and skips spawn with port-forward hint on SSH/headless Linux', async () => {
    const bad = await openBrowserUrl('javascript:alert(1)');
    assert.equal(bad.opened, false);
    assert.equal(bad.reason, 'invalid-url');

    const sshRes = await openBrowserUrl('http://127.0.0.1:41234/#token=abc', {
      platform: 'linux',
      env: { SSH_TTY: '/dev/pts/0' }
    });
    assert.equal(sshRes.opened, false);
    assert.equal(sshRes.reason, 'ssh');
    assert.match(sshRes.hint || '', /ssh -L 41234:127\.0\.0\.1:41234/);

    const headlessRes = await openBrowserUrl('http://127.0.0.1:41234/#token=abc', {
      platform: 'linux',
      env: {}
    });
    assert.equal(headlessRes.opened, false);
    assert.equal(headlessRes.reason, 'headless');
  });

  test('StatusLine, ChatPrompt.agentRow, and sessionSidebarRows render active variant pill cleanly', () => {
    const status = new StatusLine();
    status.setSession({ provider: 'openai', model: 'gpt-5.4', variant: 'xhigh' });
    const renderedStatus = stripAnsi(status.render({ message: 'working', width: 100 }));
    assert.match(renderedStatus, /gpt-5\.4 \[xhigh\]/);
    const staticStatus = stripAnsi(status.renderStatic('done', 100));
    assert.match(staticStatus, /gpt-5\.4 \[xhigh\]/);

    const out = { columns: 120, rows: 40, write: () => true };
    const input = { isTTY: true };
    const prompt = new ChatPrompt({ out, input });
    prompt.attach({ status });
    const row = stripAnsi(prompt.agentRow(120) || '');
    assert.match(row, /gpt-5\.4/);
    assert.match(row, /\[xhigh\]/);

    prompt.updateModel('openai', 'gpt-5.4', '');
    const clearedRow = stripAnsi(prompt.agentRow(120) || '');
    assert.ok(!clearedRow.includes('[xhigh]'));

    const sidebar = sessionSidebarRows({
      title: 'Session',
      provider: 'openai',
      model: 'gpt-5.4',
      variant: 'high',
      cwd: '/tmp/ws'
    }, 30, 34).map(stripAnsi).join('\n');
    assert.match(sidebar, /Variant · high/);
  });

  test('Ctrl+T cycles detected variants and Shift+Tab cycles autonomy modes A -> B -> C', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-cycle-test-'));
    const prevHome = process.env.CAUSYNE_HOME;
    process.env.CAUSYNE_HOME = tmpHome;
    try {
      saveConfig({ provider: 'openai', model: 'gpt-5.4', autonomyMode: 'A' });
      const delivered: string[] = [];
      const mockPrompt = {
        notice: '',
        openLayer() {},
        deliver(cmd: string) { delivered.push(cmd); return true; },
        scheduleDraw() {}
      };
      const modes: string[] = [];
      const appliedVariants: string[] = [];
      const mockLoop = {
        config: { autonomyMode: 'A' as string },
        llm: {
          applyVariant(v: string) {
            appliedVariants.push(v);
            return Promise.resolve(true);
          }
        },
        setAutonomyMode(m: string) {
          this.config.autonomyMode = m;
          modes.push(m);
        }
      };

      cycleModeControl(mockPrompt, mockLoop);
      cycleModeControl(mockPrompt, mockLoop);
      cycleModeControl(mockPrompt, mockLoop);
      assert.deepEqual(modes, ['B', 'C', 'A']);

      // First Ctrl+T moves from auto -> first supported variant ('none') silently (zero chat spam)
      cycleVariantControl(mockPrompt, mockLoop);
      assert.equal(delivered.length, 0, 'Ctrl+T must not spam the chat transcript');
      assert.equal(loadConfig().reasoningEffort, 'none');
      assert.equal(appliedVariants[0], 'none');
      assert.match(mockPrompt.notice, /Variant: none/);

      saveConfig({ provider: 'openai', model: 'gpt-5.4', reasoningEffort: 'high' });
      cycleVariantControl(mockPrompt, mockLoop);
      assert.equal(delivered.length, 0, 'Ctrl+T must not spam the chat transcript');
      assert.equal(loadConfig().reasoningEffort, 'xhigh');
      assert.equal(appliedVariants[1], 'xhigh');
      assert.match(mockPrompt.notice, /Variant: xhigh/);

      // Shift+Tab key binding triggers onCycleMode on ChatPrompt
      let shiftTabFired = 0;
      const prompt = new ChatPrompt({
        out: { columns: 120, rows: 40, write: () => true },
        input: { isTTY: true },
        onCycleMode: () => { shiftTabFired++; }
      });
      prompt.handleKey({ name: 'tab', shift: true });
      await Promise.resolve();
      assert.equal(shiftTabFired, 1);
    } finally {
      if (prevHome === undefined) delete process.env.CAUSYNE_HOME;
      else process.env.CAUSYNE_HOME = prevHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('headless --variant parsing, recursive --json-schema validation, POSIX 124 timeout exit, and -v flag', async () => {
    assert.equal(parseVariantOption('extra-high'), 'xhigh');
    assert.equal(parseVariantOption('auto'), undefined);
    assert.throws(() => parseVariantOption('bad;rm -rf'), /Invalid --variant/);

    const prevExitCode = process.exitCode;
    try {
      // Nested schema property type mismatch must fail validation
      const schemaFail = await runHeadlessTask('emit json', {
        outputFormat: 'json',
        jsonSchema: {
          type: 'object',
          required: ['status', 'items'],
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: ['ok', 'fail'] },
            items: { type: 'array', items: { type: 'integer' } }
          }
        },
        stdout: { write: () => {} },
        stderr: { write: () => {} },
        loopFactory: (sink) => ({
          config: { provider: 'openai', model: 'gpt-5.4' },
          _causyneTaskOutcome: 'completed',
          run: async () => {
            sink.send(JSON.stringify({ type: 'agent_message', content: '{"status":"ok","items":["not-int"]}' }));
          }
        })
      });
      assert.equal(schemaFail.ok, false);
      assert.match(schemaFail.error || '', /\$\.items\[0\] expected type integer/);

      // Timeout sets POSIX exit code 124
      const timeoutRes = await runHeadlessTask('hang', {
        outputFormat: 'json',
        timeoutMs: 50,
        stdout: { write: () => {} },
        stderr: { write: () => {} },
        loopFactory: () => ({
          config: { provider: 'openai', model: 'gpt-5.4' },
          _causyneTaskOutcome: 'incomplete',
          abort: () => {},
          run: async () => { await new Promise((r) => setTimeout(r, 120)); }
        })
      });
      assert.equal(timeoutRes.ok, false);
      assert.equal(process.exitCode, 124);
    } finally {
      process.exitCode = prevExitCode ?? 0;
    }

    // -v, -V, and --version all print version cleanly without network stall
    for (const flag of ['-v', '-V', '--version']) {
      const versionOut = execFileSync(process.execPath, [BIN_PATH, flag], {
        encoding: 'utf8',
        timeout: 5000
      }).trim();
      assert.match(versionOut, /^\d+\.\d+\.\d+/, `flag ${flag} must print semver`);
    }
  });

  test('/doctor reports warnings honestly when no provider is configured instead of claiming all invariants passed', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-doctor-honest-'));
    const prevHome = process.env.CAUSYNE_HOME;
    process.env.CAUSYNE_HOME = tmpHome;
    try {
      saveConfig({});
      const res = await runCommand('doctor', [], {});
      assert.equal(res.ok, true);
      assert.match(res.output || '', /warning/i);
      assert.ok(!(res.output || '').includes('All diagnostic invariants passed.'));
    } finally {
      if (prevHome === undefined) delete process.env.CAUSYNE_HOME;
      else process.env.CAUSYNE_HOME = prevHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('Web Studio GUI embeds the official 6-blade Causyne SVG, favicon, and modular looping aperture stylesheets', async () => {
    const html = renderSkybridgeHtml({ cspNonce: 'nonce123', workspaceName: 'Demo', version: '1.20.122' });
    assert.match(html, /viewBox="0 0 1254 1254"/);
    assert.match(html, /causyne-blade b1/);
    assert.match(html, /causyne-blade b6/);
    assert.match(html, /hero-mark/);
    assert.match(html, /href="\/favicon\.svg"/);
    assert.match(html, /href="\/assets\/styles\/shell\.css"/);
    assert.match(html, /src="\/assets\/client\/main\.js"/);

    const shellCss = fs.readFileSync(path.join(process.cwd(), 'src/web/styles/shell.css'), 'utf8');
    const threadCss = fs.readFileSync(path.join(process.cwd(), 'src/web/styles/thread.css'), 'utf8');
    assert.match(shellCss, /causyne-aperture-orbit/);
    assert.match(shellCss, /causyne-blade-chase/);
    assert.match(threadCss, /turn-live-row/);

    const fav = getCausyneFaviconSvg();
    assert.match(fav, /viewBox="0 0 1254 1254"/);
    assert.match(fav, /#ABDB5F/);
    assert.match(fav, /#383D45/);
  });
});

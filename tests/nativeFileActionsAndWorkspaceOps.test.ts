import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildExplorerSafeTarget,
  buildOpenDefaultCommandSpec,
  buildRevealCommandSpecs,
  buildSanitizedExternalEnv,
  buildTrashCommandSpecs,
  detectHostDesktopCapabilities,
  isDangerousExternalLaunchTarget,
  validateNativeTargetPath,
  validateWorkspaceEntryName
} from '../src/web/server/nativeFileActions.js';
import { extractFfprobeMetadata, parseFfprobeFrameRate } from '../src/web/server/mediaProbe.js';
import { startSkybridgeServer } from '../src/web/skybridgeServer.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('detectHostDesktopCapabilities adapts accurately across macOS, Windows, WSL, Desktop Linux, and Headless Linux', () => {
  const mac = detectHostDesktopCapabilities('darwin', {});
  assert.equal(mac.fileManager, 'finder');
  assert.equal(mac.fileManagerLabel, 'Finder');
  assert.equal(mac.canOpenNative, true);
  assert.equal(mac.isWsl, false);

  const win = detectHostDesktopCapabilities('win32', {});
  assert.equal(win.fileManager, 'explorer');
  assert.equal(win.fileManagerLabel, 'File Explorer');
  assert.equal(win.canOpenNative, true);

  const wsl = detectHostDesktopCapabilities('linux', { WSL_DISTRO_NAME: 'Ubuntu' });
  assert.equal(wsl.isWsl, true);
  assert.equal(wsl.fileManager, 'explorer');
  assert.equal(wsl.canOpenNative, true);

  const linuxGui = detectHostDesktopCapabilities('linux', { DISPLAY: ':0' });
  assert.equal(linuxGui.isWsl, false);
  assert.equal(linuxGui.fileManager, 'file-manager');
  assert.equal(linuxGui.canOpenNative, true);

  const linuxHeadless = detectHostDesktopCapabilities('linux', {});
  assert.equal(linuxHeadless.isWsl, false);
  assert.equal(linuxHeadless.fileManager, null);
  assert.equal(linuxHeadless.canOpenNative, false);
});

test('cross-OS Reveal, Open Default, and Trash command builders use zero-shell argv arrays and handle Windows/Linux/macOS edge cases', () => {
  // macOS reveal uses -- to prevent leading-dash injection
  const macReveal = buildRevealCommandSpecs('/tmp/-weird;rm -rf.mp3', false, 'darwin');
  assert.equal(macReveal.length, 1);
  assert.equal(macReveal[0]!.command, '/usr/bin/open');
  assert.deepEqual(macReveal[0]!.args, ['-R', '--', '/tmp/-weird;rm -rf.mp3']);

  // Windows explorer URI preserves UTF-8 non-ASCII while encoding , and =
  const winUri = buildExplorerSafeTarget('C:\\Music\\track,take=1 café.wav');
  const parsedWinUri = new URL(winUri);
  assert.equal(parsedWinUri.protocol, 'file:');
  assert.ok(parsedWinUri.pathname.startsWith('/C:/Music/'));
  assert.ok(winUri.includes('%2C'), 'comma must be percent-encoded for explorer.exe');
  assert.ok(winUri.includes('%3D'), 'equals must be percent-encoded for explorer.exe');
  assert.ok(winUri.includes('café'), 'non-ASCII UTF-8 must remain literal for explorer.exe');

  const winReveal = buildRevealCommandSpecs('C:\\Music\\a,b=c.mp4', false, 'win32');
  assert.equal(winReveal[0]!.command, 'explorer.exe');
  assert.equal(winReveal[0]!.windowsHide, false);
  assert.deepEqual(winReveal[0]!.acceptExitCodes, [0, 1]);
  assert.equal(winReveal[0]!.args[0], '/select,');

  const winOpen = buildOpenDefaultCommandSpec('C:\\Music\\song.mp3', 'win32');
  assert.equal(winOpen.command, 'explorer.exe');
  assert.deepEqual(winOpen.acceptExitCodes, [0, 1]);

  // Linux reveal uses D-Bus ShowItems primary + xdg-open parent fallback
  const linuxReveal = buildRevealCommandSpecs('/home/dev/media/clip.mp4', false, 'linux');
  assert.equal(linuxReveal.length, 2);
  assert.equal(linuxReveal[0]!.command, 'dbus-send');
  assert.equal(linuxReveal[0]!.args[5], 'array:string:file:///home/dev/media/clip.mp4');
  assert.equal(linuxReveal[1]!.command, 'xdg-open');
  assert.deepEqual(linuxReveal[1]!.args, ['/home/dev/media']);

  // Trash builders never interpolate filename into script bodies
  const macTrash = buildTrashCommandSpecs('/tmp/test; "$(whoami)".wav', false, 'darwin');
  assert.equal(macTrash[0]!.command, '/usr/bin/osascript');
  assert.equal(macTrash[0]!.args[macTrash[0]!.args.length - 1], '/tmp/test; "$(whoami)".wav');
  assert.equal(macTrash[0]!.args[macTrash[0]!.args.length - 2], '--');

  const winTrash = buildTrashCommandSpecs('C:\\proj\\a`$(calc)`.mp4', false, 'win32');
  assert.equal(winTrash[0]!.command, 'powershell.exe');
  assert.ok(winTrash[0]!.envExtra?.CAUSYNE_TRASH_PATH_B64);
  assert.equal(
    Buffer.from(winTrash[0]!.envExtra!.CAUSYNE_TRASH_PATH_B64!, 'base64').toString('utf8'),
    'C:\\proj\\a`$(calc)`.mp4'
  );
  assert.ok(!winTrash[0]!.args.join(' ').includes('$(calc)'));
});

test('path/name validators block BiDi, control chars, UNC, DOS reserved names, CLSID, ADS, and executable launches', () => {
  assert.equal(validateWorkspaceEntryName('valid_track (2).wav').ok, true);
  assert.equal(validateWorkspaceEntryName('').ok, false);
  assert.equal(validateWorkspaceEntryName('..').ok, false);
  assert.equal(validateWorkspaceEntryName('a/b.mp3').ok, false);
  assert.equal(validateWorkspaceEntryName('a\\b.mp3').ok, false);
  assert.equal(validateWorkspaceEntryName('CON.txt').ok, false);
  assert.equal(validateWorkspaceEntryName('nul').ok, false);
  assert.equal(validateWorkspaceEntryName('foo\u202Egpj.exe').ok, false);
  assert.equal(validateWorkspaceEntryName('Folder.{21EC2020-3AEA-1069-A2DD-08002B30309D}').ok, false);

  assert.equal(validateNativeTargetPath('\\\\server\\share\\x.mp4').ok, false);
  assert.equal(validateNativeTargetPath('C:\\proj\\file.txt:ads').ok, false);
  assert.equal(validateNativeTargetPath('/tmp/safe/audio.flac').ok, true);

  assert.equal(isDangerousExternalLaunchTarget('/tmp/tool.command'), true);
  assert.equal(isDangerousExternalLaunchTarget('/tmp/App.app'), true);
  assert.equal(isDangerousExternalLaunchTarget('/tmp/setup.exe'), true);
  assert.equal(isDangerousExternalLaunchTarget('/tmp/run.sh'), true);
  assert.equal(isDangerousExternalLaunchTarget('/tmp/song.mp3'), false);
  assert.equal(isDangerousExternalLaunchTarget('/tmp/video.mp4'), false);

  const env = buildSanitizedExternalEnv({ SAFE_VAR: '1' });
  assert.equal(env.SAFE_VAR, '1');
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
});

test('mediaProbe extracts codec, resolution, sample rate, fps, and handles missing fields cleanly', () => {
  assert.equal(parseFfprobeFrameRate('30000/1001'), 29.97);
  assert.equal(parseFfprobeFrameRate('60/1'), 60);
  assert.equal(parseFfprobeFrameRate('0/0'), undefined);

  const meta = extractFfprobeMetadata({
    format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '125.432', bit_rate: '2450000' },
    streams: [
      { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30/1' },
      { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, channel_layout: 'stereo' }
    ]
  }, '/tmp/demo.mp4', 12345678);

  assert.equal(meta.probed, true);
  assert.equal(meta.kind, 'video');
  assert.equal(meta.mimeType, 'video/mp4');
  assert.equal(meta.videoCodec, 'H264');
  assert.equal(meta.audioCodec, 'AAC');
  assert.equal(meta.width, 1920);
  assert.equal(meta.height, 1080);
  assert.equal(meta.fps, 30);
  assert.equal(meta.sampleRateHz, 48000);
  assert.equal(meta.channels, 2);
  assert.equal(meta.hasAudio, true);
  assert.equal(meta.bitrateKbps, 2450);
});

test('Skybridge workspace file ops enforce boundary, allowlists, rename, copy/duplicate/move, delete guard, media-meta, and health capabilities', async () => {
  const dir = makeTempDir('causyne-ws-ops-');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'hello causyne\n');
  fs.writeFileSync(path.join(dir, 'script.sh'), '#!/bin/sh\necho hi\n');

  const srv = await startSkybridgeServer({
    workspaceRoot: dir,
    port: 0,
    version: 'test'
  });

  try {
    const base = new URL(srv.url).origin;
    const headers = {
      Authorization: `Bearer ${srv.token}`,
      'Content-Type': 'application/json'
    };

    // 1. Health returns desktopCapabilities
    const healthRes = await fetch(`${base}/api/health`, { headers: { Authorization: `Bearer ${srv.token}` } });
    const health = await healthRes.json() as { platform: string; desktopCapabilities: { fileManagerLabel: string } };
    assert.equal(health.platform, process.platform);
    assert.ok(typeof health.desktopCapabilities?.fileManagerLabel === 'string');

    // 2. Open external rejects executable .sh with 403
    const execRes = await fetch(`${base}/api/file/open-external`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: 'script.sh' })
    });
    assert.equal(execRes.status, 403);

    // 3. Open-with rejects arbitrary unallowlisted appId with 403
    const badAppRes = await fetch(`${base}/api/file/open-with`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: 'notes.txt', appId: '/bin/sh' })
    });
    assert.equal(badAppRes.status, 403);

    // 4. Duplicate -> Rename -> Move -> Permanent Delete guard -> Confirmed Delete
    const dupRes = await fetch(`${base}/api/file/copy`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sourcePath: 'notes.txt', mode: 'duplicate' })
    });
    assert.equal(dupRes.status, 200);
    const dupJson = await dupRes.json() as { newPath: string };
    assert.equal(dupJson.newPath, 'notes copy.txt');
    assert.equal(fs.existsSync(path.join(dir, 'notes copy.txt')), true);

    const renRes = await fetch(`${base}/api/file/rename`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: 'notes copy.txt', newName: 'renamed.txt' })
    });
    assert.equal(renRes.status, 200);
    assert.equal(fs.existsSync(path.join(dir, 'renamed.txt')), true);

    // Reject path traversal in rename
    const badRenRes = await fetch(`${base}/api/file/rename`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: 'renamed.txt', newName: '../escape.txt' })
    });
    assert.equal(badRenRes.status, 400);

    const moveRes = await fetch(`${base}/api/file/copy`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sourcePath: 'renamed.txt', targetDir: 'sub', mode: 'move' })
    });
    assert.equal(moveRes.status, 200);
    assert.equal(fs.existsSync(path.join(dir, 'sub', 'renamed.txt')), true);
    assert.equal(fs.existsSync(path.join(dir, 'renamed.txt')), false);

    // Permanent delete without confirmPermanent is rejected (400)
    const unconfirmedDel = await fetch(`${base}/api/file/delete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: 'sub/renamed.txt', mode: 'permanent' })
    });
    assert.equal(unconfirmedDel.status, 400);

    // Confirmed permanent delete succeeds cleanly inside workspace
    const confirmedDel = await fetch(`${base}/api/file/delete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: 'sub/renamed.txt', mode: 'permanent', confirmPermanent: true })
    });
    assert.equal(confirmedDel.status, 200);
    assert.equal(fs.existsSync(path.join(dir, 'sub', 'renamed.txt')), false);

    // Media-meta works cleanly on regular file
    const metaRes = await fetch(`${base}/api/file/media-meta?path=notes.txt`, {
      headers: { Authorization: `Bearer ${srv.token}` }
    });
    assert.equal(metaRes.status, 200);
    const metaJson = await metaRes.json() as { ok: boolean; path: string };
    assert.equal(metaJson.ok, true);
    assert.equal(metaJson.path, 'notes.txt');

    // Terminal session accepts workspace-scoped cwd and rejects escaping cwd
    const badTermRes = await fetch(`${base}/api/terminal/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cwd: '../../etc' })
    });
    assert.equal(badTermRes.status, 403);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

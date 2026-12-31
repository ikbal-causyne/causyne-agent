import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildContentDisposition,
  classifyServerMediaKind,
  inferMediaMimeType,
  isStreamableMediaExtension,
  parseByteRangeHeader
} from '../src/web/server/mediaTypes.js';
import { startWorkspacePreviewServer } from '../src/web/server/workspacePreviewServer.js';
import { startSkybridgeServer } from '../src/web/skybridgeServer.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('parseByteRangeHeader handles Safari bytes=0-1 probe, open, suffix, bounded, and 416 cases', () => {
  assert.deepEqual(parseByteRangeHeader(undefined, 1000), { kind: 'none' });
  assert.deepEqual(parseByteRangeHeader('', 1000), { kind: 'none' });
  assert.deepEqual(parseByteRangeHeader('items=0-1', 1000), { kind: 'none' });
  assert.deepEqual(parseByteRangeHeader('bytes=0-1, 4-5', 1000), { kind: 'none' });

  // Safari probe
  assert.deepEqual(parseByteRangeHeader('bytes=0-1', 5_000_000), {
    kind: 'valid',
    start: 0,
    end: 1,
    length: 2
  });
  // Open-ended seek
  assert.deepEqual(parseByteRangeHeader('bytes=250-', 1000), {
    kind: 'valid',
    start: 250,
    end: 999,
    length: 750
  });
  // Suffix range
  assert.deepEqual(parseByteRangeHeader('bytes=-64', 1000), {
    kind: 'valid',
    start: 936,
    end: 999,
    length: 64
  });
  // Suffix larger than file clamps cleanly to 0
  assert.deepEqual(parseByteRangeHeader('bytes=-5000', 100), {
    kind: 'valid',
    start: 0,
    end: 99,
    length: 100
  });
  // Bounded end beyond EOF clamps to fileSize - 1
  assert.deepEqual(parseByteRangeHeader('bytes=50-9999', 100), {
    kind: 'valid',
    start: 50,
    end: 99,
    length: 50
  });
  // Unsatisfiable cases
  assert.deepEqual(parseByteRangeHeader('bytes=100-120', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseByteRangeHeader('bytes=80-40', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseByteRangeHeader('bytes=0-0', 0), { kind: 'unsatisfiable' });
  assert.deepEqual(parseByteRangeHeader('bytes=-0', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseByteRangeHeader('bytes=abc-def', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseByteRangeHeader('bytes=-', 100), { kind: 'unsatisfiable' });
});

test('mediaTypes classifies audio/video/image extensions and sanitizes Content-Disposition', () => {
  assert.equal(inferMediaMimeType('song.mp3'), 'audio/mpeg');
  assert.equal(inferMediaMimeType('stem.WAV'), 'audio/wav');
  assert.equal(inferMediaMimeType('lossless.flac'), 'audio/flac');
  assert.equal(inferMediaMimeType('voice.opus'), 'audio/opus');
  assert.equal(inferMediaMimeType('podcast.m4a'), 'audio/mp4');
  assert.equal(inferMediaMimeType('clip.mp4'), 'video/mp4');
  assert.equal(inferMediaMimeType('screen.mov'), 'video/quicktime');
  assert.equal(inferMediaMimeType('movie.mkv'), 'video/x-matroska');
  assert.equal(inferMediaMimeType('hero.avif'), 'image/avif');

  assert.equal(isStreamableMediaExtension('track.mp3'), true);
  assert.equal(isStreamableMediaExtension('clip.mp4'), true);
  assert.equal(isStreamableMediaExtension('notes.md'), false);
  assert.equal(classifyServerMediaKind('track.wav'), 'audio');
  assert.equal(classifyServerMediaKind('demo.webm'), 'video');
  assert.equal(classifyServerMediaKind('pic.avif'), 'image');

  const disp = buildContentDisposition('attachment', 'my "song";\r\nfinal.wav');
  assert.ok(disp.startsWith('attachment; filename="'));
  assert.ok(!disp.includes('\r') && !disp.includes('\n'));
  assert.ok(disp.includes("filename*=UTF-8''"));
});

test('workspacePreviewServer serves RFC 9110 Range 206/416, HEAD, >24MB media, and blocks secrets', async () => {
  const dir = makeTempDir('causyne-media-stream-');
  const payload = Buffer.alloc(1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
  fs.writeFileSync(path.join(dir, 'demo.mp3'), payload);
  fs.writeFileSync(path.join(dir, 'clip.mp4'), payload);
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1\n');

  // Sparse 30 MiB WAV file (>24 MiB non-media raw cap) to prove zero-buffer streaming works on large audio
  const largePath = path.join(dir, 'large-stem.wav');
  const fd = fs.openSync(largePath, 'w');
  try {
    fs.ftruncateSync(fd, 30 * 1024 * 1024);
    fs.writeSync(fd, Buffer.from('RIFF'), 0, 4, 0);
  } finally {
    fs.closeSync(fd);
  }

  const preview = await startWorkspacePreviewServer({
    workspaceRoot: dir,
    getStudioPort: () => 49152
  });

  try {
    // 1. Safari Range: bytes=0-1 probe
    const probeRes = await fetch(`${preview.baseUrl}/demo.mp3`, {
      headers: { Range: 'bytes=0-1' }
    });
    assert.equal(probeRes.status, 206);
    assert.equal(probeRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(probeRes.headers.get('content-type'), 'audio/mpeg');
    assert.equal(probeRes.headers.get('content-range'), 'bytes 0-1/1024');
    assert.equal(probeRes.headers.get('content-length'), '2');
    assert.ok(probeRes.headers.get('etag'));
    const probeBuf = Buffer.from(await probeRes.arrayBuffer());
    assert.deepEqual(probeBuf, payload.subarray(0, 2));

    // 2. Mid-file Range seek
    const seekRes = await fetch(`${preview.baseUrl}/clip.mp4`, {
      headers: { Range: 'bytes=100-199' }
    });
    assert.equal(seekRes.status, 206);
    assert.equal(seekRes.headers.get('content-type'), 'video/mp4');
    assert.equal(seekRes.headers.get('content-range'), 'bytes 100-199/1024');
    assert.equal(seekRes.headers.get('content-length'), '100');
    const seekBuf = Buffer.from(await seekRes.arrayBuffer());
    assert.deepEqual(seekBuf, payload.subarray(100, 200));

    // 3. Out-of-bounds Range -> 416
    const badRangeRes = await fetch(`${preview.baseUrl}/demo.mp3`, {
      headers: { Range: 'bytes=5000-6000' }
    });
    assert.equal(badRangeRes.status, 416);
    assert.equal(badRangeRes.headers.get('content-range'), 'bytes */1024');

    // 4. HEAD returns headers with zero body
    const headRes = await fetch(`${preview.baseUrl}/demo.mp3`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(headRes.headers.get('content-length'), '1024');
    assert.equal((await headRes.arrayBuffer()).byteLength, 0);

    // 5. Large >24 MiB WAV streams cleanly via Range without 413
    const largeRes = await fetch(`${preview.baseUrl}/large-stem.wav`, {
      headers: { Range: 'bytes=0-3' }
    });
    assert.equal(largeRes.status, 206);
    assert.equal(largeRes.headers.get('content-type'), 'audio/wav');
    assert.equal(largeRes.headers.get('content-range'), `bytes 0-3/${30 * 1024 * 1024}`);
    assert.equal(Buffer.from(await largeRes.arrayBuffer()).toString('ascii'), 'RIFF');

    // 6. Secret files remain strictly blocked
    const envRes = await fetch(`${preview.baseUrl}/.env`);
    assert.equal(envRes.status, 403);
  } finally {
    await preview.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Skybridge CSP unlocks media-src for previewServer origin and /api/file/raw supports Range and download', async () => {
  const dir = makeTempDir('causyne-skybridge-media-');
  const bytes = Buffer.from('ID3-test-audio-payload-0123456789');
  fs.writeFileSync(path.join(dir, 'sample.mp3'), bytes);

  const srv = await startSkybridgeServer({
    workspaceRoot: dir,
    port: 0,
    version: 'test'
  });

  try {
    const base = new URL(srv.url).origin;
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get('content-security-policy') || '';
    const healthRes = await fetch(`${base}/api/health`, {
      headers: { Authorization: `Bearer ${srv.token}` }
    });
    const health = await healthRes.json() as { previewBaseUrl: string };
    const previewOrigin = new URL(health.previewBaseUrl).origin;
    assert.ok(csp.includes(`media-src 'self' blob: ${previewOrigin}`), `Expected media-src in CSP, got: ${csp}`);

    // Authenticated /api/file/raw supports Range + download disposition
    const rawRange = await fetch(`${base}/api/file/raw?path=sample.mp3`, {
      headers: { Authorization: `Bearer ${srv.token}`, Range: 'bytes=0-2' }
    });
    assert.equal(rawRange.status, 206);
    assert.equal(rawRange.headers.get('content-type'), 'audio/mpeg');
    assert.equal(rawRange.headers.get('content-range'), `bytes 0-2/${bytes.length}`);
    assert.equal(Buffer.from(await rawRange.arrayBuffer()).toString('ascii'), 'ID3');

    const rawDl = await fetch(`${base}/api/file/raw?path=sample.mp3&download=1`, {
      headers: { Authorization: `Bearer ${srv.token}` }
    });
    assert.equal(rawDl.status, 200);
    assert.ok((rawDl.headers.get('content-disposition') || '').startsWith('attachment; filename="sample.mp3"'));
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyFileKind,
  isAudioPreviewPath,
  isImagePreviewPath,
  isKnownUnpreviewableBinary,
  isMediaPreviewPath,
  isVideoPreviewPath,
  languageLabelForPath
} from '../src/web/client/fileIcons.js';
import {
  buildAdaptiveFileMenuBlueprint,
  formatMediaBytes,
  formatMediaClock,
  formatMediaMetadataChips,
  formatRemainingClock,
  joinWorkspaceAbsolutePath,
  type HostDesktopCapabilities
} from '../src/web/client/osShortcuts.js';

const MAC_CAPS: HostDesktopCapabilities = {
  platform: 'darwin',
  isWsl: false,
  canOpenNative: true,
  fileManager: 'finder',
  fileManagerLabel: 'Finder',
  supportsTrash: true,
  hasFfprobe: true
};

const WIN_CAPS: HostDesktopCapabilities = {
  platform: 'win32',
  isWsl: false,
  canOpenNative: true,
  fileManager: 'explorer',
  fileManagerLabel: 'File Explorer',
  supportsTrash: true,
  hasFfprobe: false
};

const LINUX_GUI_CAPS: HostDesktopCapabilities = {
  platform: 'linux',
  isWsl: false,
  canOpenNative: true,
  fileManager: 'file-manager',
  fileManagerLabel: 'Containing Folder',
  supportsTrash: true,
  hasFfprobe: true
};

const LINUX_HEADLESS_CAPS: HostDesktopCapabilities = {
  platform: 'linux',
  isWsl: false,
  canOpenNative: false,
  fileManager: null,
  fileManagerLabel: 'File Manager',
  supportsTrash: false,
  hasFfprobe: false
};

test('fileIcons classifies playable audio, video, and AVIF images distinctly from unpreviewable binaries', () => {
  assert.equal(classifyFileKind('stems/guitar.wav'), 'audio');
  assert.equal(classifyFileKind('stems/mix.mp3'), 'audio');
  assert.equal(classifyFileKind('stems/voice.opus'), 'audio');
  assert.equal(classifyFileKind('video/demo.mp4'), 'video');
  assert.equal(classifyFileKind('video/capture.mov'), 'video');
  assert.equal(classifyFileKind('video/screen.mkv'), 'video');
  assert.equal(classifyFileKind('assets/hero.avif'), 'image');

  assert.equal(isAudioPreviewPath('song.flac'), true);
  assert.equal(isVideoPreviewPath('clip.webm'), true);
  assert.equal(isMediaPreviewPath('track.m4a'), true);
  assert.equal(isImagePreviewPath('hero.avif'), true);

  assert.equal(isKnownUnpreviewableBinary('song.mp3'), false);
  assert.equal(isKnownUnpreviewableBinary('clip.mp4'), false);
  assert.equal(isKnownUnpreviewableBinary('archive.zip'), true);
  assert.equal(languageLabelForPath('voice.opus'), 'Opus Audio');
  assert.equal(languageLabelForPath('clip.m4v'), 'M4V Video');
});

test('adaptive file context menu adapts labels, shortcuts, and capabilities across macOS, Windows, Linux, Headless, Media, Code, and Folders', () => {
  // macOS audio menu
  const macAudio = buildAdaptiveFileMenuBlueprint({ path: 'audio/lead.wav', source: 'tree' }, MAC_CAPS);
  const byId = (list: typeof macAudio, id: string) => list.find((i) => i.id === id);
  assert.equal(byId(macAudio, 'open-primary')?.label, 'Play in Studio');
  assert.equal(byId(macAudio, 'open-side')?.label, 'Play to the Side');
  assert.equal(byId(macAudio, 'open-side')?.shortcut, '⌃↵');
  assert.equal(byId(macAudio, 'open-default')?.label, 'Open in Default Player');
  assert.equal(byId(macAudio, 'open-with')?.hasSubmenu, true);
  assert.equal(byId(macAudio, 'reveal')?.label, 'Reveal in Finder');
  assert.equal(byId(macAudio, 'reveal')?.shortcut, '⌥⌘R');
  assert.equal(byId(macAudio, 'inspect-media')?.label, 'Inspect Media Info');
  assert.equal(byId(macAudio, 'edit-file'), undefined);
  assert.equal(byId(macAudio, 'delete')?.label, 'Move to Trash');
  assert.equal(byId(macAudio, 'delete')?.shortcut, '⌘⌫');

  // Windows video menu
  const winVideo = buildAdaptiveFileMenuBlueprint({ path: 'clips/demo.mp4', source: 'chat' }, WIN_CAPS);
  assert.equal(byId(winVideo, 'open-primary')?.label, 'Play in Studio');
  assert.equal(byId(winVideo, 'reveal')?.label, 'Reveal in File Explorer');
  assert.equal(byId(winVideo, 'reveal')?.shortcut, 'Shift+Alt+R');
  assert.equal(byId(winVideo, 'copy-path')?.shortcut, 'Shift+Alt+C');
  assert.equal(byId(winVideo, 'rename')?.shortcut, 'F2');
  assert.equal(byId(winVideo, 'delete')?.label, 'Delete');
  assert.equal(byId(winVideo, 'delete')?.shortcut, 'Del');

  // Linux GUI code file menu (includes Edit File, excludes Inspect Media Info)
  const linuxCode = buildAdaptiveFileMenuBlueprint({ path: 'src/app.ts', source: 'tree' }, LINUX_GUI_CAPS, { hasClipboard: true });
  assert.equal(byId(linuxCode, 'open-primary')?.label, 'Open');
  assert.equal(byId(linuxCode, 'edit-file')?.label, 'Edit File');
  assert.equal(byId(linuxCode, 'open-default')?.label, 'Open in Default App');
  assert.equal(byId(linuxCode, 'reveal')?.label, 'Open Containing Folder');
  assert.equal(byId(linuxCode, 'inspect-media'), undefined);
  assert.equal(byId(linuxCode, 'paste')?.label, 'Paste');

  // Headless Linux omits OS Reveal / Open Default / Open With cleanly
  const headless = buildAdaptiveFileMenuBlueprint({ path: 'audio/test.mp3', source: 'tree' }, LINUX_HEADLESS_CAPS);
  assert.equal(byId(headless, 'reveal'), undefined);
  assert.equal(byId(headless, 'open-default'), undefined);
  assert.equal(byId(headless, 'open-with'), undefined);
  assert.equal(byId(headless, 'open-primary')?.label, 'Play in Studio');
  assert.equal(byId(headless, 'open-terminal')?.label, 'Open in Integrated Terminal');

  // Folder menu
  const folder = buildAdaptiveFileMenuBlueprint({ path: 'src/components', isDir: true, isExpanded: true, source: 'tree' }, MAC_CAPS);
  assert.equal(byId(folder, 'toggle-folder')?.label, 'Collapse Folder');
  assert.equal(byId(folder, 'download'), undefined);
  assert.equal(byId(folder, 'add-to-chat'), undefined);
  assert.equal(byId(folder, 'reveal')?.label, 'Reveal in Finder');
});

test('media formatters and OS path joiner handle edge cases cleanly and client modules contain zero innerHTML', () => {
  assert.equal(formatMediaClock(0), '0:00');
  assert.equal(formatMediaClock(65.9), '1:05');
  assert.equal(formatMediaClock(3661), '1:01:01');
  assert.equal(formatRemainingClock(30, 125), '-1:35');
  assert.equal(formatMediaBytes(1536), '1.5 KB');

  const chips = formatMediaMetadataChips({
    width: 1920,
    height: 1080,
    fps: 60,
    videoCodec: 'H264',
    audioCodec: 'AAC',
    sampleRateHz: 48000,
    channels: 2,
    bitrateKbps: 320
  }, 'demo.mp4', 4 * 1024 * 1024);
  assert.ok(chips.includes('1920×1080'));
  assert.ok(chips.includes('60 fps'));
  assert.ok(chips.includes('48 kHz'));
  assert.ok(chips.includes('Stereo'));
  assert.ok(chips.includes('4.00 MB'));

  assert.equal(joinWorkspaceAbsolutePath('/Users/dev/app', 'audio/a.wav', 'darwin'), '/Users/dev/app/audio/a.wav');
  assert.equal(joinWorkspaceAbsolutePath('C:\\Users\\dev\\app', 'audio/a.wav', 'win32'), 'C:\\Users\\dev\\app\\audio\\a.wav');

  // Enforce zero innerHTML invariant on all newly added client modules
  for (const rel of [
    'src/web/client/osShortcuts.ts',
    'src/web/client/mediaPlayer.ts',
    'src/web/client/fileContextMenu.ts'
  ]) {
    const src = fs.readFileSync(path.resolve(rel), 'utf8');
    assert.equal(src.includes('innerHTML'), false, `Found forbidden innerHTML in ${rel}`);
  }
});

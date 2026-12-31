import { classifyFileKind, languageLabelForPath } from './fileIcons.js';

export type HostFileManagerKind = 'finder' | 'explorer' | 'file-manager' | null;

export interface HostDesktopCapabilities {
  readonly platform: string;
  readonly isWsl: boolean;
  readonly canOpenNative: boolean;
  readonly fileManager: HostFileManagerKind;
  readonly fileManagerLabel: string;
  readonly supportsTrash: boolean;
  readonly hasFfprobe: boolean;
}

export type OsShortcutAction =
  | 'openSide'
  | 'reveal'
  | 'addToChat'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'copyPath'
  | 'copyRelativePath'
  | 'rename'
  | 'delete';

export function isMacClientPlatform(hostPlatform?: string): boolean {
  if (hostPlatform === 'darwin') return true;
  if (hostPlatform === 'win32' || hostPlatform === 'linux') return false;
  if (typeof navigator !== 'undefined') {
    return /mac/i.test(navigator.platform || navigator.userAgent || '');
  }
  return false;
}

export function revealActionLabel(caps: HostDesktopCapabilities | null | undefined, hostPlatform?: string): string {
  if (caps?.fileManager === 'finder') return 'Reveal in Finder';
  if (caps?.fileManager === 'explorer') return 'Reveal in File Explorer';
  if (caps?.fileManager === 'file-manager') return 'Open Containing Folder';
  if (hostPlatform === 'darwin' || isMacClientPlatform(hostPlatform)) return 'Reveal in Finder';
  if (hostPlatform === 'win32') return 'Reveal in File Explorer';
  return 'Open Containing Folder';
}

export function deleteActionLabel(caps: HostDesktopCapabilities | null | undefined, hostPlatform?: string): string {
  const plat = caps?.platform || hostPlatform || '';
  if (plat === 'win32' || caps?.isWsl) return 'Delete';
  return 'Move to Trash';
}

export function openDefaultActionLabel(kind: 'audio' | 'video' | 'other'): string {
  if (kind === 'audio' || kind === 'video') return 'Open in Default Player';
  return 'Open in Default App';
}

export function formatOsShortcut(action: OsShortcutAction, isMac: boolean): string {
  if (isMac) {
    switch (action) {
      case 'openSide': return '⌃↵';
      case 'reveal': return '⌥⌘R';
      case 'addToChat': return '⌘L';
      case 'cut': return '⌘X';
      case 'copy': return '⌘C';
      case 'paste': return '⌘V';
      case 'copyPath': return '⌥⌘C';
      case 'copyRelativePath': return '⇧⌥⌘C';
      case 'rename': return '↵';
      case 'delete': return '⌘⌫';
    }
  }
  switch (action) {
    case 'openSide': return 'Ctrl+Enter';
    case 'reveal': return 'Shift+Alt+R';
    case 'addToChat': return 'Ctrl+L';
    case 'cut': return 'Ctrl+X';
    case 'copy': return 'Ctrl+C';
    case 'paste': return 'Ctrl+V';
    case 'copyPath': return 'Shift+Alt+C';
    case 'copyRelativePath': return 'Ctrl+Shift+Alt+C';
    case 'rename': return 'F2';
    case 'delete': return 'Del';
  }
}

export function joinWorkspaceAbsolutePath(
  workspaceRoot: string,
  relPath: string,
  hostPlatform?: string
): string {
  const root = String(workspaceRoot || '').trim();
  const rel = String(relPath || '').trim().replace(/^[/\\]+/, '');
  if (!root) return rel;
  if (!rel) return root;
  const isWinRoot = hostPlatform === 'win32' || /^[A-Za-z]:\\/.test(root);
  if (isWinRoot) {
    const cleanRoot = root.replace(/[\\/]+$/, '').replace(/\//g, '\\');
    const cleanRel = rel.replace(/\//g, '\\');
    return `${cleanRoot}\\${cleanRel}`;
  }
  const cleanRoot = root.replace(/\/+$/, '');
  const cleanRel = rel.replace(/\\/g, '/');
  return `${cleanRoot}/${cleanRel}`;
}

export interface AdaptiveFileMenuTarget {
  readonly path: string;
  readonly isDir?: boolean;
  readonly isExpanded?: boolean;
  readonly isDrawer?: boolean;
  readonly source?: 'tree' | 'chat' | 'artifact' | 'header' | 'media';
}

export interface FileMenuBlueprintItem {
  readonly id: string;
  readonly label: string;
  readonly shortcut?: string;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly separatorBefore?: boolean;
  readonly hasSubmenu?: boolean;
}

export interface ClientMediaMetadata {
  readonly probed?: boolean;
  readonly kind?: 'audio' | 'video' | 'image' | 'pdf' | 'other';
  readonly mimeType?: string;
  readonly size?: number;
  readonly durationSec?: number;
  readonly bitrateKbps?: number;
  readonly container?: string;
  readonly audioCodec?: string;
  readonly sampleRateHz?: number;
  readonly channels?: number;
  readonly channelLayout?: string;
  readonly bitsPerSample?: number;
  readonly videoCodec?: string;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly hasAudio?: boolean;
}

export function formatMediaClock(rawSec: number): string {
  if (!Number.isFinite(rawSec) || rawSec < 0) return '0:00';
  const whole = Math.floor(rawSec);
  const hours = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));
  if (hours > 0) return `${hours}:${pad2(mins)}:${pad2(secs)}`;
  return `${mins}:${pad2(secs)}`;
}

export function formatRemainingClock(currentSec: number, durationSec: number): string {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return '0:00';
  const rem = Math.max(0, durationSec - (Number.isFinite(currentSec) ? currentSec : 0));
  return `-${formatMediaClock(rem)}`;
}

export function formatMediaBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(2)} MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatMediaMetadataChips(meta: ClientMediaMetadata, relPath: string, size: number): string[] {
  const chips: string[] = [];
  if (meta.width && meta.height) chips.push(`${meta.width}×${meta.height}`);
  if (meta.fps) chips.push(`${meta.fps} fps`);
  if (meta.videoCodec) chips.push(meta.videoCodec);
  if (meta.audioCodec) chips.push(meta.audioCodec);
  if (meta.bitsPerSample && meta.bitsPerSample >= 8) chips.push(`${meta.bitsPerSample}-bit`);
  if (meta.sampleRateHz) {
    const khz = Math.round((meta.sampleRateHz / 1000) * 10) / 10;
    chips.push(`${khz} kHz`);
  }
  if (meta.channels) {
    chips.push(meta.channels === 1 ? 'Mono' : meta.channels === 2 ? 'Stereo' : `${meta.channels}ch`);
  }
  if (meta.bitrateKbps) chips.push(`${meta.bitrateKbps} kbps`);
  if (chips.length === 0) chips.push(languageLabelForPath(relPath));
  const sz = formatMediaBytes(size || meta.size || 0);
  if (sz) chips.push(sz);
  return chips;
}

export function buildAdaptiveFileMenuBlueprint(
  target: AdaptiveFileMenuTarget,
  caps: HostDesktopCapabilities | null | undefined,
  options: { hasClipboard?: boolean; hostPlatform?: string } = {}
): FileMenuBlueprintItem[] {
  const isDir = Boolean(target.isDir);
  const hostPlatform = caps?.platform || options.hostPlatform || '';
  const isMac = isMacClientPlatform(hostPlatform);
  const canOpenNative = caps ? caps.canOpenNative : true;
  const kind = classifyFileKind(target.path, isDir, Boolean(target.isExpanded));
  const isMedia = !isDir && (kind === 'audio' || kind === 'video');
  const isEditable = !isDir && (
    kind === 'code' || kind === 'markdown' || kind === 'html' || kind === 'css'
    || kind === 'json' || kind === 'svg' || kind === 'table' || kind === 'shell'
    || kind === 'config' || kind === 'text'
  );
  const isPreviewable = !isDir && (
    kind === 'audio' || kind === 'video' || kind === 'image' || kind === 'svg'
    || kind === 'pdf' || kind === 'markdown' || kind === 'html' || kind === 'table'
  );

  const items: FileMenuBlueprintItem[] = [];

  if (isDir) {
    if (target.source === 'tree') {
      items.push({
        id: 'toggle-folder',
        label: target.isExpanded ? 'Collapse Folder' : 'Expand Folder'
      });
    }
    if (canOpenNative) {
      items.push({
        id: 'reveal',
        label: revealActionLabel(caps, hostPlatform),
        shortcut: formatOsShortcut('reveal', isMac),
        separatorBefore: items.length > 0
      });
    }
    items.push({
      id: 'open-terminal',
      label: 'Open in Integrated Terminal'
    });
  } else {
    if (isMedia) {
      items.push({ id: 'open-primary', label: 'Play in Studio' });
      items.push({ id: 'open-side', label: 'Play to the Side', shortcut: formatOsShortcut('openSide', isMac) });
    } else {
      items.push({
        id: 'open-primary',
        label: target.isDrawer
          ? 'Open in Current Tab'
          : (isPreviewable ? 'Open Preview' : 'Open')
      });
      if (target.isDrawer) {
        items.push({ id: 'open-new-tab', label: 'Open in New Tab' });
      }
      items.push({ id: 'open-side', label: 'Open to the Side', shortcut: formatOsShortcut('openSide', isMac) });
      if (isEditable) {
        items.push({ id: 'edit-file', label: 'Edit File' });
      }
    }

    if (canOpenNative) {
      items.push({
        id: 'open-default',
        label: openDefaultActionLabel(kind === 'audio' || kind === 'video' ? kind : 'other'),
        separatorBefore: true
      });
      items.push({ id: 'open-with', label: 'Open With…', hasSubmenu: true });
      items.push({
        id: 'reveal',
        label: revealActionLabel(caps, hostPlatform),
        shortcut: formatOsShortcut('reveal', isMac)
      });
    }

    items.push({
      id: 'open-terminal',
      label: 'Open in Integrated Terminal',
      separatorBefore: !canOpenNative
    });
  }

  if (isMedia) {
    items.push({ id: 'inspect-media', label: 'Inspect Media Info', separatorBefore: true });
  }
  if (!isDir) {
    items.push({
      id: 'add-to-chat',
      label: 'Add File to Chat',
      shortcut: formatOsShortcut('addToChat', isMac),
      separatorBefore: !isMedia
    });
    items.push({
      id: 'ask-causyne',
      label: isMedia ? 'Ask Causyne about Media' : 'Ask Causyne about File'
    });
  }

  items.push({ id: 'cut', label: 'Cut', shortcut: formatOsShortcut('cut', isMac), separatorBefore: true });
  items.push({ id: 'copy', label: 'Copy', shortcut: formatOsShortcut('copy', isMac) });
  if (options.hasClipboard) {
    items.push({ id: 'paste', label: 'Paste', shortcut: formatOsShortcut('paste', isMac) });
  }
  items.push({ id: 'duplicate', label: 'Duplicate' });

  items.push({
    id: 'copy-path',
    label: 'Copy Path',
    shortcut: formatOsShortcut('copyPath', isMac),
    separatorBefore: true
  });
  items.push({
    id: 'copy-relative-path',
    label: 'Copy Relative Path',
    shortcut: formatOsShortcut('copyRelativePath', isMac)
  });
  if (!isDir) {
    items.push({ id: 'download', label: 'Download' });
  }

  items.push({
    id: 'rename',
    label: 'Rename…',
    shortcut: formatOsShortcut('rename', isMac),
    separatorBefore: true
  });
  items.push({
    id: 'delete',
    label: deleteActionLabel(caps, hostPlatform),
    shortcut: formatOsShortcut('delete', isMac),
    danger: true
  });

  return items;
}

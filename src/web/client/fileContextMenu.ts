import { announceAlert, announceStatus, copyText, dom } from './dom.js';
import {
  isAudioPreviewPath,
  isMediaPreviewPath,
  isVideoPreviewPath,
  languageLabelForPath
} from './fileIcons.js';
import {
  buildAdaptiveFileMenuBlueprint,
  deleteActionLabel,
  formatMediaBytes,
  formatMediaClock,
  joinWorkspaceAbsolutePath,
  type AdaptiveFileMenuTarget,
  type ClientMediaMetadata,
  type FileMenuBlueprintItem
} from './osShortcuts.js';
import { apiUrl, authHeaders, state, updateComposerMetrics } from './state.js';
import { openStudioContextMenu, type StudioContextMenuItem } from './studioShell.js';

export { buildAdaptiveFileMenuBlueprint, type AdaptiveFileMenuTarget, type FileMenuBlueprintItem };

export interface FileContextMenuCallbacks {
  openFile(relPath: string, opts?: { replaceCurrent?: boolean; splitRight?: boolean; editMode?: boolean; mode?: 'preview' | 'code' | 'edit' }): void | Promise<void>;
  attachWorkspaceFile(relPath: string): void;
  downloadWorkspaceFile(relPath: string): void | Promise<void>;
  openTerminalInDir(relDir: string): void | Promise<void>;
  toggleFolder?(dirPath: string): void | Promise<void>;
  onFileMutated(ev: { kind: 'rename' | 'delete' | 'copy' | 'move'; oldPath?: string; newPath?: string }): void | Promise<void>;
}

let menuCallbacks: FileContextMenuCallbacks = {
  openFile: () => {},
  attachWorkspaceFile: () => {},
  downloadWorkspaceFile: () => {},
  openTerminalInDir: () => {},
  onFileMutated: () => {}
};

export function configureFileContextMenuCallbacks(cbs: FileContextMenuCallbacks): void {
  menuCallbacks = cbs;
}

function parentDirOf(relPath: string): string {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx > 0 ? clean.slice(0, idx) : '';
}

function baseNameOf(relPath: string): string {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export async function triggerRevealWorkspaceTarget(relPath: string): Promise<void> {
  const res = await fetch(apiUrl('/api/file/reveal'), {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ path: relPath })
  }).catch(() => null);
  if (!res || !res.ok) {
    const err = res ? await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string } : null;
    announceAlert(err?.error || 'Could not reveal item in file manager.');
    return;
  }
  announceStatus(`Revealed ${baseNameOf(relPath)}`);
}

export async function triggerOpenWorkspaceTargetDefault(relPath: string): Promise<void> {
  const res = await fetch(apiUrl('/api/file/open-external'), {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ path: relPath })
  }).catch(() => null);
  if (!res || !res.ok) {
    const err = res ? await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string } : null;
    announceAlert(err?.error || 'Could not open item in default application.');
    return;
  }
  announceStatus(`Opened ${baseNameOf(relPath)} externally`);
}

async function triggerOpenWithApp(relPath: string, appId: string, appName: string): Promise<void> {
  const res = await fetch(apiUrl('/api/file/open-with'), {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ path: relPath, appId })
  }).catch(() => null);
  if (!res || !res.ok) {
    const err = res ? await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string } : null;
    announceAlert(err?.error || `Could not open in ${appName}.`);
    return;
  }
  announceStatus(`Opened ${baseNameOf(relPath)} in ${appName}`);
}

async function fetchOpenWithSubmenuItems(relPath: string): Promise<readonly StudioContextMenuItem[]> {
  const res = await fetch(apiUrl(`/api/file/open-with?path=${encodeURIComponent(relPath)}`), {
    headers: authHeaders()
  }).catch(() => null);
  const data = res && res.ok
    ? await res.json().catch(() => null) as { apps?: Array<{ id: string; name: string; isDefault?: boolean }> } | null
    : null;
  const apps = Array.isArray(data?.apps) ? data.apps : [];
  const items: StudioContextMenuItem[] = [];
  if (isMediaPreviewPath(relPath)) {
    items.push({
      label: 'Causyne Studio Player',
      checked: true,
      onSelect: () => { void menuCallbacks.openFile(relPath, { mode: 'preview' }); }
    });
  }
  if (apps.length === 0) {
    items.push({
      label: 'System Default Application',
      separatorBefore: items.length > 0,
      onSelect: () => { void triggerOpenWorkspaceTargetDefault(relPath); }
    });
    return items;
  }
  for (let i = 0; i < apps.length; i += 1) {
    const app = apps[i]!;
    items.push({
      label: app.isDefault ? `${app.name} (Default)` : app.name,
      separatorBefore: i === 0 && items.length > 0,
      onSelect: () => { void triggerOpenWithApp(relPath, app.id, app.name); }
    });
  }
  return items;
}

function showInlineFileDialog(config: {
  title: string;
  description?: string;
  inputInitialValue?: string;
  inputPlaceholder?: string;
  confirmLabel: string;
  danger?: boolean;
  rows?: ReadonlyArray<readonly [string, string]>;
  onConfirm?: (inputValue: string) => Promise<string | null> | string | null;
}): void {
  const existing = document.getElementById('causyne-file-action-modal');
  if (existing) existing.remove();

  const backdrop = document.createElement('div');
  backdrop.id = 'causyne-file-action-modal';
  backdrop.className = 'file-op-modal-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');

  const card = document.createElement('div');
  card.className = 'file-op-modal-card';

  const h = document.createElement('h3');
  h.className = 'file-op-modal-title';
  h.textContent = config.title;
  card.appendChild(h);

  if (config.description) {
    const p = document.createElement('p');
    p.className = 'file-op-modal-desc';
    p.textContent = config.description;
    card.appendChild(p);
  }

  if (config.rows && config.rows.length > 0) {
    const dl = document.createElement('dl');
    dl.className = 'file-op-meta-grid';
    for (const [k, v] of config.rows) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      dl.appendChild(dt);
      dl.appendChild(dd);
    }
    card.appendChild(dl);
  }

  let inputEl: HTMLInputElement | null = null;
  if (typeof config.inputInitialValue === 'string') {
    inputEl = document.createElement('input');
    inputEl.type = 'text';
    inputEl.className = 'file-op-modal-input';
    inputEl.value = config.inputInitialValue;
    if (config.inputPlaceholder) inputEl.placeholder = config.inputPlaceholder;
    card.appendChild(inputEl);
  }

  const errEl = document.createElement('div');
  errEl.className = 'file-op-modal-err';
  errEl.hidden = true;
  card.appendChild(errEl);

  const actions = document.createElement('div');
  actions.className = 'file-op-modal-actions';

  const close = (): void => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey);
  };

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn-ghost';
  cancelBtn.textContent = config.onConfirm ? 'Cancel' : 'Close';
  cancelBtn.addEventListener('click', close);
  actions.appendChild(cancelBtn);

  let okBtn: HTMLButtonElement | null = null;
  if (config.onConfirm) {
    okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = config.danger ? 'btn-danger' : 'btn-primary';
    okBtn.textContent = config.confirmLabel;
    const submit = async (): Promise<void> => {
      if (!okBtn || okBtn.disabled) return;
      okBtn.disabled = true;
      errEl.hidden = true;
      try {
        const errText = await config.onConfirm!(inputEl ? inputEl.value : '');
        if (errText) {
          errEl.textContent = errText;
          errEl.hidden = false;
          okBtn.disabled = false;
          inputEl?.focus();
          return;
        }
        close();
      } catch (err) {
        errEl.textContent = err instanceof Error ? err.message : 'Operation failed.';
        errEl.hidden = false;
        okBtn.disabled = false;
      }
    };
    okBtn.addEventListener('click', () => { void submit(); });
    inputEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void submit();
      }
    });
    actions.appendChild(okBtn);
  }

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };
  document.addEventListener('keydown', onKey);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  card.appendChild(actions);
  backdrop.appendChild(card);
  document.body.appendChild(backdrop);

  if (inputEl) {
    inputEl.focus();
    const dot = inputEl.value.lastIndexOf('.');
    inputEl.setSelectionRange(0, dot > 0 ? dot : inputEl.value.length);
  } else {
    (okBtn || cancelBtn).focus();
  }
}

export async function triggerInspectMediaInfo(relPath: string): Promise<void> {
  const res = await fetch(apiUrl(`/api/file/media-meta?path=${encodeURIComponent(relPath)}`), {
    headers: authHeaders()
  }).catch(() => null);
  const meta = res && res.ok ? await res.json().catch(() => null) as ClientMediaMetadata | null : null;
  const rows: Array<[string, string]> = [
    ['File', baseNameOf(relPath)],
    ['Path', relPath],
    ['Format', languageLabelForPath(relPath)]
  ];
  if (meta?.mimeType) rows.push(['MIME Type', meta.mimeType]);
  if (meta?.size) rows.push(['Size', `${formatMediaBytes(meta.size)} (${meta.size.toLocaleString()} bytes)`]);
  if (meta?.durationSec) rows.push(['Duration', formatMediaClock(meta.durationSec)]);
  if (meta?.width && meta?.height) rows.push(['Resolution', `${meta.width} × ${meta.height}${meta.fps ? ` @ ${meta.fps} fps` : ''}`]);
  if (meta?.videoCodec) rows.push(['Video Codec', meta.videoCodec]);
  if (meta?.audioCodec) rows.push(['Audio Codec', meta.audioCodec]);
  if (meta?.sampleRateHz) rows.push(['Sample Rate', `${meta.sampleRateHz.toLocaleString()} Hz`]);
  if (meta?.bitsPerSample) rows.push(['Bit Depth', `${meta.bitsPerSample}-bit`]);
  if (meta?.channels) rows.push(['Channels', meta.channelLayout ? `${meta.channels} (${meta.channelLayout})` : String(meta.channels)]);
  if (meta?.bitrateKbps) rows.push(['Bitrate', `${meta.bitrateKbps.toLocaleString()} kbps`]);
  if (meta && !meta.probed) rows.push(['Deep Probe', 'Install ffprobe for codec/bitrate inspection']);

  showInlineFileDialog({
    title: 'Media File Information',
    rows,
    confirmLabel: 'Close'
  });
}

function openRenameDialog(relPath: string): void {
  const currentName = baseNameOf(relPath);
  showInlineFileDialog({
    title: 'Rename Item',
    description: relPath,
    inputInitialValue: currentName,
    inputPlaceholder: 'New file or folder name',
    confirmLabel: 'Rename',
    onConfirm: async (nextName) => {
      const trimmed = nextName.trim();
      if (!trimmed) return 'Name cannot be empty.';
      if (trimmed === currentName) return null;
      const res = await fetch(apiUrl('/api/file/rename'), {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: relPath, newName: trimmed })
      }).catch(() => null);
      if (!res) return 'Network error renaming item.';
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { ok?: boolean; oldPath?: string; newPath?: string; error?: string };
      if (!res.ok) return data.error || `Rename failed (HTTP ${res.status}).`;
      announceStatus(`Renamed to ${trimmed}`);
      await menuCallbacks.onFileMutated({ kind: 'rename', oldPath: data.oldPath || relPath, newPath: data.newPath || trimmed });
      return null;
    }
  });
}

function openDeleteDialog(relPath: string, isDir: boolean): void {
  const label = deleteActionLabel(state.desktopCapabilities, state.hostPlatform);
  const name = baseNameOf(relPath);
  const offerPermanentFallback = (): void => {
    showInlineFileDialog({
      title: 'OS Trash Unavailable — Delete Permanently?',
      description: `OS Trash is unavailable in this environment. Permanently deleting "${name}" cannot be undone.`,
      confirmLabel: 'Delete Permanently',
      danger: true,
      onConfirm: async () => {
        const res = await fetch(apiUrl('/api/file/delete'), {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ path: relPath, mode: 'permanent', confirmPermanent: true })
        }).catch(() => null);
        if (!res) return 'Network error deleting item.';
        const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string };
        if (!res.ok) return data.error || `Delete failed (HTTP ${res.status}).`;
        announceStatus(`Deleted ${name}`);
        await menuCallbacks.onFileMutated({ kind: 'delete', oldPath: relPath });
        return null;
      }
    });
  };

  showInlineFileDialog({
    title: `${label}?`,
    description: `${isDir ? 'Folder' : 'File'} "${relPath}" will be moved to your OS ${state.hostPlatform === 'win32' || state.desktopCapabilities?.isWsl ? 'Recycle Bin' : 'Trash'}.`,
    confirmLabel: label,
    danger: true,
    onConfirm: async () => {
      const res = await fetch(apiUrl('/api/file/delete'), {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: relPath, mode: 'trash' })
      }).catch(() => null);
      if (!res) return 'Network error moving item to Trash.';
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { code?: string; error?: string };
      if (!res.ok) {
        if (res.status === 422 && data.code === 'trash-unavailable') {
          window.setTimeout(offerPermanentFallback, 0);
          return null;
        }
        return data.error || `Could not move to Trash (HTTP ${res.status}).`;
      }
      announceStatus(`Moved ${name} to Trash`);
      await menuCallbacks.onFileMutated({ kind: 'delete', oldPath: relPath });
      return null;
    }
  });
}

async function runCopyMoveOp(sourcePath: string, targetDir: string, mode: 'copy' | 'move' | 'duplicate'): Promise<void> {
  const res = await fetch(apiUrl('/api/file/copy'), {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ sourcePath, targetDir, mode })
  }).catch(() => null);
  if (!res || !res.ok) {
    const err = res ? await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string } : null;
    announceAlert(err?.error || `Failed to ${mode} item.`);
    return;
  }
  const data = await res.json().catch(() => ({})) as { oldPath?: string; newPath?: string };
  if (mode === 'move') state.fileClipboard = null;
  announceStatus(mode === 'move'
    ? `Moved to ${data.newPath || targetDir}`
    : `Created ${data.newPath || baseNameOf(sourcePath)}`);
  await menuCallbacks.onFileMutated({
    kind: mode === 'move' ? 'move' : 'copy',
    oldPath: data.oldPath || sourcePath,
    ...(data.newPath ? { newPath: data.newPath } : {})
  });
}

export function openAdaptiveFileContextMenu(
  target: AdaptiveFileMenuTarget,
  x: number,
  y: number
): void {
  const blueprint = buildAdaptiveFileMenuBlueprint(target, state.desktopCapabilities, {
    hasClipboard: Boolean(state.fileClipboard),
    hostPlatform: state.hostPlatform
  });
  const isDir = Boolean(target.isDir);
  const absPath = joinWorkspaceAbsolutePath(state.workspaceRoot, target.path, state.hostPlatform);

  const items: StudioContextMenuItem[] = blueprint.map((bp): StudioContextMenuItem => {
    const baseItem = {
      label: bp.label,
      ...(bp.shortcut ? { shortcut: bp.shortcut } : {}),
      ...(bp.danger ? { danger: true } : {}),
      ...(bp.disabled ? { disabled: true } : {}),
      ...(bp.separatorBefore ? { separatorBefore: true } : {})
    };
    switch (bp.id) {
      case 'toggle-folder':
        return { ...baseItem, onSelect: () => { void menuCallbacks.toggleFolder?.(target.path); } };
      case 'open-primary':
        return {
          ...baseItem,
          onSelect: () => {
            const preferPreview = isAudioPreviewPath(target.path) || isVideoPreviewPath(target.path);
            void menuCallbacks.openFile(target.path, {
              replaceCurrent: Boolean(target.isDrawer),
              ...(preferPreview ? { mode: 'preview' } : {})
            });
          }
        };
      case 'open-new-tab':
        return { ...baseItem, onSelect: () => { void menuCallbacks.openFile(target.path, { replaceCurrent: false }); } };
      case 'open-side':
        return { ...baseItem, onSelect: () => { void menuCallbacks.openFile(target.path, { splitRight: true }); } };
      case 'edit-file':
        return { ...baseItem, onSelect: () => { void menuCallbacks.openFile(target.path, { editMode: true, replaceCurrent: Boolean(target.isDrawer) }); } };
      case 'open-default':
        return { ...baseItem, onSelect: () => { void triggerOpenWorkspaceTargetDefault(target.path); } };
      case 'open-with':
        return { ...baseItem, submenu: () => fetchOpenWithSubmenuItems(target.path) };
      case 'reveal':
        return { ...baseItem, onSelect: () => { void triggerRevealWorkspaceTarget(target.path); } };
      case 'open-terminal':
        return { ...baseItem, onSelect: () => { void menuCallbacks.openTerminalInDir(isDir ? target.path : parentDirOf(target.path)); } };
      case 'inspect-media':
        return { ...baseItem, onSelect: () => { void triggerInspectMediaInfo(target.path); } };
      case 'add-to-chat':
        return { ...baseItem, onSelect: () => { menuCallbacks.attachWorkspaceFile(target.path); } };
      case 'ask-causyne':
        return {
          ...baseItem,
          onSelect: () => {
            menuCallbacks.attachWorkspaceFile(target.path);
            dom.promptInput.value = isMediaPreviewPath(target.path)
              ? `Inspect and help me work with ${target.path}.`
              : `Review and help me with ${target.path}.`;
            updateComposerMetrics();
            dom.promptInput.focus();
          }
        };
      case 'cut':
        return {
          ...baseItem,
          onSelect: () => {
            state.fileClipboard = { path: target.path, mode: 'cut', isDir };
            announceStatus(`Cut ${baseNameOf(target.path)}`);
          }
        };
      case 'copy':
        return {
          ...baseItem,
          onSelect: () => {
            state.fileClipboard = { path: target.path, mode: 'copy', isDir };
            announceStatus(`Copied ${baseNameOf(target.path)} to workspace clipboard`);
          }
        };
      case 'paste':
        return {
          ...baseItem,
          onSelect: () => {
            const clip = state.fileClipboard;
            if (!clip) return;
            const destDir = isDir ? target.path : parentDirOf(target.path);
            void runCopyMoveOp(clip.path, destDir, clip.mode === 'cut' ? 'move' : 'copy');
          }
        };
      case 'duplicate':
        return { ...baseItem, onSelect: () => { void runCopyMoveOp(target.path, parentDirOf(target.path), 'duplicate'); } };
      case 'copy-path':
        return {
          ...baseItem,
          onSelect: () => {
            copyText(absPath);
            announceStatus(`Copied ${absPath}`);
          }
        };
      case 'copy-relative-path':
        return {
          ...baseItem,
          onSelect: () => {
            copyText(target.path);
            announceStatus(`Copied ${target.path}`);
          }
        };
      case 'download':
        return { ...baseItem, onSelect: () => { void menuCallbacks.downloadWorkspaceFile(target.path); } };
      case 'rename':
        return { ...baseItem, onSelect: () => { openRenameDialog(target.path); } };
      case 'delete':
        return { ...baseItem, onSelect: () => { openDeleteDialog(target.path, isDir); } };
      default:
        return { ...baseItem, onSelect: () => {} };
    }
  });

  openStudioContextMenu(x, y, items);
}

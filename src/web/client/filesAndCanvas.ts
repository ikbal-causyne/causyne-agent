import { dom } from './dom.js';
import {
  bindFileTreeEvents,
  configureFileTreeCallbacks,
  refreshWorkspaceFileTree
} from './fileTreePanel.js';
import {
  activateDocumentTab,
  bindDocumentPreviewEvents,
  configureDocumentPreviewCallbacks,
  disposeDocumentTabState,
  downloadWorkspaceFile,
  getActiveDocumentSnapshot,
  openDraftInDocumentTab,
  openWorkspaceDocument,
  recordDocVersion,
  refreshOpenDocumentIfMatching,
  renderActiveDocument,
  saveActiveDocument,
  setActiveDocMode,
  syncDocVersionSelect,
  toggleDocNavDrawer,
  type DocViewMode
} from './documentPreview.js';

export interface FilesAndCanvasCallbacks {
  attachWorkspaceFile(relPath: string): void;
  saveCurrentSessionWorkspace(): void;
  refreshDiffIfOpen(): void;
}

export function configureFilesAndCanvasCallbacks(cbs: FilesAndCanvasCallbacks): void {
  configureDocumentPreviewCallbacks(cbs);
  configureFileTreeCallbacks({
    openFile: (relPath, opts) => openWorkspaceDocument(relPath, opts),
    attachWorkspaceFile: cbs.attachWorkspaceFile,
    downloadWorkspaceFile
  });
}

export function syncArtifactVersionSelect(relPath: string): void {
  syncDocVersionSelect(relPath);
}

export function recordArtifactVersion(relPath: string, content: string): number {
  return recordDocVersion(relPath, content);
}

export function renderCanvasPreview(): void {
  renderActiveDocument();
}

export function setCanvasPreviewMode(previewOn: boolean): void {
  setActiveDocMode(previewOn ? 'preview' : 'edit');
}

export function openInCanvas(suggestedPath: string, content: string, preferPreview: boolean): void {
  openDraftInDocumentTab(suggestedPath, content, preferPreview);
}

export async function loadFiles(dir: string, query: string): Promise<void> {
  await refreshWorkspaceFileTree(dir, query);
}

export async function openFile(relPath: string, line?: number, mode?: DocViewMode): Promise<void> {
  await openWorkspaceDocument(relPath, {
    ...(line ? { line } : {}),
    ...(mode ? { mode } : {})
  });
}

export function getActiveOpenDocument(): ReturnType<typeof getActiveDocumentSnapshot> {
  return getActiveDocumentSnapshot();
}

export function refreshOpenDocument(relPath: string): void {
  refreshOpenDocumentIfMatching(relPath);
}

export async function saveFile(): Promise<void> {
  await saveActiveDocument();
}

export function onDocumentTabActivated(relPath: string | null): void {
  activateDocumentTab(relPath);
}

export function onDocumentTabClosed(relPath: string): void {
  disposeDocumentTabState(relPath);
}

export function togglePreviewFileNavigator(force?: boolean): void {
  toggleDocNavDrawer(force);
}

export function bindFilesAndCanvasEvents(): void {
  bindFileTreeEvents();
  bindDocumentPreviewEvents();
  // Legacy parent-dir button stays wired cleanly in case anything triggers it
  dom.fileUpBtn?.addEventListener('click', () => {
    void refreshWorkspaceFileTree('', '');
  });
}

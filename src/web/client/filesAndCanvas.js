import { dom } from './dom.js';
import { bindFileTreeEvents, configureFileTreeCallbacks, refreshWorkspaceFileTree } from './fileTreePanel.js';
import { activateDocumentTab, bindDocumentPreviewEvents, configureDocumentPreviewCallbacks, disposeDocumentTabState, downloadWorkspaceFile, getActiveDocumentSnapshot, openDraftInDocumentTab, openWorkspaceDocument, recordDocVersion, refreshOpenDocumentIfMatching, renderActiveDocument, saveActiveDocument, setActiveDocMode, syncDocVersionSelect, toggleDocNavDrawer } from './documentPreview.js';
export function configureFilesAndCanvasCallbacks(cbs) {
    configureDocumentPreviewCallbacks(cbs);
    configureFileTreeCallbacks({
        openFile: (relPath, opts) => openWorkspaceDocument(relPath, opts),
        attachWorkspaceFile: cbs.attachWorkspaceFile,
        downloadWorkspaceFile
    });
}
export function syncArtifactVersionSelect(relPath) {
    syncDocVersionSelect(relPath);
}
export function recordArtifactVersion(relPath, content) {
    return recordDocVersion(relPath, content);
}
export function renderCanvasPreview() {
    renderActiveDocument();
}
export function setCanvasPreviewMode(previewOn) {
    setActiveDocMode(previewOn ? 'preview' : 'edit');
}
export function openInCanvas(suggestedPath, content, preferPreview) {
    openDraftInDocumentTab(suggestedPath, content, preferPreview);
}
export async function loadFiles(dir, query) {
    await refreshWorkspaceFileTree(dir, query);
}
export async function openFile(relPath, line, mode) {
    await openWorkspaceDocument(relPath, {
        ...(line ? { line } : {}),
        ...(mode ? { mode } : {})
    });
}
export function getActiveOpenDocument() {
    return getActiveDocumentSnapshot();
}
export function refreshOpenDocument(relPath) {
    refreshOpenDocumentIfMatching(relPath);
}
export async function saveFile() {
    await saveActiveDocument();
}
export function onDocumentTabActivated(relPath) {
    activateDocumentTab(relPath);
}
export function onDocumentTabClosed(relPath) {
    disposeDocumentTabState(relPath);
}
export function togglePreviewFileNavigator(force) {
    toggleDocNavDrawer(force);
}
export function bindFilesAndCanvasEvents() {
    bindFileTreeEvents();
    bindDocumentPreviewEvents();
    // Legacy parent-dir button stays wired cleanly in case anything triggers it
    dom.fileUpBtn?.addEventListener('click', () => {
        void refreshWorkspaceFileTree('', '');
    });
}

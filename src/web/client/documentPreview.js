import { announceStatus, copyText, dom } from './dom.js';
import { apiUrl, authHeaders, buildWorkspacePreviewUrl, state, toClientWorkspaceRelativePath, updateComposerMetrics } from './state.js';
import { isHtmlOrSvgPath, startsWithSvgDocument } from './validators.js';
import { openPreviewElementComment } from './inlineComments.js';
import { renderMarkdownInto } from './markdown.js';
import { createFileIconSvg, fileExtensionOf, isAudioPreviewPath, isImagePreviewPath, isKnownUnpreviewableBinary, isMarkdownPreviewPath, isPdfPreviewPath, isTablePreviewPath, isVideoPreviewPath, languageLabelForPath } from './fileIcons.js';
import { mountMediaPlayer, teardownMediaPlayer } from './mediaPlayer.js';
import { revealActionLabel } from './osShortcuts.js';
import { openAdaptiveFileContextMenu, triggerOpenWorkspaceTargetDefault, triggerRevealWorkspaceTarget } from './fileContextMenu.js';
import { jumpAndHighlightCodeLine, renderHighlightedCodeInto } from './codeHighlight.js';
import { formatShortSize, refreshWorkspaceFileTree, renderAllTrees, revealActiveFileInTree } from './fileTreePanel.js';
import { openFileTab, openStudio, setStudioTabDynamicTitle } from './studioShell.js';
import { makeFileTabId } from './studioLayout.js';
let docCallbacks = {
    attachWorkspaceFile: () => { },
    saveCurrentSessionWorkspace: () => { },
    refreshDiffIfOpen: () => { }
};
export function configureDocumentPreviewCallbacks(cbs) {
    docCallbacks = cbs;
}
const openDocs = new Map();
let currentDocPath = null;
let navDrawerOpen = false;
let navDrawerWidth = 248;
let loadSeq = 0;
let htmlPreviewSeq = 0;
let suppressNextActivateLoad = null;
function saveShortcutLabel() {
    const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || '');
    return isMac ? '⌘S' : 'Ctrl+S';
}
function fileBasename(rawPath) {
    return rawPath.split(/[\\/]/).pop() || rawPath;
}
function teardownCanvasHtmlFrame() {
    dom.canvasHtmlFrame.style.display = 'none';
    if (dom.canvasHtmlFrame.hasAttribute('srcdoc')) {
        dom.canvasHtmlFrame.removeAttribute('srcdoc');
    }
    if (dom.canvasHtmlFrame.getAttribute('src') && dom.canvasHtmlFrame.getAttribute('src') !== 'about:blank') {
        dom.canvasHtmlFrame.src = 'about:blank';
    }
}
function detectDocKind(relPath) {
    if (isPdfPreviewPath(relPath))
        return 'pdf';
    if (fileExtensionOf(relPath) === 'svg')
        return 'svg';
    if (isImagePreviewPath(relPath))
        return 'image';
    if (isAudioPreviewPath(relPath))
        return 'audio';
    if (isVideoPreviewPath(relPath))
        return 'video';
    if (isTablePreviewPath(relPath))
        return 'table';
    if (isMarkdownPreviewPath(relPath))
        return 'markdown';
    if (isHtmlOrSvgPath(relPath))
        return 'html';
    if (isKnownUnpreviewableBinary(relPath))
        return 'binary';
    return 'text';
}
function defaultModeForKind(kind) {
    if (kind === 'markdown' || kind === 'html' || kind === 'image' || kind === 'svg' || kind === 'audio' || kind === 'video' || kind === 'pdf' || kind === 'table' || kind === 'binary') {
        return 'preview';
    }
    return 'code';
}
function supportsPreviewMode(kind) {
    return kind !== 'text';
}
function supportsCodeAndEdit(kind) {
    return kind !== 'image' && kind !== 'audio' && kind !== 'video' && kind !== 'pdf' && kind !== 'binary';
}
function revokeDocBlob(rec) {
    if (rec.blobUrl) {
        try {
            URL.revokeObjectURL(rec.blobUrl);
        }
        catch { /* ignore */ }
        rec.blobUrl = null;
    }
}
export function disposeDocumentTabState(relPath) {
    const key = toClientWorkspaceRelativePath(relPath) || relPath;
    const rec = openDocs.get(key) ?? openDocs.get(relPath);
    if (!rec)
        return;
    revokeDocBlob(rec);
    openDocs.delete(rec.path);
    if (currentDocPath === rec.path) {
        currentDocPath = null;
        teardownCanvasHtmlFrame();
        teardownMediaPlayer();
    }
}
export function getActiveDocumentPath() {
    return currentDocPath;
}
export function getActiveDocumentSnapshot() {
    const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
    if (!rec)
        return null;
    return {
        path: rec.path,
        content: rec.mode === 'edit' ? (dom.fileContentInput.value || rec.content) : rec.content,
        kind: rec.kind,
        isDraftOnly: rec.isDraftOnly
    };
}
export function refreshOpenDocumentIfMatching(rawRelPath) {
    const cleaned = toClientWorkspaceRelativePath(rawRelPath);
    if (!cleaned)
        return;
    const rec = openDocs.get(cleaned);
    if (!rec || rec.isDraftOnly || rec.dirty)
        return;
    void loadDocumentFromDisk(cleaned, { forceReload: true });
}
// RFC-4180 quote-safe delimited parser (CSV / TSV)
function parseDelimitedGrid(text, delimiter, maxRows = 1000) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    let truncated = false;
    const n = text.length;
    for (let i = 0; i < n; i += 1) {
        const ch = text[i];
        if (inQuotes) {
            if (ch === '"') {
                if (i + 1 < n && text[i + 1] === '"') {
                    field += '"';
                    i += 1;
                }
                else {
                    inQuotes = false;
                }
            }
            else {
                field += ch;
            }
            continue;
        }
        if (ch === '"' && field.length === 0) {
            inQuotes = true;
        }
        else if (ch === delimiter) {
            row.push(field);
            field = '';
        }
        else if (ch === '\r' || ch === '\n') {
            if (ch === '\r' && i + 1 < n && text[i + 1] === '\n')
                i += 1;
            row.push(field);
            field = '';
            if (row.length > 1 || row[0] !== '')
                rows.push(row);
            row = [];
            if (rows.length >= maxRows) {
                truncated = i + 1 < n;
                break;
            }
        }
        else {
            field += ch;
        }
    }
    if (!truncated && (field.length > 0 || row.length > 0)) {
        row.push(field);
        rows.push(row);
    }
    return { rows, truncated };
}
function splitMarkdownFrontmatter(raw) {
    const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
    if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) {
        return { frontmatter: [], body: raw };
    }
    const lines = text.split(/\r?\n/);
    let endIdx = -1;
    for (let i = 1; i < Math.min(lines.length, 80); i += 1) {
        const trimmed = (lines[i] || '').trim();
        if (trimmed === '---' || trimmed === '...') {
            endIdx = i;
            break;
        }
    }
    if (endIdx === -1)
        return { frontmatter: [], body: raw };
    const pairs = [];
    for (let i = 1; i < endIdx; i += 1) {
        const line = lines[i] || '';
        const colon = line.indexOf(':');
        if (colon <= 0)
            continue;
        const key = line.slice(0, colon).trim();
        const val = line.slice(colon + 1).trim().replace(/^['"]|['"]$/g, '');
        if (key)
            pairs.push([key, val]);
    }
    return { frontmatter: pairs, body: lines.slice(endIdx + 1).join('\n') };
}
function renderDelimitedTable(rec, filterQuery) {
    const scroll = dom.docTableScroll;
    const meta = dom.docTableMeta;
    if (!scroll)
        return;
    scroll.textContent = '';
    const delim = fileExtensionOf(rec.path) === 'tsv' ? '\t' : ',';
    const { rows, truncated } = parseDelimitedGrid(rec.content, delim);
    if (rows.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'ft-empty';
        empty.textContent = 'Empty table file.';
        scroll.appendChild(empty);
        if (meta)
            meta.textContent = '0 rows';
        return;
    }
    const header = rows[0] || [];
    const dataRows = rows.slice(1);
    const needle = filterQuery.trim().toLowerCase();
    const visibleRows = needle
        ? dataRows.filter((r) => r.some((cell) => cell.toLowerCase().includes(needle)))
        : dataRows;
    const colCount = Math.max(header.length, ...visibleRows.slice(0, 60).map((r) => r.length));
    const table = document.createElement('table');
    table.className = 'doc-data-table';
    const thead = document.createElement('thead');
    const headTr = document.createElement('tr');
    const idxTh = document.createElement('th');
    idxTh.className = 'doc-table-idx';
    idxTh.textContent = '#';
    headTr.appendChild(idxTh);
    for (let c = 0; c < colCount; c += 1) {
        const th = document.createElement('th');
        th.textContent = header[c] || `Col ${c + 1}`;
        headTr.appendChild(th);
    }
    thead.appendChild(headTr);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (let r = 0; r < visibleRows.length; r += 1) {
        const tr = document.createElement('tr');
        const rowIdx = document.createElement('td');
        rowIdx.className = 'doc-table-idx';
        rowIdx.textContent = String(r + 1);
        tr.appendChild(rowIdx);
        const cells = visibleRows[r];
        for (let c = 0; c < colCount; c += 1) {
            const td = document.createElement('td');
            td.textContent = cells[c] ?? '';
            tr.appendChild(td);
        }
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    scroll.appendChild(table);
    if (meta) {
        const filtNote = needle ? `${visibleRows.length} / ${dataRows.length}` : String(dataRows.length);
        meta.textContent = `${filtNote} rows · ${colCount} cols${truncated ? ' (first 1,000)' : ''}`;
    }
}
function applyImageZoom(rec) {
    const img = dom.docImageEl;
    const scroll = dom.docImageScroll;
    const label = dom.docZoomFitBtn;
    if (!img || !scroll)
        return;
    if (rec.zoomMode === 'fit') {
        img.style.width = '';
        img.style.maxWidth = '100%';
        img.style.height = 'auto';
        if (label)
            label.textContent = 'Fit';
        scroll.classList.remove('can-pan');
    }
    else {
        const scale = Math.max(0.25, Math.min(4, rec.zoomScale));
        rec.zoomScale = scale;
        const baseW = rec.naturalWidth || 640;
        img.style.maxWidth = 'none';
        img.style.width = `${Math.round(baseW * scale)}px`;
        img.style.height = 'auto';
        if (label)
            label.textContent = `${Math.round(scale * 100)}%`;
        requestAnimationFrame(() => {
            const overflows = scroll.scrollWidth > scroll.clientWidth + 2 || scroll.scrollHeight > scroll.clientHeight + 2;
            scroll.classList.toggle('can-pan', overflows);
        });
    }
    if (dom.docImageDims) {
        dom.docImageDims.textContent = rec.naturalWidth > 0 && rec.naturalHeight > 0
            ? `${rec.naturalWidth} × ${rec.naturalHeight}`
            : '';
    }
}
function previewExpectedOrigin() {
    if (!state.previewBaseUrl)
        return null;
    try {
        return new URL(state.previewBaseUrl).origin;
    }
    catch {
        return null;
    }
}
function postInspectStateToFrame(enabled) {
    const targetOrigin = previewExpectedOrigin();
    if (!targetOrigin || !dom.canvasHtmlFrame.contentWindow)
        return;
    try {
        dom.canvasHtmlFrame.contentWindow.postMessage({ type: 'causyne:set-inspect', enabled }, targetOrigin);
    }
    catch {
        // ignore cross-origin frame timing races
    }
}
export function setDocInspectActive(enabled) {
    state.docInspectActive = Boolean(enabled);
    if (dom.docInspectBtn) {
        dom.docInspectBtn.classList.toggle('active', state.docInspectActive);
        dom.docInspectBtn.setAttribute('aria-pressed', state.docInspectActive ? 'true' : 'false');
    }
    if (dom.docHtmlStage) {
        dom.docHtmlStage.classList.toggle('is-inspecting', state.docInspectActive);
    }
    postInspectStateToFrame(state.docInspectActive);
}
export function applyDocPreviewDevice(device, rotated = state.docPreviewRotated) {
    state.docPreviewDevice = device;
    state.docPreviewRotated = device === 'desktop' ? false : rotated;
    if (dom.docHtmlStage) {
        dom.docHtmlStage.setAttribute('data-device', device);
        dom.docHtmlStage.classList.toggle('is-rotated', state.docPreviewRotated);
    }
    if (dom.docDeviceGroup) {
        dom.docDeviceGroup.querySelectorAll('[data-device]').forEach((btn) => {
            btn.classList.toggle('active', btn.getAttribute('data-device') === device);
        });
    }
    if (dom.docDeviceRotateBtn) {
        dom.docDeviceRotateBtn.hidden = device === 'desktop';
    }
    if (dom.docDeviceLabel) {
        if (device === 'mobile') {
            dom.docDeviceLabel.textContent = state.docPreviewRotated ? '844 × 390 · Mobile' : '390 × 844 · Mobile';
        }
        else if (device === 'tablet') {
            dom.docDeviceLabel.textContent = state.docPreviewRotated ? '1024 × 768 · Tablet' : '768 × 1024 · Tablet';
        }
        else {
            dom.docDeviceLabel.textContent = '';
        }
    }
}
export function getCurrentDocumentPath() {
    return currentDocPath || (dom.filePathInput.value || '').trim();
}
function hideAllDocViews(preserveHtmlFrame = false, preserveMediaStage = false) {
    if (dom.docLoadingView)
        dom.docLoadingView.hidden = true;
    if (dom.docErrorView)
        dom.docErrorView.hidden = true;
    if (dom.docCodeView)
        dom.docCodeView.hidden = true;
    dom.fileContentInput.style.display = 'none';
    dom.canvasPreviewEl.style.display = 'none';
    if (dom.docHtmlStage)
        dom.docHtmlStage.hidden = true;
    if (!preserveHtmlFrame) {
        setDocInspectActive(false);
        teardownCanvasHtmlFrame();
    }
    else {
        dom.canvasHtmlFrame.style.display = 'none';
    }
    if (dom.docImageStage)
        dom.docImageStage.hidden = true;
    if (dom.docPdfFrame)
        dom.docPdfFrame.hidden = true;
    if (dom.docMediaStage)
        dom.docMediaStage.hidden = true;
    if (!preserveMediaStage) {
        teardownMediaPlayer();
    }
    if (dom.docTableView)
        dom.docTableView.hidden = true;
    if (dom.docBinaryView)
        dom.docBinaryView.hidden = true;
}
function syncHeaderControls(rec) {
    const hasPath = Boolean(rec && rec.path);
    if (dom.docPathLabel) {
        dom.docPathLabel.hidden = !rec || rec.isDraftOnly;
        dom.docPathLabel.textContent = rec ? `${rec.path}${rec.dirty ? ' •' : ''}` : 'Untitled';
        dom.docPathLabel.title = rec ? `${rec.path} (click to copy)` : '';
    }
    dom.filePathInput.hidden = Boolean(rec && !rec.isDraftOnly);
    if (rec)
        dom.filePathInput.value = rec.path;
    const showPreviewBtn = Boolean(rec && supportsPreviewMode(rec.kind));
    const showCodeEdit = Boolean(!rec || supportsCodeAndEdit(rec.kind));
    dom.canvasModeBtn.style.display = showPreviewBtn ? '' : 'none';
    dom.canvasCodeBtn.style.display = showCodeEdit ? '' : 'none';
    if (dom.docEditBtn)
        dom.docEditBtn.style.display = showCodeEdit ? '' : 'none';
    const mode = rec?.mode ?? 'edit';
    dom.canvasModeBtn.classList.toggle('active', mode === 'preview');
    dom.canvasCodeBtn.classList.toggle('active', mode === 'code');
    if (dom.docEditBtn)
        dom.docEditBtn.classList.toggle('active', mode === 'edit');
    if (rec?.kind === 'image' || rec?.kind === 'svg')
        dom.canvasModeBtn.textContent = 'Image';
    else if (rec?.kind === 'audio')
        dom.canvasModeBtn.textContent = 'Audio';
    else if (rec?.kind === 'video')
        dom.canvasModeBtn.textContent = 'Video';
    else if (rec?.kind === 'table')
        dom.canvasModeBtn.textContent = 'Table';
    else if (rec?.kind === 'pdf')
        dom.canvasModeBtn.textContent = 'PDF';
    else
        dom.canvasModeBtn.textContent = 'Preview';
    if (dom.docWrapBtn) {
        dom.docWrapBtn.hidden = mode !== 'code';
        dom.docWrapBtn.classList.toggle('active', Boolean(rec?.wrap ?? true));
        dom.docWrapBtn.setAttribute('aria-pressed', (rec?.wrap ?? true) ? 'true' : 'false');
    }
    if (dom.docReloadBtn)
        dom.docReloadBtn.hidden = !hasPath || Boolean(rec?.isDraftOnly);
    if (dom.docCopyBtn)
        dom.docCopyBtn.hidden = !showCodeEdit;
    if (dom.docAttachBtn)
        dom.docAttachBtn.hidden = !hasPath || Boolean(rec?.isDraftOnly);
    if (dom.docRevealBtn) {
        const canReveal = hasPath && !rec?.isDraftOnly && (state.desktopCapabilities ? state.desktopCapabilities.canOpenNative : true);
        dom.docRevealBtn.hidden = !canReveal;
        const revLabel = revealActionLabel(state.desktopCapabilities, state.hostPlatform);
        dom.docRevealBtn.title = revLabel;
        dom.docRevealBtn.setAttribute('aria-label', revLabel);
    }
    if (dom.docMoreBtn) {
        dom.docMoreBtn.hidden = !hasPath || Boolean(rec?.isDraftOnly);
    }
    dom.saveFileBtn.hidden = !(mode === 'edit' || rec?.dirty || rec?.isDraftOnly);
    const isHtmlPreview = Boolean(rec?.kind === 'html' && mode === 'preview');
    if (dom.docPreviewBar) {
        dom.docPreviewBar.hidden = !isHtmlPreview;
    }
    if (dom.docPreviewTools) {
        dom.docPreviewTools.hidden = !isHtmlPreview;
    }
    if (!isHtmlPreview && state.docInspectActive) {
        setDocInspectActive(false);
    }
    if (dom.docHtmlInteractiveWrap) {
        dom.docHtmlInteractiveWrap.hidden = !isHtmlPreview;
        if (dom.docHtmlInteractiveCheck && rec) {
            dom.docHtmlInteractiveCheck.checked = rec.htmlInteractive;
        }
    }
    if (dom.docChangeBanner) {
        dom.docChangeBanner.hidden = !Boolean(rec?.externalChanged);
    }
    state.canvasPreviewMode = mode === 'preview';
    state.canvasDirty = Boolean(rec?.dirty);
}
const HTML_PREVIEW_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-pointer-lock allow-modals allow-downloads';
const HTML_PREVIEW_ALLOW = 'autoplay; fullscreen; gamepad; clipboard-read; clipboard-write';
function renderHtmlPreviewIntoFrame(rec) {
    const seq = ++htmlPreviewSeq;
    if (dom.docHtmlStage)
        dom.docHtmlStage.hidden = false;
    applyDocPreviewDevice(state.docPreviewDevice, state.docPreviewRotated);
    dom.canvasHtmlFrame.style.display = 'block';
    const trimmed = rec.content.trim();
    if (startsWithSvgDocument(trimmed)) {
        const isLight = document.documentElement.getAttribute('data-theme') === 'light';
        const bg = isLight ? '#f4f6f2' : '#141714';
        dom.canvasHtmlFrame.removeAttribute('src');
        dom.canvasHtmlFrame.setAttribute('sandbox', '');
        dom.canvasHtmlFrame.srcdoc = `<!DOCTYPE html><html><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:${bg}">${rec.content}</body></html>`;
        return;
    }
    if (!rec.htmlInteractive) {
        dom.canvasHtmlFrame.removeAttribute('src');
        dom.canvasHtmlFrame.setAttribute('sandbox', '');
        dom.canvasHtmlFrame.srcdoc = rec.content;
        return;
    }
    // Prefer the origin-isolated loopback HTTP workspace preview server for saved workspace HTML files.
    // That avoids parent nonce CSP blocking inline scripts, allows localStorage + relative JS/CSS/assets,
    // and keeps Studio's origin, DOM, and Bearer token completely unreachable.
    if (!rec.dirty && !rec.isDraftOnly && rec.path && /\.html?$/i.test(rec.path)) {
        const previewUrl = buildWorkspacePreviewUrl(rec.path, true, true);
        if (previewUrl) {
            dom.canvasHtmlFrame.removeAttribute('srcdoc');
            dom.canvasHtmlFrame.setAttribute('sandbox', HTML_PREVIEW_SANDBOX);
            dom.canvasHtmlFrame.setAttribute('allow', HTML_PREVIEW_ALLOW);
            dom.canvasHtmlFrame.onload = () => {
                if (seq !== htmlPreviewSeq)
                    return;
                if (state.docInspectActive) {
                    postInspectStateToFrame(true);
                }
                else {
                    try {
                        dom.canvasHtmlFrame.focus();
                    }
                    catch { /* ignore */ }
                }
            };
            dom.canvasHtmlFrame.src = previewUrl;
            dom.fileStatusEl.textContent = `${rec.path} · Live local preview`;
            return;
        }
        const expectedPath = rec.path;
        dom.canvasHtmlFrame.removeAttribute('src');
        dom.canvasHtmlFrame.setAttribute('sandbox', 'allow-scripts');
        void fetch(apiUrl(`/api/file/pack-html?path=${encodeURIComponent(rec.path)}`), { headers: authHeaders() })
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => {
            if (seq !== htmlPreviewSeq)
                return;
            if (data
                && typeof data.html === 'string'
                && currentDocPath === expectedPath
                && openDocs.get(expectedPath)?.mode === 'preview'
                && openDocs.get(expectedPath)?.htmlInteractive) {
                dom.canvasHtmlFrame.srcdoc = data.html;
                if (typeof data.packedAssets === 'number' && data.packedAssets > 0) {
                    dom.fileStatusEl.textContent = `${expectedPath} · ${data.packedAssets} local asset${data.packedAssets === 1 ? '' : 's'} packed`;
                }
            }
        })
            .catch(() => {
            if (seq === htmlPreviewSeq && currentDocPath === expectedPath) {
                dom.canvasHtmlFrame.srcdoc = rec.content;
            }
        });
        return;
    }
    dom.canvasHtmlFrame.removeAttribute('src');
    dom.canvasHtmlFrame.setAttribute('sandbox', 'allow-scripts');
    dom.canvasHtmlFrame.srcdoc = rec.content;
}
export function renderActiveDocument() {
    const rec = currentDocPath ? (openDocs.get(currentDocPath) ?? null) : null;
    const keepMediaStage = Boolean(rec && !rec.loading && !rec.error && (rec.kind === 'audio' || rec.kind === 'video'));
    hideAllDocViews(false, keepMediaStage);
    syncHeaderControls(rec);
    if (!rec) {
        dom.fileContentInput.style.display = 'block';
        dom.fileStatusEl.textContent = 'Ready · Select a file or start drafting';
        return;
    }
    if (rec.loading) {
        if (dom.docLoadingView)
            dom.docLoadingView.hidden = false;
        dom.fileStatusEl.textContent = `Loading ${rec.path}...`;
        return;
    }
    if (rec.error) {
        if (dom.docErrorView)
            dom.docErrorView.hidden = false;
        if (dom.docErrorTitle) {
            dom.docErrorTitle.textContent = rec.errorCode === 'too-large'
                ? 'File exceeds inline preview limit'
                : 'Could not preview file';
        }
        if (dom.docErrorDetail)
            dom.docErrorDetail.textContent = rec.error;
        if (dom.docErrorDownloadBtn)
            dom.docErrorDownloadBtn.hidden = rec.isDraftOnly;
        dom.fileStatusEl.textContent = rec.error;
        return;
    }
    if (rec.kind === 'binary') {
        if (dom.docBinaryView)
            dom.docBinaryView.hidden = false;
        if (dom.docBinaryIcon) {
            dom.docBinaryIcon.textContent = '';
            dom.docBinaryIcon.appendChild(createFileIconSvg(rec.path, false, false, 'doc-binary-svg'));
        }
        if (dom.docBinaryName)
            dom.docBinaryName.textContent = fileBasename(rec.path);
        if (dom.docBinaryMeta) {
            const sz = formatShortSize(rec.size);
            dom.docBinaryMeta.textContent = `${sz ? `${sz} · ` : ''}${rec.mimeType || 'Binary asset'} · Inline preview is not available for this format.`;
        }
        dom.fileStatusEl.textContent = `${rec.path}${rec.size ? ` · ${formatShortSize(rec.size)}` : ''}`;
        return;
    }
    if (rec.mode === 'edit') {
        dom.fileContentInput.value = rec.content;
        dom.fileContentInput.style.display = 'block';
        dom.fileStatusEl.textContent = `${rec.path}${rec.dirty ? ` · Unsaved changes (${saveShortcutLabel()})` : ` · ${formatShortSize(rec.size)}`}`;
        return;
    }
    if (rec.mode === 'code') {
        if (dom.docCodeView) {
            dom.docCodeView.hidden = false;
            renderHighlightedCodeInto(dom.docCodeView, rec.content, rec.path, { wrap: rec.wrap });
            if (rec.pendingLine) {
                const line = rec.pendingLine;
                rec.pendingLine = null;
                requestAnimationFrame(() => {
                    if (dom.docCodeView)
                        jumpAndHighlightCodeLine(dom.docCodeView, line);
                });
            }
            else if (rec.scrollTop > 0) {
                dom.docCodeView.scrollTop = rec.scrollTop;
            }
        }
        const lineCount = rec.content ? rec.content.split('\n').length : 0;
        dom.fileStatusEl.textContent = `${languageLabelForPath(rec.path)} · ${lineCount.toLocaleString()} line${lineCount === 1 ? '' : 's'} · ${formatShortSize(rec.size)}`;
        return;
    }
    // Preview mode per document kind
    if (rec.kind === 'markdown') {
        dom.canvasPreviewEl.style.display = 'block';
        dom.canvasPreviewEl.textContent = '';
        const { frontmatter, body } = splitMarkdownFrontmatter(rec.content);
        if (frontmatter.length > 0) {
            const fmCard = document.createElement('dl');
            fmCard.className = 'doc-frontmatter';
            for (const [k, v] of frontmatter) {
                const dt = document.createElement('dt');
                dt.textContent = k;
                const dd = document.createElement('dd');
                dd.textContent = v;
                fmCard.appendChild(dt);
                fmCard.appendChild(dd);
            }
            dom.canvasPreviewEl.appendChild(fmCard);
        }
        const mdWrap = document.createElement('div');
        renderMarkdownInto(mdWrap, body, false);
        dom.canvasPreviewEl.appendChild(mdWrap);
        dom.fileStatusEl.textContent = `Markdown · ${formatShortSize(rec.size)}`;
        return;
    }
    if (rec.kind === 'html') {
        renderHtmlPreviewIntoFrame(rec);
        dom.fileStatusEl.textContent = `HTML Preview · ${rec.htmlInteractive ? 'Interactive sandbox' : 'Static sandbox'}`;
        return;
    }
    if (rec.kind === 'image' || rec.kind === 'svg') {
        if (dom.docImageStage && dom.docImageEl) {
            dom.docImageStage.hidden = false;
            if (rec.blobUrl) {
                dom.docImageEl.src = rec.blobUrl;
            }
            applyImageZoom(rec);
        }
        dom.fileStatusEl.textContent = `${rec.kind.toUpperCase()} · ${formatShortSize(rec.size)}`;
        return;
    }
    if (rec.kind === 'pdf') {
        if (dom.docPdfFrame) {
            dom.docPdfFrame.hidden = false;
            if (rec.blobUrl && dom.docPdfFrame.src !== rec.blobUrl) {
                dom.docPdfFrame.src = rec.blobUrl;
            }
        }
        dom.fileStatusEl.textContent = `PDF Document · ${formatShortSize(rec.size)}`;
        return;
    }
    if (rec.kind === 'audio' || rec.kind === 'video') {
        if (dom.docMediaStage) {
            dom.docMediaStage.hidden = false;
            mountMediaPlayer({
                container: dom.docMediaStage,
                relPath: rec.path,
                kind: rec.kind,
                size: rec.size,
                version: rec.version,
                mimeType: rec.mimeType,
                onOpenDefault: (p) => { void triggerOpenWorkspaceTargetDefault(p); },
                onReveal: (p) => { void triggerRevealWorkspaceTarget(p); },
                onDownload: (p) => { void downloadWorkspaceFile(p); },
                onOpenContextMenu: (p, anchor) => {
                    const r = anchor.getBoundingClientRect();
                    openAdaptiveFileContextMenu({ path: p, source: 'media' }, r.left, r.bottom + 4);
                },
                onStatusUpdate: (txt) => {
                    if (currentDocPath === rec.path)
                        dom.fileStatusEl.textContent = txt;
                }
            });
        }
        dom.fileStatusEl.textContent = `${languageLabelForPath(rec.path)}${rec.size ? ` · ${formatShortSize(rec.size)}` : ''}`;
        return;
    }
    if (rec.kind === 'table') {
        if (dom.docTableView) {
            dom.docTableView.hidden = false;
            renderDelimitedTable(rec, dom.docTableFilter?.value || '');
        }
        dom.fileStatusEl.textContent = `${languageLabelForPath(rec.path)} · ${formatShortSize(rec.size)}`;
    }
}
export async function loadDocumentFromDisk(rawRelPath, options = {}) {
    const relPath = toClientWorkspaceRelativePath(rawRelPath) || String(rawRelPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!relPath)
        return;
    const seq = ++loadSeq;
    let rec = openDocs.get(relPath);
    const detectedKind = detectDocKind(relPath);
    const requestedMode = options.mode
        ? options.mode
        : (options.editMode ? 'edit' : (options.line ? 'code' : null));
    if (!rec) {
        const initMode = requestedMode && (requestedMode !== 'preview' || supportsPreviewMode(detectedKind)) && (requestedMode === 'preview' || supportsCodeAndEdit(detectedKind))
            ? requestedMode
            : defaultModeForKind(detectedKind);
        rec = {
            path: relPath,
            kind: detectedKind,
            mode: initMode,
            wrap: true,
            htmlInteractive: true,
            content: '',
            size: 0,
            version: '',
            mimeType: '',
            dirty: false,
            blobUrl: null,
            zoomMode: 'fit',
            zoomScale: 1,
            naturalWidth: 0,
            naturalHeight: 0,
            scrollTop: 0,
            loading: true,
            loaded: false,
            error: null,
            errorCode: null,
            pendingLine: options.line ?? null,
            externalChanged: false,
            isDraftOnly: false
        };
        openDocs.set(relPath, rec);
    }
    else {
        if (options.line) {
            rec.pendingLine = options.line;
            if (supportsCodeAndEdit(rec.kind))
                rec.mode = 'code';
        }
        if (requestedMode) {
            if (requestedMode === 'preview' && supportsPreviewMode(rec.kind))
                rec.mode = 'preview';
            else if ((requestedMode === 'code' || requestedMode === 'edit') && supportsCodeAndEdit(rec.kind))
                rec.mode = requestedMode;
        }
        if (!options.forceReload && !rec.loading && !rec.error && rec.loaded) {
            currentDocPath = relPath;
            renderActiveDocument();
            void checkDocumentExternalChange(relPath);
            return;
        }
    }
    currentDocPath = relPath;
    rec.loading = true;
    rec.error = null;
    rec.errorCode = null;
    rec.externalChanged = false;
    renderActiveDocument();
    try {
        // Known unpreviewable binary OR streaming audio/video: stat only, never buffer into UTF-8 or RAM
        if (rec.kind === 'binary' || rec.kind === 'audio' || rec.kind === 'video') {
            const statRes = await fetch(apiUrl(`/api/file/stat?path=${encodeURIComponent(relPath)}`), { headers: authHeaders() }).catch(() => null);
            if (seq !== loadSeq)
                return;
            if (statRes && statRes.ok) {
                const st = await statRes.json();
                if (st.exists === false) {
                    rec.error = 'File does not exist on disk.';
                }
                else {
                    rec.size = st.size ?? 0;
                    rec.version = st.version ?? '';
                    rec.mimeType = st.mimeType ?? 'application/octet-stream';
                    rec.loaded = true;
                }
            }
            else if (!statRes) {
                rec.error = 'Network error checking file.';
            }
            else {
                rec.error = `Could not inspect file (HTTP ${statRes.status}).`;
            }
            return;
        }
        // Raw binary preview (Image, PDF)
        if (rec.kind === 'image' || rec.kind === 'pdf') {
            const res = await fetch(apiUrl(`/api/file/raw?path=${encodeURIComponent(relPath)}&download=1`), { headers: authHeaders() }).catch(() => null);
            if (seq !== loadSeq)
                return;
            if (!res) {
                rec.error = 'Network error loading file.';
                return;
            }
            if (!res.ok) {
                const errData = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
                rec.error = errData.error || `Failed to load file (HTTP ${res.status}).`;
                rec.errorCode = res.status === 413 ? 'too-large' : null;
                return;
            }
            const blob = await res.blob();
            if (seq !== loadSeq)
                return;
            revokeDocBlob(rec);
            rec.blobUrl = URL.createObjectURL(blob);
            rec.size = Number(res.headers.get('X-File-Size') || blob.size);
            rec.version = res.headers.get('X-File-Version') || '';
            rec.mimeType = res.headers.get('Content-Type') || blob.type;
            rec.loaded = true;
            return;
        }
        // Text / Code / Markdown / HTML / SVG / CSV
        const res = await fetch(apiUrl(`/api/file?path=${encodeURIComponent(relPath)}`), { headers: authHeaders() }).catch(() => null);
        if (seq !== loadSeq)
            return;
        if (!res) {
            rec.error = 'Network error reading file.';
            return;
        }
        const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        if (seq !== loadSeq)
            return;
        if (!res.ok) {
            if (data.code === 'not-text') {
                rec.kind = 'binary';
                rec.mode = 'preview';
                rec.size = data.size ?? 0;
                rec.version = data.version ?? '';
                rec.mimeType = data.mimeType ?? 'application/octet-stream';
                rec.loaded = true;
                return;
            }
            rec.error = data.error || `Read failed (HTTP ${res.status}).`;
            rec.errorCode = data.code || (res.status === 413 ? 'too-large' : null);
            return;
        }
        rec.content = data.content ?? '';
        rec.size = data.size ?? rec.content.length;
        rec.version = data.version ?? '';
        rec.mimeType = data.mimeType ?? 'text/plain';
        rec.dirty = false;
        rec.isDraftOnly = false;
        rec.loaded = true;
        if (rec.kind === 'svg') {
            revokeDocBlob(rec);
            rec.blobUrl = URL.createObjectURL(new Blob([rec.content], { type: 'image/svg+xml' }));
        }
        recordDocVersion(rec.path, rec.content);
    }
    finally {
        // Always clear loading flag so superseded tab switches never leave a permanent infinite spinner.
        rec.loading = false;
        if (currentDocPath === relPath)
            renderActiveDocument();
    }
}
export async function checkDocumentExternalChange(relPath) {
    const rec = openDocs.get(relPath);
    if (!rec || rec.isDraftOnly || !rec.version || rec.loading)
        return;
    const res = await fetch(apiUrl(`/api/file/stat?path=${encodeURIComponent(relPath)}`), { headers: authHeaders() }).catch(() => null);
    if (!res || !res.ok)
        return;
    const st = await res.json().catch(() => null);
    if (!st || openDocs.get(relPath) !== rec || rec.loading)
        return;
    if (st.exists && st.version && st.version !== rec.version) {
        if (!rec.dirty) {
            await loadDocumentFromDisk(relPath, { forceReload: true });
        }
        else {
            rec.externalChanged = true;
            if (currentDocPath === relPath)
                syncHeaderControls(rec);
        }
    }
}
export function activateDocumentTab(rawRelPath) {
    if (!rawRelPath) {
        currentDocPath = null;
        renderActiveDocument();
        void revealActiveFileInTree(null);
        return;
    }
    const relPath = toClientWorkspaceRelativePath(rawRelPath) || rawRelPath;
    currentDocPath = relPath;
    void revealActiveFileInTree(relPath);
    if (suppressNextActivateLoad === relPath) {
        suppressNextActivateLoad = null;
        return;
    }
    const existing = openDocs.get(relPath);
    if (existing && (existing.loaded || existing.isDraftOnly)) {
        renderActiveDocument();
        void checkDocumentExternalChange(relPath);
    }
    else {
        void loadDocumentFromDisk(relPath);
    }
}
export async function openWorkspaceDocument(relPath, options = {}) {
    const cleaned = toClientWorkspaceRelativePath(relPath) || String(relPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleaned)
        return;
    suppressNextActivateLoad = cleaned;
    openFileTab(cleaned, {
        ...(options.replaceCurrent !== undefined ? { replaceCurrent: options.replaceCurrent } : {}),
        ...(options.splitRight !== undefined ? { splitRight: options.splitRight } : {})
    });
    suppressNextActivateLoad = null;
    await loadDocumentFromDisk(cleaned, {
        ...(options.line !== undefined ? { line: options.line } : {}),
        ...(options.editMode !== undefined ? { editMode: options.editMode } : {}),
        ...(options.mode !== undefined ? { mode: options.mode } : {}),
        ...(options.forceReload !== undefined ? { forceReload: options.forceReload } : {})
    });
    docCallbacks.saveCurrentSessionWorkspace();
}
export function openDraftInDocumentTab(suggestedPath, content, preferPreview) {
    const rawTarget = (suggestedPath || dom.filePathInput.value || 'draft.idoc.md').trim();
    const targetPath = toClientWorkspaceRelativePath(rawTarget) || rawTarget.replace(/\\/g, '/').replace(/^\.\//, '');
    const kind = detectDocKind(targetPath);
    const existing = openDocs.get(targetPath);
    // Protect disk-backed files from ever being overwritten by a partial snippet or draft buffer.
    if (existing && !existing.isDraftOnly) {
        const nextMode = preferPreview && supportsPreviewMode(existing.kind) ? 'preview' : 'code';
        void openWorkspaceDocument(targetPath, { mode: nextMode, forceReload: !existing.dirty });
        return;
    }
    const rec = existing ?? {
        path: targetPath,
        kind,
        mode: preferPreview && supportsPreviewMode(kind) ? 'preview' : 'code',
        wrap: true,
        htmlInteractive: true,
        content: content || '',
        size: (content || '').length,
        version: '',
        mimeType: 'text/plain',
        dirty: false,
        blobUrl: null,
        zoomMode: 'fit',
        zoomScale: 1,
        naturalWidth: 0,
        naturalHeight: 0,
        scrollTop: 0,
        loading: false,
        loaded: true,
        error: null,
        errorCode: null,
        pendingLine: null,
        externalChanged: false,
        isDraftOnly: true
    };
    rec.content = content || '';
    rec.size = rec.content.length;
    rec.kind = kind;
    rec.mode = preferPreview && supportsPreviewMode(kind) ? 'preview' : 'code';
    rec.loading = false;
    rec.loaded = true;
    rec.error = null;
    if (kind === 'svg') {
        revokeDocBlob(rec);
        rec.blobUrl = URL.createObjectURL(new Blob([rec.content], { type: 'image/svg+xml' }));
    }
    openDocs.set(targetPath, rec);
    currentDocPath = targetPath;
    suppressNextActivateLoad = targetPath;
    openStudio(makeFileTabId(targetPath));
    suppressNextActivateLoad = null;
    setStudioTabDynamicTitle(makeFileTabId(targetPath), fileBasename(targetPath));
    recordDocVersion(targetPath, rec.content);
    renderActiveDocument();
}
export function syncDocVersionSelect(relPath) {
    const list = state.artifactVersions.get(relPath || '') || [];
    dom.artifactVersionSelect.textContent = '';
    if (list.length <= 1) {
        dom.artifactVersionSelect.style.display = 'none';
        return;
    }
    dom.artifactVersionSelect.style.display = 'inline-block';
    for (const item of list) {
        const opt = document.createElement('option');
        opt.value = String(item.version);
        opt.textContent = `v${item.version}`;
        dom.artifactVersionSelect.appendChild(opt);
    }
    const latest = list[list.length - 1];
    if (latest)
        dom.artifactVersionSelect.value = String(latest.version);
}
export function recordDocVersion(relPath, content) {
    const key = relPath || 'draft.idoc.md';
    const list = state.artifactVersions.get(key) || [];
    const last = list[list.length - 1];
    if (!last || last.content !== content) {
        list.push({ version: list.length + 1, content, at: Date.now() });
        state.artifactVersions.set(key, list);
    }
    syncDocVersionSelect(key);
    return list.length;
}
export function setActiveDocMode(mode) {
    const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
    if (!rec) {
        state.canvasPreviewMode = mode === 'preview';
        dom.fileContentInput.style.display = mode === 'preview' ? 'none' : 'block';
        return;
    }
    if (mode === 'preview' && !supportsPreviewMode(rec.kind))
        return;
    if ((mode === 'code' || mode === 'edit') && !supportsCodeAndEdit(rec.kind))
        return;
    if (rec.mode === 'code' && dom.docCodeView) {
        rec.scrollTop = dom.docCodeView.scrollTop;
    }
    rec.mode = mode;
    renderActiveDocument();
}
export async function saveActiveDocument() {
    if (dom.saveFileBtn?.disabled)
        return;
    const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
    const typedPath = (dom.filePathInput.value || '').trim();
    const rawRelPath = rec && !rec.isDraftOnly ? rec.path : (typedPath || rec?.path || '');
    const relPath = toClientWorkspaceRelativePath(rawRelPath) || rawRelPath;
    if (!relPath) {
        dom.fileStatusEl.textContent = 'Enter a workspace relative path first.';
        return;
    }
    const content = rec && rec.mode !== 'edit' ? rec.content : (dom.fileContentInput.value || '');
    if (dom.saveFileBtn)
        dom.saveFileBtn.disabled = true;
    try {
        const res = await fetch(apiUrl('/api/file'), {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ path: relPath, content, sessionId: state.sessionId || undefined })
        }).catch(() => null);
        if (!res) {
            dom.fileStatusEl.textContent = 'Write failed: local server unreachable.';
            return;
        }
        const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        if (!res.ok) {
            dom.fileStatusEl.textContent = data.error || 'Write failed';
            return;
        }
        const savedPath = data.path || relPath;
        if (rec) {
            if (savedPath !== rec.path) {
                openDocs.delete(rec.path);
                rec.path = savedPath;
                openDocs.set(savedPath, rec);
                currentDocPath = savedPath;
            }
            rec.content = content;
            rec.size = data.bytes ?? content.length;
            rec.dirty = false;
            rec.isDraftOnly = false;
            rec.loaded = true;
            rec.externalChanged = false;
            if (data.version) {
                rec.version = data.version;
            }
            else {
                const statRes = await fetch(apiUrl(`/api/file/stat?path=${encodeURIComponent(savedPath)}`), { headers: authHeaders() }).catch(() => null);
                if (statRes && statRes.ok) {
                    const st = await statRes.json().catch(() => null);
                    if (st?.version)
                        rec.version = st.version;
                }
            }
            if (rec.kind === 'svg') {
                revokeDocBlob(rec);
                rec.blobUrl = URL.createObjectURL(new Blob([content], { type: 'image/svg+xml' }));
            }
            syncHeaderControls(rec);
        }
        state.canvasDirty = false;
        const ver = recordDocVersion(savedPath, content);
        dom.fileStatusEl.textContent = `Saved ${savedPath} v${ver} (${formatShortSize(data.bytes ?? content.length)})`;
        docCallbacks.saveCurrentSessionWorkspace();
        void refreshWorkspaceFileTree();
        docCallbacks.refreshDiffIfOpen();
    }
    finally {
        if (dom.saveFileBtn)
            dom.saveFileBtn.disabled = false;
    }
}
export async function downloadWorkspaceFile(relPath) {
    const clean = toClientWorkspaceRelativePath(relPath) || relPath.replace(/\\/g, '/');
    const name = (clean.split('/').pop()) || 'download';
    const rec = openDocs.get(clean);
    if (rec && rec.isDraftOnly) {
        const blob = new Blob([rec.content], { type: 'text/plain;charset=utf-8' });
        triggerBlobDownload(blob, name);
        return;
    }
    const res = await fetch(apiUrl(`/api/file/raw?path=${encodeURIComponent(relPath)}&download=1`), { headers: authHeaders() }).catch(() => null);
    if (!res || !res.ok) {
        announceStatus('Download failed.');
        return;
    }
    const blob = await res.blob();
    triggerBlobDownload(blob, name);
}
function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
}
export function toggleDocNavDrawer(force) {
    navDrawerOpen = typeof force === 'boolean' ? force : !navDrawerOpen;
    if (dom.docNavDrawer) {
        dom.docNavDrawer.hidden = !navDrawerOpen;
        dom.docNavDrawer.style.width = `${navDrawerWidth}px`;
    }
    if (dom.docNavResizer)
        dom.docNavResizer.hidden = !navDrawerOpen;
    if (dom.docNavToggleBtn) {
        dom.docNavToggleBtn.classList.toggle('active', navDrawerOpen);
        dom.docNavToggleBtn.setAttribute('aria-pressed', navDrawerOpen ? 'true' : 'false');
    }
    if (navDrawerOpen) {
        renderAllTrees();
        dom.docNavSearch?.focus();
    }
}
export function bindDocumentPreviewEvents() {
    dom.canvasModeBtn.addEventListener('click', () => setActiveDocMode('preview'));
    dom.canvasCodeBtn.addEventListener('click', () => setActiveDocMode('code'));
    dom.docEditBtn?.addEventListener('click', () => setActiveDocMode('edit'));
    dom.docPathLabel?.addEventListener('click', () => {
        if (!currentDocPath)
            return;
        copyText(currentDocPath);
        announceStatus(`Copied ${currentDocPath}`);
    });
    dom.docPathLabel?.addEventListener('contextmenu', (e) => {
        if (!currentDocPath)
            return;
        const rec = openDocs.get(currentDocPath);
        if (!rec || rec.isDraftOnly)
            return;
        e.preventDefault();
        e.stopPropagation();
        openAdaptiveFileContextMenu({ path: currentDocPath, source: 'header' }, e.clientX, e.clientY);
    });
    dom.docRevealBtn?.addEventListener('click', () => {
        if (currentDocPath)
            void triggerRevealWorkspaceTarget(currentDocPath);
    });
    dom.docMoreBtn?.addEventListener('click', (e) => {
        if (!currentDocPath || !dom.docMoreBtn)
            return;
        e.stopPropagation();
        const r = dom.docMoreBtn.getBoundingClientRect();
        openAdaptiveFileContextMenu({ path: currentDocPath, source: 'header' }, r.left, r.bottom + 4);
    });
    dom.docWrapBtn?.addEventListener('click', () => {
        const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
        if (!rec)
            return;
        rec.wrap = !rec.wrap;
        renderActiveDocument();
    });
    dom.docReloadBtn?.addEventListener('click', () => {
        if (currentDocPath)
            void loadDocumentFromDisk(currentDocPath, { forceReload: true });
    });
    dom.docChangeReloadBtn?.addEventListener('click', () => {
        if (currentDocPath)
            void loadDocumentFromDisk(currentDocPath, { forceReload: true });
    });
    dom.docChangeDismissBtn?.addEventListener('click', () => {
        const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
        if (rec) {
            rec.externalChanged = false;
            syncHeaderControls(rec);
        }
    });
    dom.docCopyBtn?.addEventListener('click', () => {
        const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
        const text = rec ? rec.content : (dom.fileContentInput.value || '');
        copyText(text, dom.docCopyBtn);
    });
    dom.docAttachBtn?.addEventListener('click', () => {
        if (currentDocPath)
            docCallbacks.attachWorkspaceFile(currentDocPath);
    });
    dom.saveFileBtn.addEventListener('click', () => { void saveActiveDocument(); });
    dom.fileContentInput.addEventListener('input', () => {
        const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
        if (rec) {
            rec.content = dom.fileContentInput.value || '';
            rec.dirty = true;
            syncHeaderControls(rec);
            dom.fileStatusEl.textContent = `${rec.path} · Unsaved changes (${saveShortcutLabel()})`;
        }
        else {
            state.canvasDirty = true;
            const p = (dom.filePathInput.value || '').trim();
            dom.fileStatusEl.textContent = `${p ? `${p} · ` : ''}Unsaved`;
        }
    });
    dom.artifactVersionSelect.addEventListener('change', () => {
        const p = currentDocPath || (dom.filePathInput.value || '').trim();
        const list = state.artifactVersions.get(p) || [];
        const chosen = list.find((item) => String(item.version) === dom.artifactVersionSelect.value);
        if (!chosen)
            return;
        const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
        if (rec) {
            if (rec.content !== chosen.content) {
                rec.content = chosen.content;
                rec.dirty = true;
                state.canvasDirty = true;
            }
            renderActiveDocument();
        }
        else {
            dom.fileContentInput.value = chosen.content;
            state.canvasDirty = true;
        }
    });
    dom.docHtmlInteractiveCheck?.addEventListener('change', () => {
        const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
        if (!rec || rec.kind !== 'html')
            return;
        rec.htmlInteractive = Boolean(dom.docHtmlInteractiveCheck?.checked);
        renderActiveDocument();
    });
    // Image ZoomViewport controls + Ctrl/Pinch wheel + drag-to-pan
    dom.docImageEl?.addEventListener('load', () => {
        const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
        if (!rec || !dom.docImageEl)
            return;
        rec.naturalWidth = dom.docImageEl.naturalWidth || 0;
        rec.naturalHeight = dom.docImageEl.naturalHeight || 0;
        applyImageZoom(rec);
    });
    const stepZoom = (delta) => {
        const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
        if (!rec)
            return;
        const cur = rec.zoomMode === 'fit' ? 1 : rec.zoomScale;
        rec.zoomMode = 'manual';
        rec.zoomScale = Math.max(0.25, Math.min(4, Math.round((cur + delta) * 4) / 4));
        applyImageZoom(rec);
    };
    dom.docZoomInBtn?.addEventListener('click', () => stepZoom(0.25));
    dom.docZoomOutBtn?.addEventListener('click', () => stepZoom(-0.25));
    dom.docZoomFitBtn?.addEventListener('click', () => {
        const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
        if (!rec)
            return;
        rec.zoomMode = 'fit';
        applyImageZoom(rec);
    });
    dom.docZoom100Btn?.addEventListener('click', () => {
        const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
        if (!rec)
            return;
        rec.zoomMode = 'manual';
        rec.zoomScale = 1;
        applyImageZoom(rec);
    });
    dom.docImageScroll?.addEventListener('wheel', (e) => {
        if (!e.ctrlKey && !e.metaKey)
            return;
        const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
        if (!rec)
            return;
        e.preventDefault();
        const clamped = Math.max(-40, Math.min(40, e.deltaY));
        const base = rec.zoomMode === 'fit' ? 1 : rec.zoomScale;
        rec.zoomMode = 'manual';
        rec.zoomScale = Math.max(0.25, Math.min(4, base * Math.exp(-clamped * 0.01)));
        applyImageZoom(rec);
    }, { passive: false });
    // Drag-to-pan when image overflows viewport
    if (dom.docImageScroll) {
        const sc = dom.docImageScroll;
        let panning = false;
        let panStartX = 0;
        let panStartY = 0;
        let panScrollL = 0;
        let panScrollT = 0;
        sc.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || !sc.classList.contains('can-pan'))
                return;
            e.preventDefault();
            panning = true;
            panStartX = e.clientX;
            panStartY = e.clientY;
            panScrollL = sc.scrollLeft;
            panScrollT = sc.scrollTop;
            sc.classList.add('panning');
            try {
                sc.setPointerCapture(e.pointerId);
            }
            catch { /* ignore */ }
        });
        sc.addEventListener('pointermove', (e) => {
            if (!panning)
                return;
            sc.scrollLeft = panScrollL - (e.clientX - panStartX);
            sc.scrollTop = panScrollT - (e.clientY - panStartY);
        });
        const endPan = () => {
            if (!panning)
                return;
            panning = false;
            sc.classList.remove('panning');
        };
        sc.addEventListener('pointerup', endPan);
        sc.addEventListener('pointercancel', endPan);
    }
    dom.docTableFilter?.addEventListener('input', () => {
        const rec = currentDocPath ? openDocs.get(currentDocPath) : null;
        if (rec && rec.kind === 'table' && rec.mode === 'preview') {
            renderDelimitedTable(rec, dom.docTableFilter?.value || '');
        }
    });
    dom.docErrorRetryBtn?.addEventListener('click', () => {
        if (currentDocPath)
            void loadDocumentFromDisk(currentDocPath, { forceReload: true });
    });
    dom.docErrorDownloadBtn?.addEventListener('click', () => {
        if (currentDocPath)
            void downloadWorkspaceFile(currentDocPath);
    });
    dom.docBinaryDownloadBtn?.addEventListener('click', () => {
        if (currentDocPath)
            void downloadWorkspaceFile(currentDocPath);
    });
    dom.docBinaryCopyPathBtn?.addEventListener('click', () => {
        if (currentDocPath) {
            copyText(currentDocPath);
            announceStatus(`Copied ${currentDocPath}`);
        }
    });
    dom.canvasDownloadBtn.addEventListener('click', () => {
        if (currentDocPath) {
            void downloadWorkspaceFile(currentDocPath);
            return;
        }
        const name = fileBasename(dom.filePathInput.value || 'causyne-artifact.md') || 'artifact.md';
        triggerBlobDownload(new Blob([dom.fileContentInput.value || ''], { type: 'text/plain;charset=utf-8' }), name);
    });
    dom.canvasRefineBtn.addEventListener('click', () => {
        const p = currentDocPath || (dom.filePathInput.value || '').trim();
        if (p)
            docCallbacks.attachWorkspaceFile(p);
        dom.promptInput.value = p
            ? `Review and improve ${p} in this workspace.`
            : 'Improve the open Canvas draft.';
        updateComposerMetrics();
        dom.promptInput.focus();
    });
    // Embedded Preview Workspace Navigator Drawer toggle & resize
    dom.docNavToggleBtn?.addEventListener('click', () => toggleDocNavDrawer());
    dom.docNavCloseBtn?.addEventListener('click', () => toggleDocNavDrawer(false));
    if (dom.docNavResizer && dom.docNavDrawer) {
        const resizer = dom.docNavResizer;
        const drawer = dom.docNavDrawer;
        let dragging = false;
        let startX = 0;
        let startW = navDrawerWidth;
        resizer.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || drawer.hidden)
                return;
            e.preventDefault();
            dragging = true;
            startX = e.clientX;
            startW = drawer.getBoundingClientRect().width || navDrawerWidth;
            resizer.classList.add('dragging');
            try {
                resizer.setPointerCapture(e.pointerId);
            }
            catch { /* ignore */ }
        });
        resizer.addEventListener('pointermove', (e) => {
            if (!dragging)
                return;
            const rowW = dom.docWorkspaceRow?.getBoundingClientRect().width || 560;
            const maxW = Math.max(180, rowW - 220);
            navDrawerWidth = Math.max(180, Math.min(maxW, Math.round(startW - (e.clientX - startX))));
            drawer.style.width = `${navDrawerWidth}px`;
        });
        const endDrag = () => {
            if (!dragging)
                return;
            dragging = false;
            resizer.classList.remove('dragging');
        };
        resizer.addEventListener('pointerup', endDrag);
        resizer.addEventListener('pointercancel', endDrag);
    }
    dom.docInspectBtn?.addEventListener('click', () => {
        setDocInspectActive(!state.docInspectActive);
        announceStatus(state.docInspectActive ? 'Inspect active: click any element in the preview to comment.' : 'Inspect mode off.');
    });
    dom.docDeviceGroup?.addEventListener('click', (e) => {
        const btn = e.target?.closest('[data-device]');
        const dev = btn?.getAttribute('data-device');
        if (dev === 'desktop' || dev === 'tablet' || dev === 'mobile') {
            applyDocPreviewDevice(dev, false);
        }
    });
    dom.docDeviceRotateBtn?.addEventListener('click', () => {
        if (state.docPreviewDevice !== 'desktop') {
            applyDocPreviewDevice(state.docPreviewDevice, !state.docPreviewRotated);
        }
    });
    window.addEventListener('message', (ev) => {
        const expectedOrigin = previewExpectedOrigin();
        if (!expectedOrigin || ev.origin !== expectedOrigin)
            return;
        if (ev.source !== dom.canvasHtmlFrame.contentWindow)
            return;
        const data = ev.data;
        if (!data || typeof data !== 'object')
            return;
        if (data.type === 'causyne:inspect-cancelled') {
            setDocInspectActive(false);
            return;
        }
        if (data.type === 'causyne:element-picked') {
            setDocInspectActive(false);
            const frameRect = dom.canvasHtmlFrame.getBoundingClientRect();
            const rawRect = (data.rect && typeof data.rect === 'object') ? data.rect : {};
            const rx = Number(rawRect.x) || 0;
            const ry = Number(rawRect.y) || 0;
            const rw = Math.max(24, Number(rawRect.width) || 120);
            const rh = Math.max(20, Number(rawRect.height) || 32);
            const stylesObj = {};
            if (data.styles && typeof data.styles === 'object') {
                for (const [k, v] of Object.entries(data.styles)) {
                    if (typeof v === 'string' && v.trim())
                        stylesObj[k] = v.trim().slice(0, 80);
                }
            }
            openPreviewElementComment({
                path: getCurrentDocumentPath(),
                tag: typeof data.tag === 'string' ? data.tag.slice(0, 32) : 'div',
                id: typeof data.id === 'string' ? data.id.slice(0, 64) : undefined,
                classes: Array.isArray(data.classes) ? data.classes.filter((c) => typeof c === 'string').slice(0, 6) : undefined,
                selector: typeof data.selector === 'string' ? data.selector.slice(0, 160) : 'element',
                textSnippet: typeof data.textSnippet === 'string' ? data.textSnippet.slice(0, 220) : '',
                outerHtmlSnippet: typeof data.outerHtmlSnippet === 'string' ? data.outerHtmlSnippet.slice(0, 500) : '',
                styles: stylesObj
            }, {
                left: frameRect.left + rx,
                top: frameRect.top + ry,
                right: frameRect.left + rx + rw,
                bottom: frameRect.top + ry + rh,
                width: rw,
                height: rh
            });
        }
    });
    window.addEventListener('focus', () => {
        if (currentDocPath && dom.appEl.classList.contains('studio-open')) {
            void checkDocumentExternalChange(currentDocPath);
        }
    });
}

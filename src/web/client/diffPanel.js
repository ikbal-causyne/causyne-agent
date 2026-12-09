import { announceAlert, announceStatus, createActionSvg, dom } from './dom.js';
import { apiUrl, authHeaders, state } from './state.js';
let callbacks = {
    openFile: async () => { },
    saveCurrentSessionWorkspace: () => { },
    refreshFiles: async () => { },
    refreshRestoredFiles: () => { },
    reloadActiveSession: async () => { }
};
let checkpointState = {
    canUndo: false,
    canRedo: false,
    running: false,
    undoable: [],
    redoable: []
};
let openBarMode = null;
let openRevertPath = '';
let includeTreeDrift = true;
let checkpointBusy = false;
export function configureDiffPanelCallbacks(cbs) {
    callbacks = cbs;
}
function setCheckpointButtonContent(btn, icon, label) {
    if (!btn)
        return;
    btn.textContent = '';
    btn.appendChild(createActionSvg(icon));
    const span = document.createElement('span');
    span.textContent = label;
    btn.appendChild(span);
}
function summarizePrompt(prompt) {
    const clean = String(prompt || '').replace(/\s+/g, ' ').trim();
    if (!clean)
        return 'Recent workspace edit';
    return clean.length > 64 ? `${clean.slice(0, 61)}...` : clean;
}
function applyCheckpointState(next) {
    if (!next)
        return;
    checkpointState = {
        canUndo: Boolean(next.canUndo),
        canRedo: Boolean(next.canRedo),
        running: Boolean(next.running),
        undoable: Array.isArray(next.undoable) ? next.undoable : [],
        redoable: Array.isArray(next.redoable) ? next.redoable : []
    };
    const runningNow = Boolean(checkpointState.running || state.activeController);
    if (dom.diffUndoBtn) {
        const latestUndo = checkpointState.undoable[0];
        dom.diffUndoBtn.disabled = checkpointBusy || runningNow || !checkpointState.canUndo;
        if (latestUndo) {
            const fLabel = latestUndo.fileCount > 0
                ? (latestUndo.fileCount === 1 ? '1 file' : `${latestUndo.fileCount} files`)
                : 'workspace snapshot';
            const tip = `Undo last checkpoint: "${summarizePrompt(latestUndo.prompt)}" (${fLabel})`;
            dom.diffUndoBtn.title = tip;
            dom.diffUndoBtn.setAttribute('aria-label', tip);
        }
        else {
            dom.diffUndoBtn.title = 'No undoable workspace checkpoint';
            dom.diffUndoBtn.setAttribute('aria-label', 'Undo workspace changes');
        }
    }
    if (dom.diffRedoBtn) {
        const latestRedo = checkpointState.redoable[0];
        dom.diffRedoBtn.disabled = checkpointBusy || runningNow || !checkpointState.canRedo;
        if (latestRedo) {
            const fLabel = latestRedo.fileCount > 0
                ? (latestRedo.fileCount === 1 ? '1 file' : `${latestRedo.fileCount} files`)
                : 'workspace snapshot';
            const tip = `Redo checkpoint: "${summarizePrompt(latestRedo.prompt)}" (${fLabel})`;
            dom.diffRedoBtn.title = tip;
            dom.diffRedoBtn.setAttribute('aria-label', tip);
        }
        else {
            dom.diffRedoBtn.title = 'No undone checkpoint to redo';
            dom.diffRedoBtn.setAttribute('aria-label', 'Redo workspace changes');
        }
    }
}
export function isCheckpointPreviewBarOpen() {
    return Boolean(dom.diffCheckpointBar && !dom.diffCheckpointBar.hidden);
}
export function closeCheckpointPreviewBar() {
    openBarMode = null;
    openRevertPath = '';
    if (dom.diffCheckpointBar) {
        dom.diffCheckpointBar.hidden = true;
        dom.diffCheckpointBar.textContent = '';
    }
}
export async function loadCheckpoints() {
    const res = await fetch(apiUrl('/api/checkpoints?limit=25'), { headers: authHeaders() }).catch(() => null);
    if (!res || !res.ok)
        return;
    const data = await res.json().catch(() => null);
    if (!data)
        return;
    applyCheckpointState(data);
}
async function executeCheckpointAction(mode, scope, full) {
    if (checkpointBusy)
        return;
    checkpointBusy = true;
    applyCheckpointState(checkpointState);
    const endpoint = mode === 'undo' ? '/api/checkpoints/undo' : '/api/checkpoints/redo';
    try {
        const res = await fetch(apiUrl(endpoint), {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ dryRun: false, scope, full })
        }).catch(() => null);
        const data = res ? await res.json().catch(() => null) : null;
        if (data?.checkpoints)
            applyCheckpointState(data.checkpoints);
        if (!res || !res.ok || !data?.ok) {
            const errMsg = data?.error || (mode === 'undo' ? 'Could not undo checkpoint.' : 'Could not redo checkpoint.');
            renderCheckpointBarError(mode, errMsg);
            announceAlert(errMsg);
            return;
        }
        closeCheckpointPreviewBar();
        const results = Array.isArray(data.results) ? data.results : [];
        const restoredPaths = results.map((r) => r.path).filter(Boolean);
        const verb = mode === 'undo' ? 'Restored' : 'Reapplied';
        const fileLabel = restoredPaths.length === 1 ? '1 file' : `${restoredPaths.length} files`;
        const summaryMsg = data.historyRestored
            ? `${verb} ${fileLabel} and conversation state.`
            : `${verb} ${fileLabel}.`;
        announceStatus(summaryMsg);
        if (restoredPaths.length > 0)
            callbacks.refreshRestoredFiles(restoredPaths);
        await Promise.all([
            loadDiff(),
            callbacks.refreshFiles(),
            data.historyRestored ? callbacks.reloadActiveSession() : Promise.resolve()
        ]);
    }
    finally {
        checkpointBusy = false;
        applyCheckpointState(checkpointState);
    }
}
async function executeSingleFileRevert(relPath) {
    if (checkpointBusy)
        return;
    checkpointBusy = true;
    applyCheckpointState(checkpointState);
    try {
        const res = await fetch(apiUrl('/api/diff/revert'), {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ path: relPath, dryRun: false })
        }).catch(() => null);
        const data = res ? await res.json().catch(() => null) : null;
        if (data?.checkpoints)
            applyCheckpointState(data.checkpoints);
        if (!res || !res.ok || !data?.ok) {
            const errMsg = data?.error || `Could not revert ${relPath}.`;
            renderCheckpointBarError('revert', errMsg);
            announceAlert(errMsg);
            return;
        }
        closeCheckpointPreviewBar();
        announceStatus(data.action === 'removed' ? `Removed ${relPath}.` : `Reverted ${relPath}.`);
        callbacks.refreshRestoredFiles([relPath]);
        await Promise.all([
            loadDiff(),
            callbacks.refreshFiles()
        ]);
    }
    finally {
        checkpointBusy = false;
        applyCheckpointState(checkpointState);
    }
}
function renderCheckpointBarError(mode, message) {
    const bar = dom.diffCheckpointBar;
    if (!bar)
        return;
    openBarMode = mode;
    bar.hidden = false;
    bar.textContent = '';
    const head = document.createElement('div');
    head.className = 'diff-cp-head';
    const title = document.createElement('span');
    title.className = 'diff-cp-title';
    title.textContent = mode === 'undo'
        ? 'Undo unavailable'
        : (mode === 'redo' ? 'Redo unavailable' : 'Revert unavailable');
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'diff-cp-close';
    closeBtn.textContent = 'Close';
    closeBtn.addEventListener('click', closeCheckpointPreviewBar);
    head.appendChild(title);
    head.appendChild(closeBtn);
    bar.appendChild(head);
    const errEl = document.createElement('div');
    errEl.className = 'diff-cp-error';
    errEl.textContent = message;
    bar.appendChild(errEl);
}
async function openSingleFileRevertPreview(relPath) {
    const bar = dom.diffCheckpointBar;
    if (!bar)
        return;
    if (openBarMode === 'revert' && openRevertPath === relPath && !bar.hidden) {
        closeCheckpointPreviewBar();
        return;
    }
    openBarMode = 'revert';
    openRevertPath = relPath;
    bar.hidden = false;
    bar.textContent = '';
    const loading = document.createElement('div');
    loading.className = 'diff-cp-sub';
    loading.textContent = `Checking revert plan for ${relPath}...`;
    bar.appendChild(loading);
    const res = await fetch(apiUrl('/api/diff/revert'), {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: relPath, dryRun: true })
    }).catch(() => null);
    const data = res ? await res.json().catch(() => null) : null;
    if (openBarMode !== 'revert' || openRevertPath !== relPath)
        return;
    if (data?.checkpoints)
        applyCheckpointState(data.checkpoints);
    if (!res || !res.ok || !data?.ok) {
        renderCheckpointBarError('revert', data?.error || `Could not inspect ${relPath}.`);
        return;
    }
    bar.textContent = '';
    const isRemove = String(data.action || '').includes('remove');
    const head = document.createElement('div');
    head.className = 'diff-cp-head';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'diff-cp-title-wrap';
    const title = document.createElement('div');
    title.className = 'diff-cp-title';
    title.textContent = isRemove ? 'Remove untracked file' : 'Revert file changes';
    const sub = document.createElement('div');
    sub.className = 'diff-cp-sub';
    sub.textContent = data.source === 'git'
        ? 'Restores baseline from Git HEAD (current bytes saved to Undo).'
        : 'Restores from checkpoint snapshot (current bytes saved to Undo).';
    titleWrap.appendChild(title);
    titleWrap.appendChild(sub);
    head.appendChild(titleWrap);
    bar.appendChild(head);
    const list = document.createElement('div');
    list.className = 'diff-cp-files';
    const row = document.createElement('div');
    row.className = 'diff-cp-file-row';
    const badge = document.createElement('span');
    badge.className = `diff-cp-badge${isRemove ? ' is-remove' : ' is-restore'}`;
    badge.textContent = isRemove ? 'remove' : 'restore';
    const pathEl = document.createElement('span');
    pathEl.className = 'diff-cp-file-path';
    pathEl.textContent = data.path || relPath;
    pathEl.title = data.path || relPath;
    row.appendChild(badge);
    row.appendChild(pathEl);
    list.appendChild(row);
    bar.appendChild(list);
    const actions = document.createElement('div');
    actions.className = 'diff-cp-bar-actions';
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = isRemove ? 'btn-danger diff-cp-confirm' : 'btn-lime diff-cp-confirm';
    confirmBtn.dataset.checkpointAction = 'revert-file';
    confirmBtn.textContent = isRemove ? 'Remove file' : 'Revert file';
    confirmBtn.addEventListener('click', () => {
        void executeSingleFileRevert(relPath);
    });
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn-ghost diff-cp-cancel';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', closeCheckpointPreviewBar);
    actions.appendChild(confirmBtn);
    actions.appendChild(cancelBtn);
    bar.appendChild(actions);
    bar.scrollIntoView?.({ block: 'nearest' });
    confirmBtn.focus();
}
async function openCheckpointPreview(mode, forceRefresh = false) {
    const bar = dom.diffCheckpointBar;
    if (!bar)
        return;
    if (!forceRefresh && openBarMode === mode && !bar.hidden) {
        closeCheckpointPreviewBar();
        return;
    }
    if (!forceRefresh)
        includeTreeDrift = true;
    openBarMode = mode;
    openRevertPath = '';
    bar.hidden = false;
    bar.textContent = '';
    const loading = document.createElement('div');
    loading.className = 'diff-cp-sub';
    loading.textContent = mode === 'undo' ? 'Checking files to restore...' : 'Checking files to reapply...';
    bar.appendChild(loading);
    const endpoint = mode === 'undo' ? '/api/checkpoints/undo' : '/api/checkpoints/redo';
    const res = await fetch(apiUrl(endpoint), {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ dryRun: true, scope: 'code', full: includeTreeDrift })
    }).catch(() => null);
    const data = res ? await res.json().catch(() => null) : null;
    if (openBarMode !== mode)
        return;
    if (data?.checkpoints)
        applyCheckpointState(data.checkpoints);
    if (!res || !res.ok || !data?.ok) {
        renderCheckpointBarError(mode, data?.error || `Nothing to ${mode} in this workspace.`);
        return;
    }
    bar.textContent = '';
    const latestItem = mode === 'undo' ? checkpointState.undoable[0] : checkpointState.redoable[0];
    const driftCount = Array.isArray(data.drift)
        ? data.drift.reduce((sum, entry) => sum + (Array.isArray(entry.files) ? entry.files.length : 0), 0)
        : 0;
    const head = document.createElement('div');
    head.className = 'diff-cp-head';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'diff-cp-title-wrap';
    const title = document.createElement('div');
    title.className = 'diff-cp-title';
    title.textContent = mode === 'undo' ? 'Undo last checkpoint' : 'Redo undone checkpoint';
    const sub = document.createElement('div');
    sub.className = 'diff-cp-sub';
    sub.textContent = summarizePrompt(latestItem?.prompt);
    titleWrap.appendChild(title);
    titleWrap.appendChild(sub);
    head.appendChild(titleWrap);
    bar.appendChild(head);
    const results = Array.isArray(data.results) ? data.results : [];
    if (results.length > 0) {
        const list = document.createElement('div');
        list.className = 'diff-cp-files';
        for (const item of results.slice(0, 8)) {
            const row = document.createElement('div');
            row.className = 'diff-cp-file-row';
            const badge = document.createElement('span');
            const isRemove = item.action.includes('remove');
            badge.className = `diff-cp-badge${isRemove ? ' is-remove' : ' is-restore'}`;
            badge.textContent = isRemove ? 'remove' : 'restore';
            const pathEl = document.createElement('span');
            pathEl.className = 'diff-cp-file-path';
            pathEl.textContent = item.path;
            pathEl.title = item.path;
            row.appendChild(badge);
            row.appendChild(pathEl);
            list.appendChild(row);
        }
        if (results.length > 8) {
            const more = document.createElement('div');
            more.className = 'diff-cp-sub';
            more.textContent = `+${results.length - 8} more files`;
            list.appendChild(more);
        }
        bar.appendChild(list);
    }
    else {
        const note = document.createElement('div');
        note.className = 'diff-cp-sub';
        note.textContent = 'No changed files to restore in this checkpoint.';
        bar.appendChild(note);
    }
    if (mode === 'undo' && driftCount > 0) {
        const toggleLabel = document.createElement('label');
        toggleLabel.className = 'diff-cp-toggle';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = includeTreeDrift;
        checkbox.addEventListener('change', () => {
            includeTreeDrift = checkbox.checked;
            void openCheckpointPreview(mode, true);
        });
        const text = document.createElement('span');
        text.textContent = `Include shell & external file changes (${driftCount})`;
        toggleLabel.appendChild(checkbox);
        toggleLabel.appendChild(text);
        bar.appendChild(toggleLabel);
    }
    const actions = document.createElement('div');
    actions.className = 'diff-cp-bar-actions';
    const confirmCodeBtn = document.createElement('button');
    confirmCodeBtn.type = 'button';
    confirmCodeBtn.className = 'btn-lime diff-cp-confirm';
    confirmCodeBtn.dataset.checkpointAction = `${mode}-code`;
    confirmCodeBtn.textContent = mode === 'undo' ? 'Restore files' : 'Reapply files';
    confirmCodeBtn.addEventListener('click', () => {
        void executeCheckpointAction(mode, 'code', includeTreeDrift);
    });
    actions.appendChild(confirmCodeBtn);
    if (data.historyAvailable) {
        const confirmBothBtn = document.createElement('button');
        confirmBothBtn.type = 'button';
        confirmBothBtn.className = 'btn-ghost diff-cp-confirm';
        confirmBothBtn.dataset.checkpointAction = `${mode}-both`;
        confirmBothBtn.textContent = mode === 'undo' ? 'Files + chat' : 'Reapply + chat';
        confirmBothBtn.addEventListener('click', () => {
            void executeCheckpointAction(mode, 'both', includeTreeDrift);
        });
        actions.appendChild(confirmBothBtn);
    }
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn-ghost diff-cp-cancel';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', closeCheckpointPreviewBar);
    actions.appendChild(cancelBtn);
    bar.appendChild(actions);
}
export function syncDiffControlsUi() {
    const isSessionScope = state.diffScope === 'session' && Boolean(state.sessionId);
    if (dom.diffScopeSessionBtn) {
        dom.diffScopeSessionBtn.classList.toggle('active', isSessionScope);
        dom.diffScopeSessionBtn.disabled = !state.sessionId;
    }
    if (dom.diffScopeWorkspaceBtn) {
        dom.diffScopeWorkspaceBtn.classList.toggle('active', !isSessionScope);
    }
    if (dom.diffStagedToggle) {
        dom.diffStagedToggle.style.display = isSessionScope ? 'none' : 'inline-block';
        dom.diffStagedToggle.textContent = state.diffStaged ? 'Staged' : 'Working';
    }
    applyCheckpointState(checkpointState);
}
let diffLoadSeq = 0;
export async function loadDiff() {
    const seq = state.sessionSwitchSeq;
    const loadSeq = ++diffLoadSeq;
    const scope = state.diffScope === 'session' && state.sessionId ? 'session' : 'workspace';
    syncDiffControlsUi();
    void loadCheckpoints();
    const params = new URLSearchParams();
    params.set('scope', scope);
    if (state.sessionId)
        params.set('sessionId', state.sessionId);
    if (scope === 'workspace' && state.diffStaged)
        params.set('staged', '1');
    const res = await fetch(apiUrl(`/api/diff?${params.toString()}`), { headers: authHeaders() }).catch(() => null);
    if (!res || !res.ok || seq !== state.sessionSwitchSeq || loadSeq !== diffLoadSeq)
        return;
    const data = await res.json().catch(() => null);
    if (!data || seq !== state.sessionSwitchSeq || loadSeq !== diffLoadSeq)
        return;
    dom.diffListEl.textContent = '';
    const wsCount = Number(data.workspaceFileCount || 0);
    const sessCount = Number(data.sessionFileCount || 0);
    if (dom.diffScopeSessionBtn) {
        dom.diffScopeSessionBtn.textContent = state.sessionId ? `This chat (${sessCount})` : 'This chat';
    }
    if (dom.diffScopeWorkspaceBtn) {
        dom.diffScopeWorkspaceBtn.textContent = `Workspace (${wsCount})`;
    }
    if (!data.isGitRepo && scope === 'workspace') {
        dom.diffSummaryEl.textContent = 'Not a Git repository.';
        return;
    }
    const files = data.files || [];
    const addTot = Number(data.totalAdditions || 0);
    const delTot = Number(data.totalDeletions || 0);
    dom.diffSummaryEl.textContent = (addTot || delTot)
        ? `+${addTot} / -${delTot}`
        : (files.length > 0 ? `${files.length}${files.length === 1 ? ' file' : ' files'}` : '');
    if (files.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'diff-empty-box';
        const activeSessObj = state.sessions.find((x) => x.id === state.sessionId);
        const activeTitle = activeSessObj && activeSessObj.title
            ? `"${activeSessObj.title.slice(0, 48)}"`
            : 'this conversation';
        const msg = document.createElement('div');
        msg.textContent = scope === 'session'
            ? `No file changes in ${activeTitle}.`
            : (state.diffStaged ? 'No staged changes.' : 'Working tree clean.');
        empty.appendChild(msg);
        if (scope === 'session' && wsCount > 0) {
            const switchBtn = document.createElement('button');
            switchBtn.type = 'button';
            switchBtn.className = 'btn-ghost';
            switchBtn.textContent = `View workspace changes (${wsCount})`;
            switchBtn.addEventListener('click', () => {
                state.diffScope = 'workspace';
                callbacks.saveCurrentSessionWorkspace();
                syncDiffControlsUi();
                void loadDiff();
            });
            empty.appendChild(switchBtn);
        }
        dom.diffListEl.appendChild(empty);
        return;
    }
    for (const f of files) {
        const card = document.createElement('details');
        card.className = 'diff-file';
        card.open = files.length <= 6;
        const head = document.createElement('summary');
        head.className = 'diff-file-head';
        const p = document.createElement('span');
        p.className = 'diff-file-path';
        p.title = f.path;
        const badgeChar = f.status && f.status[0] ? f.status[0].toUpperCase() : 'M';
        p.textContent = `[${badgeChar}] ${f.path}`;
        const right = document.createElement('span');
        right.className = 'diff-file-right';
        if (f.additions || f.deletions) {
            const add = document.createElement('span');
            add.className = 'diff-add';
            add.textContent = `+${f.additions || 0}`;
            const del = document.createElement('span');
            del.className = 'diff-del';
            del.textContent = `-${f.deletions || 0}`;
            right.appendChild(add);
            right.appendChild(del);
        }
        const revertBtn = document.createElement('button');
        revertBtn.type = 'button';
        revertBtn.className = 'diff-revert-btn';
        revertBtn.dataset.diffRevertPath = f.path;
        revertBtn.textContent = 'Revert';
        revertBtn.title = `Revert changes in ${f.path}`;
        revertBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            void openSingleFileRevertPreview(f.path);
        });
        right.appendChild(revertBtn);
        if (f.existsOnDisk !== false) {
            const openBtn = document.createElement('button');
            openBtn.type = 'button';
            openBtn.className = 'diff-open-btn';
            openBtn.textContent = 'Open';
            openBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                void callbacks.openFile(f.path);
            });
            right.appendChild(openBtn);
        }
        head.appendChild(p);
        head.appendChild(right);
        card.appendChild(head);
        if (Array.isArray(f.hunks) && f.hunks.length > 0) {
            const pre = document.createElement('div');
            pre.className = 'diff-lines';
            for (const h of f.hunks) {
                const hh = document.createElement('div');
                hh.className = 'diff-line hunk';
                hh.textContent = h.header;
                pre.appendChild(hh);
                for (const ln of h.lines || []) {
                    const row = document.createElement('div');
                    row.className = `diff-line${ln.startsWith('+') ? ' plus' : ln.startsWith('-') ? ' minus' : ''}`;
                    row.textContent = ln;
                    pre.appendChild(row);
                }
            }
            card.appendChild(pre);
        }
        else if (f.note) {
            const note = document.createElement('div');
            note.className = 'diff-note';
            note.textContent = f.note;
            card.appendChild(note);
        }
        dom.diffListEl.appendChild(card);
    }
}
export function bindDiffPanelEvents() {
    setCheckpointButtonContent(dom.diffUndoBtn, 'undo', 'Undo');
    setCheckpointButtonContent(dom.diffRedoBtn, 'redo', 'Redo');
    if (dom.diffScopeSessionBtn) {
        dom.diffScopeSessionBtn.addEventListener('click', () => {
            if (!state.sessionId)
                return;
            state.diffScope = 'session';
            callbacks.saveCurrentSessionWorkspace();
            syncDiffControlsUi();
            void loadDiff();
        });
    }
    if (dom.diffScopeWorkspaceBtn) {
        dom.diffScopeWorkspaceBtn.addEventListener('click', () => {
            state.diffScope = 'workspace';
            callbacks.saveCurrentSessionWorkspace();
            syncDiffControlsUi();
            void loadDiff();
        });
    }
    dom.diffStagedToggle.addEventListener('click', () => {
        state.diffStaged = !state.diffStaged;
        callbacks.saveCurrentSessionWorkspace();
        syncDiffControlsUi();
        void loadDiff();
    });
    dom.diffUndoBtn?.addEventListener('click', () => {
        void openCheckpointPreview('undo');
    });
    dom.diffRedoBtn?.addEventListener('click', () => {
        void openCheckpointPreview('redo');
    });
    dom.refreshDiffBtn.addEventListener('click', () => {
        closeCheckpointPreviewBar();
        void loadDiff();
    });
}

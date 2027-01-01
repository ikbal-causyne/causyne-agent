import { announceAlert, announceStatus, createActionSvg, dom } from './dom.js';
import { apiUrl, authHeaders, scrollToBottom, setLiveness, setStageMode, state, syncUsagePill, updateComposerMetrics } from './state.js';
import { renderAttachmentChips } from './composer.js';
import { loadFiles, refreshOpenDocument, setCanvasPreviewMode, syncArtifactVersionSelect } from './filesAndCanvas.js';
import { closeCheckpointPreviewBar, loadCheckpoints, loadDiff, syncDiffControlsUi } from './diffPanel.js';
import { refreshLiveBrowserState, restoreSessionBrowserState, startLiveBrowserStream } from './browserPanel.js';
import { isStudioTabVisible } from './studioShell.js';
import { loadCliOverview } from './cliPanel.js';
import { appendUserTurn, closeRewindPopover, createAssistantTurn, resetThreadSpacer } from './turnView.js';
import { loadPermissionPresets, syncPermissionPresetLock } from './permissionPresetsUi.js';
let callbacks = {
    attachToActiveSessionStream: async () => { }
};
export function configureSessionsCallbacks(cbs) {
    callbacks = cbs;
}
function sessionKey(id) {
    return id || '__draft__';
}
function bucketLabel(ts) {
    const now = new Date();
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
    const weekAgo = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7).getTime();
    if (ts >= startToday)
        return 'Today';
    if (ts >= yesterday)
        return 'Yesterday';
    if (ts >= weekAgo)
        return 'Previous 7 days';
    return 'Older';
}
function updateActiveSessionRow(activeId) {
    dom.sessionListEl.querySelectorAll('.session-item').forEach((elItem) => {
        const active = Boolean(activeId && elItem.dataset.sessionId === activeId);
        elItem.classList.toggle('active', active);
        const button = elItem.querySelector('.session-title');
        if (active)
            button?.setAttribute('aria-current', 'true');
        else
            button?.removeAttribute('aria-current');
    });
}
export function startInlineSessionRename(item, titleBtn, s) {
    const existing = item.querySelector('input.session-rename-input');
    if (existing instanceof HTMLInputElement) {
        existing.focus();
        return;
    }
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'session-rename-input';
    input.value = s.title || '';
    input.maxLength = 80;
    titleBtn.style.display = 'none';
    item.insertBefore(input, titleBtn);
    input.focus();
    input.select();
    let finished = false;
    const finish = async (save) => {
        if (finished)
            return;
        finished = true;
        const next = (input.value || '').trim();
        input.remove();
        titleBtn.style.display = '';
        if (!save)
            titleBtn.focus();
        const prevTitle = s.title || '';
        if (!save || !next || next === prevTitle)
            return;
        s.title = next;
        titleBtn.textContent = next;
        titleBtn.title = next;
        const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(s.id)}`), {
            method: 'PATCH',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ title: next })
        }).catch(() => null);
        if (!res || !res.ok) {
            s.title = prevTitle;
            const fallback = prevTitle || 'Untitled';
            titleBtn.textContent = fallback;
            titleBtn.title = fallback;
            announceAlert('Failed to rename chat.');
        }
    };
    input.addEventListener('click', (ev) => ev.stopPropagation());
    input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) {
            ev.preventDefault();
            ev.stopPropagation();
            void finish(true);
        }
        else if (ev.key === 'Escape' && !ev.isComposing) {
            ev.preventDefault();
            ev.stopPropagation();
            void finish(false);
        }
    });
    input.addEventListener('blur', () => { void finish(true); });
}
export function renderSessionList() {
    const prevScroll = dom.sessionListEl.scrollTop;
    const q = (dom.sessionSearchEl.value || '').trim().toLowerCase();
    const filtered = state.sessions.filter((s) => !q || String(s.title || 'Untitled').toLowerCase().includes(q));
    dom.sessionListEl.textContent = '';
    if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'session-empty';
        empty.textContent = q ? 'No matching chats.' : 'No saved workspace chats yet.';
        dom.sessionListEl.appendChild(empty);
        return;
    }
    let currentGroup = '';
    for (const s of filtered.slice().sort((a, b) => (Number(b.updatedAt || b.createdAt) || 0) - (Number(a.updatedAt || a.createdAt) || 0))) {
        const grp = bucketLabel(s.updatedAt || s.createdAt || 0);
        if (grp !== currentGroup) {
            currentGroup = grp;
            const gl = document.createElement('div');
            gl.className = 'session-group-label';
            gl.textContent = grp;
            dom.sessionListEl.appendChild(gl);
        }
        const item = document.createElement('div');
        item.dataset.sessionId = s.id;
        item.className = `session-item${s.id === state.sessionId ? ' active' : ''}`;
        item.addEventListener('click', () => { void loadSessionTranscript(s.id); });
        if (s.running) {
            const dot = document.createElement('span');
            dot.className = `session-run-dot${s.awaitingClient ? ' awaiting' : ''}`;
            dot.title = s.awaitingClient ? 'Waiting for your input' : 'Running in background';
            item.appendChild(dot);
        }
        const titleBtn = document.createElement('button');
        titleBtn.type = 'button';
        titleBtn.className = 'session-title';
        titleBtn.textContent = s.title || 'Untitled';
        titleBtn.title = s.title || 'Untitled';
        if (s.id === state.sessionId)
            titleBtn.setAttribute('aria-current', 'true');
        const actions = document.createElement('div');
        actions.className = 'session-actions';
        const forkBtn = document.createElement('button');
        forkBtn.type = 'button';
        forkBtn.className = 'mini-icon-btn';
        forkBtn.dataset.sessionAction = 'fork';
        forkBtn.title = 'Fork conversation';
        forkBtn.setAttribute('aria-label', 'Fork conversation');
        forkBtn.appendChild(createActionSvg('fork'));
        forkBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            forkBtn.disabled = true;
            void forkConversation(s.id, null).finally(() => {
                forkBtn.disabled = false;
            });
        });
        const renBtn = document.createElement('button');
        renBtn.type = 'button';
        renBtn.className = 'mini-icon-btn';
        renBtn.textContent = 'R';
        renBtn.title = 'Rename';
        renBtn.setAttribute('aria-label', 'Rename conversation');
        renBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            startInlineSessionRename(item, titleBtn, s);
        });
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'mini-icon-btn';
        delBtn.textContent = 'x';
        delBtn.title = 'Delete';
        delBtn.setAttribute('aria-label', 'Delete conversation');
        delBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (delBtn.disabled)
                return;
            delBtn.disabled = true;
            try {
                const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(s.id)}`), {
                    method: 'DELETE',
                    headers: authHeaders()
                }).catch(() => null);
                if (!res || !res.ok) {
                    announceAlert('Could not delete conversation.');
                    return;
                }
                if (state.sessionId === s.id)
                    void startFreshChat();
                state.sessionWorkspaces.delete(s.id);
                announceStatus('Conversation deleted.');
                void loadSessions();
            }
            finally {
                delBtn.disabled = false;
            }
        });
        actions.appendChild(forkBtn);
        actions.appendChild(renBtn);
        actions.appendChild(delBtn);
        item.appendChild(titleBtn);
        item.appendChild(actions);
        dom.sessionListEl.appendChild(item);
    }
    dom.sessionListEl.scrollTop = prevScroll;
}
let sessionListRequestSeq = 0;
export async function loadSessions() {
    const requestSeq = ++sessionListRequestSeq;
    const res = await fetch(apiUrl('/api/sessions'), { headers: authHeaders() }).catch(() => null);
    if (!res || !res.ok)
        return;
    const data = await res.json().catch(() => null);
    // Keep the current sidebar instead of blanking it on a transient bad response.
    if (requestSeq !== sessionListRequestSeq || !data || !Array.isArray(data.sessions))
        return;
    const seenIds = new Set();
    state.sessions = data.sessions.filter(s => {
        if (!s || typeof s.id !== 'string' || !s.id.trim() || seenIds.has(s.id))
            return false;
        seenIds.add(s.id);
        return true;
    });
    renderSessionList();
}
export function saveCurrentSessionWorkspace() {
    const key = sessionKey(state.sessionId);
    state.sessionWorkspaces.set(key, {
        studioOpen: dom.appEl.classList.contains('studio-open'),
        studioTab: state.studioTab,
        canvasPath: dom.filePathInput.value || '',
        canvasContent: dom.fileContentInput.value || '',
        canvasPreviewMode: Boolean(state.canvasPreviewMode),
        canvasStatus: dom.fileStatusEl.textContent || 'Ready',
        canvasDirty: Boolean(state.canvasDirty),
        diffScope: state.diffScope,
        diffStaged: Boolean(state.diffStaged),
        attachments: state.attachments.slice(),
        draftPrompt: dom.promptInput.value || '',
        usageTokens: state.usageTokens,
        browserEngine: state.browserEngine,
        browserMode: state.browserMode,
        browserUrl: state.browserUrl,
        browserSrcdoc: state.browserSrcdoc,
        browserFrameStrictSandbox: state.browserFrameStrictSandbox,
        cliConsoleText: dom.cliConsoleEl.textContent || 'Select a command above or type /help.',
        cliStatusText: dom.cliStatusEl.textContent || 'Ready'
    });
}
export function applySessionWorkspace(nextSessionId) {
    const key = sessionKey(nextSessionId);
    const saved = state.sessionWorkspaces.get(key) || null;
    state.attachments = saved ? saved.attachments.slice() : [];
    renderAttachmentChips();
    dom.promptInput.value = saved ? saved.draftPrompt : '';
    updateComposerMetrics();
    syncUsagePill(saved ? saved.usageTokens : 0);
    dom.filePathInput.value = saved ? saved.canvasPath : '';
    dom.fileContentInput.value = saved ? saved.canvasContent : '';
    state.canvasDirty = saved ? Boolean(saved.canvasDirty) : false;
    dom.fileStatusEl.textContent = saved ? saved.canvasStatus : 'Ready';
    dom.canvasHtmlFrame.removeAttribute('srcdoc');
    dom.canvasPreviewEl.textContent = '';
    syncArtifactVersionSelect(dom.filePathInput.value.trim());
    setCanvasPreviewMode(saved ? Boolean(saved.canvasPreviewMode) : false);
    state.diffScope = saved ? saved.diffScope : (nextSessionId ? 'session' : 'workspace');
    state.diffStaged = saved ? Boolean(saved.diffStaged) : false;
    syncDiffControlsUi();
    dom.diffListEl.textContent = '';
    dom.diffSummaryEl.textContent = 'Loading...';
    dom.cliConsoleEl.textContent = saved ? saved.cliConsoleText : 'Select a command above or type /help.';
    dom.cliStatusEl.textContent = saved ? saved.cliStatusText : 'Ready';
    restoreSessionBrowserState(saved);
    if (dom.appEl.classList.contains('studio-open')) {
        if (isStudioTabVisible('diff'))
            void loadDiff();
        if (isStudioTabVisible('files'))
            void loadFiles(state.currentDir, dom.fileFilterEl.value || '');
        if (isStudioTabVisible('cli'))
            void loadCliOverview();
        if (isStudioTabVisible('browser') && state.browserEngine === 'agent') {
            void refreshLiveBrowserState(false);
            startLiveBrowserStream();
        }
    }
}
export function detachLocalStreamReader() {
    if (state.activeController) {
        try {
            state.activeController.abort();
        }
        catch { /* ignore */ }
        state.activeController = null;
    }
    state.activeTurn = null;
    state.activePrompt = '';
    setLiveness(false, '');
    syncPermissionPresetLock(false);
    updateComposerMetrics();
}
export async function forkConversation(sessionId, upToMessageIndex) {
    if (!sessionId)
        return;
    const payload = {};
    if (typeof upToMessageIndex === 'number' && Number.isInteger(upToMessageIndex) && upToMessageIndex >= 0) {
        payload.upToMessageIndex = upToMessageIndex;
    }
    const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/fork`), {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
    }).catch(() => null);
    if (!res || !res.ok) {
        const err = res ? await res.json().catch(() => null) : null;
        announceAlert(err?.error || 'Could not fork conversation.');
        return;
    }
    const data = await res.json().catch(() => null);
    const forkedId = data?.session?.id;
    if (!forkedId) {
        announceAlert('Could not fork conversation.');
        return;
    }
    await loadSessions();
    await loadSessionTranscript(forkedId);
    announceStatus('Conversation forked into a new branch.');
}
export async function previewRewindConversation(sessionId, opts) {
    if (!sessionId)
        return null;
    const payload = { dryRun: true, scope: opts.scope || 'both', full: true };
    if (typeof opts.beforeMessageIndex === 'number')
        payload.beforeMessageIndex = opts.beforeMessageIndex;
    else if (typeof opts.upToMessageIndex === 'number')
        payload.upToMessageIndex = opts.upToMessageIndex;
    const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/rewind`), {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
    }).catch(() => null);
    if (!res || !res.ok)
        return null;
    const data = await res.json().catch(() => null);
    if (!data || !data.ok)
        return null;
    return data;
}
export async function rewindConversation(sessionId, opts) {
    if (!sessionId)
        return false;
    const payload = {
        dryRun: false,
        scope: opts.scope === 'both' ? 'both' : 'conversation',
        full: true
    };
    if (typeof opts.beforeMessageIndex === 'number')
        payload.beforeMessageIndex = opts.beforeMessageIndex;
    else if (typeof opts.upToMessageIndex === 'number')
        payload.upToMessageIndex = opts.upToMessageIndex;
    const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/rewind`), {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
    }).catch(() => null);
    if (!res || !res.ok) {
        const err = res ? await res.json().catch(() => null) : null;
        announceAlert(err?.error || 'Could not rewind conversation.');
        return false;
    }
    const data = await res.json().catch(() => null);
    if (!data?.ok)
        return false;
    const restoredFiles = Array.isArray(data.fileResults) ? data.fileResults : [];
    for (const item of restoredFiles) {
        if (item.path)
            refreshOpenDocument(item.path);
    }
    await loadSessions();
    await loadSessionTranscript(sessionId);
    if (data.rewoundPrompt) {
        dom.promptInput.value = data.rewoundPrompt;
        updateComposerMetrics();
        dom.promptInput.focus();
    }
    void loadCheckpoints();
    if (dom.appEl.classList.contains('studio-open')) {
        if (isStudioTabVisible('diff'))
            void loadDiff();
        if (isStudioTabVisible('files'))
            void loadFiles(state.currentDir, dom.fileFilterEl.value || '');
    }
    const statusMsg = restoredFiles.length > 0
        ? `Rewound conversation and restored ${restoredFiles.length === 1 ? '1 file' : `${restoredFiles.length} files`}.`
        : 'Rewound conversation.';
    announceStatus(statusMsg);
    return true;
}
export async function submitMessageFeedback(sessionId, messageIndex, rating) {
    if (!sessionId || !Number.isInteger(messageIndex) || messageIndex < 0)
        return rating;
    const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/feedback`), {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ messageIndex, rating })
    }).catch(() => null);
    if (!res || !res.ok)
        return rating;
    const data = await res.json().catch(() => null);
    if (data && (data.rating === 'up' || data.rating === 'down' || data.rating === null)) {
        return data.rating;
    }
    return rating;
}
export async function loadSessionTranscript(id) {
    if (!id)
        return;
    closeRewindPopover();
    closeCheckpointPreviewBar();
    detachLocalStreamReader();
    saveCurrentSessionWorkspace();
    const seq = ++state.sessionSwitchSeq;
    state.sessionId = id;
    updateActiveSessionRow(id);
    applySessionWorkspace(id);
    void loadPermissionPresets(id);
    void loadCheckpoints();
    if (window.innerWidth <= 960)
        dom.appEl.classList.add('sidebar-collapsed');
    const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(id)}`), { headers: authHeaders() }).catch(() => null);
    if (seq !== state.sessionSwitchSeq)
        return;
    if (!res || !res.ok) {
        dom.threadEl.textContent = '';
        resetThreadSpacer();
        setStageMode(true);
        const errTurn = createAssistantTurn('');
        errTurn.addError(res && res.status === 401
            ? 'Session authentication expired. Reopen the URL printed by `causyne web`.'
            : `Could not load conversation (HTTP ${res ? res.status : 'network error'}).`);
        return;
    }
    const data = await res.json().catch(() => null);
    const sess = data?.session;
    if (!sess || seq !== state.sessionSwitchSeq)
        return;
    dom.threadEl.textContent = '';
    resetThreadSpacer();
    dom.threadEl.classList.remove('chat-fade-in');
    void dom.threadEl.offsetWidth;
    dom.threadEl.classList.add('chat-fade-in');
    const msgs = sess.messages || [];
    setStageMode(msgs.length > 0 || Boolean(sess.running));
    let lastUserPrompt = '';
    let lastUserSourceIndex = null;
    for (const m of msgs) {
        if (m.role === 'user') {
            lastUserPrompt = m.content || '';
            lastUserSourceIndex = typeof m.sourceMessageIndex === 'number' ? m.sourceMessageIndex : null;
            appendUserTurn(lastUserPrompt, [], false, {
                sessionId: id,
                sourceMessageIndex: lastUserSourceIndex
            });
        }
        else {
            const t = createAssistantTurn(lastUserPrompt, {
                restored: true,
                sessionId: id,
                displayIndex: typeof m.displayIndex === 'number' ? m.displayIndex : null,
                sourceMessageIndex: typeof m.sourceMessageIndex === 'number' ? m.sourceMessageIndex : null,
                userSourceMessageIndex: lastUserSourceIndex,
                feedback: m.feedback ?? null
            });
            if (Array.isArray(m.blocks) && m.blocks.length > 0) {
                t.renderRestoredBlocks(m.blocks);
            }
            else {
                if (m.reasoning)
                    t.updateReasoning({ content: m.reasoning, streaming: false });
                if (Array.isArray(m.steps)) {
                    for (const st of m.steps) {
                        t.addNativeStep({ actionName: st.tool || '', detail: st.target || st.output || '', message: st.tool || '' }, st.status === 'failed');
                    }
                }
                if (m.content)
                    t.setText(m.content, false);
            }
            t.finish();
        }
    }
    if (sess.running && sess.activeRun) {
        const runPrompt = sess.activeRun.prompt || lastUserPrompt;
        const lastMsg = msgs[msgs.length - 1];
        if (runPrompt && (!lastMsg || lastMsg.role !== 'user' || lastMsg.content !== runPrompt)) {
            appendUserTurn(runPrompt, [], false);
        }
        scrollToBottom(true);
        void callbacks.attachToActiveSessionStream(id, runPrompt, seq);
        return;
    }
    const tailMsg = msgs[msgs.length - 1];
    if (tailMsg && tailMsg.role === 'user') {
        const interruptedTurn = createAssistantTurn(lastUserPrompt, { restored: true });
        interruptedTurn.addInterrupted('Causyne\u2019s response was interrupted.', lastUserPrompt);
        interruptedTurn.finish();
    }
    scrollToBottom(true);
}
export async function startFreshChat() {
    closeRewindPopover();
    closeCheckpointPreviewBar();
    detachLocalStreamReader();
    saveCurrentSessionWorkspace();
    state.sessionSwitchSeq += 1;
    state.sessionWorkspaces.delete('__draft__');
    state.sessionId = null;
    dom.threadEl.textContent = '';
    resetThreadSpacer();
    setStageMode(false);
    applySessionWorkspace(null);
    updateActiveSessionRow(null);
    void loadPermissionPresets(null);
    dom.promptInput.focus();
    if (window.innerWidth <= 960)
        dom.appEl.classList.add('sidebar-collapsed');
}

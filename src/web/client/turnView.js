import { announceAlert, announceStatus, cloneCausyneMark, copyText, createActionSvg, dom } from './dom.js';
import { apiUrl, authHeaders, pinUserTurnInViewport, reclaimThreadSpacer, resetThreadViewport, scrollToBottom, setLiveness, setStageMode, state, toClientWorkspaceRelativePath, updateComposerMetrics } from './state.js';
import { artifactBadgeFor, extractLoopbackUrls, isHtmlOrSvgPath, isInternalScratchArtifactPath, matchNormalizedPrefixEnd, resolveCumulativeProseUpdate } from './validators.js';
import { renderMarkdownInto } from './markdown.js';
import { isImagePreviewPath, isMarkdownPreviewPath, isMediaPreviewPath, isPdfPreviewPath, isTablePreviewPath } from './fileIcons.js';
import { openAdaptiveFileContextMenu } from './fileContextMenu.js';
import { createStreamSmoother } from './streamSmoother.js';
import { buildArtifactDeckSurface, buildServerLaunchSurface } from './uiSurface/catalog.js';
import { isSafeUiHttpUrl, mountUiSurface } from './uiSurface/renderer.js';
import { mountDecisionCard } from './decisionCard.js';
let callbacks = {
    openFile: async () => { },
    openInCanvas: () => { },
    toggleResponsePanel: () => { },
    openWorkspaceHtmlPreview: () => { },
    openBrowserUrl: () => { },
    openBrowserArtifact: () => { },
    openSettingsForUpgrade: () => { },
    submitPrompt: async () => { },
    resumeTask: async () => { },
    forkConversation: async () => { },
    previewRewind: async () => null,
    rewindConversation: async () => false,
    submitFeedback: async (_sid, _idx, r) => r
};
export function configureTurnViewCallbacks(cbs) {
    callbacks = cbs;
}
let nextTurnPanelSeq = 1;
export function syncResponsePanelButtons() {
    if (typeof document === 'undefined')
        return;
    const activeId = state.activeResponsePanelTurnId;
    const studioOpen = dom.appEl?.classList.contains('studio-open') ?? false;
    const buttons = document.querySelectorAll('.msg-action-icon-btn[data-turn-panel-id]');
    for (const btn of buttons) {
        const isActive = Boolean(studioOpen && activeId && btn.dataset.turnPanelId === activeId);
        btn.classList.toggle('is-panel-open', isActive);
        btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
        const label = isActive ? 'Close side panel' : 'Open in side panel';
        btn.title = label;
        btn.setAttribute('aria-label', label);
    }
}
const TOOL_LABEL_MAP = {
    browser_navigate: 'Navigate',
    browser_read_page: 'Read page',
    browser_screenshot: 'Screenshot',
    browser_interact: 'Interact',
    browser_extract: 'Extract page',
    browser_tabs: 'Browser tabs',
    browser_inspect: 'Inspect element',
    browser_console: 'Browser console',
    browser_network: 'Browser network',
    browser_evaluate: 'Run page script',
    browser_act: 'Browser',
    read_page: 'Read page',
    fs_read: 'Read file',
    read_file: 'Read file',
    view_file: 'Read file',
    read: 'Read file',
    fs_write: 'Write file',
    write_file: 'Write file',
    create_file: 'Create file',
    write: 'Write file',
    fs_edit: 'Edit file',
    edit_file: 'Edit file',
    multi_edit: 'Edit files',
    apply_patch: 'Apply patch',
    edit: 'Edit file',
    fs_list: 'List files',
    fs_search: 'Search files',
    code_search_ripgrep: 'Search code',
    codebase_search: 'Search codebase',
    grep: 'Search code',
    glob: 'Find files',
    sysrun: 'Run command',
    bash: 'Run command',
    shell: 'Run command',
    run_command: 'Run command',
    web_search: 'Search web',
    web_fetch: 'Fetch page',
    update_plan: 'Update plan',
    todowrite: 'Update plan',
    tool_search: 'Find tools',
    fs_read_skill: 'Read skill'
};
export function humanizeToolLabel(rawTool) {
    const cleaned = String(rawTool || '')
        .trim()
        .replace(/^acp\/[a-z0-9._-]+\s+/i, '')
        .replace(/^mcp__[a-z0-9._-]+__/i, '')
        .replace(/^causyne[-_]browser[_:]/i, '')
        .replace(/^browser\./i, 'browser_');
    if (!cleaned)
        return 'Step';
    const key = cleaned.toLowerCase();
    if (Object.hasOwn(TOOL_LABEL_MAP, key))
        return TOOL_LABEL_MAP[key];
    const words = cleaned
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/[._-]+/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    if (words.length === 0)
        return 'Step';
    const first = words[0];
    return `${first.charAt(0).toUpperCase()}${first.slice(1).toLowerCase()}${words.length > 1 ? ` ${words.slice(1).map((w) => w.toLowerCase()).join(' ')}` : ''}`;
}
export function humanizeLivenessText(raw) {
    const text = String(raw || '').trim();
    if (!text)
        return 'Working';
    const actingMatch = text.match(/^Acting:\s*([^\s]+)(?:\s+(.*))?$/i);
    if (actingMatch) {
        const rawTool = actingMatch[1] || '';
        const lower = rawTool.toLowerCase();
        if (lower.includes('browser'))
            return 'Browsing';
        return humanizeToolLabel(rawTool);
    }
    const stripped = text
        .replace(/causyne[-_]browser[_:]/gi, '')
        .replace(/mcp__[a-z0-9._-]+__/gi, '')
        .replace(/\.\.\.$/, '')
        .trim();
    if (!stripped)
        return 'Working';
    return stripped.length > 36 ? `${stripped.slice(0, 35).trimEnd()}…` : stripped;
}
export function formatLiveElapsedDuration(ms) {
    const secs = Math.max(1, Math.floor(ms / 1000));
    if (secs < 60)
        return `${secs}s`;
    const mins = Math.floor(secs / 60);
    const rem = secs % 60;
    return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}
export function latestThoughtPreviewLine(text, running) {
    const raw = String(text || '');
    if (!raw.trim())
        return '';
    if (!running) {
        for (const line of raw.split(/\r?\n/)) {
            const cleaned = line.replaceAll('**', '').replace(/^[#>*\-\s]+/, '').trim();
            if (cleaned)
                return cleaned.slice(0, 140);
        }
        return '';
    }
    // Surface the latest completed line while streaming so the preview stays steady and readable.
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 2; i >= 0; i -= 1) {
        const cleaned = (lines[i] || '').replaceAll('**', '').replace(/^[#>*\-\s]+/, '').trim();
        if (cleaned.length >= 6)
            return cleaned.slice(0, 140);
    }
    const single = (lines[0] || '').replaceAll('**', '').replace(/^[#>*\-\s]+/, '').trim();
    return single.slice(0, 140);
}
function summarizeToolTarget(args) {
    if (!args || typeof args !== 'object')
        return '';
    const pathRaw = args.path || args.Path || args.filePath || args.FilePath || args.file_path || args.TargetFile || args.destination || args.file || '';
    if (typeof pathRaw === 'string' && pathRaw.trim()) {
        const rel = toClientWorkspaceRelativePath(pathRaw);
        return (rel || pathRaw.trim()).slice(0, 90);
    }
    const raw = args.command || args.query || args.url || '';
    if (typeof raw === 'string' && raw.trim())
        return raw.trim().slice(0, 90);
    if (typeof args.action === 'string' && args.action.trim()) {
        const detail = typeof args.key === 'string' && args.key.trim()
            ? args.key.trim()
            : typeof args.ref === 'string' && args.ref.trim()
                ? args.ref.trim()
                : typeof args.text === 'string' && args.text.trim()
                    ? args.text.trim().slice(0, 36)
                    : '';
        return detail ? `${args.action.trim()} ${detail}`.slice(0, 90) : args.action.trim().slice(0, 90);
    }
    return '';
}
function formatThoughtDuration(ms) {
    const secs = Math.round(ms / 1000);
    if (secs < 1)
        return 'Thought briefly';
    if (secs < 60)
        return `Thought for ${secs}s`;
    const mins = Math.floor(secs / 60);
    const rem = secs % 60;
    return rem > 0 ? `Thought for ${mins}m ${rem}s` : `Thought for ${mins}m`;
}
function classifyStepKind(toolName) {
    const t = String(toolName || '').toLowerCase();
    if (t === 'fs_read' || t === 'read_file' || t === 'view_file' || t === 'view_image')
        return 'read';
    if (t === 'fs_write' || t === 'write_file' || t === 'create_file' || t === 'write_to_file')
        return 'write';
    if (t === 'fs_edit' || t === 'edit_file' || t === 'multi_edit' || t === 'apply_patch')
        return 'edit';
    if (t === 'fs_list' || t === 'fs_search' || t === 'grep' || t === 'glob')
        return 'search';
    if (t === 'sysrun' || t === 'bash' || t === 'shell' || t === 'run_command')
        return 'cmd';
    if (t.includes('browser') || t === 'screenshot')
        return 'browser';
    if (t.includes('web_search') || t.includes('web_fetch'))
        return 'web';
    if (t === 'tool_search')
        return 'discover';
    if (t === 'update_plan')
        return 'plan';
    return 'other';
}
export function summarizeTimelineSteps(stepKinds, totalCount, isRunning, elapsedMs, restored) {
    if (totalCount === 0)
        return isRunning ? 'Working' : 'Completed';
    const counts = new Map();
    for (const k of stepKinds)
        counts.set(k, (counts.get(k) || 0) + 1);
    const parts = [];
    const add = (key, sg, pl) => {
        const n = counts.get(key) || 0;
        if (n > 0)
            parts.push(n === 1 ? sg : pl.replace('{n}', String(n)));
    };
    if (isRunning) {
        add('read', 'Reading a file', 'Reading {n} files');
        add('write', 'Creating a file', 'Creating {n} files');
        add('edit', 'Editing a file', 'Editing {n} files');
        add('search', 'Searching files', 'Searching files');
        add('cmd', 'Running command', 'Running {n} commands');
        add('browser', 'Using browser', 'Using browser ({n})');
        add('web', 'Searching the web', 'Searching the web');
    }
    else {
        add('read', 'Read a file', 'Read {n} files');
        add('write', 'Created a file', 'Created {n} files');
        add('edit', 'Edited a file', 'Edited {n} files');
        add('search', 'Searched files', 'Searched files');
        add('cmd', 'Ran a command', 'Ran {n} commands');
        add('browser', 'Used browser', 'Used browser ({n})');
        add('web', 'Searched the web', 'Searched the web');
    }
    const prefix = parts.length > 0
        ? parts.slice(0, 3).join(', ')
        : (isRunning
            ? `Working · ${totalCount}${totalCount === 1 ? ' step' : ' steps'}`
            : `${totalCount}${totalCount === 1 ? ' step' : ' steps'}`);
    if (isRunning)
        return prefix;
    if (!restored && typeof elapsedMs === 'number' && elapsedMs >= 1000) {
        return `${prefix} · ${Math.round(elapsedMs / 1000)}s`;
    }
    return prefix;
}
export function createCollapsibleCard(initialLabel, openByDefault, dotKind) {
    const root = document.createElement('div');
    root.className = `collapsible-card${openByDefault ? ' is-open' : ''}`;
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'collapsible-trigger';
    trigger.setAttribute('aria-expanded', openByDefault ? 'true' : 'false');
    const left = document.createElement('span');
    left.className = 'collapsible-trigger-left';
    const dot = document.createElement('span');
    dot.className = `status-dot${dotKind ? ` ${dotKind}` : ''}`;
    const labelEl = document.createElement('span');
    labelEl.className = 'collapsible-label';
    labelEl.textContent = initialLabel;
    const previewSepEl = document.createElement('span');
    previewSepEl.className = 'collapsible-preview-sep';
    previewSepEl.setAttribute('aria-hidden', 'true');
    const previewEl = document.createElement('span');
    previewEl.className = 'collapsible-preview';
    left.appendChild(dot);
    left.appendChild(labelEl);
    left.appendChild(previewSepEl);
    left.appendChild(previewEl);
    const chev = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    chev.setAttribute('viewBox', '0 0 24 24');
    chev.setAttribute('class', 'collapsible-chevron');
    const pl = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    pl.setAttribute('points', '9 6 15 12 9 18');
    chev.appendChild(pl);
    trigger.appendChild(left);
    trigger.appendChild(chev);
    const body = document.createElement('div');
    body.className = 'collapsible-body';
    const inner = document.createElement('div');
    inner.className = 'collapsible-inner';
    body.appendChild(inner);
    root.appendChild(trigger);
    root.appendChild(body);
    let userToggled = false;
    const setOpen = (next, byUser) => {
        if (byUser)
            userToggled = true;
        root.classList.toggle('is-open', Boolean(next));
        trigger.setAttribute('aria-expanded', next ? 'true' : 'false');
    };
    trigger.addEventListener('click', () => setOpen(!root.classList.contains('is-open'), true));
    return {
        root,
        inner,
        labelEl,
        previewSepEl,
        previewEl,
        dot,
        setOpen,
        wasUserToggled: () => userToggled,
        setActive(active) { root.classList.toggle('is-active', Boolean(active)); },
        setPreview(text, streaming) {
            const clean = String(text || '').trim();
            previewEl.textContent = clean;
            root.classList.toggle('has-preview', clean.length > 0);
            previewEl.classList.toggle('is-streaming', Boolean(streaming && clean.length > 0));
        }
    };
}
export function resetThreadSpacer() {
    resetThreadViewport();
}
function updateThreadSpacer() {
    reclaimThreadSpacer();
}
function createIconActionButton(opts) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'msg-action-icon-btn';
    if (opts.active) {
        btn.classList.add('is-active');
        if (opts.activeKind)
            btn.classList.add(`is-${opts.activeKind}`);
    }
    btn.dataset.iconAction = opts.action;
    btn.setAttribute('aria-label', opts.label);
    btn.setAttribute('title', opts.label);
    if (opts.active !== undefined) {
        btn.setAttribute('aria-pressed', opts.active ? 'true' : 'false');
    }
    if (opts.disabled) {
        btn.disabled = true;
    }
    btn.appendChild(createActionSvg(opts.icon));
    btn.addEventListener('click', opts.onClick);
    return btn;
}
function syncLatestAssistantReveal(latestTurn) {
    const turns = dom.threadEl.querySelectorAll('.turn.assistant');
    for (const el of turns) {
        el.dataset.actionsReveal = el === latestTurn ? 'always' : 'hover';
    }
}
let activeRewindPopover = null;
export function isRewindPopoverOpen() {
    return activeRewindPopover !== null && activeRewindPopover.el.isConnected;
}
export function closeRewindPopover() {
    if (!activeRewindPopover)
        return;
    const current = activeRewindPopover;
    activeRewindPopover = null;
    current.cleanup();
    current.el.remove();
}
function positionRewindPopover(pop, anchor) {
    const rect = anchor.getBoundingClientRect();
    const margin = 12;
    const popWidth = Math.min(316, Math.max(240, window.innerWidth - margin * 2));
    pop.style.width = `${popWidth}px`;
    const popHeight = pop.offsetHeight || 168;
    let left = rect.left;
    if (left + popWidth > window.innerWidth - margin) {
        left = Math.max(margin, rect.right - popWidth);
    }
    if (left < margin)
        left = margin;
    let top = rect.bottom + 8;
    if (top + popHeight > window.innerHeight - margin) {
        top = Math.max(margin, rect.top - popHeight - 8);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
}
async function openTurnRewindPopover(anchor, params) {
    if (activeRewindPopover && activeRewindPopover.anchor === anchor) {
        closeRewindPopover();
        return;
    }
    closeRewindPopover();
    const pop = document.createElement('div');
    pop.className = 'rewind-popover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', params.title);
    const head = document.createElement('div');
    head.className = 'rewind-pop-title';
    head.textContent = params.title;
    const body = document.createElement('div');
    body.className = 'rewind-pop-sub';
    body.textContent = 'Checking conversation and workspace checkpoints...';
    pop.appendChild(head);
    pop.appendChild(body);
    document.body.appendChild(pop);
    positionRewindPopover(pop, anchor);
    const onDocClick = (ev) => {
        const target = ev.target;
        if (target && (pop.contains(target) || anchor.contains(target)))
            return;
        closeRewindPopover();
    };
    const onKeyDown = (ev) => {
        if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            closeRewindPopover();
            if (anchor.isConnected)
                anchor.focus();
        }
    };
    const onScroll = () => {
        if (activeRewindPopover?.el !== pop)
            return;
        if (!anchor.isConnected) {
            closeRewindPopover();
            return;
        }
        positionRewindPopover(pop, anchor);
    };
    let docClickBound = false;
    const docClickTimer = window.setTimeout(() => {
        if (activeRewindPopover?.el !== pop || !pop.isConnected)
            return;
        docClickBound = true;
        document.addEventListener('mousedown', onDocClick);
    }, 0);
    document.addEventListener('keydown', onKeyDown);
    dom.threadWrapEl.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    const cleanup = () => {
        window.clearTimeout(docClickTimer);
        if (docClickBound) {
            docClickBound = false;
            document.removeEventListener('mousedown', onDocClick);
        }
        document.removeEventListener('keydown', onKeyDown);
        dom.threadWrapEl.removeEventListener('scroll', onScroll);
        window.removeEventListener('resize', onScroll);
    };
    activeRewindPopover = { el: pop, anchor, cleanup };
    const preview = await callbacks.previewRewind(params.sessionId, params.request);
    if (!activeRewindPopover || activeRewindPopover.el !== pop)
        return;
    pop.textContent = '';
    const titleEl = document.createElement('div');
    titleEl.className = 'rewind-pop-title';
    titleEl.textContent = params.title;
    pop.appendChild(titleEl);
    if (!preview) {
        const errEl = document.createElement('div');
        errEl.className = 'rewind-pop-error';
        errEl.textContent = 'Could not inspect this turn. Try again after the response finishes.';
        pop.appendChild(errEl);
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'btn-ghost rewind-pop-btn';
        closeBtn.textContent = 'Close';
        closeBtn.addEventListener('click', closeRewindPopover);
        const acts = document.createElement('div');
        acts.className = 'rewind-pop-actions';
        acts.appendChild(closeBtn);
        pop.appendChild(acts);
        positionRewindPopover(pop, anchor);
        return;
    }
    const subEl = document.createElement('div');
    subEl.className = 'rewind-pop-sub';
    if (preview.removedCount <= 0) {
        subEl.textContent = 'Already at this point in the conversation.';
    }
    else {
        const turnCount = Math.max(1, preview.removedTurns);
        const turnLabel = turnCount === 1 ? '1 turn' : `${turnCount} turns`;
        subEl.textContent = preview.rewoundPrompt
            ? `Removes ${turnLabel} and restores the prompt into the composer.`
            : `Removes ${turnLabel} after this point.`;
    }
    pop.appendChild(subEl);
    const filePreview = Array.isArray(preview.filePreview) ? preview.filePreview : [];
    if (filePreview.length > 0) {
        const filesWrap = document.createElement('div');
        filesWrap.className = 'rewind-pop-files';
        for (const item of filePreview.slice(0, 5)) {
            const row = document.createElement('div');
            row.className = 'diff-cp-file-row';
            const badge = document.createElement('span');
            const isRemove = item.action.includes('remove');
            badge.className = `diff-cp-badge${isRemove ? ' is-remove' : ' is-restore'}`;
            badge.textContent = isRemove ? 'remove' : 'restore';
            const pEl = document.createElement('span');
            pEl.className = 'diff-cp-file-path';
            pEl.textContent = item.path;
            pEl.title = item.path;
            row.appendChild(badge);
            row.appendChild(pEl);
            filesWrap.appendChild(row);
        }
        if (filePreview.length > 5) {
            const more = document.createElement('div');
            more.className = 'rewind-pop-sub';
            more.textContent = `+${filePreview.length - 5} more files`;
            filesWrap.appendChild(more);
        }
        pop.appendChild(filesWrap);
    }
    const errSlot = document.createElement('div');
    errSlot.className = 'rewind-pop-error';
    errSlot.hidden = true;
    pop.appendChild(errSlot);
    const actions = document.createElement('div');
    actions.className = 'rewind-pop-actions';
    const runRewind = async (scope) => {
        const btns = actions.querySelectorAll('button');
        for (const b of btns)
            b.disabled = true;
        errSlot.hidden = true;
        const ok = await callbacks.rewindConversation(params.sessionId, {
            ...params.request,
            scope
        });
        if (ok) {
            closeRewindPopover();
            return;
        }
        for (const b of btns)
            b.disabled = false;
        errSlot.hidden = false;
        errSlot.textContent = 'Could not rewind while a response is running or the session changed.';
        positionRewindPopover(pop, anchor);
    };
    if (preview.removedCount > 0) {
        if (filePreview.length > 0) {
            const bothBtn = document.createElement('button');
            bothBtn.type = 'button';
            bothBtn.className = 'btn-lime rewind-pop-btn';
            bothBtn.dataset.rewindScope = 'both';
            bothBtn.textContent = `Chat + files (${filePreview.length})`;
            bothBtn.addEventListener('click', () => { void runRewind('both'); });
            actions.appendChild(bothBtn);
        }
        const chatBtn = document.createElement('button');
        chatBtn.type = 'button';
        chatBtn.className = filePreview.length > 0 ? 'btn-ghost rewind-pop-btn' : 'btn-lime rewind-pop-btn';
        chatBtn.dataset.rewindScope = 'conversation';
        chatBtn.textContent = filePreview.length > 0 ? 'Chat only' : 'Rewind chat';
        chatBtn.addEventListener('click', () => { void runRewind('conversation'); });
        actions.appendChild(chatBtn);
    }
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn-ghost rewind-pop-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', closeRewindPopover);
    actions.appendChild(cancelBtn);
    pop.appendChild(actions);
    positionRewindPopover(pop, anchor);
}
export function appendUserTurn(prompt, attachments, animate = false, meta) {
    setStageMode(true);
    const turn = document.createElement('div');
    turn.className = `turn user${animate ? ' turn-enter' : ''}`;
    let userSessionId = meta?.sessionId ?? state.sessionId ?? null;
    let userSourceIndex = typeof meta?.sourceMessageIndex === 'number' ? meta.sourceMessageIndex : null;
    if (attachments && attachments.length > 0) {
        const line = document.createElement('div');
        line.className = 'attach-line';
        for (const p of attachments) {
            const tag = document.createElement('span');
            tag.className = 'attach-tag';
            tag.textContent = p.startsWith('UI ') ? p : `@${p}`;
            line.appendChild(tag);
        }
        turn.appendChild(line);
    }
    const bubble = document.createElement('div');
    bubble.className = 'user-bubble';
    bubble.textContent = prompt;
    turn.appendChild(bubble);
    const uActs = document.createElement('div');
    uActs.className = 'user-actions';
    const cp = createIconActionButton({
        icon: 'copy',
        label: 'Copy message',
        action: 'copy',
        onClick: () => copyText(prompt, cp)
    });
    const ed = createIconActionButton({
        icon: 'edit',
        label: 'Edit prompt',
        action: 'edit',
        onClick: () => {
            dom.promptInput.value = prompt;
            updateComposerMetrics();
            dom.promptInput.focus();
        }
    });
    const rewindBtn = createIconActionButton({
        icon: 'undo',
        label: 'Rewind before this prompt',
        action: 'rewind',
        disabled: !(userSessionId && userSourceIndex !== null),
        onClick: () => {
            const sid = userSessionId || state.sessionId;
            if (!sid || userSourceIndex === null)
                return;
            void openTurnRewindPopover(rewindBtn, {
                sessionId: sid,
                title: 'Rewind before this prompt',
                subtitleFallback: 'Removes this prompt and later turns.',
                request: { beforeMessageIndex: userSourceIndex }
            });
        }
    });
    const syncUserRewindState = () => {
        const sid = userSessionId || state.sessionId;
        const ready = Boolean(sid && userSourceIndex !== null);
        rewindBtn.disabled = !ready;
        rewindBtn.title = ready ? 'Rewind before this prompt' : 'Rewind available after turn completes';
        rewindBtn.setAttribute('aria-label', rewindBtn.title);
    };
    syncUserRewindState();
    uActs.appendChild(cp);
    uActs.appendChild(ed);
    uActs.appendChild(rewindBtn);
    turn.appendChild(uActs);
    dom.threadEl.appendChild(turn);
    if (animate) {
        const needsPostLayoutPin = !dom.threadWrapEl || dom.threadWrapEl.clientHeight <= 0;
        pinUserTurnInViewport(turn);
        if (needsPostLayoutPin) {
            window.requestAnimationFrame(() => {
                pinUserTurnInViewport(turn);
            });
        }
    }
    else {
        scrollToBottom(true);
    }
    return {
        setMeta(next) {
            if (next.sessionId !== undefined && next.sessionId !== null)
                userSessionId = next.sessionId;
            if (next.sourceMessageIndex !== undefined && next.sourceMessageIndex !== null) {
                userSourceIndex = next.sourceMessageIndex;
            }
            syncUserRewindState();
        }
    };
}
export function createAssistantTurn(promptForRetry, opts) {
    const isRestored = Boolean(opts?.restored);
    setStageMode(true);
    const turn = document.createElement('div');
    turn.className = `turn assistant${isRestored ? '' : ' turn-enter'}`;
    const row = document.createElement('div');
    row.className = `assistant-row${isRestored ? '' : ' is-streaming is-awaiting'}`;
    const col = document.createElement('div');
    col.className = 'assistant-col';
    const eventsSlot = document.createElement('div');
    eventsSlot.style.display = 'flex';
    eventsSlot.style.flexDirection = 'column';
    eventsSlot.style.gap = '10px';
    const artifactsSlot = document.createElement('div');
    artifactsSlot.style.display = 'flex';
    artifactsSlot.style.flexDirection = 'column';
    artifactsSlot.style.gap = '8px';
    const surfacesSlot = document.createElement('div');
    surfacesSlot.style.display = 'flex';
    surfacesSlot.style.flexDirection = 'column';
    surfacesSlot.style.gap = '8px';
    const urlPreviewSlot = document.createElement('div');
    urlPreviewSlot.className = 'preview-url-bar';
    const errorSlot = document.createElement('div');
    errorSlot.style.display = 'flex';
    errorSlot.style.flexDirection = 'column';
    errorSlot.style.gap = '8px';
    const liveRow = document.createElement('div');
    liveRow.className = `turn-live-row${isRestored ? '' : ' is-active'}`;
    const liveDivider = document.createElement('span');
    liveDivider.className = 'turn-live-divider';
    liveDivider.setAttribute('aria-hidden', 'true');
    const liveContent = document.createElement('span');
    liveContent.className = 'turn-live-content';
    const liveIconWrap = document.createElement('span');
    liveIconWrap.className = 'turn-live-icon';
    liveIconWrap.setAttribute('aria-hidden', 'true');
    const liveMark = cloneCausyneMark('turn-live-mark');
    if (liveMark) {
        liveIconWrap.appendChild(liveMark);
    }
    else {
        const fallbackDot = document.createElement('span');
        fallbackDot.className = 'turn-live-dot';
        liveIconWrap.appendChild(fallbackDot);
    }
    const liveLabel = document.createElement('span');
    liveLabel.className = 'turn-live-label';
    liveLabel.textContent = 'Thinking';
    const liveClock = document.createElement('span');
    liveClock.className = 'turn-live-clock';
    liveClock.textContent = '';
    liveContent.appendChild(liveIconWrap);
    liveContent.appendChild(liveLabel);
    liveContent.appendChild(liveClock);
    liveRow.appendChild(liveDivider);
    liveRow.appendChild(liveContent);
    const actionsRow = document.createElement('div');
    actionsRow.className = 'msg-actions';
    actionsRow.style.display = 'none';
    col.appendChild(eventsSlot);
    col.appendChild(artifactsSlot);
    col.appendChild(surfacesSlot);
    col.appendChild(urlPreviewSlot);
    col.appendChild(errorSlot);
    col.appendChild(liveRow);
    col.appendChild(actionsRow);
    row.appendChild(col);
    turn.appendChild(row);
    dom.threadEl.appendChild(turn);
    syncLatestAssistantReveal(turn);
    const turnStartedAt = Date.now();
    let liveBasePhase = 'Thinking';
    let liveClockTimer = null;
    let hasPriorOutputAboveLive = false;
    function syncLiveClockDisplay() {
        const elapsed = Date.now() - turnStartedAt;
        liveLabel.textContent = liveBasePhase;
        liveClock.textContent = elapsed >= 1500 ? ` · ${formatLiveElapsedDuration(elapsed)}` : '';
        liveRow.classList.toggle('has-divider', hasPriorOutputAboveLive);
    }
    if (!isRestored) {
        syncLiveClockDisplay();
        liveClockTimer = setInterval(() => {
            if (finishedRendering) {
                if (liveClockTimer) {
                    clearInterval(liveClockTimer);
                    liveClockTimer = null;
                }
                return;
            }
            syncLiveClockDisplay();
        }, 1000);
    }
    const turnPanelId = `turn-panel-${nextTurnPanelSeq++}`;
    let rawText = '';
    const committedSegments = [];
    const cumulativeProseState = {
        streamKey: null,
        snapshot: '',
        segmentOffset: 0
    };
    let activeProseEl = null;
    let activeProseSmoother = null;
    let activeSegmentText = '';
    let activeStreamId = null;
    let reasoningText = '';
    let finishedRendering = false;
    let interruptedShown = false;
    let turnSessionId = opts?.sessionId ?? state.sessionId ?? null;
    let turnDisplayIndex = typeof opts?.displayIndex === 'number' ? opts.displayIndex : null;
    let turnSourceMessageIndex = typeof opts?.sourceMessageIndex === 'number' ? opts.sourceMessageIndex : null;
    let turnUserSourceMessageIndex = typeof opts?.userSourceMessageIndex === 'number'
        ? opts.userSourceMessageIndex
        : null;
    let currentFeedback = opts?.feedback ?? null;
    let reasonCard = null;
    let reasonBody = null;
    let reasonStartedAt = 0;
    let reasonCollapsedOnProse = false;
    let planCard = null;
    const allTimelineCards = [];
    let timelineCard = null;
    let timelineStepsEl = null;
    let timelineStartedAt = 0;
    let stepCount = 0;
    let runningSteps = 0;
    const stepKinds = [];
    const toolCards = new Map();
    const decisionCards = new Map();
    const artifactEntries = new Map();
    let artifactDeckSurface = null;
    let serverLaunchSurface = null;
    const dynamicSurfaces = new Map();
    function countLinesClean(text) {
        if (!text)
            return 0;
        const lines = text.replace(/\r\n?/g, '\n').split('\n');
        if (lines.length > 1 && lines[lines.length - 1] === '')
            lines.pop();
        return lines.length;
    }
    function isPreviewableArtifactPath(relPath) {
        return isHtmlOrSvgPath(relPath)
            || isMarkdownPreviewPath(relPath)
            || isImagePreviewPath(relPath)
            || isPdfPreviewPath(relPath)
            || isTablePreviewPath(relPath)
            || isMediaPreviewPath(relPath);
    }
    async function handleSurfaceAction(ctx) {
        if (ctx.action === 'open_code') {
            const target = String(ctx.args.path || '').trim();
            if (!target)
                return;
            const entry = artifactEntries.get(target);
            if (entry && !entry.isWorkspaceFile && entry.fullCode) {
                callbacks.openInCanvas(target, entry.fullCode, false);
                return;
            }
            await callbacks.openFile(target, undefined, 'code');
            return;
        }
        if (ctx.action === 'open_preview') {
            const target = String(ctx.args.path || '').trim();
            if (!target)
                return;
            const entry = artifactEntries.get(target);
            if (entry && !entry.isWorkspaceFile) {
                if (entry.fullCode && isHtmlOrSvgPath(target)) {
                    callbacks.openBrowserArtifact(target, entry.fullCode);
                }
                else if (entry.fullCode) {
                    callbacks.openInCanvas(target, entry.fullCode, true);
                }
                return;
            }
            if (/\.html?$/i.test(target)) {
                callbacks.openWorkspaceHtmlPreview(target);
            }
            else {
                await callbacks.openFile(target, undefined, 'preview');
            }
            return;
        }
        if (ctx.action === 'open_file_menu') {
            const target = String(ctx.args.path || '').trim();
            if (!target)
                return;
            const rect = ctx.triggerEl?.getBoundingClientRect();
            const x = rect ? rect.left : Math.round(window.innerWidth / 2);
            const y = rect ? rect.bottom + 4 : Math.round(window.innerHeight / 2);
            openAdaptiveFileContextMenu({ path: target, source: 'artifact' }, x, y);
            return;
        }
        if (ctx.action === 'open_browser_url') {
            const url = String(ctx.args.url || '').trim();
            if (url && isSafeUiHttpUrl(url))
                callbacks.openBrowserUrl(url);
            return;
        }
        if (ctx.action === 'open_external') {
            const url = String(ctx.args.url || '').trim();
            if (url && isSafeUiHttpUrl(url))
                window.open(url, '_blank', 'noopener,noreferrer');
            return;
        }
        if (ctx.action === 'copy_text') {
            const text = String(ctx.args.text || '');
            if (text) {
                await copyText(text);
                const span = ctx.triggerEl.querySelector('span');
                const orig = span?.textContent || '';
                if (span)
                    span.textContent = 'Copied';
                announceStatus('Copied to clipboard.');
                setTimeout(() => { if (span && orig)
                    span.textContent = orig; }, 1400);
            }
            return;
        }
        if (ctx.action === 'agent_action') {
            const prompt = String(ctx.args.prompt || '').trim();
            if (prompt)
                void callbacks.submitPrompt(prompt, []);
        }
    }
    function renderArtifactDeck() {
        const entries = [...artifactEntries.values()];
        if (entries.length === 0) {
            if (artifactDeckSurface) {
                artifactDeckSurface.dispose();
                artifactDeckSurface = null;
            }
            return;
        }
        const items = entries.map((entry) => {
            const cleanPath = entry.path;
            const parts = cleanPath.split('/').filter(Boolean);
            const filename = parts.length > 0 ? parts[parts.length - 1] : cleanPath;
            const directory = parts.length > 1 ? `${parts.slice(0, -1).join('/')}/` : '';
            const badge = artifactBadgeFor(cleanPath, '');
            const isWorking = entry.phase === 'draft' || entry.phase === 'working';
            const isFailed = entry.phase === 'failed';
            const isDeleted = entry.operation === 'Removing';
            const opPast = isWorking
                ? (entry.operation || 'Updating')
                : (entry.operation === 'Creating'
                    ? 'Created'
                    : entry.operation === 'Editing'
                        ? 'Edited'
                        : entry.operation === 'Removing'
                            ? 'Removed'
                            : entry.operation === 'Moving'
                                ? 'Moved'
                                : 'Updated');
            const lineStr = typeof entry.lineCount === 'number' && entry.lineCount > 0
                ? `${entry.lineCount} ${entry.lineCount === 1 ? 'line' : 'lines'}`
                : '';
            const metaParts = [opPast, badge.label, lineStr].filter(Boolean);
            if (isWorking)
                metaParts.push('updating');
            else if (isFailed)
                metaParts.push('failed');
            const canAccess = !isWorking && !isDeleted && entry.existsOnDisk && (entry.isWorkspaceFile || Boolean(entry.fullCode));
            return {
                path: cleanPath,
                filename,
                directory,
                badge: badge.tag,
                kindLabel: badge.label,
                statusLabel: isFailed ? 'Failed' : (isWorking ? 'Working' : 'Ready'),
                statusTone: isFailed ? 'err' : (isWorking ? 'lime' : 'ok'),
                metaSummary: metaParts.join(' · '),
                canPreview: canAccess && isPreviewableArtifactPath(cleanPath),
                canOpenCode: canAccess,
                isWorking,
                snippetTail: entry.snippetTail
            };
        });
        const spec = buildArtifactDeckSurface('artifact-deck', items);
        if (!artifactDeckSurface) {
            artifactDeckSurface = mountUiSurface(spec, handleSurfaceAction);
            artifactsSlot.appendChild(artifactDeckSurface.root);
        }
        else {
            artifactDeckSurface.updateSpec(spec);
        }
    }
    if (currentFeedback) {
        turn.dataset.hasFeedback = 'true';
    }
    function markOutputArrived() {
        row.classList.remove('is-awaiting');
        hasPriorOutputAboveLive = true;
        liveRow.classList.add('has-divider');
    }
    function syncCombinedRawText() {
        const parts = committedSegments.slice();
        if (activeSegmentText.trim())
            parts.push(activeSegmentText.trim());
        rawText = parts.join('\n\n');
    }
    function sealActiveTimelineGroup() {
        if (!timelineCard || runningSteps > 0)
            return;
        refreshTimelineHeader(true);
        timelineCard = null;
        timelineStepsEl = null;
        stepCount = 0;
        stepKinds.length = 0;
    }
    function sealActiveProseSegment() {
        if (!activeProseEl)
            return;
        activeProseSmoother?.flush();
        const settled = activeSegmentText.trim();
        if (settled) {
            committedSegments.push(settled);
        }
        else {
            activeProseEl.remove();
        }
        activeProseEl = null;
        activeProseSmoother = null;
        activeSegmentText = '';
        activeStreamId = null;
        syncCombinedRawText();
    }
    function ensureActiveProseSegment(streamId) {
        const hasIncomingId = streamId !== undefined && streamId !== null && String(streamId) !== '';
        if (activeProseEl
            && hasIncomingId
            && activeStreamId !== null
            && String(streamId) !== String(activeStreamId)) {
            sealActiveProseSegment();
        }
        if (!activeProseEl || !activeProseSmoother) {
            sealActiveTimelineGroup();
            const segEl = document.createElement('div');
            segEl.className = 'assistant-prose';
            eventsSlot.appendChild(segEl);
            const smoother = createStreamSmoother((visibleText, isStreaming) => {
                if (visibleText)
                    markOutputArrived();
                renderMarkdownInto(segEl, visibleText, isStreaming);
                scrollToBottom(false);
            });
            activeProseEl = segEl;
            activeProseSmoother = smoother;
            activeSegmentText = '';
            activeStreamId = hasIncomingId ? streamId : null;
        }
        else if (hasIncomingId && activeStreamId === null) {
            activeStreamId = streamId;
        }
        return { el: activeProseEl, smoother: activeProseSmoother };
    }
    const reasonSmoother = createStreamSmoother((visibleReasoning, isStreaming) => {
        if (!reasonBody)
            return;
        reasonBody.textContent = visibleReasoning;
        reasonBody.scrollTop = reasonBody.scrollHeight;
        if (reasonCard) {
            reasonCard.setPreview(latestThoughtPreviewLine(visibleReasoning, isStreaming), isStreaming);
            if (isStreaming) {
                const sec = Math.max(1, Math.round((Date.now() - reasonStartedAt) / 1000));
                reasonCard.labelEl.textContent = sec >= 2 ? `Thinking · ${formatLiveElapsedDuration(sec * 1000)}` : 'Thinking';
            }
        }
        scrollToBottom(false);
    });
    function ensureTimeline() {
        if (timelineCard)
            return;
        timelineStartedAt = Date.now();
        const card = createCollapsibleCard('Working', !isRestored, isRestored ? 'done' : 'running');
        if (!isRestored)
            card.setActive(true);
        const stepsWrap = document.createElement('div');
        stepsWrap.className = 'timeline-steps';
        card.inner.appendChild(stepsWrap);
        eventsSlot.appendChild(card.root);
        allTimelineCards.push(card);
        timelineCard = card;
        timelineStepsEl = stepsWrap;
    }
    function refreshTimelineHeader(done) {
        if (!timelineCard)
            return;
        const running = !done && runningSteps > 0;
        const elapsed = Date.now() - timelineStartedAt;
        timelineCard.labelEl.textContent = summarizeTimelineSteps(stepKinds, stepCount, running, elapsed, isRestored);
        timelineCard.setActive(running);
        timelineCard.dot.className = `status-dot ${running ? 'running' : 'done'}`;
    }
    function collapseThinkingOnProse() {
        if (!reasonCard || reasonCollapsedOnProse || isRestored)
            return;
        reasonCollapsedOnProse = true;
        reasonSmoother.flush();
        reasonCard.setActive(false);
        reasonCard.dot.className = 'status-dot done';
        reasonCard.labelEl.textContent = formatThoughtDuration(Date.now() - reasonStartedAt);
        reasonCard.setPreview(latestThoughtPreviewLine(reasoningText, false), false);
        if (!reasonCard.wasUserToggled())
            reasonCard.setOpen(false, false);
    }
    function syncLoopbackButtons() {
        const urls = extractLoopbackUrls(rawText);
        if (urls.length === 0) {
            if (serverLaunchSurface) {
                serverLaunchSurface.dispose();
                serverLaunchSurface = null;
            }
            urlPreviewSlot.textContent = '';
            return;
        }
        const servers = urls.map((u) => {
            try {
                const parsed = new URL(u);
                return {
                    url: u,
                    hostLabel: parsed.host,
                    pathLabel: `${parsed.pathname}${parsed.search}`
                };
            }
            catch {
                return { url: u, hostLabel: u, pathLabel: '' };
            }
        });
        const spec = buildServerLaunchSurface('server-launch', servers);
        if (!serverLaunchSurface) {
            urlPreviewSlot.textContent = '';
            serverLaunchSurface = mountUiSurface(spec, handleSurfaceAction);
            urlPreviewSlot.appendChild(serverLaunchSurface.root);
        }
        else {
            serverLaunchSurface.updateSpec(spec);
        }
    }
    function buildStepRow(toolName, targetText, statusText, failed, outputText) {
        const isRunning = statusText === 'running...' || statusText === 'running';
        const card = document.createElement('div');
        card.className = `step-row${isRunning ? ' is-running' : failed ? ' is-failed' : ' is-done'}`;
        const head = document.createElement('div');
        head.className = 'step-row-head';
        const hLeft = document.createElement('span');
        hLeft.className = 'step-row-left';
        const sDot = document.createElement('span');
        sDot.className = `status-dot ${isRunning ? 'running' : failed ? 'failed' : 'done'}`;
        const name = document.createElement('span');
        name.className = 'step-row-verb';
        name.textContent = humanizeToolLabel(toolName);
        hLeft.appendChild(sDot);
        hLeft.appendChild(name);
        if (targetText) {
            const target = document.createElement('span');
            target.className = 'step-row-target';
            target.textContent = targetText;
            target.title = targetText;
            hLeft.appendChild(target);
        }
        const st = document.createElement('span');
        st.className = 'step-row-state';
        st.textContent = isRunning ? 'running' : statusText;
        if (failed)
            st.style.color = 'var(--err)';
        head.appendChild(hLeft);
        head.appendChild(st);
        card.appendChild(head);
        if (outputText) {
            const out = document.createElement('div');
            out.className = 'tool-out';
            out.textContent = String(outputText).slice(0, 480);
            card.appendChild(out);
        }
        return { card, statusEl: st, dotEl: sDot };
    }
    function renderActionsRow() {
        if (!rawText.trim())
            return;
        actionsRow.textContent = '';
        actionsRow.style.display = 'flex';
        const effectiveSessionId = turnSessionId || state.sessionId || null;
        const effectiveFeedbackIdx = turnSourceMessageIndex !== null ? turnSourceMessageIndex : turnDisplayIndex;
        const copyBtn = createIconActionButton({
            icon: 'copy',
            label: 'Copy response',
            action: 'copy',
            onClick: () => copyText(rawText, copyBtn)
        });
        const likeBtn = createIconActionButton({
            icon: currentFeedback === 'up' ? 'thumbsUpFilled' : 'thumbsUp',
            label: currentFeedback === 'up' ? 'Remove positive feedback' : 'Helpful response',
            action: 'like',
            active: currentFeedback === 'up',
            activeKind: 'positive',
            onClick: () => {
                const next = currentFeedback === 'up' ? null : 'up';
                currentFeedback = next;
                if (next)
                    turn.dataset.hasFeedback = 'true';
                else
                    delete turn.dataset.hasFeedback;
                renderActionsRow();
                announceStatus(next === 'up' ? 'Marked response helpful.' : 'Cleared feedback.');
                if (effectiveSessionId && effectiveFeedbackIdx !== null) {
                    void callbacks.submitFeedback(effectiveSessionId, effectiveFeedbackIdx, next).then((saved) => {
                        if (saved !== currentFeedback) {
                            currentFeedback = saved;
                            if (saved)
                                turn.dataset.hasFeedback = 'true';
                            else
                                delete turn.dataset.hasFeedback;
                            renderActionsRow();
                        }
                    });
                }
            }
        });
        const dislikeBtn = createIconActionButton({
            icon: currentFeedback === 'down' ? 'thumbsDownFilled' : 'thumbsDown',
            label: currentFeedback === 'down' ? 'Remove negative feedback' : 'Not helpful',
            action: 'dislike',
            active: currentFeedback === 'down',
            activeKind: 'negative',
            onClick: () => {
                const next = currentFeedback === 'down' ? null : 'down';
                currentFeedback = next;
                if (next)
                    turn.dataset.hasFeedback = 'true';
                else
                    delete turn.dataset.hasFeedback;
                renderActionsRow();
                announceStatus(next === 'down' ? 'Marked response not helpful.' : 'Cleared feedback.');
                if (effectiveSessionId && effectiveFeedbackIdx !== null) {
                    void callbacks.submitFeedback(effectiveSessionId, effectiveFeedbackIdx, next).then((saved) => {
                        if (saved !== currentFeedback) {
                            currentFeedback = saved;
                            if (saved)
                                turn.dataset.hasFeedback = 'true';
                            else
                                delete turn.dataset.hasFeedback;
                            renderActionsRow();
                        }
                    });
                }
            }
        });
        const forkBtn = createIconActionButton({
            icon: 'fork',
            label: effectiveSessionId ? 'Fork conversation from here' : 'Fork available after session saves',
            action: 'fork',
            disabled: !effectiveSessionId,
            onClick: () => {
                if (!effectiveSessionId)
                    return;
                forkBtn.disabled = true;
                forkBtn.setAttribute('aria-busy', 'true');
                void callbacks.forkConversation(effectiveSessionId, turnSourceMessageIndex).finally(() => {
                    forkBtn.disabled = false;
                    forkBtn.removeAttribute('aria-busy');
                });
            }
        });
        const canRewindTurn = Boolean(effectiveSessionId && (turnSourceMessageIndex !== null || turnUserSourceMessageIndex !== null));
        const hasLaterTurns = () => {
            let sib = turn.nextElementSibling;
            while (sib) {
                if (sib.classList.contains('turn'))
                    return true;
                sib = sib.nextElementSibling;
            }
            return false;
        };
        const rewindBtn = createIconActionButton({
            icon: 'undo',
            label: canRewindTurn ? 'Undo or rewind conversation here' : 'Rewind available after session saves',
            action: 'rewind',
            disabled: !canRewindTurn,
            onClick: () => {
                if (!effectiveSessionId)
                    return;
                const laterExists = hasLaterTurns();
                if (laterExists && turnSourceMessageIndex !== null) {
                    void openTurnRewindPopover(rewindBtn, {
                        sessionId: effectiveSessionId,
                        title: 'Rewind to this reply',
                        subtitleFallback: 'Removes later turns after this reply.',
                        request: { upToMessageIndex: turnSourceMessageIndex }
                    });
                    return;
                }
                const beforeIdx = turnUserSourceMessageIndex !== null
                    ? turnUserSourceMessageIndex
                    : (turnSourceMessageIndex !== null ? Math.max(0, turnSourceMessageIndex - 1) : null);
                if (beforeIdx === null)
                    return;
                void openTurnRewindPopover(rewindBtn, {
                    sessionId: effectiveSessionId,
                    title: 'Undo this turn',
                    subtitleFallback: 'Removes this turn and restores your prompt.',
                    request: { beforeMessageIndex: beforeIdx }
                });
            }
        });
        actionsRow.appendChild(copyBtn);
        actionsRow.appendChild(likeBtn);
        actionsRow.appendChild(dislikeBtn);
        actionsRow.appendChild(forkBtn);
        actionsRow.appendChild(rewindBtn);
        if (promptForRetry) {
            const retryBtn = createIconActionButton({
                icon: 'retry',
                label: 'Regenerate response',
                action: 'retry',
                onClick: () => { void callbacks.submitPrompt(promptForRetry, []); }
            });
            actionsRow.appendChild(retryBtn);
        }
        const isPanelActive = Boolean(dom.appEl?.classList.contains('studio-open') && state.activeResponsePanelTurnId === turnPanelId);
        const canvasBtn = createIconActionButton({
            icon: 'canvas',
            label: isPanelActive ? 'Close side panel' : 'Open in side panel',
            action: 'canvas',
            active: isPanelActive,
            onClick: () => callbacks.toggleResponsePanel(turnPanelId, rawText)
        });
        canvasBtn.dataset.action = 'canvas';
        canvasBtn.dataset.turnPanelId = turnPanelId;
        canvasBtn.classList.toggle('is-panel-open', isPanelActive);
        actionsRow.appendChild(canvasBtn);
    }
    return {
        setActivity(active, label) {
            if (isRestored)
                return;
            const on = Boolean(active);
            liveRow.classList.toggle('is-active', on);
            if (label) {
                liveBasePhase = humanizeLivenessText(label);
                syncLiveClockDisplay();
            }
            if (!on && liveClockTimer) {
                clearInterval(liveClockTimer);
                liveClockTimer = null;
            }
        },
        setMessageMeta(meta) {
            if (meta.sessionId !== undefined && meta.sessionId !== null)
                turnSessionId = meta.sessionId;
            if (meta.displayIndex !== undefined && meta.displayIndex !== null)
                turnDisplayIndex = meta.displayIndex;
            if (meta.sourceMessageIndex !== undefined && meta.sourceMessageIndex !== null) {
                turnSourceMessageIndex = meta.sourceMessageIndex;
            }
            if (meta.userSourceMessageIndex !== undefined && meta.userSourceMessageIndex !== null) {
                turnUserSourceMessageIndex = meta.userSourceMessageIndex;
            }
            if (meta.feedback !== undefined) {
                currentFeedback = meta.feedback;
                if (meta.feedback)
                    turn.dataset.hasFeedback = 'true';
                else
                    delete turn.dataset.hasFeedback;
            }
            if (finishedRendering)
                renderActionsRow();
        },
        appendText(delta) {
            if (!delta)
                return;
            collapseThinkingOnProse();
            const { smoother } = ensureActiveProseSegment(activeStreamId);
            activeSegmentText += delta;
            syncCombinedRawText();
            smoother.push(delta);
        },
        setText(full, streaming, streamId) {
            const nextText = String(full || '');
            if (!nextText && !activeProseEl)
                return;
            if (nextText)
                collapseThinkingOnProse();
            const resolved = resolveCumulativeProseUpdate({
                incoming: nextText,
                streaming,
                streamId,
                hasActiveSegment: Boolean(activeProseEl),
                activeSegmentText,
                committedSegments,
                state: cumulativeProseState
            });
            if (resolved.flushOnly) {
                activeProseSmoother?.flush();
                return;
            }
            if (resolved.skip)
                return;
            if (resolved.sealFirst)
                sealActiveProseSegment();
            const { smoother } = ensureActiveProseSegment(streamId);
            activeSegmentText = resolved.segmentText;
            syncCombinedRawText();
            smoother.setFull(resolved.segmentText, Boolean(streaming));
        },
        updateReasoning(ev) {
            markOutputArrived();
            if (!reasonCard) {
                reasonStartedAt = Date.now();
                reasonCard = createCollapsibleCard(isRestored ? 'Thought process' : 'Thinking', false, ev.streaming ? 'thinking' : 'done');
                reasonCard.root.classList.add('reason-card');
                reasonCard.setActive(Boolean(ev.streaming && !isRestored));
                reasonBody = document.createElement('div');
                reasonBody.className = 'reason-body';
                reasonCard.inner.appendChild(reasonBody);
                eventsSlot.prepend(reasonCard.root);
            }
            if (typeof ev.content === 'string' && ev.content.length >= reasoningText.length) {
                reasoningText = ev.content;
                reasonSmoother.setFull(reasoningText, Boolean(ev.streaming && !isRestored));
            }
            else if (typeof ev.delta === 'string') {
                reasoningText += ev.delta;
                reasonSmoother.push(ev.delta);
            }
            if (isRestored) {
                reasonCard.labelEl.textContent = 'Thought process';
                reasonCard.setActive(false);
                reasonCard.dot.className = 'status-dot done';
                reasonCard.setPreview(latestThoughtPreviewLine(reasoningText, false), false);
            }
            else if (!ev.streaming) {
                const ms = typeof ev.elapsedMs === 'number' ? ev.elapsedMs : (Date.now() - reasonStartedAt);
                reasonCard.labelEl.textContent = formatThoughtDuration(ms);
                reasonCard.setActive(false);
                reasonCard.dot.className = 'status-dot done';
                reasonCard.setPreview(latestThoughtPreviewLine(reasoningText, false), false);
            }
            scrollToBottom(false);
        },
        renderRestoredBlocks(blocks) {
            const allTextParts = [];
            for (const blk of blocks) {
                if (blk.kind === 'reasoning' && blk.content) {
                    const rc = createCollapsibleCard('Thought process', false, 'done');
                    rc.setPreview(latestThoughtPreviewLine(blk.content, false), false);
                    const rb = document.createElement('div');
                    rb.className = 'reason-body';
                    rb.textContent = blk.content;
                    rc.inner.appendChild(rb);
                    eventsSlot.appendChild(rc.root);
                }
                else if (blk.kind === 'steps' && Array.isArray(blk.steps) && blk.steps.length > 0) {
                    const kinds = blk.steps.map((s) => classifyStepKind(s.tool));
                    const label = summarizeTimelineSteps(kinds, blk.steps.length, false, 0, true);
                    const tc = createCollapsibleCard(label, false, blk.steps.some((s) => s.status === 'failed') ? 'failed' : 'done');
                    const sw = document.createElement('div');
                    sw.className = 'timeline-steps';
                    for (const st of blk.steps) {
                        const rowObj = buildStepRow(st.tool || 'step', st.target || '', st.status === 'failed' ? 'failed' : 'done', st.status === 'failed', st.output || '');
                        sw.appendChild(rowObj.card);
                    }
                    tc.inner.appendChild(sw);
                    eventsSlot.appendChild(tc.root);
                }
                else if (blk.kind === 'artifacts' && Array.isArray(blk.artifacts) && blk.artifacts.length > 0) {
                    for (const art of blk.artifacts) {
                        if (isInternalScratchArtifactPath(art.path))
                            continue;
                        const rel = toClientWorkspaceRelativePath(art.path);
                        if (!rel || isInternalScratchArtifactPath(rel))
                            continue;
                        artifactEntries.set(rel, {
                            key: rel,
                            path: rel,
                            isWorkspaceFile: true,
                            operation: art.operation || 'Editing',
                            phase: art.status === 'failed' ? 'failed' : 'done',
                            fullCode: '',
                            snippetTail: '',
                            lineCount: typeof art.lines === 'number' ? art.lines : null,
                            existsOnDisk: art.existsOnDisk !== false
                        });
                    }
                    renderArtifactDeck();
                }
                else if (blk.kind === 'text' && blk.content) {
                    let blockText = blk.content;
                    if (allTextParts.length > 0) {
                        const matchedEnd = matchNormalizedPrefixEnd(blockText, allTextParts.join('\n\n'));
                        if (matchedEnd >= 0) {
                            blockText = blockText.slice(matchedEnd).trim();
                        }
                    }
                    if (!blockText)
                        continue;
                    allTextParts.push(blockText);
                    const seg = document.createElement('div');
                    seg.className = 'assistant-prose';
                    renderMarkdownInto(seg, blockText, false);
                    eventsSlot.appendChild(seg);
                }
            }
            rawText = allTextParts.join('\n\n');
        },
        updatePlan(ev) {
            const items = Array.isArray(ev.plan) ? ev.plan : [];
            if (items.length === 0)
                return;
            if (!planCard) {
                planCard = document.createElement('div');
                planCard.className = 'plan-card';
                eventsSlot.appendChild(planCard);
            }
            planCard.textContent = '';
            const doneCount = items.filter((s) => s.status === 'completed').length;
            const head = document.createElement('div');
            head.className = 'plan-head';
            const left = document.createElement('span');
            left.textContent = ev.explanation || 'Execution Plan';
            const right = document.createElement('span');
            right.textContent = `${doneCount}/${items.length}`;
            head.appendChild(left);
            head.appendChild(right);
            planCard.appendChild(head);
            for (const s of items) {
                const line = document.createElement('div');
                const st = String(s.status || 'pending');
                line.className = `plan-step${st === 'completed' ? ' done' : st === 'in_progress' ? ' active' : ''}`;
                const ic = document.createElement('span');
                ic.className = 'step-icon';
                ic.textContent = st === 'completed' ? '✓' : st === 'in_progress' ? '●' : '○';
                const txt = document.createElement('span');
                txt.textContent = s.text || s.step || '';
                line.appendChild(ic);
                line.appendChild(txt);
                planCard.appendChild(line);
            }
            updateThreadSpacer();
            scrollToBottom(false);
        },
        addStepStart(ev) {
            markOutputArrived();
            sealActiveProseSegment();
            ensureTimeline();
            stepCount += 1;
            runningSteps += 1;
            stepKinds.push(classifyStepKind(ev.tool));
            const targetStr = summarizeToolTarget(ev.args);
            const built = buildStepRow(ev.tool || 'tool', targetStr, 'running', false, '');
            timelineStepsEl?.appendChild(built.card);
            if (timelineStepsEl)
                timelineStepsEl.scrollTop = timelineStepsEl.scrollHeight;
            const key = ev.toolCallId || (`${ev.tool || 'tool'}:${stepCount}`);
            toolCards.set(key, { card: built.card, status: built.statusEl, dot: built.dotEl, startedAt: Date.now() });
            refreshTimelineHeader(false);
            setLiveness(true, humanizeToolLabel(ev.tool));
            scrollToBottom(false);
        },
        addStepEnd(ev, failed) {
            ensureTimeline();
            if (runningSteps > 0)
                runningSteps -= 1;
            const key = ev.toolCallId || '';
            const entry = key ? toolCards.get(key) : null;
            const resObj = ev.result && typeof ev.result === 'object' ? ev.result : null;
            const rawOut = ev.error || ev.summary || (typeof ev.output === 'string' ? ev.output : '')
                || (resObj && typeof resObj.output === 'string' ? resObj.output : '')
                || (resObj && typeof resObj.message === 'string' ? resObj.message : '');
            if (!entry) {
                stepCount += 1;
                stepKinds.push(classifyStepKind(ev.tool));
                const built = buildStepRow(ev.tool || 'tool', '', failed ? 'failed' : 'done', failed, rawOut);
                timelineStepsEl?.appendChild(built.card);
            }
            else {
                const elapsed = Math.max(1, Date.now() - entry.startedAt);
                const dur = elapsed >= 1000 ? `${(elapsed / 1000).toFixed(1)}s` : `${elapsed}ms`;
                entry.status.textContent = failed ? `failed · ${dur}` : dur;
                entry.dot.className = `status-dot ${failed ? 'failed' : 'done'}`;
                entry.card.classList.remove('is-running');
                entry.card.classList.add(failed ? 'is-failed' : 'is-done');
                if (failed)
                    entry.status.style.color = 'var(--err)';
                if (rawOut) {
                    const out = document.createElement('div');
                    out.className = 'tool-out';
                    out.textContent = String(rawOut).slice(0, 480);
                    entry.card.appendChild(out);
                }
            }
            if (timelineStepsEl)
                timelineStepsEl.scrollTop = timelineStepsEl.scrollHeight;
            refreshTimelineHeader(false);
            scrollToBottom(false);
        },
        addNativeStep(ev, failed) {
            const actionName = String(ev.actionName || '').trim();
            const detail = String(ev.detail || '').trim();
            const msg = String(ev.message || '').trim();
            if (actionName === 'true' || actionName === ':' || detail === 'true' || detail === ':')
                return;
            if (!actionName && (!msg || /(?:^|\s)(?:true|:)$/.test(msg)))
                return;
            markOutputArrived();
            sealActiveProseSegment();
            ensureTimeline();
            stepCount += 1;
            const cleanAction = actionName.replace(/^causyne[-_]browser[_:]/i, '');
            stepKinds.push(classifyStepKind(cleanAction));
            const cleanDetail = detail && !/^https?:\/\//i.test(detail)
                ? (toClientWorkspaceRelativePath(detail) || detail)
                : detail;
            const cleanMsg = msg.replace(/^acp\/[a-z0-9._-]+\s+/i, '').replace(/^causyne[-_]browser[_:]/i, '');
            const built = buildStepRow(cleanAction || 'step', cleanDetail || (cleanMsg && cleanMsg !== cleanAction ? cleanMsg : ''), failed ? 'failed' : 'done', failed, '');
            timelineStepsEl?.appendChild(built.card);
            if (timelineStepsEl)
                timelineStepsEl.scrollTop = timelineStepsEl.scrollHeight;
            refreshTimelineHeader(false);
            scrollToBottom(false);
        },
        upsertCodeProgress(ev) {
            markOutputArrived();
            const rawPath = typeof ev.path === 'string' ? ev.path.trim() : '';
            if (rawPath && isInternalScratchArtifactPath(rawPath))
                return;
            const normPath = rawPath ? toClientWorkspaceRelativePath(rawPath) : '';
            if (normPath && isInternalScratchArtifactPath(normPath))
                return;
            const isModelDraft = ev.id === 'model-draft' || (!normPath && ev.phase === 'draft');
            // Drop transient model-draft card once a real workspace file card arrives.
            if (!isModelDraft && artifactEntries.has('model-draft')) {
                artifactEntries.delete('model-draft');
            }
            if (!normPath && !isModelDraft)
                return;
            const key = isModelDraft ? 'model-draft' : normPath;
            const prev = artifactEntries.get(key);
            const operation = prev?.operation === 'Creating' && ev.operation === 'Editing'
                ? 'Creating'
                : (ev.operation || prev?.operation || (isModelDraft ? 'Drafting' : 'Updating'));
            const phase = ev.phase || 'working';
            const isFullCode = ev.codeScope === 'full' || (ev.codeScope !== 'patch' && operation === 'Creating');
            let fullCode = prev?.fullCode || '';
            let snippetTail = prev?.snippetTail || '';
            if (typeof ev.code === 'string' && ev.code.length > 0) {
                if (isFullCode)
                    fullCode = ev.code;
                snippetTail = ev.code;
            }
            let lineCount = prev?.lineCount ?? null;
            if (typeof ev.fileLineCount === 'number' && Number.isFinite(ev.fileLineCount) && ev.fileLineCount > 0) {
                lineCount = Math.round(ev.fileLineCount);
            }
            else if (isFullCode && fullCode) {
                lineCount = countLinesClean(fullCode);
            }
            artifactEntries.set(key, {
                key,
                path: isModelDraft ? 'draft-snippet' : normPath,
                isWorkspaceFile: !isModelDraft,
                operation,
                phase,
                fullCode,
                snippetTail: phase === 'done' || phase === 'failed' ? '' : snippetTail,
                lineCount,
                existsOnDisk: operation !== 'Removing'
            });
            renderArtifactDeck();
            updateThreadSpacer();
            scrollToBottom(false);
        },
        upsertUiSurface(ev) {
            const surfaceId = typeof ev.surfaceId === 'string' ? ev.surfaceId.trim() : '';
            if (!surfaceId || surfaceId === 'artifact-deck' || surfaceId === 'server-launch')
                return;
            const components = Array.isArray(ev.components) ? ev.components : [];
            const existing = dynamicSurfaces.get(surfaceId);
            if (existing) {
                if (components.length > 0)
                    existing.upsertComponents(components);
                if (ev.dataModel && typeof ev.dataModel === 'object') {
                    existing.updateData('/', ev.dataModel);
                }
            }
            else if (components.length > 0) {
                const spec = {
                    surfaceId,
                    rootId: typeof ev.rootId === 'string' && ev.rootId.trim() ? ev.rootId.trim() : 'root',
                    catalogId: 'causyne:studio/v1',
                    components,
                    ...(ev.dataModel && typeof ev.dataModel === 'object' ? { dataModel: ev.dataModel } : {})
                };
                const mounted = mountUiSurface(spec, handleSurfaceAction);
                dynamicSurfaces.set(surfaceId, mounted);
                surfacesSlot.appendChild(mounted.root);
            }
            markOutputArrived();
            updateThreadSpacer();
            scrollToBottom(false);
        },
        updateUiSurfaceData(surfaceId, pointerPath, value) {
            const mounted = dynamicSurfaces.get(surfaceId);
            if (mounted)
                mounted.updateData(pointerPath, value);
        },
        deleteUiSurface(surfaceId) {
            const mounted = dynamicSurfaces.get(surfaceId);
            if (mounted) {
                mounted.dispose();
                dynamicSurfaces.delete(surfaceId);
            }
        },
        addApproval(ev) {
            const box = document.createElement('div');
            box.className = 'approval-card';
            const top = document.createElement('div');
            top.className = 'approval-top';
            const text = document.createElement('span');
            text.className = 'approval-text';
            text.textContent = `Allow ${ev.tool || 'tool'}?`;
            const btns = document.createElement('div');
            btns.className = 'approval-actions';
            const yes = document.createElement('button');
            yes.type = 'button';
            yes.className = 'btn-primary';
            yes.textContent = 'Allow';
            const always = document.createElement('button');
            always.type = 'button';
            always.className = 'btn-ghost';
            always.textContent = 'Always allow';
            const no = document.createElement('button');
            no.type = 'button';
            no.className = 'btn-danger';
            no.textContent = 'Deny';
            const decide = async (approved, remember) => {
                yes.disabled = true;
                always.disabled = true;
                no.disabled = true;
                await fetch(apiUrl('/api/approve'), {
                    method: 'POST',
                    headers: authHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify({
                        sessionId: state.sessionId || undefined,
                        toolCallId: ev.toolCallId,
                        approved,
                        remember: Boolean(remember),
                        tool: ev.tool || ''
                    })
                });
                text.textContent = (approved ? (remember ? 'Always allowed ' : 'Allowed ') : 'Denied ') + (ev.tool || 'tool');
                btns.textContent = '';
                const badge = document.createElement('span');
                badge.className = 'pop-sub';
                badge.textContent = approved ? (remember ? 'Always allowed' : 'Allowed') : 'Denied';
                if (!approved)
                    badge.style.color = 'var(--err)';
                btns.appendChild(badge);
            };
            yes.addEventListener('click', () => { void decide(true, false); });
            always.addEventListener('click', () => { void decide(true, true); });
            no.addEventListener('click', () => { void decide(false, false); });
            btns.appendChild(yes);
            btns.appendChild(always);
            btns.appendChild(no);
            top.appendChild(text);
            top.appendChild(btns);
            box.appendChild(top);
            if (ev.args && typeof ev.args === 'object' && Object.keys(ev.args).length > 0) {
                const pre = document.createElement('pre');
                pre.className = 'approval-args';
                try {
                    pre.textContent = JSON.stringify(ev.args, null, 2).slice(0, 600);
                }
                catch { /* ignore */ }
                box.appendChild(pre);
            }
            eventsSlot.appendChild(box);
            setLiveness(true, `Waiting for approval · ${ev.tool || 'tool'}`);
            scrollToBottom(true);
        },
        addDecision(reqObj) {
            if (!reqObj || typeof reqObj !== 'object')
                return;
            const reqId = String(reqObj.id || '');
            if (reqId && decisionCards.has(reqId))
                return;
            markOutputArrived();
            const mounted = mountDecisionCard(reqObj, async (payload) => {
                setLiveness(true, payload.skipped ? 'Continuing...' : 'Applying decision...');
                await fetch(apiUrl('/api/decision'), {
                    method: 'POST',
                    headers: authHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify({
                        sessionId: state.sessionId || undefined,
                        requestId: payload.requestId,
                        optionId: payload.optionId,
                        ...(payload.selectedOptionIds ? { selectedOptionIds: payload.selectedOptionIds } : {}),
                        label: payload.label,
                        custom: payload.custom,
                        ...(payload.skipped ? { skipped: true } : {}),
                        ...(payload.answers ? { answers: payload.answers } : {})
                    })
                }).catch(() => { });
                updateThreadSpacer();
            });
            decisionCards.set(mounted.requestId, mounted);
            eventsSlot.appendChild(mounted.root);
            setLiveness(true, 'Waiting for your decision...');
            updateThreadSpacer();
            scrollToBottom(true);
        },
        resolveDecisionCard(requestId, answer) {
            const card = requestId ? decisionCards.get(requestId) : [...decisionCards.values()].pop();
            if (!card)
                return;
            card.settle(answer);
            updateThreadSpacer();
        },
        addNotice(msg) {
            const card = document.createElement('div');
            card.className = 'tool-card';
            card.textContent = msg;
            eventsSlot.appendChild(card);
            updateThreadSpacer();
            scrollToBottom(false);
        },
        addError(msg, retryText, code, resumable) {
            const err = document.createElement('div');
            err.className = code === 'DAILY_LIMIT_REACHED' ? 'msg-upgrade' : 'msg-error';
            const txt = document.createElement('span');
            txt.textContent = msg;
            err.appendChild(txt);
            if (code === 'DAILY_LIMIT_REACHED') {
                const acts = document.createElement('div');
                acts.className = 'msg-upgrade-actions';
                const upgBtn = document.createElement('button');
                upgBtn.type = 'button';
                upgBtn.className = 'btn-primary';
                upgBtn.textContent = 'Upgrade to Pro';
                upgBtn.addEventListener('click', () => callbacks.openSettingsForUpgrade());
                acts.appendChild(upgBtn);
                err.appendChild(acts);
            }
            else {
                const targetRetry = retryText || promptForRetry;
                const hasProgress = Boolean(resumable
                    || stepCount > 0
                    || allTimelineCards.length > 0
                    || artifactEntries.size > 0
                    || planCard
                    || committedSegments.length > 0
                    || activeSegmentText.trim().length > 0);
                const canResume = Boolean(hasProgress && (turnSessionId || state.sessionId));
                if (targetRetry || canResume) {
                    const acts = document.createElement('div');
                    acts.className = 'msg-error-actions';
                    if (canResume) {
                        const resumeBtn = document.createElement('button');
                        resumeBtn.type = 'button';
                        resumeBtn.className = 'btn-primary';
                        resumeBtn.textContent = 'Resume';
                        resumeBtn.title = 'Continue from where the task stopped without restarting completed work';
                        resumeBtn.addEventListener('click', () => {
                            err.remove();
                            void callbacks.resumeTask(targetRetry || '');
                        });
                        acts.appendChild(resumeBtn);
                    }
                    if (targetRetry) {
                        const btn = document.createElement('button');
                        btn.type = 'button';
                        btn.className = 'btn-ghost';
                        btn.textContent = canResume ? 'Restart' : 'Retry';
                        btn.title = canResume ? 'Start the prompt over from the beginning' : 'Retry prompt';
                        btn.addEventListener('click', () => {
                            err.remove();
                            void callbacks.submitPrompt(targetRetry, []);
                        });
                        acts.appendChild(btn);
                    }
                    err.appendChild(acts);
                }
            }
            errorSlot.appendChild(err);
            announceAlert(msg);
            updateThreadSpacer();
            scrollToBottom(true);
        },
        addInterrupted(msg, retryText, resumable) {
            if (interruptedShown)
                return;
            interruptedShown = true;
            const box = document.createElement('div');
            box.className = 'msg-interrupted';
            const txt = document.createElement('span');
            txt.textContent = msg || 'Causyne\u2019s response was interrupted.';
            box.appendChild(txt);
            const targetRetry = retryText || promptForRetry;
            const hasProgress = Boolean(resumable
                || stepCount > 0
                || allTimelineCards.length > 0
                || artifactEntries.size > 0
                || planCard
                || committedSegments.length > 0
                || activeSegmentText.trim().length > 0);
            const canResume = Boolean(hasProgress && (turnSessionId || state.sessionId));
            if (targetRetry || canResume) {
                const acts = document.createElement('div');
                acts.className = 'msg-interrupted-actions';
                const contBtn = document.createElement('button');
                contBtn.type = 'button';
                contBtn.className = 'btn-primary';
                contBtn.textContent = 'Continue';
                contBtn.title = canResume ? 'Continue from where the task stopped' : 'Retry prompt';
                contBtn.addEventListener('click', () => {
                    box.remove();
                    if (canResume) {
                        void callbacks.resumeTask(targetRetry || '');
                    }
                    else if (targetRetry) {
                        void callbacks.submitPrompt(targetRetry, []);
                    }
                });
                acts.appendChild(contBtn);
                if (canResume && targetRetry) {
                    const restartBtn = document.createElement('button');
                    restartBtn.type = 'button';
                    restartBtn.className = 'btn-ghost';
                    restartBtn.textContent = 'Restart';
                    restartBtn.title = 'Start the prompt over from the beginning';
                    restartBtn.addEventListener('click', () => {
                        box.remove();
                        void callbacks.submitPrompt(targetRetry, []);
                    });
                    acts.appendChild(restartBtn);
                }
                box.appendChild(acts);
            }
            errorSlot.appendChild(box);
            updateThreadSpacer();
            scrollToBottom(false);
        },
        finish() {
            finishedRendering = true;
            if (liveClockTimer) {
                clearInterval(liveClockTimer);
                liveClockTimer = null;
            }
            row.classList.remove('is-streaming');
            row.classList.remove('is-awaiting');
            liveRow.classList.remove('is-active');
            reasonSmoother.flush();
            sealActiveProseSegment();
            if (reasonCard && !isRestored) {
                reasonCard.setActive(false);
                reasonCard.dot.className = 'status-dot done';
                reasonCard.labelEl.textContent = formatThoughtDuration(Date.now() - reasonStartedAt);
                reasonCard.setPreview(latestThoughtPreviewLine(reasoningText, false), false);
                if (!reasonCard.wasUserToggled())
                    reasonCard.setOpen(false, false);
            }
            if (artifactEntries.has('model-draft')) {
                artifactEntries.delete('model-draft');
                renderArtifactDeck();
            }
            syncLoopbackButtons();
            refreshTimelineHeader(true);
            for (const tc of allTimelineCards) {
                tc.setActive(false);
                if (!tc.wasUserToggled())
                    tc.setOpen(false, false);
            }
            for (const card of decisionCards.values()) {
                card.dispose();
            }
            renderActionsRow();
            updateThreadSpacer();
        }
    };
}

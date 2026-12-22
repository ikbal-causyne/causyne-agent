import { announceStatus, dom } from './dom.js';
import { apiUrl, authHeaders, state, updateComposerMetrics } from './state.js';
let callbacks = {
    submitPrompt: async () => { },
    stopActiveRun: async () => { },
    runCliCommand: async () => { }
};
export function configureComposerCallbacks(cbs) {
    callbacks = cbs;
}
export function formatInlineChipLabel(ref) {
    const shortFile = ref.path ? (ref.path.split(/[\\/]/).pop() || ref.path) : 'Selection';
    if (ref.kind === 'element') {
        const sel = ref.selector || (ref.tag ? `<${ref.tag}>` : 'element');
        const shortSel = sel.length > 24 ? `${sel.slice(0, 23)}…` : sel;
        return ref.path ? `${shortFile} · ${shortSel}` : shortSel;
    }
    if (ref.startLine && ref.endLine && ref.endLine !== ref.startLine) {
        return `${shortFile}:L${ref.startLine}-L${ref.endLine}`;
    }
    if (ref.startLine)
        return `${shortFile}:L${ref.startLine}`;
    return shortFile;
}
export function renderAttachmentChips() {
    dom.composerChipsEl.textContent = '';
    const hasAny = state.attachments.length > 0 || state.inlineComments.length > 0;
    dom.composerChipsEl.classList.toggle('has-items', hasAny);
    for (const rel of state.attachments) {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.title = rel;
        const label = document.createElement('span');
        label.textContent = `@${rel}`;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.textContent = 'x';
        rm.setAttribute('aria-label', `Remove ${rel}`);
        rm.addEventListener('click', () => {
            state.attachments = state.attachments.filter((item) => item !== rel);
            renderAttachmentChips();
            updateComposerMetrics();
        });
        chip.appendChild(label);
        chip.appendChild(rm);
        dom.composerChipsEl.appendChild(chip);
    }
    for (const ref of state.inlineComments) {
        const chip = document.createElement('span');
        chip.className = `chip chip-inline chip-inline-${ref.kind}`;
        chip.dataset.commentId = ref.id;
        const tooltipLines = [
            ref.path ? `File: ${ref.path}` : '',
            ref.startLine ? `Lines: ${ref.startLine}${ref.endLine && ref.endLine !== ref.startLine ? `-${ref.endLine}` : ''}` : '',
            ref.selector ? `Element: ${ref.selector}` : '',
            ref.comment ? `Comment: ${ref.comment}` : '',
            `Snippet: ${ref.snippet.slice(0, 180)}`
        ].filter(Boolean);
        chip.title = tooltipLines.join('\n');
        const kindBadge = document.createElement('span');
        kindBadge.className = 'chip-inline-kind';
        kindBadge.textContent = ref.kind === 'element' ? 'UI' : (ref.kind === 'diff' ? 'Diff' : (ref.kind === 'text' ? 'Note' : 'Code'));
        chip.appendChild(kindBadge);
        const locSpan = document.createElement('span');
        locSpan.className = 'chip-inline-loc';
        locSpan.textContent = formatInlineChipLabel(ref);
        chip.appendChild(locSpan);
        if (ref.comment) {
            const noteSpan = document.createElement('span');
            noteSpan.className = 'chip-inline-note';
            noteSpan.textContent = ref.comment.length > 34 ? `"${ref.comment.slice(0, 33)}…"` : `"${ref.comment}"`;
            chip.appendChild(noteSpan);
        }
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.textContent = 'x';
        rm.setAttribute('aria-label', `Remove ${formatInlineChipLabel(ref)}`);
        rm.addEventListener('click', () => {
            state.inlineComments = state.inlineComments.filter((item) => item.id !== ref.id);
            renderAttachmentChips();
            updateComposerMetrics();
        });
        chip.appendChild(rm);
        dom.composerChipsEl.appendChild(chip);
    }
}
export function attachWorkspaceFile(relPath) {
    if (!relPath || state.attachments.includes(relPath))
        return;
    if (state.attachments.length >= 6) {
        announceStatus('Maximum of 6 file attachments reached.');
        return;
    }
    state.attachments.push(relPath);
    renderAttachmentChips();
    updateComposerMetrics();
    dom.promptInput.focus();
}
export function addInlineCommentRef(ref) {
    if (!ref || !ref.snippet.trim())
        return;
    if (state.inlineComments.length >= 8) {
        state.inlineComments = state.inlineComments.slice(-7);
    }
    state.inlineComments.push(ref);
    if (ref.path && !state.attachments.includes(ref.path) && state.attachments.length < 6) {
        state.attachments.push(ref.path);
    }
    renderAttachmentChips();
    updateComposerMetrics();
    dom.promptInput.focus();
}
function applySlashChoice(cmdName) {
    dom.promptInput.value = `/${cmdName} `;
    state.mentionItems = [];
    state.mentionStart = -1;
    dom.mentionPopover.classList.remove('open');
    updateComposerMetrics();
    dom.promptInput.focus();
}
function applyMentionChoice(relPath) {
    const pos = dom.promptInput.selectionStart;
    attachWorkspaceFile(relPath);
    if (!state.attachments.includes(relPath))
        return;
    if (state.mentionStart >= 0 && pos >= state.mentionStart) {
        dom.promptInput.setRangeText('', state.mentionStart, pos, 'start');
    }
    state.mentionItems = [];
    state.mentionStart = -1;
    dom.mentionPopover.classList.remove('open');
    updateComposerMetrics();
}
function renderMentionList() {
    dom.mentionPopover.textContent = '';
    if (state.mentionItems.length === 0) {
        dom.mentionPopover.classList.remove('open');
        return;
    }
    dom.mentionPopover.classList.add('open');
    state.mentionItems.forEach((item, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `mention-item${idx === state.mentionIndex ? ' selected' : ''}`;
        if (state.mentionMode === 'command') {
            const cmdName = item.name || '';
            btn.textContent = `/${cmdName}${item.description ? ` · ${item.description.slice(0, 62)}` : ''}`;
            btn.addEventListener('click', () => applySlashChoice(cmdName));
        }
        else {
            const filePath = item.path || '';
            btn.textContent = `@${filePath}`;
            btn.addEventListener('click', () => applyMentionChoice(filePath));
        }
        dom.mentionPopover.appendChild(btn);
    });
    dom.mentionPopover.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
}
let mentionFetchSeq = 0;
let mentionAbort = null;
function cancelPendingMentionFetch() {
    mentionFetchSeq += 1;
    if (mentionAbort) {
        try {
            mentionAbort.abort();
        }
        catch { /* ignore */ }
        mentionAbort = null;
    }
}
async function checkAtMention() {
    const val = dom.promptInput.value || '';
    const trimmedLeft = val.trimStart();
    if (trimmedLeft.startsWith('/') && !trimmedLeft.includes(' ') && state.cliCommands.length > 0) {
        cancelPendingMentionFetch();
        const q = trimmedLeft.slice(1).toLowerCase();
        state.mentionMode = 'command';
        const prefixHits = state.cliCommands.filter((c) => c.name.toLowerCase().startsWith(q));
        const nameHits = state.cliCommands.filter((c) => {
            const n = c.name.toLowerCase();
            return !n.startsWith(q) && n.includes(q);
        });
        const descHits = state.cliCommands.filter((c) => {
            const n = c.name.toLowerCase();
            return !n.includes(q) && (c.description || '').toLowerCase().includes(q);
        });
        state.mentionItems = prefixHits.concat(nameHits, descHits).slice(0, 10);
        state.mentionIndex = 0;
        renderMentionList();
        return;
    }
    const pos = dom.promptInput.selectionStart;
    const before = val.slice(0, pos);
    const atIdx = before.lastIndexOf('@');
    if (atIdx < 0 || (atIdx > 0 && !/\s/.test(before[atIdx - 1] || ''))) {
        cancelPendingMentionFetch();
        state.mentionItems = [];
        state.mentionStart = -1;
        dom.mentionPopover.classList.remove('open');
        return;
    }
    const query = before.slice(atIdx + 1);
    if (/\s/.test(query)) {
        cancelPendingMentionFetch();
        state.mentionItems = [];
        dom.mentionPopover.classList.remove('open');
        return;
    }
    cancelPendingMentionFetch();
    const seq = mentionFetchSeq;
    const controller = new AbortController();
    mentionAbort = controller;
    state.mentionMode = 'file';
    state.mentionItems = [];
    dom.mentionPopover.classList.remove('open');
    state.mentionStart = atIdx;
    const res = await fetch(apiUrl(`/api/files?q=${encodeURIComponent(query)}`), {
        headers: authHeaders(),
        signal: controller.signal
    }).catch(() => null);
    const data = res?.ok ? await res.json().catch(() => null) : null;
    if (mentionAbort === controller)
        mentionAbort = null;
    if (seq !== mentionFetchSeq || !data)
        return;
    state.mentionItems = (data.entries || []).filter((x) => x.type === 'file').slice(0, 8);
    state.mentionIndex = 0;
    renderMentionList();
}
export function bindComposerEvents() {
    dom.composerPill.addEventListener('click', (e) => {
        if (e.target === dom.composerPill)
            dom.promptInput.focus();
    });
    dom.promptInput.addEventListener('compositionstart', () => { state.isComposing = true; });
    dom.promptInput.addEventListener('compositionend', () => { state.isComposing = false; });
    dom.promptInput.addEventListener('input', () => {
        updateComposerMetrics();
        void checkAtMention();
    });
    dom.promptInput.addEventListener('keydown', (e) => {
        if (e.isComposing || state.isComposing || e.keyCode === 229)
            return;
        if (e.key === 'Enter' && e.altKey && (e.ctrlKey || e.metaKey))
            return;
        if (e.key === 'Escape' && (mentionAbort || dom.mentionPopover.classList.contains('open'))) {
            e.preventDefault();
            e.stopPropagation();
            cancelPendingMentionFetch();
            state.mentionItems = [];
            state.mentionStart = -1;
            dom.mentionPopover.classList.remove('open');
            return;
        }
        if (dom.mentionPopover.classList.contains('open') && state.mentionItems.length > 0) {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                state.mentionIndex = (state.mentionIndex + 1) % state.mentionItems.length;
                renderMentionList();
                return;
            }
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                state.mentionIndex = (state.mentionIndex - 1 + state.mentionItems.length) % state.mentionItems.length;
                renderMentionList();
                return;
            }
            if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
                e.preventDefault();
                const chosen = state.mentionItems[state.mentionIndex];
                if (chosen) {
                    if (state.mentionMode === 'command' && chosen.name)
                        applySlashChoice(chosen.name);
                    else if (chosen.path)
                        applyMentionChoice(chosen.path);
                }
                return;
            }
        }
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            dom.chatForm.requestSubmit();
        }
    });
    dom.chatForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const typedText = (dom.promptInput.value || '').trim();
        if (state.activeController) {
            if (typedText) {
                dom.promptInput.value = '';
                updateComposerMetrics();
                void fetch(apiUrl('/api/chat/steer'), {
                    method: 'POST',
                    headers: authHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify({
                        ...(state.sessionId ? { sessionId: state.sessionId } : {}),
                        message: typedText
                    })
                }).then(async (res) => {
                    if (res.ok) {
                        announceStatus('Sent live steering instruction to active run.');
                    }
                    else {
                        const err = await res.json().catch(() => null);
                        if (!dom.promptInput.value.trim()) {
                            dom.promptInput.value = typedText;
                            updateComposerMetrics();
                        }
                        announceStatus(err?.error || 'Could not steer active run.');
                    }
                }).catch(() => {
                    if (!dom.promptInput.value.trim()) {
                        dom.promptInput.value = typedText;
                        updateComposerMetrics();
                    }
                    announceStatus('Could not send steering instruction.');
                });
                return;
            }
            void callbacks.stopActiveRun();
            return;
        }
        const comments = state.inlineComments.slice();
        if (!typedText && comments.length === 0)
            return;
        const text = typedText || (comments.length === 1 && comments[0]?.comment
            ? comments[0].comment
            : `Apply the ${comments.length} attached inline review comment${comments.length === 1 ? '' : 's'} with full awareness of the referenced file${comments.length === 1 ? '' : 's'}.`);
        const toAttach = state.attachments.slice();
        cancelPendingMentionFetch();
        dom.mentionPopover.classList.remove('open');
        dom.promptInput.value = '';
        state.attachments = [];
        state.inlineComments = [];
        renderAttachmentChips();
        updateComposerMetrics();
        if (text.startsWith('/') && /^\/[a-z?][a-z0-9_-]*/i.test(text) && comments.length === 0) {
            void callbacks.runCliCommand(text, 'chat');
            return;
        }
        void callbacks.submitPrompt(text, toAttach, comments);
    });
    dom.sendBtn.addEventListener('click', (e) => {
        if (state.activeController) {
            e.preventDefault();
            void callbacks.stopActiveRun();
        }
    });
    dom.heroHelpBtn.addEventListener('click', () => {
        dom.promptInput.value = 'Inspect this local workspace and summarize its architecture and next steps.';
        updateComposerMetrics();
        dom.promptInput.focus();
    });
}

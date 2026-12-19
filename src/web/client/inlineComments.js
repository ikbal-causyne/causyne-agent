import { announceStatus, dom } from './dom.js';
let callbacks = {
    getActiveDocumentPath: () => '',
    addCommentToChat: () => { },
    sendCommentNow: async () => { }
};
let popoverEl = null;
let currentDraft = null;
let expandedMode = false;
let bound = false;
export function configureInlineCommentCallbacks(cbs) {
    callbacks = cbs;
}
function makeRefId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `ref-${crypto.randomUUID().slice(0, 8)}`;
    }
    return `ref-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}
export function formatLocationLabel(draft) {
    const shortFile = draft.path ? (draft.path.split(/[\\/]/).pop() || draft.path) : 'Selection';
    if (draft.kind === 'element') {
        const tagPart = draft.selector || (draft.tag ? `<${draft.tag}>` : 'Element');
        const shortSel = tagPart.length > 34 ? `${tagPart.slice(0, 33)}…` : tagPart;
        return draft.path ? `${shortFile} · ${shortSel}` : shortSel;
    }
    if (draft.startLine && draft.endLine && draft.endLine !== draft.startLine) {
        return `${shortFile}:L${draft.startLine}-L${draft.endLine}`;
    }
    if (draft.startLine) {
        return `${shortFile}:L${draft.startLine}`;
    }
    return shortFile;
}
function clampPopoverPosition(el, rect, expanded) {
    const margin = 12;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const popRect = el.getBoundingClientRect();
    const popW = popRect.width || (expanded ? 360 : 240);
    const popH = popRect.height || (expanded ? 190 : 38);
    let left = rect.left + (rect.width / 2) - (popW / 2);
    left = Math.max(margin, Math.min(vw - popW - margin, left));
    let top;
    if (expanded && rect.bottom + 12 + popH <= vh - margin) {
        top = rect.bottom + 12;
    }
    else {
        top = rect.top - popH - 10;
        if (top < 96 && rect.bottom + 12 + popH <= vh - margin) {
            top = rect.bottom + 12;
        }
        else if (top < margin) {
            top = Math.min(vh - popH - margin, rect.bottom + 10);
        }
    }
    top = Math.max(margin, Math.min(vh - popH - margin, top));
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
}
function ensurePopoverEl() {
    if (popoverEl && popoverEl.isConnected)
        return popoverEl;
    const el = document.createElement('div');
    el.id = 'inline-comment-popover';
    el.className = 'inline-comment-pop';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Selection actions');
    el.hidden = true;
    document.body.appendChild(el);
    popoverEl = el;
    return el;
}
export function isInlineCommentPopoverOpen() {
    return Boolean(popoverEl && !popoverEl.hidden);
}
export function hideInlineCommentPopover() {
    currentDraft = null;
    expandedMode = false;
    if (popoverEl) {
        popoverEl.hidden = true;
        popoverEl.classList.remove('is-expanded');
        popoverEl.textContent = '';
    }
}
function buildRefFromDraft(draft, commentText) {
    const cleanedComment = typeof commentText === 'string' ? commentText.trim().slice(0, 600) : '';
    return {
        id: makeRefId(),
        kind: draft.kind,
        path: draft.path,
        ...(draft.startLine ? { startLine: draft.startLine } : {}),
        ...(draft.endLine ? { endLine: draft.endLine } : {}),
        snippet: draft.snippet.slice(0, 1200),
        ...(cleanedComment ? { comment: cleanedComment } : {}),
        ...(draft.selector ? { selector: draft.selector } : {}),
        ...(draft.tag ? { tag: draft.tag } : {}),
        ...(draft.styles ? { styles: draft.styles } : {})
    };
}
function renderPopover() {
    const el = ensurePopoverEl();
    if (!currentDraft) {
        hideInlineCommentPopover();
        return;
    }
    const draft = currentDraft;
    el.textContent = '';
    el.hidden = false;
    el.classList.toggle('is-expanded', expandedMode);
    if (!expandedMode) {
        const bar = document.createElement('div');
        bar.className = 'inline-comment-bar';
        const loc = document.createElement('span');
        loc.className = 'inline-comment-loc';
        loc.textContent = formatLocationLabel(draft);
        loc.title = draft.path || '';
        bar.appendChild(loc);
        const commentBtn = document.createElement('button');
        commentBtn.type = 'button';
        commentBtn.className = 'cui-btn cui-btn-primary cui-btn-sm inline-comment-open-btn';
        commentBtn.textContent = 'Comment';
        commentBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            expandedMode = true;
            renderPopover();
        });
        bar.appendChild(commentBtn);
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'cui-btn cui-btn-secondary cui-btn-sm inline-comment-add-btn';
        addBtn.textContent = 'Add to Chat';
        addBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const ref = buildRefFromDraft(draft);
            hideInlineCommentPopover();
            callbacks.addCommentToChat(ref);
            announceStatus(`Added ${formatLocationLabel(draft)} to chat`);
        });
        bar.appendChild(addBtn);
        el.appendChild(bar);
        clampPopoverPosition(el, draft.anchorRect, false);
        return;
    }
    // Expanded inline comment card
    const box = document.createElement('div');
    box.className = 'inline-comment-box';
    const head = document.createElement('div');
    head.className = 'inline-comment-head';
    const headLeft = document.createElement('div');
    headLeft.className = 'inline-comment-head-left';
    const kindPill = document.createElement('span');
    kindPill.className = 'cui-badge cui-badge-lime';
    kindPill.textContent = draft.kind === 'element'
        ? 'Element'
        : (draft.kind === 'diff' ? 'Diff' : (draft.kind === 'text' ? 'Selection' : 'Code'));
    headLeft.appendChild(kindPill);
    const loc = document.createElement('span');
    loc.className = 'inline-comment-loc';
    loc.textContent = formatLocationLabel(draft);
    loc.title = draft.path || '';
    headLeft.appendChild(loc);
    head.appendChild(headLeft);
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'inline-comment-close';
    closeBtn.setAttribute('aria-label', 'Close comment');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => hideInlineCommentPopover());
    head.appendChild(closeBtn);
    box.appendChild(head);
    const quote = document.createElement('pre');
    quote.className = 'inline-comment-quote';
    const previewText = draft.snippet.length > 220 ? `${draft.snippet.slice(0, 219)}…` : draft.snippet;
    quote.textContent = previewText;
    box.appendChild(quote);
    if (draft.kind === 'element' && draft.styles && Object.keys(draft.styles).length > 0) {
        const styleMeta = document.createElement('div');
        styleMeta.className = 'inline-comment-styles';
        const summaryParts = Object.entries(draft.styles)
            .filter(([, v]) => Boolean(v))
            .slice(0, 5)
            .map(([k, v]) => `${k}: ${v}`);
        styleMeta.textContent = summaryParts.join(' · ');
        box.appendChild(styleMeta);
    }
    const textarea = document.createElement('textarea');
    textarea.className = 'inline-comment-input';
    textarea.rows = 2;
    textarea.placeholder = draft.kind === 'element'
        ? 'Describe the visual or behavior change for this element...'
        : 'Ask Causyne to change, explain, or refactor this selection...';
    box.appendChild(textarea);
    const foot = document.createElement('div');
    foot.className = 'inline-comment-foot';
    const note = document.createElement('span');
    note.className = 'inline-comment-note';
    note.textContent = draft.path ? 'Includes full file context' : 'Selection context';
    foot.appendChild(note);
    const btns = document.createElement('div');
    btns.className = 'inline-comment-actions';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'cui-btn cui-btn-secondary cui-btn-sm inline-comment-add-btn';
    addBtn.textContent = 'Add to Chat';
    const commitAdd = () => {
        const ref = buildRefFromDraft(draft, textarea.value);
        hideInlineCommentPopover();
        callbacks.addCommentToChat(ref);
        announceStatus(`Added comment on ${formatLocationLabel(draft)} to chat`);
    };
    addBtn.addEventListener('click', commitAdd);
    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'cui-btn cui-btn-primary cui-btn-sm inline-comment-send-btn';
    sendBtn.textContent = 'Send Now';
    const commitSend = () => {
        const text = textarea.value.trim();
        if (!text) {
            textarea.focus();
            return;
        }
        const ref = buildRefFromDraft(draft, text);
        hideInlineCommentPopover();
        void callbacks.sendCommentNow(ref);
    };
    sendBtn.addEventListener('click', commitSend);
    textarea.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            hideInlineCommentPopover();
        }
        else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            if (textarea.value.trim())
                commitSend();
            else
                commitAdd();
        }
    });
    btns.appendChild(addBtn);
    btns.appendChild(sendBtn);
    foot.appendChild(btns);
    box.appendChild(foot);
    el.appendChild(box);
    clampPopoverPosition(el, draft.anchorRect, true);
    textarea.focus();
}
function findLineNumberFromNode(node) {
    let cur = node;
    while (cur) {
        if (cur instanceof HTMLElement && cur.classList.contains('doc-code-line')) {
            const n = Number.parseInt(cur.getAttribute('data-line') || '', 10);
            if (Number.isInteger(n) && n > 0)
                return n;
        }
        cur = cur.parentNode;
    }
    return undefined;
}
function extractDiffFilePathFromNode(node) {
    let cur = node;
    while (cur) {
        if (cur instanceof HTMLElement && cur.classList.contains('diff-file')) {
            const titleEl = cur.querySelector('.diff-file-path');
            const raw = titleEl?.title || titleEl?.textContent || '';
            return raw.replace(/^\[[A-Z?]\]\s*/, '').trim();
        }
        cur = cur.parentNode;
    }
    return '';
}
function detectDomSelectionDraft() {
    // 1. Check editable code textarea selection first
    const editor = dom.fileContentInput;
    if (editor && document.activeElement === editor && editor.style.display !== 'none') {
        const start = editor.selectionStart ?? 0;
        const end = editor.selectionEnd ?? 0;
        if (end > start) {
            const selected = editor.value.slice(start, end).trim();
            if (selected.length >= 2) {
                const beforeStart = editor.value.slice(0, start);
                const beforeEnd = editor.value.slice(0, end);
                const startLine = beforeStart.split('\n').length;
                const endLine = beforeEnd.split('\n').length;
                const rect = editor.getBoundingClientRect();
                return {
                    kind: 'code',
                    path: callbacks.getActiveDocumentPath(),
                    startLine,
                    endLine,
                    snippet: selected,
                    anchorRect: {
                        left: rect.left + Math.min(220, rect.width / 3),
                        top: rect.top + 48,
                        right: rect.left + Math.min(420, rect.width * 0.75),
                        bottom: rect.top + 84,
                        width: 200,
                        height: 36
                    }
                };
            }
        }
    }
    // 2. Check DOM window Selection inside Studio side-panel surfaces
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0)
        return null;
    const text = sel.toString().trim();
    if (text.length < 2)
        return null;
    const range = sel.getRangeAt(0);
    const ancestor = range.commonAncestorContainer;
    const inCodeView = Boolean(dom.docCodeView && dom.docCodeView.contains(ancestor));
    const inPreviewProse = Boolean(dom.canvasPreviewEl && dom.canvasPreviewEl.contains(ancestor));
    const inDiffList = Boolean(dom.diffListEl && dom.diffListEl.contains(ancestor));
    if (!inCodeView && !inPreviewProse && !inDiffList)
        return null;
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0))
        return null;
    if (inCodeView) {
        const l1 = findLineNumberFromNode(range.startContainer);
        const l2 = findLineNumberFromNode(range.endContainer);
        const startLine = l1 && l2 ? Math.min(l1, l2) : (l1 || l2);
        const endLine = l1 && l2 ? Math.max(l1, l2) : (l2 || l1);
        return {
            kind: 'code',
            path: callbacks.getActiveDocumentPath(),
            ...(startLine ? { startLine } : {}),
            ...(endLine ? { endLine } : {}),
            snippet: text,
            anchorRect: {
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
                width: rect.width,
                height: rect.height
            }
        };
    }
    if (inDiffList) {
        const diffPath = extractDiffFilePathFromNode(range.startContainer) || extractDiffFilePathFromNode(ancestor);
        return {
            kind: 'diff',
            path: diffPath,
            snippet: text,
            anchorRect: {
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
                width: rect.width,
                height: rect.height
            }
        };
    }
    return {
        kind: 'text',
        path: callbacks.getActiveDocumentPath(),
        snippet: text,
        anchorRect: {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height
        }
    };
}
export function openPreviewElementComment(info, anchorRect) {
    const snippet = info.outerHtmlSnippet || (info.textSnippet ? `<${info.tag}>${info.textSnippet}</${info.tag}>` : `<${info.tag}>`);
    currentDraft = {
        kind: 'element',
        path: info.path,
        snippet,
        selector: info.selector,
        tag: info.tag,
        ...(info.styles ? { styles: info.styles } : {}),
        anchorRect
    };
    expandedMode = true;
    renderPopover();
}
export function bindInlineCommentEvents() {
    if (bound)
        return;
    bound = true;
    const scheduleCheck = () => {
        window.setTimeout(() => {
            if (expandedMode && popoverEl && !popoverEl.hidden)
                return;
            const draft = detectDomSelectionDraft();
            if (!draft) {
                if (!expandedMode)
                    hideInlineCommentPopover();
                return;
            }
            currentDraft = draft;
            expandedMode = false;
            renderPopover();
        }, 10);
    };
    document.addEventListener('mouseup', (ev) => {
        if (popoverEl && popoverEl.contains(ev.target))
            return;
        scheduleCheck();
    });
    document.addEventListener('keyup', (ev) => {
        if (popoverEl && popoverEl.contains(ev.target))
            return;
        if (ev.shiftKey || ev.key === 'a' || ev.key.startsWith('Arrow')) {
            scheduleCheck();
        }
    });
    document.addEventListener('mousedown', (ev) => {
        if (!popoverEl || popoverEl.hidden)
            return;
        if (popoverEl.contains(ev.target))
            return;
        hideInlineCommentPopover();
    });
    document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && popoverEl && !popoverEl.hidden) {
            hideInlineCommentPopover();
        }
    });
    window.addEventListener('resize', () => {
        if (popoverEl && !popoverEl.hidden) {
            hideInlineCommentPopover();
        }
    }, { passive: true });
    const dismissUnexpandedOnScroll = () => {
        if (popoverEl && !popoverEl.hidden && !expandedMode) {
            hideInlineCommentPopover();
        }
    };
    dom.docCodeView?.addEventListener('scroll', dismissUnexpandedOnScroll, { passive: true });
    dom.canvasPreviewEl.addEventListener('scroll', dismissUnexpandedOnScroll, { passive: true });
    dom.diffListEl.addEventListener('scroll', dismissUnexpandedOnScroll, { passive: true });
}

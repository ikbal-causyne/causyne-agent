import { copyText } from './dom.js';
import { createFileIconSvg } from './fileIcons.js';
import { openAdaptiveFileContextMenu } from './fileContextMenu.js';
import { state } from './state.js';
import { parseWorkspaceFileHref } from './validators.js';
import { isWordBoundaryChar, parseMarkdownBlocks, parseMarkdownLinkAt, toSafeExternalHref } from './markdownParse.js';
let markdownCallbacks = {
    openFile: () => { },
    openInCanvas: () => { },
    openBrowserArtifact: () => { }
};
export function configureMarkdownCallbacks(cbs) {
    markdownCallbacks = cbs;
}
function createSafeExternalAnchor(rawHref, labelText) {
    const safeHref = toSafeExternalHref(rawHref);
    if (!safeHref)
        return null;
    const a = document.createElement('a');
    if (safeHref.startsWith('https://')) {
        a.href = `https://${safeHref.slice(8)}`;
    }
    else if (safeHref.startsWith('http://')) {
        a.href = `http://${safeHref.slice(7)}`;
    }
    else {
        return null;
    }
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = labelText;
    return a;
}
export function createInlineFileChip(label, fileInfo) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `md-file-chip${fileInfo.relPath ? '' : ' is-static'}`;
    btn.title = fileInfo.fullPath + fileInfo.lineBadge;
    const iconTarget = fileInfo.relPath || fileInfo.fullPath;
    btn.appendChild(createFileIconSvg(iconTarget, false, false, 'md-file-chip-icon'));
    const nameEl = document.createElement('span');
    nameEl.className = 'md-file-chip-name';
    const cleanLabel = String(label || '').replace(/^`|`$/g, '').trim();
    const isAbsoluteLabel = cleanLabel.startsWith('/Users/')
        || cleanLabel.startsWith('/home/')
        || /^[A-Za-z]:[\\/]/.test(cleanLabel);
    const showLabel = (cleanLabel && !isAbsoluteLabel)
        ? cleanLabel
        : fileInfo.display;
    nameEl.textContent = showLabel;
    btn.appendChild(nameEl);
    if (fileInfo.lineBadge) {
        const ln = document.createElement('span');
        ln.className = 'md-file-chip-line';
        ln.textContent = fileInfo.lineBadge;
        btn.appendChild(ln);
    }
    if (fileInfo.relPath) {
        const targetRel = fileInfo.relPath;
        const parsedLine = fileInfo.lineBadge
            ? Number(fileInfo.lineBadge.replace(/^:/, '').split('-')[0])
            : NaN;
        const lineNum = Number.isInteger(parsedLine) && parsedLine >= 1 ? parsedLine : undefined;
        btn.addEventListener('click', () => { void markdownCallbacks.openFile(targetRel, lineNum); });
        btn.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const x = e.clientX === 0 && e.clientY === 0 ? btn.getBoundingClientRect().left : e.clientX;
            const y = e.clientX === 0 && e.clientY === 0 ? btn.getBoundingClientRect().bottom + 4 : e.clientY;
            openAdaptiveFileContextMenu({ path: targetRel, source: 'chat' }, x, y);
        });
        btn.addEventListener('keydown', (e) => {
            if (e.isComposing || e.repeat)
                return;
            if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey)) {
                e.preventDefault();
                e.stopPropagation();
                const r = btn.getBoundingClientRect();
                openAdaptiveFileContextMenu({ path: targetRel, source: 'chat' }, r.left, r.bottom + 4);
            }
        });
    }
    return btn;
}
function findMatchingDelim(text, from, delim) {
    let idx = from;
    while (idx < text.length) {
        const hit = text.indexOf(delim, idx);
        if (hit < 0)
            return -1;
        if (delim === '_' && !isWordBoundaryChar(text[hit + 1])) {
            idx = hit + 1;
            continue;
        }
        if (hit > from && text[hit - 1] !== ' ')
            return hit;
        idx = hit + 1;
    }
    return -1;
}
export function appendInlineNodes(parent, text, streaming = false) {
    let i = 0;
    const len = text.length;
    let buf = '';
    const flush = () => {
        if (buf) {
            parent.appendChild(document.createTextNode(buf));
            buf = '';
        }
    };
    while (i < len) {
        if (text[i] === '\\' && i + 1 < len) {
            const escaped = text[i + 1];
            if ('\\`*_{}[]()#+-.!~'.includes(escaped)) {
                buf += escaped;
                i += 2;
                continue;
            }
        }
        if (text[i] === '`') {
            let ticks = 0;
            while (text[i + ticks] === '`')
                ticks += 1;
            const closeNeedle = '`'.repeat(ticks);
            let searchFrom = i + ticks;
            let end = -1;
            while (searchFrom < len) {
                const cand = text.indexOf(closeNeedle, searchFrom);
                if (cand < 0)
                    break;
                const beforeOk = text[cand - 1] !== '`';
                const afterOk = text[cand + ticks] !== '`';
                if (beforeOk && afterOk) {
                    end = cand;
                    break;
                }
                searchFrom = cand + 1;
            }
            if (end > i + ticks) {
                flush();
                const rawCode = text.slice(i + ticks, end);
                const trimmedCode = (ticks > 1 && rawCode.startsWith(' ') && rawCode.endsWith(' ') && rawCode.trim())
                    ? rawCode.slice(1, -1)
                    : rawCode;
                const c = document.createElement('code');
                c.className = 'inline-code';
                c.textContent = trimmedCode;
                parent.appendChild(c);
                i = end + ticks;
                continue;
            }
            if (streaming && ticks === 1 && !text.slice(i + 1).includes('\n')) {
                // Pending unclosed inline code at the live stream frontier: render styled code in place so closing ` causes zero shift.
                const pendingCode = text.slice(i + 1);
                if (pendingCode.length > 0 && pendingCode.length <= 160) {
                    flush();
                    const c = document.createElement('code');
                    c.className = 'inline-code';
                    c.textContent = pendingCode;
                    parent.appendChild(c);
                    i = len;
                    continue;
                }
            }
        }
        if (text[i] === '*' && text[i + 1] === '*') {
            const end = text.indexOf('**', i + 2);
            if (end > i + 2) {
                flush();
                const s = document.createElement('strong');
                appendInlineNodes(s, text.slice(i + 2, end), streaming);
                parent.appendChild(s);
                i = end + 2;
                continue;
            }
            if (streaming && i + 2 < len && text[i + 2] !== ' ' && !text.slice(i + 2).includes('\n')) {
                // Pending unclosed **bold at stream frontier: render as <strong> immediately so closing ** never reflows or flashes.
                flush();
                const s = document.createElement('strong');
                const inner = text.slice(i + 2).replace(/\*$/, '');
                if (inner)
                    appendInlineNodes(s, inner, streaming);
                parent.appendChild(s);
                i = len;
                continue;
            }
        }
        if (text[i] === '_' && text[i + 1] === '_' && isWordBoundaryChar(text[i - 1])) {
            const end = text.indexOf('__', i + 2);
            if (end > i + 2 && isWordBoundaryChar(text[end + 2])) {
                flush();
                const s = document.createElement('strong');
                appendInlineNodes(s, text.slice(i + 2, end), streaming);
                parent.appendChild(s);
                i = end + 2;
                continue;
            }
        }
        if (text[i] === '~' && text[i + 1] === '~') {
            const end = text.indexOf('~~', i + 2);
            if (end > i + 2) {
                flush();
                const del = document.createElement('del');
                appendInlineNodes(del, text.slice(i + 2, end), streaming);
                parent.appendChild(del);
                i = end + 2;
                continue;
            }
        }
        if (text[i] === '*' && text[i + 1] !== ' ' && text[i + 1] !== '*') {
            const end = findMatchingDelim(text, i + 1, '*');
            if (end > i + 1) {
                flush();
                const em = document.createElement('em');
                appendInlineNodes(em, text.slice(i + 1, end), streaming);
                parent.appendChild(em);
                i = end + 1;
                continue;
            }
        }
        if (text[i] === '_' && text[i + 1] !== ' ' && text[i + 1] !== '_' && isWordBoundaryChar(text[i - 1])) {
            const end = findMatchingDelim(text, i + 1, '_');
            if (end > i + 1) {
                flush();
                const em = document.createElement('em');
                appendInlineNodes(em, text.slice(i + 1, end), streaming);
                parent.appendChild(em);
                i = end + 1;
                continue;
            }
        }
        if (text[i] === '[') {
            const parsedLink = parseMarkdownLinkAt(text, i, streaming);
            if (parsedLink && !parsedLink.pending) {
                const extAnchor = createSafeExternalAnchor(parsedLink.href, parsedLink.label.replace(/^`|`$/g, ''));
                if (extAnchor) {
                    flush();
                    parent.appendChild(extAnchor);
                    i = parsedLink.endIndex + 1;
                    continue;
                }
                const fileInfo = parseWorkspaceFileHref(parsedLink.href, state.workspaceRoot);
                if (fileInfo) {
                    flush();
                    parent.appendChild(createInlineFileChip(parsedLink.label, fileInfo));
                    i = parsedLink.endIndex + 1;
                    continue;
                }
            }
            else if (parsedLink && parsedLink.pending) {
                // Pending unclosed markdown link `[label](file:///...` or `[label](https://...`:
                // show only the clean label so the raw URL never wraps 3 lines and snaps back on `)`.
                flush();
                const pendingSpan = document.createElement('span');
                pendingSpan.className = 'md-link-pending';
                pendingSpan.textContent = parsedLink.label.replace(/^`|`$/g, '');
                parent.appendChild(pendingSpan);
                i = len;
                continue;
            }
        }
        if (text[i] === 'h' && (text.startsWith('http://', i) || text.startsWith('https://', i))) {
            let j = i;
            while (j < len && !/[\s<>"'`\[\]]/.test(text[j] || ''))
                j += 1;
            let rawUrl = text.slice(i, j);
            let trail = '';
            while (rawUrl.length > 0 && /[.,;:!?)]/.test(rawUrl[rawUrl.length - 1] || '')) {
                trail = (rawUrl[rawUrl.length - 1] || '') + trail;
                rawUrl = rawUrl.slice(0, -1);
            }
            const rawAnchor = createSafeExternalAnchor(rawUrl, rawUrl);
            if (rawAnchor) {
                flush();
                parent.appendChild(rawAnchor);
                if (trail)
                    buf += trail;
                i = j;
                continue;
            }
        }
        buf += text[i] || '';
        i += 1;
    }
    flush();
}
const codeCardMap = new WeakMap();
function populateCodeCardActions(actions, normLang, getCode, closed) {
    actions.textContent = '';
    if (!closed)
        return;
    if (normLang === 'html' || normLang === 'svg') {
        const prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.className = 'code-btn';
        prevBtn.textContent = 'Live Preview';
        prevBtn.addEventListener('click', () => markdownCallbacks.openBrowserArtifact(`snippet.${normLang}`, getCode()));
        actions.appendChild(prevBtn);
    }
    const canvasBtn = document.createElement('button');
    canvasBtn.type = 'button';
    canvasBtn.className = 'code-btn';
    canvasBtn.textContent = 'Open in Canvas';
    canvasBtn.addEventListener('click', () => {
        const ext = normLang && /^[a-z0-9]{1,8}$/.test(normLang) ? normLang : 'txt';
        markdownCallbacks.openInCanvas(`snippet.${ext}`, getCode(), normLang === 'md' || normLang === 'markdown' || normLang === 'html' || normLang === 'svg');
    });
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'code-btn';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', () => copyText(getCode(), copyBtn));
    actions.appendChild(canvasBtn);
    actions.appendChild(copyBtn);
}
function createCodeCard(block) {
    const normLang = String(block.lang || '').toLowerCase();
    const card = document.createElement('div');
    card.className = 'code-card';
    const head = document.createElement('div');
    head.className = 'code-head';
    const langSpan = document.createElement('span');
    const lineCount = block.code ? block.code.split('\n').length : 0;
    langSpan.textContent = `${block.lang || 'code'} · ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}`;
    const actions = document.createElement('div');
    actions.className = 'code-head-actions';
    head.appendChild(langSpan);
    head.appendChild(actions);
    const pre = document.createElement('pre');
    pre.className = 'code-pre';
    const codeEl = document.createElement('code');
    codeEl.textContent = block.code;
    pre.appendChild(codeEl);
    card.appendChild(head);
    card.appendChild(pre);
    const refs = {
        card,
        langSpan,
        actions,
        codeEl,
        latestCode: block.code
    };
    codeCardMap.set(card, refs);
    populateCodeCardActions(actions, normLang, () => refs.latestCode, block.closed);
    return card;
}
function updateCodeCard(card, block, wasClosed) {
    const refs = codeCardMap.get(card);
    if (!refs)
        return;
    refs.latestCode = block.code;
    const lineCount = block.code ? block.code.split('\n').length : 0;
    refs.langSpan.textContent = `${block.lang || 'code'} · ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}`;
    if (refs.codeEl.textContent !== block.code) {
        refs.codeEl.textContent = block.code;
    }
    if (block.closed !== wasClosed) {
        const normLang = String(block.lang || '').toLowerCase();
        populateCodeCardActions(refs.actions, normLang, () => refs.latestCode, block.closed);
    }
}
function renderListElement(block, streaming = false) {
    const listEl = document.createElement(block.ordered ? 'ol' : 'ul');
    if (block.ordered && block.start !== 1) {
        listEl.setAttribute('start', String(block.start));
    }
    let hasTask = false;
    for (let idx = 0; idx < block.items.length; idx += 1) {
        const item = block.items[idx];
        const itemStreaming = streaming && idx === block.items.length - 1;
        const li = document.createElement('li');
        if (item.checked !== null) {
            hasTask = true;
            li.className = 'md-task-item';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.disabled = true;
            cb.checked = item.checked;
            li.appendChild(cb);
        }
        if (item.text)
            appendInlineNodes(li, item.text, itemStreaming);
        for (let cIdx = 0; cIdx < item.children.length; cIdx += 1) {
            const childBlock = item.children[cIdx];
            li.appendChild(renderBlockElement(childBlock, itemStreaming && cIdx === item.children.length - 1));
        }
        listEl.appendChild(li);
    }
    if (hasTask)
        listEl.classList.add('md-task-list');
    return listEl;
}
function renderBlockElement(block, streaming = false) {
    if (block.kind === 'code')
        return createCodeCard(block);
    if (block.kind === 'heading') {
        const level = Math.min(6, Math.max(1, block.level));
        const h = document.createElement(`h${level}`);
        appendInlineNodes(h, block.text, streaming);
        return h;
    }
    if (block.kind === 'hr')
        return document.createElement('hr');
    if (block.kind === 'blockquote') {
        const bq = document.createElement('blockquote');
        for (let idx = 0; idx < block.lines.length; idx += 1) {
            if (idx > 0)
                bq.appendChild(document.createElement('br'));
            appendInlineNodes(bq, block.lines[idx] ?? '', streaming && idx === block.lines.length - 1);
        }
        return bq;
    }
    if (block.kind === 'table') {
        const wrap = document.createElement('div');
        wrap.className = 'md-table-wrap';
        const table = document.createElement('table');
        table.className = 'md-table';
        const thead = document.createElement('thead');
        const hr = document.createElement('tr');
        for (const hCell of block.headers) {
            const th = document.createElement('th');
            appendInlineNodes(th, hCell, false);
            hr.appendChild(th);
        }
        thead.appendChild(hr);
        table.appendChild(thead);
        const tbody = document.createElement('tbody');
        for (let rIdx = 0; rIdx < block.rows.length; rIdx += 1) {
            const row = block.rows[rIdx];
            const tr = document.createElement('tr');
            for (let cIdx = 0; cIdx < row.length; cIdx += 1) {
                const bCell = row[cIdx];
                const td = document.createElement('td');
                appendInlineNodes(td, bCell, streaming && rIdx === block.rows.length - 1 && cIdx === row.length - 1);
                tr.appendChild(td);
            }
            tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        wrap.appendChild(table);
        return wrap;
    }
    if (block.kind === 'list')
        return renderListElement(block, streaming);
    const p = document.createElement('p');
    for (let idx = 0; idx < block.segments.length; idx += 1) {
        if (idx > 0)
            p.appendChild(document.createElement('br'));
        appendInlineNodes(p, block.segments[idx] ?? '', streaming && idx === block.segments.length - 1);
    }
    return p;
}
const STREAM_FADE_MS = 140;
const COHORT_MERGE_MS = 28;
const containerStates = new WeakMap();
function collectTextNodes(root, out) {
    for (let child = root.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === Node.TEXT_NODE) {
            out.push(child);
        }
        else if (child.nodeType === Node.ELEMENT_NODE) {
            const el = child;
            if (el.tagName !== 'CODE' && el.tagName !== 'PRE') {
                collectTextNodes(el, out);
            }
        }
    }
}
function countVisibleTextLength(root) {
    const nodes = [];
    collectTextNodes(root, nodes);
    let len = 0;
    for (const n of nodes)
        len += (n.nodeValue || '').length;
    return len;
}
function applyCohortsToTailElement(el, cohorts, now) {
    if (cohorts.length === 0)
        return false;
    const textNodes = [];
    collectTextNodes(el, textNodes);
    if (textNodes.length === 0)
        return false;
    let cursor = 0;
    let applied = false;
    for (const textNode of textNodes) {
        const val = textNode.nodeValue || '';
        const startOffset = cursor;
        const endOffset = cursor + val.length;
        cursor = endOffset;
        if (!val)
            continue;
        const overlapping = cohorts.filter((c) => c.end > startOffset && c.start < endOffset);
        if (overlapping.length === 0)
            continue;
        const frag = document.createDocumentFragment();
        let localPos = 0;
        for (const c of overlapping) {
            const relStart = Math.max(0, c.start - startOffset);
            const relEnd = Math.min(val.length, c.end - startOffset);
            if (relStart > localPos) {
                frag.appendChild(document.createTextNode(val.slice(localPos, relStart)));
            }
            if (relEnd > relStart) {
                const span = document.createElement('span');
                span.className = 'stream-word-in';
                const ageMs = Math.max(0, Math.min(STREAM_FADE_MS - 12, Math.round(now - c.startedAt)));
                if (ageMs > 0)
                    span.style.animationDelay = `-${ageMs}ms`;
                span.textContent = val.slice(relStart, relEnd);
                frag.appendChild(span);
                applied = true;
            }
            localPos = Math.max(localPos, relEnd);
        }
        if (localPos < val.length) {
            frag.appendChild(document.createTextNode(val.slice(localPos)));
        }
        textNode.parentNode?.replaceChild(frag, textNode);
    }
    return applied;
}
function settleFadeSpans(el) {
    const spans = el.querySelectorAll('span.stream-word-in');
    for (const span of spans) {
        const textNode = document.createTextNode(span.textContent || '');
        span.replaceWith(textNode);
    }
    el.normalize();
}
function nodesStructurallyMatch(existing, incoming) {
    if (existing.nodeType !== incoming.nodeType)
        return false;
    if (existing.nodeType === Node.TEXT_NODE) {
        return existing.nodeValue === incoming.nodeValue;
    }
    if (existing.nodeType === Node.ELEMENT_NODE && incoming.nodeType === Node.ELEMENT_NODE) {
        const a = existing;
        const b = incoming;
        if (a.tagName !== b.tagName)
            return false;
        if (a.className !== b.className)
            return false;
        if (a.tagName === 'A' && a.getAttribute('href') !== b.getAttribute('href'))
            return false;
        if (a.tagName === 'BUTTON' && a.title !== b.title)
            return false;
        if (a.tagName === 'INPUT' && a.checked !== b.checked)
            return false;
        if (a.childNodes.length !== b.childNodes.length)
            return false;
        for (let idx = 0; idx < a.childNodes.length; idx += 1) {
            if (!nodesStructurallyMatch(a.childNodes[idx], b.childNodes[idx]))
                return false;
        }
        return true;
    }
    return false;
}
/**
 * Reconcile children of an existing mounted block element in place without
 * detaching the block element itself or disturbing unchanged prefix siblings.
 * This prevents 60fps DOM teardown/rebuild flicker and preserves text selection.
 */
function patchElementChildrenInPlace(target, nextTemplate) {
    if (target.className !== nextTemplate.className) {
        target.className = nextTemplate.className;
    }
    const incomingNodes = Array.from(nextTemplate.childNodes);
    let i = 0;
    // Fast-skip matching leading siblings so already-rendered words/chips/fading spans stay untouched.
    while (i < target.childNodes.length
        && i < incomingNodes.length
        && nodesStructurallyMatch(target.childNodes[i], incomingNodes[i])) {
        i += 1;
    }
    // If both sides have a matching element wrapper at the divergence point (e.g. tail <li>, <strong>, <tbody>, <tr>),
    // descend into it rather than replacing the whole item/list!
    while (i < incomingNodes.length) {
        const nextNode = incomingNodes[i];
        const curNode = target.childNodes[i];
        if (!curNode) {
            target.appendChild(nextNode);
            i += 1;
            continue;
        }
        if (curNode.nodeType === Node.TEXT_NODE && nextNode.nodeType === Node.TEXT_NODE) {
            const curVal = curNode.nodeValue || '';
            const nextVal = nextNode.nodeValue || '';
            if (curVal !== nextVal)
                curNode.nodeValue = nextVal;
            i += 1;
            continue;
        }
        if (curNode.nodeType === Node.ELEMENT_NODE
            && nextNode.nodeType === Node.ELEMENT_NODE
            && curNode.tagName === 'SPAN'
            && nextNode.tagName === 'SPAN'
            && curNode.className === 'stream-word-in'
            && nextNode.className === 'stream-word-in'
            && (nextNode.textContent || '').startsWith(curNode.textContent || '')) {
            // Extend an already-fading cohort span in place so its compositor fade never restarts.
            if (curNode.textContent !== nextNode.textContent) {
                curNode.textContent = nextNode.textContent || '';
            }
            i += 1;
            continue;
        }
        if (curNode.nodeType === Node.ELEMENT_NODE
            && nextNode.nodeType === Node.ELEMENT_NODE
            && curNode.tagName === nextNode.tagName
            && curNode.className === nextNode.className
            && curNode.tagName !== 'BUTTON'
            && curNode.tagName !== 'A'
            && curNode.tagName !== 'SPAN') {
            patchElementChildrenInPlace(curNode, nextNode);
            i += 1;
            continue;
        }
        target.replaceChild(nextNode, curNode);
        i += 1;
    }
    while (target.childNodes.length > incomingNodes.length) {
        const extra = target.lastChild;
        if (!extra)
            break;
        extra.remove();
    }
}
export function renderMarkdownInto(container, source, streaming) {
    const blocks = parseMarkdownBlocks(source);
    if (blocks.length === 0) {
        containerStates.delete(container);
        container.textContent = '';
        return;
    }
    let st = containerStates.get(container);
    if (!st || (st.mounted.length > 0 && st.mounted[0]?.element.parentElement !== container)) {
        st = { mounted: [], tailKey: '', tailPrevLen: 0, tailCohorts: [] };
        containerStates.set(container, st);
        container.textContent = '';
    }
    const reducedMotion = Boolean(typeof window !== 'undefined'
        && window.matchMedia
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const lastIdx = blocks.length - 1;
    const nextMounted = [];
    for (let i = 0; i < blocks.length; i += 1) {
        const block = blocks[i];
        const prev = st.mounted[i];
        const isTail = i === lastIdx;
        const isClosedCode = block.kind === 'code' ? block.closed : true;
        if (prev
            && prev.key === block.key
            && prev.raw === block.raw
            && (!isTail || !streaming)) {
            if (prev.hasFadeSpans && (!isTail || !streaming)) {
                settleFadeSpans(prev.element);
                prev.hasFadeSpans = false;
            }
            nextMounted.push(prev);
            continue;
        }
        if (isTail
            && prev
            && prev.kind === 'code'
            && block.kind === 'code'
            && prev.key === block.key
            && !prev.closed) {
            updateCodeCard(prev.element, block, prev.closed);
            nextMounted.push({
                key: block.key,
                raw: block.raw,
                kind: block.kind,
                closed: block.closed,
                hasFadeSpans: false,
                element: prev.element
            });
            continue;
        }
        const el = renderBlockElement(block, isTail && streaming);
        let hasFadeSpans = false;
        if (isTail && streaming && !reducedMotion && block.kind !== 'code' && block.kind !== 'hr') {
            const nextPlainLen = countVisibleTextLength(el);
            if (st.tailKey !== block.key) {
                st.tailKey = block.key;
                // Brand-new tail block: only fade the initial freshly arrived slice without flashing prior blocks.
                st.tailPrevLen = 0;
                st.tailCohorts = [];
            }
            else if (nextPlainLen < st.tailPrevLen) {
                // Closing inline delimiters (**bold**, `code`, [link](url)) can legitimately shorten plain text length.
                // Clamp tailPrevLen downward WITHOUT resetting to 0 so already-visible text NEVER flashes back to opacity 0.
                st.tailPrevLen = nextPlainLen;
                st.tailCohorts = st.tailCohorts
                    .filter((c) => c.start < nextPlainLen && (now - c.startedAt) < STREAM_FADE_MS)
                    .map((c) => ({ ...c, end: Math.min(c.end, nextPlainLen) }));
            }
            st.tailCohorts = st.tailCohorts.filter((c) => (now - c.startedAt) < STREAM_FADE_MS);
            if (nextPlainLen > st.tailPrevLen) {
                const lastCohort = st.tailCohorts[st.tailCohorts.length - 1];
                if (lastCohort && (now - lastCohort.startedAt) <= COHORT_MERGE_MS && lastCohort.end === st.tailPrevLen) {
                    lastCohort.end = nextPlainLen;
                }
                else {
                    st.tailCohorts.push({ start: st.tailPrevLen, end: nextPlainLen, startedAt: now });
                }
                st.tailPrevLen = nextPlainLen;
            }
            hasFadeSpans = applyCohortsToTailElement(el, st.tailCohorts, now);
        }
        else if (isTail && !streaming) {
            st.tailKey = '';
            st.tailPrevLen = 0;
            st.tailCohorts = [];
        }
        // Reuse the existing mounted block DOM node in place whenever tag matches, avoiding 60fps container.replaceChild churn.
        let mountedEl = el;
        if (prev && prev.element.parentElement === container) {
            if (prev.kind === block.kind && prev.element.tagName === el.tagName && block.kind !== 'code' && block.kind !== 'hr') {
                patchElementChildrenInPlace(prev.element, el);
                mountedEl = prev.element;
            }
            else {
                container.replaceChild(el, prev.element);
            }
        }
        else {
            const refNode = container.children[i] ?? null;
            container.insertBefore(el, refNode);
        }
        nextMounted.push({
            key: block.key,
            raw: block.raw,
            kind: block.kind,
            closed: isClosedCode,
            hasFadeSpans,
            element: mountedEl
        });
    }
    while (container.children.length > nextMounted.length) {
        const extra = container.lastElementChild;
        if (!extra)
            break;
        extra.remove();
    }
    st.mounted = nextMounted;
}

import { MAX_SURFACE_DEPTH, UiSurfaceStore } from './store.js';
import { createFileIconSvg } from '../fileIcons.js';
const SVG_NS = 'http://www.w3.org/2000/svg';
function buildIconSvg(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'cui-btn-icon');
    const addPath = (d) => {
        const p = document.createElementNS(SVG_NS, 'path');
        p.setAttribute('d', d);
        svg.appendChild(p);
    };
    if (name === 'preview') {
        addPath('M5 3.5l7.5 4.5-7.5 4.5V3.5z');
    }
    else if (name === 'code') {
        addPath('M5.5 4.5L2 8l3.5 3.5');
        addPath('M10.5 4.5L14 8l-3.5 3.5');
        addPath('M9 3l-2 10');
    }
    else if (name === 'browser') {
        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('x', '1.75');
        rect.setAttribute('y', '2.5');
        rect.setAttribute('width', '12.5');
        rect.setAttribute('height', '11');
        rect.setAttribute('rx', '2');
        svg.appendChild(rect);
        addPath('M2 5.75h12');
    }
    else if (name === 'copy') {
        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('x', '5.5');
        rect.setAttribute('y', '5.5');
        rect.setAttribute('width', '8');
        rect.setAttribute('height', '8');
        rect.setAttribute('rx', '1.5');
        svg.appendChild(rect);
        addPath('M10.5 5.5V3.75A1.25 1.25 0 0 0 9.25 2.5H3.75A1.25 1.25 0 0 0 2.5 3.75v5.5A1.25 1.25 0 0 0 3.75 10.5H5.5');
    }
    else if (name === 'external') {
        addPath('M9.5 2.5h4v4');
        addPath('M13.5 2.5L7.5 8.5');
        addPath('M12 9v3.25A1.25 1.25 0 0 1 10.75 13.5h-7A1.25 1.25 0 0 1 2.5 12.25v-7A1.25 1.25 0 0 1 3.75 4H7');
    }
    else if (name === 'refresh') {
        addPath('M13 8a5 5 0 1 1-1.35-3.42');
        addPath('M13 3v2.5h-2.5');
    }
    else if (name === 'check') {
        addPath('M3.5 8.5l3 3 6-6.5');
    }
    return svg;
}
function applyAccessibility(el, a11y) {
    if (!a11y)
        return;
    if (a11y.label)
        el.setAttribute('aria-label', a11y.label);
    if (a11y.description)
        el.setAttribute('title', a11y.description);
    if (a11y.live)
        el.setAttribute('aria-live', a11y.live);
    if (a11y.hidden)
        el.setAttribute('aria-hidden', 'true');
}
export function isSafeUiHttpUrl(raw) {
    if (typeof raw !== 'string')
        return false;
    const cleaned = raw.trim().replace(/[\u0000-\u001F\u007F]/g, '');
    if (!cleaned || cleaned.startsWith('//') || cleaned.startsWith('\\\\'))
        return false;
    try {
        const parsed = new URL(cleaned);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    }
    catch {
        return false;
    }
}
export function mountUiSurface(spec, onAction) {
    const store = new UiSurfaceStore(spec);
    const root = document.createElement('div');
    root.className = 'cui-surface';
    root.dataset.surfaceId = spec.surfaceId;
    const openStates = new Map();
    function renderChildren(container, children, depth, scopePrefix, ancestors) {
        if (Array.isArray(children)) {
            for (const childId of children) {
                const el = renderNode(childId, depth + 1, scopePrefix, ancestors);
                if (el)
                    container.appendChild(el);
            }
            return;
        }
        if (children && typeof children === 'object' && 'componentId' in children && 'path' in children) {
            const list = store.resolvePointer(children.path, scopePrefix);
            if (!Array.isArray(list))
                return;
            const basePath = children.path.startsWith('/')
                ? children.path.replace(/\/$/, '')
                : `${scopePrefix.replace(/\/$/, '')}/${children.path}`;
            const limit = Math.min(list.length, 64);
            for (let i = 0; i < limit; i++) {
                const itemScope = `${basePath}/${i}`;
                const el = renderNode(children.componentId, depth + 1, itemScope, ancestors);
                if (el)
                    container.appendChild(el);
            }
        }
    }
    function renderNode(nodeId, depth, scopePrefix, ancestors) {
        if (depth > MAX_SURFACE_DEPTH)
            return null;
        const visitKey = `${nodeId}@${scopePrefix}`;
        if (ancestors.has(visitKey))
            return null;
        const node = store.getComponent(nodeId);
        if (!node)
            return null;
        if (node.visible !== undefined) {
            const isVisible = Boolean(store.resolveValue(node.visible, true, scopePrefix));
            if (!isVisible)
                return null;
        }
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(visitKey);
        switch (node.component) {
            case 'Card': {
                const el = document.createElement('div');
                const variant = node.variant || 'default';
                el.className = `cui-card cui-card-${variant}${node.compact ? ' cui-compact' : ''}`;
                applyAccessibility(el, node.a11y);
                renderChildren(el, node.children, depth, scopePrefix, nextAncestors);
                return el;
            }
            case 'Row': {
                const el = document.createElement('div');
                el.className = [
                    'cui-row',
                    `cui-gap-${node.gap || 'sm'}`,
                    `cui-align-${node.align || 'center'}`,
                    `cui-justify-${node.justify || 'start'}`,
                    node.wrap ? 'cui-wrap' : ''
                ].filter(Boolean).join(' ');
                applyAccessibility(el, node.a11y);
                renderChildren(el, node.children, depth, scopePrefix, nextAncestors);
                return el;
            }
            case 'Column': {
                const el = document.createElement('div');
                el.className = [
                    'cui-col',
                    `cui-gap-${node.gap || 'xs'}`,
                    node.grow ? 'cui-grow' : ''
                ].filter(Boolean).join(' ');
                applyAccessibility(el, node.a11y);
                renderChildren(el, node.children, depth, scopePrefix, nextAncestors);
                return el;
            }
            case 'Text': {
                const el = document.createElement('span');
                const text = String(store.resolveValue(node.text, '', scopePrefix));
                const tooltip = node.tooltip !== undefined ? String(store.resolveValue(node.tooltip, '', scopePrefix)) : '';
                el.className = [
                    'cui-text',
                    `cui-tone-${node.tone || 'primary'}`,
                    `cui-size-${node.size || 'sm'}`,
                    `cui-weight-${node.weight || 'normal'}`,
                    node.truncate ? 'cui-truncate' : ''
                ].filter(Boolean).join(' ');
                el.textContent = text;
                if (tooltip)
                    el.title = tooltip;
                applyAccessibility(el, node.a11y);
                return el;
            }
            case 'Badge': {
                const el = document.createElement('span');
                const label = String(store.resolveValue(node.label, '', scopePrefix));
                const filePath = node.filePath !== undefined
                    ? String(store.resolveValue(node.filePath, '', scopePrefix)).trim()
                    : '';
                el.className = `cui-badge cui-badge-${node.tone || 'neutral'}${filePath ? ' cui-badge-has-icon' : ''}`;
                if (filePath) {
                    el.appendChild(createFileIconSvg(filePath, false, false, 'cui-file-icon'));
                    if (label)
                        el.title = label;
                }
                else {
                    if (node.dot) {
                        const dot = document.createElement('span');
                        dot.className = `cui-badge-dot${node.pulse ? ' is-pulsing' : ''}`;
                        dot.setAttribute('aria-hidden', 'true');
                        el.appendChild(dot);
                    }
                    const txt = document.createElement('span');
                    txt.textContent = label;
                    el.appendChild(txt);
                }
                applyAccessibility(el, node.a11y);
                return el;
            }
            case 'Button': {
                const btn = document.createElement('button');
                btn.type = 'button';
                const label = String(store.resolveValue(node.label, '', scopePrefix));
                const disabled = Boolean(store.resolveValue(node.disabled, false, scopePrefix));
                const tooltip = node.tooltip !== undefined ? String(store.resolveValue(node.tooltip, '', scopePrefix)) : '';
                btn.className = `cui-btn cui-btn-${node.variant || 'secondary'} cui-btn-${node.size || 'sm'}`;
                btn.disabled = disabled;
                if (tooltip)
                    btn.title = tooltip;
                if (node.icon)
                    btn.appendChild(buildIconSvg(node.icon));
                const lbl = document.createElement('span');
                lbl.textContent = label;
                btn.appendChild(lbl);
                applyAccessibility(btn, node.a11y);
                // Enforce explicit user activation: actions fire strictly inside DOM click handler.
                btn.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    const resolvedArgs = {};
                    if (node.action.args) {
                        for (const [k, rawVal] of Object.entries(node.action.args)) {
                            const v = store.resolveValue(rawVal, '', scopePrefix);
                            if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
                                resolvedArgs[k] = v;
                            }
                        }
                    }
                    void onAction({
                        surfaceId: store.surfaceId,
                        action: node.action.name,
                        args: resolvedArgs,
                        triggerEl: btn
                    });
                });
                return btn;
            }
            case 'Divider': {
                const el = document.createElement('div');
                el.className = 'cui-divider';
                el.setAttribute('role', 'separator');
                return el;
            }
            case 'CodeSnippet': {
                const code = String(store.resolveValue(node.code, '', scopePrefix));
                if (!code.trim())
                    return null;
                const pre = document.createElement('pre');
                pre.className = 'cui-code-snippet';
                const maxLines = Math.max(1, Math.min(24, node.maxLines || 8));
                const lines = code.replace(/\r\n?/g, '\n').split('\n');
                pre.textContent = lines.slice(-maxLines).join('\n');
                applyAccessibility(pre, node.a11y);
                return pre;
            }
            case 'MetricItem': {
                const el = document.createElement('div');
                el.className = `cui-metric cui-metric-${node.tone || 'neutral'}`;
                const dot = document.createElement('span');
                dot.className = 'cui-metric-dot';
                dot.setAttribute('aria-hidden', 'true');
                const lbl = document.createElement('span');
                lbl.className = 'cui-metric-label';
                lbl.textContent = String(store.resolveValue(node.label, '', scopePrefix));
                const val = document.createElement('span');
                val.className = 'cui-metric-value';
                val.textContent = String(store.resolveValue(node.value, '', scopePrefix));
                el.appendChild(dot);
                el.appendChild(lbl);
                el.appendChild(val);
                applyAccessibility(el, node.a11y);
                return el;
            }
            case 'Collapsible': {
                const stateKey = visitKey;
                let isOpen = openStates.has(stateKey) ? Boolean(openStates.get(stateKey)) : Boolean(node.openByDefault);
                const wrap = document.createElement('div');
                wrap.className = `cui-collapsible${isOpen ? ' is-open' : ''}`;
                const head = document.createElement('button');
                head.type = 'button';
                head.className = 'cui-collapsible-head';
                head.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
                const lbl = document.createElement('span');
                lbl.textContent = String(store.resolveValue(node.label, '', scopePrefix));
                head.appendChild(lbl);
                const body = document.createElement('div');
                body.className = 'cui-collapsible-body';
                renderChildren(body, node.children, depth, scopePrefix, nextAncestors);
                head.addEventListener('click', () => {
                    isOpen = !isOpen;
                    openStates.set(stateKey, isOpen);
                    wrap.classList.toggle('is-open', isOpen);
                    head.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
                });
                wrap.appendChild(head);
                wrap.appendChild(body);
                applyAccessibility(wrap, node.a11y);
                return wrap;
            }
            case 'Callout': {
                const el = document.createElement('div');
                el.className = `cui-callout cui-callout-${node.tone || 'info'}`;
                if (node.title !== undefined) {
                    const titleText = String(store.resolveValue(node.title, '', scopePrefix)).trim();
                    if (titleText) {
                        const titleEl = document.createElement('div');
                        titleEl.className = 'cui-callout-title';
                        titleEl.textContent = titleText;
                        el.appendChild(titleEl);
                    }
                }
                const bodyEl = document.createElement('div');
                bodyEl.className = 'cui-callout-body';
                bodyEl.textContent = String(store.resolveValue(node.body, '', scopePrefix));
                el.appendChild(bodyEl);
                applyAccessibility(el, node.a11y);
                return el;
            }
            case 'ProgressBar': {
                const rawVal = Number(store.resolveValue(node.value, 0, scopePrefix));
                const rawMax = Number(node.max !== undefined ? store.resolveValue(node.max, 100, scopePrefix) : 100);
                const max = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 100;
                const value = Number.isFinite(rawVal) ? Math.max(0, Math.min(max, rawVal)) : 0;
                const pct = Math.round((value / max) * 100);
                const wrap = document.createElement('div');
                wrap.className = `cui-progress cui-progress-${node.tone || 'lime'}`;
                if (node.label !== undefined) {
                    const head = document.createElement('div');
                    head.className = 'cui-progress-head';
                    const lbl = document.createElement('span');
                    lbl.textContent = String(store.resolveValue(node.label, '', scopePrefix));
                    const val = document.createElement('span');
                    val.className = 'cui-progress-pct';
                    val.textContent = `${pct}%`;
                    head.appendChild(lbl);
                    head.appendChild(val);
                    wrap.appendChild(head);
                }
                const track = document.createElement('div');
                track.className = 'cui-progress-track';
                track.setAttribute('role', 'progressbar');
                track.setAttribute('aria-valuemin', '0');
                track.setAttribute('aria-valuemax', String(max));
                track.setAttribute('aria-valuenow', String(value));
                const fill = document.createElement('div');
                fill.className = 'cui-progress-fill';
                fill.style.width = `${pct}%`;
                track.appendChild(fill);
                wrap.appendChild(track);
                applyAccessibility(wrap, node.a11y);
                return wrap;
            }
            case 'TagList': {
                const rawItems = store.resolveValue(node.items, [], scopePrefix);
                const list = Array.isArray(rawItems) ? rawItems : [];
                const wrap = document.createElement('div');
                wrap.className = 'cui-tag-list';
                const tone = node.tone || 'neutral';
                for (const item of list.slice(0, 24)) {
                    const txt = String(item ?? '').trim();
                    if (!txt)
                        continue;
                    const pill = document.createElement('span');
                    pill.className = `cui-badge cui-badge-${tone}`;
                    pill.textContent = txt;
                    wrap.appendChild(pill);
                }
                applyAccessibility(wrap, node.a11y);
                return wrap;
            }
            case 'ChoiceGroup': {
                const rawItems = store.resolveValue(node.items, [], scopePrefix);
                const items = Array.isArray(rawItems) ? rawItems : [];
                const rawSel = node.selectedIds !== undefined ? store.resolveValue(node.selectedIds, [], scopePrefix) : [];
                const selectedSet = new Set(Array.isArray(rawSel) ? rawSel.map((s) => String(s)) : []);
                const disabled = Boolean(node.disabled !== undefined ? store.resolveValue(node.disabled, false, scopePrefix) : false);
                const variant = node.variant || 'cards';
                const wrap = document.createElement('div');
                wrap.className = `cui-choice-group cui-choice-group-${variant}`;
                wrap.setAttribute('role', node.multiSelect ? 'group' : 'radiogroup');
                for (let idx = 0; idx < items.length && idx < 12; idx += 1) {
                    const item = items[idx];
                    if (!item || typeof item !== 'object')
                        continue;
                    const id = String(item.id ?? `opt-${idx + 1}`);
                    const label = String(item.label ?? id);
                    const desc = typeof item.description === 'string' ? item.description.trim() : '';
                    const isSelected = selectedSet.has(id);
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = `cui-choice-item${isSelected ? ' is-selected' : ''}`;
                    btn.disabled = disabled;
                    btn.setAttribute('role', node.multiSelect ? 'checkbox' : 'radio');
                    btn.setAttribute('aria-checked', isSelected ? 'true' : 'false');
                    const keycap = document.createElement('span');
                    keycap.className = 'cui-choice-keycap';
                    keycap.textContent = String(idx + 1);
                    btn.appendChild(keycap);
                    const body = document.createElement('span');
                    body.className = 'cui-choice-body';
                    const titleRow = document.createElement('span');
                    titleRow.className = 'cui-choice-title-row';
                    const titleTxt = document.createElement('span');
                    titleTxt.className = 'cui-choice-label';
                    titleTxt.textContent = label;
                    titleRow.appendChild(titleTxt);
                    if (item.recommended === true || typeof item.badge === 'string') {
                        const badge = document.createElement('span');
                        badge.className = 'cui-badge cui-badge-lime';
                        badge.textContent = typeof item.badge === 'string' && item.badge.trim() ? item.badge.trim() : 'Recommended';
                        titleRow.appendChild(badge);
                    }
                    body.appendChild(titleRow);
                    if (desc) {
                        const descEl = document.createElement('span');
                        descEl.className = 'cui-choice-desc';
                        descEl.textContent = desc;
                        body.appendChild(descEl);
                    }
                    btn.appendChild(body);
                    btn.addEventListener('click', (ev) => {
                        ev.stopPropagation();
                        const resolvedArgs = {
                            choiceId: id,
                            choiceLabel: label,
                            choiceIndex: idx
                        };
                        if (node.action.args) {
                            for (const [k, rawVal] of Object.entries(node.action.args)) {
                                const v = store.resolveValue(rawVal, '', scopePrefix);
                                if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
                                    resolvedArgs[k] = v;
                                }
                            }
                        }
                        void onAction({
                            surfaceId: store.surfaceId,
                            action: node.action.name,
                            args: resolvedArgs,
                            triggerEl: btn
                        });
                    });
                    wrap.appendChild(btn);
                }
                applyAccessibility(wrap, node.a11y);
                return wrap;
            }
            default:
                return null;
        }
    }
    function render() {
        root.textContent = '';
        const tree = renderNode(store.rootId, 0, '', new Set());
        if (tree)
            root.appendChild(tree);
    }
    const unsubscribe = store.subscribe(render);
    render();
    return {
        root,
        store,
        updateSpec(nextSpec) {
            store.replaceSpec(nextSpec);
        },
        upsertComponents(nodes) {
            store.upsertComponents(nodes);
        },
        updateData(path, value) {
            store.updateDataModel(path, value);
        },
        dispose() {
            unsubscribe();
            root.remove();
        }
    };
}

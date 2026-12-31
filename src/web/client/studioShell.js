import { dom } from './dom.js';
import { DEFAULT_STUDIO_W, applyStudioWidth, state, syncExpandedStudioWidth } from './state.js';
import { canCoexistInSplit, clampSplitRatio, filePathFromTabId, halvesFitWidth, isFileTabId, isValidStudioTab, loadPersistedStudioLayout, makeFileTabId, normalizeOpenTabs, paneHostKind, persistStudioLayout, pickDistinctSecondaryTab } from './studioLayout.js';
import { createFileIconSvg } from './fileIcons.js';
import { closeAllCustomSelects, computePopoverPosition, configureCustomSelectHooks } from './customSelect.js';
const DEFAULT_TAB_LABELS = {
    start: 'Start',
    files: 'Files',
    canvas: 'Editor',
    terminal: 'Terminal',
    browser: 'Browser',
    diff: 'Changes',
    cli: 'Commands'
};
const dynamicTabTitles = new Map();
let lastActiveStudioTab = null;
let flashToggle = false;
let tabHandlers = {
    onFilesTab: () => { },
    onFileTabActivate: () => { },
    onFileTabClose: () => { },
    onDiffTab: () => { },
    onCliTab: () => { },
    onTerminalActivate: () => { },
    onTerminalDeactivate: () => { },
    onTerminalClose: () => { },
    onBrowserActivate: () => { },
    onBrowserDeactivate: () => { },
    onBrowserClose: () => { },
    onLayoutResized: () => { }
};
export function configureStudioTabHandlers(handlers) {
    tabHandlers = handlers;
}
let contextMenuReturnFocus = null;
let contextMenuKeyBound = false;
let studioSubmenuEl = null;
let submenuCloseTimer = null;
let submenuLoadSeq = 0;
let activeSubmenuParentBtn = null;
let lastPointerPos = { x: 0, y: 0 };
function clearSubmenuTimer() {
    if (submenuCloseTimer !== null) {
        window.clearTimeout(submenuCloseTimer);
        submenuCloseTimer = null;
    }
}
function closeStudioSubmenu() {
    clearSubmenuTimer();
    submenuLoadSeq += 1;
    if (activeSubmenuParentBtn) {
        activeSubmenuParentBtn.setAttribute('aria-expanded', 'false');
        activeSubmenuParentBtn.classList.remove('is-submenu-open');
        activeSubmenuParentBtn = null;
    }
    if (studioSubmenuEl) {
        studioSubmenuEl.remove();
        studioSubmenuEl = null;
    }
}
function isPointHeadingTowardSubmenu(px, py, subRect) {
    const dx = px - lastPointerPos.x;
    const targetOnRight = subRect.left >= lastPointerPos.x - 4;
    if (targetOnRight && dx <= 0)
        return false;
    if (!targetOnRight && dx >= 0)
        return false;
    return py >= subRect.top - 28 && py <= subRect.bottom + 28;
}
function renderContextMenuItemsInto(container, items, isSubmenu) {
    container.textContent = '';
    const supportsHover = typeof window !== 'undefined' && window.matchMedia('(any-hover: hover)').matches;
    for (const item of items) {
        if (item.separatorBefore && container.childElementCount > 0) {
            const sep = document.createElement('div');
            sep.className = 'studio-ctx-sep';
            sep.setAttribute('role', 'separator');
            container.appendChild(sep);
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `studio-ctx-item${item.danger ? ' danger' : ''}${item.submenu ? ' has-submenu' : ''}`;
        btn.setAttribute('role', 'menuitem');
        btn.disabled = Boolean(item.disabled);
        const hasSubmenu = Boolean(item.submenu && !isSubmenu);
        if (hasSubmenu) {
            btn.setAttribute('aria-haspopup', 'menu');
            btn.setAttribute('aria-expanded', 'false');
        }
        const leftSpan = document.createElement('span');
        leftSpan.className = 'studio-ctx-label';
        if (item.checked) {
            const chk = document.createElement('span');
            chk.className = 'studio-ctx-check';
            chk.textContent = '✓';
            chk.setAttribute('aria-hidden', 'true');
            leftSpan.appendChild(chk);
        }
        const txt = document.createElement('span');
        txt.textContent = item.label;
        leftSpan.appendChild(txt);
        btn.appendChild(leftSpan);
        if (hasSubmenu) {
            const chev = document.createElement('span');
            chev.className = 'studio-ctx-chevron';
            chev.textContent = '›';
            chev.setAttribute('aria-hidden', 'true');
            btn.appendChild(chev);
        }
        else if (item.shortcut) {
            const kbd = document.createElement('span');
            kbd.className = 'studio-ctx-kbd';
            kbd.dir = 'ltr';
            kbd.textContent = item.shortcut;
            btn.appendChild(kbd);
        }
        const openSub = (focusFirst) => {
            if (!item.submenu || item.disabled)
                return;
            clearSubmenuTimer();
            openStudioSubmenuForButton(btn, item.submenu, focusFirst);
        };
        if (!isSubmenu && supportsHover) {
            btn.addEventListener('pointerenter', () => {
                if (hasSubmenu) {
                    openSub(false);
                }
                else if (studioSubmenuEl) {
                    const rect = studioSubmenuEl.getBoundingClientRect();
                    clearSubmenuTimer();
                    const grace = isPointHeadingTowardSubmenu(lastPointerPos.x, lastPointerPos.y, rect) ? 280 : 120;
                    submenuCloseTimer = window.setTimeout(() => {
                        closeStudioSubmenu();
                    }, grace);
                }
            });
        }
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (item.disabled)
                return;
            if (hasSubmenu) {
                openSub(true);
                return;
            }
            closeStudioContextMenu();
            item.onSelect?.();
        });
        if (hasSubmenu) {
            btn.addEventListener('keydown', (e) => {
                if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    e.stopPropagation();
                    openSub(true);
                }
            });
        }
        container.appendChild(btn);
    }
}
function positionSubmenuPanel(panel, parentBtn) {
    const parentRect = parentBtn.getBoundingClientRect();
    const pw = panel.offsetWidth || 210;
    const ph = panel.offsetHeight || 120;
    const gap = 4;
    const pad = 10;
    let left = parentRect.right + gap;
    if (left + pw > window.innerWidth - pad) {
        left = Math.max(pad, parentRect.left - pw - gap);
    }
    const top = Math.max(pad, Math.min(window.innerHeight - ph - pad, parentRect.top - 5));
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
}
function openStudioSubmenuForButton(parentBtn, source, focusFirst) {
    if (activeSubmenuParentBtn === parentBtn && studioSubmenuEl) {
        if (focusFirst) {
            studioSubmenuEl.querySelector('[role="menuitem"]:not(:disabled)')?.focus();
        }
        return;
    }
    closeStudioSubmenu();
    const seq = ++submenuLoadSeq;
    activeSubmenuParentBtn = parentBtn;
    parentBtn.setAttribute('aria-expanded', 'true');
    parentBtn.classList.add('is-submenu-open');
    const panel = document.createElement('div');
    panel.className = 'studio-context-menu studio-context-submenu open';
    panel.setAttribute('role', 'menu');
    panel.addEventListener('pointerenter', () => clearSubmenuTimer());
    panel.addEventListener('keydown', (e) => {
        const items = Array.from(panel.querySelectorAll('[role="menuitem"]:not(:disabled)'));
        const curIdx = items.indexOf(document.activeElement);
        if (e.key === 'ArrowDown' && items.length > 0) {
            e.preventDefault();
            items[(curIdx + 1) % items.length]?.focus();
        }
        else if (e.key === 'ArrowUp' && items.length > 0) {
            e.preventDefault();
            items[(curIdx <= 0 ? items.length - 1 : curIdx - 1)]?.focus();
        }
        else if (e.key === 'ArrowLeft' || e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            const returnBtn = activeSubmenuParentBtn;
            closeStudioSubmenu();
            returnBtn?.focus();
        }
    });
    studioSubmenuEl = panel;
    document.body.appendChild(panel);
    const populate = (resolvedItems) => {
        if (seq !== submenuLoadSeq || studioSubmenuEl !== panel)
            return;
        const list = resolvedItems.length > 0
            ? resolvedItems
            : [{ label: 'No registered apps found', disabled: true }];
        renderContextMenuItemsInto(panel, list, true);
        positionSubmenuPanel(panel, parentBtn);
        if (focusFirst) {
            panel.querySelector('[role="menuitem"]:not(:disabled)')?.focus();
        }
    };
    if (typeof source === 'function') {
        const loadingBtn = document.createElement('button');
        loadingBtn.type = 'button';
        loadingBtn.className = 'studio-ctx-item';
        loadingBtn.setAttribute('role', 'menuitem');
        loadingBtn.disabled = true;
        loadingBtn.textContent = 'Loading apps…';
        panel.appendChild(loadingBtn);
        positionSubmenuPanel(panel, parentBtn);
        void source().then(populate).catch(() => populate([]));
    }
    else {
        populate(source);
    }
}
export function closeStudioContextMenu() {
    closeStudioSubmenu();
    const menu = dom.studioContextMenu;
    if (!menu)
        return;
    const hadFocusInside = Boolean(document.activeElement && menu.contains(document.activeElement));
    const restoreEl = contextMenuReturnFocus;
    contextMenuReturnFocus = null;
    menu.hidden = true;
    menu.classList.remove('open');
    menu.textContent = '';
    if (hadFocusInside && restoreEl && restoreEl.isConnected) {
        restoreEl.focus();
    }
}
function handleStudioContextMenuKeydown(e) {
    const menu = dom.studioContextMenu;
    if (!menu || menu.hidden)
        return;
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]:not(:disabled)'));
    if (items.length === 0)
        return;
    const curIdx = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
        e.preventDefault();
        items[(curIdx + 1) % items.length]?.focus();
    }
    else if (e.key === 'ArrowUp') {
        e.preventDefault();
        items[(curIdx <= 0 ? items.length - 1 : curIdx - 1)]?.focus();
    }
    else if (e.key === 'Home') {
        e.preventDefault();
        items[0]?.focus();
    }
    else if (e.key === 'End') {
        e.preventDefault();
        items[items.length - 1]?.focus();
    }
    else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeStudioContextMenu();
    }
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const ch = e.key.toLowerCase();
        for (let offset = 1; offset <= items.length; offset += 1) {
            const candidate = items[(curIdx + offset) % items.length];
            if (candidate && (candidate.textContent || '').trim().toLowerCase().startsWith(ch)) {
                e.preventDefault();
                candidate.focus();
                break;
            }
        }
    }
}
export function openStudioContextMenu(x, y, items) {
    const menu = dom.studioContextMenu;
    if (!menu || items.length === 0)
        return;
    const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeAllPopovers();
    contextMenuReturnFocus = prevActive;
    if (!contextMenuKeyBound) {
        menu.addEventListener('keydown', handleStudioContextMenuKeydown);
        menu.addEventListener('pointermove', (ev) => {
            lastPointerPos = { x: ev.clientX, y: ev.clientY };
        });
        contextMenuKeyBound = true;
    }
    renderContextMenuItemsInto(menu, items, false);
    menu.hidden = false;
    menu.classList.add('open');
    const mw = menu.offsetWidth || 224;
    const mh = menu.offsetHeight || 180;
    const pad = 10;
    const left = Math.max(pad, Math.min(window.innerWidth - mw - pad, x));
    const top = Math.max(pad, Math.min(window.innerHeight - mh - pad, y));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    menu.querySelector('[role="menuitem"]:not(:disabled)')?.focus();
}
export function closePopoversNotContaining(node) {
    if (!node || !dom.modelPopover.contains(node)) {
        dom.modelPopover.classList.remove('open');
        dom.modelTriggerBtn.setAttribute('aria-expanded', 'false');
    }
    if (!node || !dom.plusPopover.contains(node)) {
        dom.plusPopover.classList.remove('open');
        dom.plusBtn.setAttribute('aria-expanded', 'false');
    }
    if (!node || !dom.permPopover.contains(node)) {
        dom.permPopover.classList.remove('open');
        dom.permTriggerBtn.classList.remove('open');
        dom.permTriggerBtn.setAttribute('aria-expanded', 'false');
    }
    if (!node || !dom.mentionPopover.contains(node)) {
        dom.mentionPopover.classList.remove('open');
    }
    if (!node || !dom.browserMorePopover.contains(node)) {
        dom.browserMorePopover.classList.remove('open');
        dom.browserMoreBtn.setAttribute('aria-expanded', 'false');
    }
    const insideMainMenu = Boolean(node && dom.studioContextMenu && dom.studioContextMenu.contains(node));
    const insideSubmenu = Boolean(node && studioSubmenuEl && studioSubmenuEl.contains(node));
    if (!insideMainMenu && !insideSubmenu) {
        closeStudioContextMenu();
    }
}
export function closeAllPopovers() {
    closePopoversNotContaining(null);
    closeAllCustomSelects(false);
}
configureCustomSelectHooks({
    onBeforeOpen: (wrapper) => {
        closePopoversNotContaining(wrapper);
    }
});
export function positionPopover(pop, anchor, preferUp) {
    const rect = anchor.getBoundingClientRect();
    pop.classList.add('open');
    const pw = pop.offsetWidth || 300;
    const ph = pop.offsetHeight || 220;
    const pos = computePopoverPosition({
        anchor: {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height
        },
        popWidth: pw,
        popHeight: ph,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        preferUp
    });
    pop.style.left = `${pos.left}px`;
    pop.style.top = `${pos.top}px`;
    pop.dataset.placement = pos.placement;
}
export function isStudioTabVisible(tab) {
    const targetHost = paneHostKind(tab);
    if (state.studioTab === tab || paneHostKind(state.studioTab) === targetHost) {
        if (isFileTabId(tab))
            return state.studioTab === tab || (state.studioSplit && state.studioSecondaryTab === tab);
        return true;
    }
    if (state.studioSplit) {
        if (state.studioSecondaryTab === tab)
            return true;
        if (!isFileTabId(tab) && paneHostKind(state.studioSecondaryTab) === targetHost)
            return true;
    }
    return false;
}
export function activeDocumentTabPath() {
    if (isFileTabId(state.studioTab))
        return filePathFromTabId(state.studioTab);
    if (state.studioSplit && isFileTabId(state.studioSecondaryTab)) {
        return filePathFromTabId(state.studioSecondaryTab);
    }
    return null;
}
function createSvgElement(tag, attrs) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs))
        el.setAttribute(k, v);
    return el;
}
function createTabIconSvg(tab) {
    if (isFileTabId(tab)) {
        const rel = filePathFromTabId(tab) || '';
        return createFileIconSvg(rel, false, false, 'studio-tab-icon');
    }
    const svg = createSvgElement('svg', {
        class: 'studio-tab-icon',
        viewBox: '0 0 24 24',
        'aria-hidden': 'true'
    });
    if (tab === 'start') {
        // Minimalist Causyne 6-spoke hexagonal aperture glyph (brand-native, not a compass)
        svg.appendChild(createSvgElement('polygon', { points: '12 3 19.8 7.5 19.8 16.5 12 21 4.2 16.5 4.2 7.5' }));
        svg.appendChild(createSvgElement('circle', { cx: '12', cy: '12', r: '2.6' }));
    }
    else if (tab === 'files') {
        svg.appendChild(createSvgElement('path', { d: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z' }));
    }
    else if (tab === 'canvas') {
        svg.appendChild(createSvgElement('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }));
        svg.appendChild(createSvgElement('polyline', { points: '14 2 14 8 20 8' }));
    }
    else if (tab === 'terminal') {
        svg.appendChild(createSvgElement('polyline', { points: '4 17 10 11 4 5' }));
        svg.appendChild(createSvgElement('line', { x1: '12', y1: '19', x2: '20', y2: '19' }));
    }
    else if (tab === 'browser') {
        svg.appendChild(createSvgElement('rect', { x: '3', y: '4', width: '18', height: '16', rx: '2.5' }));
        svg.appendChild(createSvgElement('line', { x1: '3', y1: '9', x2: '21', y2: '9' }));
    }
    else if (tab === 'diff') {
        svg.appendChild(createSvgElement('circle', { cx: '18', cy: '18', r: '3' }));
        svg.appendChild(createSvgElement('circle', { cx: '6', cy: '6', r: '3' }));
        svg.appendChild(createSvgElement('path', { d: 'M6 9v6a3 3 0 0 0 3 3h6' }));
    }
    else {
        svg.appendChild(createSvgElement('polyline', { points: '9 18 15 12 9 6' }));
    }
    return svg;
}
function createCloseIconSvg() {
    const svg = createSvgElement('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
    svg.appendChild(createSvgElement('line', { x1: '18', y1: '6', x2: '6', y2: '18' }));
    svg.appendChild(createSvgElement('line', { x1: '6', y1: '6', x2: '18', y2: '18' }));
    return svg;
}
export function tabDisplayTitle(tab) {
    const dynamic = dynamicTabTitles.get(tab);
    if (dynamic && dynamic.trim())
        return dynamic.trim();
    if (isFileTabId(tab)) {
        const rel = filePathFromTabId(tab) || '';
        return rel.split('/').pop() || rel;
    }
    return DEFAULT_TAB_LABELS[tab] || tab;
}
function persistCurrentLayout() {
    persistStudioLayout({
        openTabs: state.studioOpenTabs,
        primaryTab: state.studioTab,
        splitActive: state.studioSplit,
        secondaryTab: state.studioSecondaryTab,
        splitRatio: state.studioSplitRatio
    });
}
function applySplitRatioVar() {
    const ratio = clampSplitRatio(state.studioSplitRatio);
    state.studioSplitRatio = ratio;
    const leftPct = `${(ratio * 100).toFixed(2)}%`;
    const rightPct = `${((1 - ratio) * 100).toFixed(2)}%`;
    if (dom.studioPanesGrid) {
        dom.studioPanesGrid.style.setProperty('--studio-split-left', leftPct);
        dom.studioPanesGrid.style.setProperty('--studio-split-right', rightPct);
    }
}
export function flashStudioPane(tab) {
    const host = paneHostKind(tab);
    const pane = document.querySelector(`.studio-pane[data-pane="${host}"]`);
    if (!pane)
        return;
    flashToggle = !flashToggle;
    pane.setAttribute('data-reveal-flash', flashToggle ? 'odd' : 'even');
}
export function setStudioTabDynamicTitle(tab, title) {
    if (!isValidStudioTab(tab))
        return;
    const clean = typeof title === 'string' ? title.trim().slice(0, 44) : '';
    const prev = dynamicTabTitles.get(tab) || '';
    if (clean === prev)
        return;
    if (clean)
        dynamicTabTitles.set(tab, clean);
    else
        dynamicTabTitles.delete(tab);
    if (!dom.studioTabs)
        return;
    dom.studioTabs.querySelectorAll('.studio-tab').forEach((chipEl) => {
        if (chipEl.getAttribute('data-tab') !== tab)
            return;
        const labelEl = chipEl.querySelector('.studio-tab-label');
        const nextText = tabDisplayTitle(tab);
        if (labelEl)
            labelEl.textContent = nextText;
        chipEl.title = isFileTabId(tab) ? (filePathFromTabId(tab) || nextText) : nextText;
    });
}
function scrollActiveTabIntoView() {
    const strip = dom.studioTabs;
    if (!strip)
        return;
    const activeChip = strip.querySelector('.studio-tab.active');
    if (!activeChip)
        return;
    const stripRect = strip.getBoundingClientRect();
    if (stripRect.width <= 0)
        return;
    const chipRect = activeChip.getBoundingClientRect();
    if (chipRect.left < stripRect.left + 16) {
        strip.scrollLeft = Math.max(0, strip.scrollLeft - (stripRect.left + 16 - chipRect.left));
    }
    else if (chipRect.right > stripRect.right - 16) {
        strip.scrollLeft = strip.scrollLeft + (chipRect.right - (stripRect.right - 16));
    }
}
function rebuildSecondarySplitOptions() {
    const sel = dom.studioSecondarySelect;
    if (!sel)
        return;
    const staticOpts = [
        ['terminal', 'Terminal'],
        ['browser', 'Browser'],
        ['files', 'Files'],
        ['canvas', 'Editor'],
        ['diff', 'Changes'],
        ['cli', 'Commands'],
        ['start', 'Start']
    ];
    sel.textContent = '';
    const seen = new Set();
    for (const tab of state.studioOpenTabs) {
        if (!isFileTabId(tab))
            continue;
        seen.add(tab);
        const opt = document.createElement('option');
        opt.value = tab;
        opt.textContent = tabDisplayTitle(tab);
        sel.appendChild(opt);
    }
    for (const [val, label] of staticOpts) {
        if (seen.has(val))
            continue;
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        sel.appendChild(opt);
    }
    if (isValidStudioTab(state.studioSecondaryTab)) {
        sel.value = state.studioSecondaryTab;
    }
}
function closeOtherStudioTabs(keepTab) {
    const toClose = state.studioOpenTabs.filter((t) => t !== keepTab);
    for (const tab of toClose) {
        teardownTabResource(tab);
    }
    state.studioOpenTabs = [keepTab];
    state.studioTab = keepTab;
    state.studioSplit = false;
    persistCurrentLayout();
    syncStudioPanes();
    syncPanelChromeState();
    notifyVisibleTabs();
}
function closeStudioTabsToRight(anchorTab) {
    const idx = state.studioOpenTabs.indexOf(anchorTab);
    if (idx === -1 || idx >= state.studioOpenTabs.length - 1)
        return;
    const toClose = state.studioOpenTabs.slice(idx + 1);
    for (const tab of toClose) {
        teardownTabResource(tab);
    }
    const remaining = state.studioOpenTabs.slice(0, idx + 1);
    state.studioOpenTabs = remaining;
    if (!remaining.includes(state.studioTab)) {
        state.studioTab = anchorTab;
    }
    if (state.studioSplit && (!remaining.includes(state.studioSecondaryTab) || !canCoexistInSplit(state.studioTab, state.studioSecondaryTab))) {
        state.studioSplit = false;
    }
    persistCurrentLayout();
    syncStudioPanes();
    syncPanelChromeState();
    notifyVisibleTabs();
}
function openTabContextMenu(tab, x, y) {
    const idx = state.studioOpenTabs.indexOf(tab);
    const isQuietLoneStart = state.studioOpenTabs.length === 1 && state.studioOpenTabs[0] === 'start' && !state.studioSplit;
    const hasOthers = state.studioOpenTabs.length > 1;
    const hasRight = idx >= 0 && idx < state.studioOpenTabs.length - 1;
    const items = [];
    if (!isQuietLoneStart) {
        items.push({
            label: 'Close tab',
            shortcut: '⌘⌥W',
            onSelect: () => closeStudioTab(tab)
        });
    }
    if (hasOthers) {
        items.push({
            label: 'Close other tabs',
            onSelect: () => closeOtherStudioTabs(tab)
        });
    }
    if (hasRight) {
        items.push({
            label: 'Close tabs to the right',
            onSelect: () => closeStudioTabsToRight(tab)
        });
    }
    if (canCoexistInSplit(state.studioTab, tab) || state.studioOpenTabs.some((t) => canCoexistInSplit(t, tab))) {
        items.push({
            label: state.studioSplit && state.studioSecondaryTab === tab ? 'Exit split view' : 'Open in split view',
            separatorBefore: items.length > 0,
            onSelect: () => {
                if (state.studioSplit && state.studioSecondaryTab === tab) {
                    toggleStudioSplit(false);
                }
                else if (tab === state.studioTab) {
                    toggleStudioSplit(true);
                }
                else {
                    state.studioSplit = true;
                    setSecondaryStudioTab(tab);
                }
            }
        });
    }
    if (items.length > 0)
        openStudioContextMenu(x, y, items);
}
let activeDrag = null;
function clearDragIndicators() {
    dom.studioTabs?.querySelectorAll('.studio-tab-slot.caret').forEach((s) => s.classList.remove('caret'));
    dom.studioTabs?.querySelectorAll('.studio-tab.dragging').forEach((t) => t.classList.remove('dragging'));
    if (dom.studioDropOverlay) {
        dom.studioDropOverlay.classList.remove('visible');
        dom.studioDropOverlay.querySelectorAll('.studio-drop-half').forEach((h) => h.classList.remove('active'));
    }
}
function beginTabPointerDrag(chip, tab, e) {
    if (e.button !== 0)
        return;
    const target = e.target;
    if (target && target.closest('.studio-tab-close'))
        return;
    if (state.studioOpenTabs.length <= 1)
        return;
    activeDrag = {
        tab,
        startX: e.clientX,
        startY: e.clientY,
        active: false,
        insertIndex: null,
        dropHalf: null
    };
    const onMove = (ev) => {
        if (!activeDrag)
            return;
        const dx = ev.clientX - activeDrag.startX;
        const dy = ev.clientY - activeDrag.startY;
        if (!activeDrag.active) {
            if (Math.abs(dx) < 5 && Math.abs(dy) < 5)
                return;
            activeDrag.active = true;
            chip.classList.add('dragging');
        }
        clearDragIndicators();
        chip.classList.add('dragging');
        const strip = dom.studioTabs;
        const stripRect = strip?.getBoundingClientRect();
        const gridRect = dom.studioPanesGrid?.getBoundingClientRect();
        if (strip && stripRect && ev.clientY >= stripRect.top - 14 && ev.clientY <= stripRect.bottom + 14) {
            const chips = [...strip.querySelectorAll('.studio-tab')];
            let targetIdx = chips.length;
            for (let i = 0; i < chips.length; i += 1) {
                const r = chips[i].getBoundingClientRect();
                if (ev.clientX < r.left + r.width / 2) {
                    targetIdx = i;
                    break;
                }
            }
            const fromIdx = state.studioOpenTabs.indexOf(activeDrag.tab);
            if (targetIdx !== fromIdx && targetIdx !== fromIdx + 1) {
                activeDrag.insertIndex = targetIdx;
                activeDrag.dropHalf = null;
                const slot = strip.querySelector(`.studio-tab-slot[data-slot-idx="${targetIdx}"]`);
                if (slot)
                    slot.classList.add('caret');
            }
            else {
                activeDrag.insertIndex = null;
                activeDrag.dropHalf = null;
            }
            return;
        }
        if (gridRect && dom.studioDropOverlay
            && ev.clientX >= gridRect.left && ev.clientX <= gridRect.right
            && ev.clientY >= gridRect.top && ev.clientY <= gridRect.bottom) {
            const otherCandidate = state.studioOpenTabs.find((t) => canCoexistInSplit(t, activeDrag.tab));
            if (otherCandidate) {
                const half = ev.clientX < gridRect.left + gridRect.width / 2 ? 'left' : 'right';
                activeDrag.dropHalf = half;
                activeDrag.insertIndex = null;
                dom.studioDropOverlay.classList.add('visible');
                dom.studioDropOverlay.querySelectorAll('.studio-drop-half').forEach((h) => {
                    h.classList.toggle('active', h.dataset.dropHalf === half);
                });
                return;
            }
        }
        activeDrag.insertIndex = null;
        activeDrag.dropHalf = null;
    };
    const finish = (cancelled) => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        const drag = activeDrag;
        activeDrag = null;
        clearDragIndicators();
        if (cancelled || !drag || !drag.active)
            return;
        if (drag.insertIndex !== null) {
            const fromIdx = state.studioOpenTabs.indexOf(drag.tab);
            if (fromIdx >= 0) {
                const next = state.studioOpenTabs.slice();
                next.splice(fromIdx, 1);
                const dest = drag.insertIndex > fromIdx ? drag.insertIndex - 1 : drag.insertIndex;
                next.splice(Math.max(0, Math.min(next.length, dest)), 0, drag.tab);
                state.studioOpenTabs = next;
                persistCurrentLayout();
                renderStudioTabs();
            }
            return;
        }
        if (drag.dropHalf) {
            const companion = state.studioTab !== drag.tab && canCoexistInSplit(state.studioTab, drag.tab)
                ? state.studioTab
                : pickDistinctSecondaryTab(drag.tab, state.studioSecondaryTab, state.studioOpenTabs);
            if (canCoexistInSplit(drag.tab, companion)) {
                if (drag.dropHalf === 'left') {
                    state.studioTab = drag.tab;
                    state.studioSecondaryTab = companion;
                }
                else {
                    state.studioTab = companion;
                    state.studioSecondaryTab = drag.tab;
                }
                state.studioSplit = true;
                persistCurrentLayout();
                syncStudioPanes();
                syncPanelChromeState();
                notifyVisibleTabs();
            }
        }
    };
    const onUp = () => finish(false);
    const onCancel = () => finish(true);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
}
export function renderStudioTabs() {
    const strip = dom.studioTabs;
    if (!strip)
        return;
    const effectiveSplit = state.studioSplit && canCoexistInSplit(state.studioTab, state.studioSecondaryTab);
    const openTabs = normalizeOpenTabs(state.studioOpenTabs, state.studioTab, effectiveSplit, state.studioSecondaryTab);
    state.studioOpenTabs = openTabs;
    const isQuietLoneStart = openTabs.length === 1 && openTabs[0] === 'start' && !effectiveSplit;
    strip.textContent = '';
    const makeSlot = (slotIdx, edge = false) => {
        const slot = document.createElement('span');
        slot.className = `studio-tab-slot${edge ? ' edge' : ''}`;
        slot.setAttribute('data-slot-idx', String(slotIdx));
        slot.setAttribute('aria-hidden', 'true');
        return slot;
    };
    strip.appendChild(makeSlot(0, true));
    openTabs.forEach((tab, index) => {
        if (index > 0)
            strip.appendChild(makeSlot(index, false));
        const isPrimary = tab === state.studioTab;
        const isSecondary = effectiveSplit && tab === state.studioSecondaryTab;
        const closable = !isQuietLoneStart;
        const labelText = tabDisplayTitle(tab);
        const chip = document.createElement('div');
        chip.className = 'studio-tab';
        if (isPrimary)
            chip.classList.add('active');
        if (isSecondary)
            chip.classList.add('split-secondary');
        if (isQuietLoneStart)
            chip.classList.add('quiet');
        chip.setAttribute('data-tab', tab);
        chip.setAttribute('role', 'tab');
        chip.setAttribute('aria-selected', isPrimary ? 'true' : 'false');
        chip.tabIndex = isPrimary ? 0 : -1;
        chip.title = isFileTabId(tab) ? (filePathFromTabId(tab) || labelText) : labelText;
        const titleWrap = document.createElement('span');
        titleWrap.className = 'studio-tab-title';
        titleWrap.appendChild(createTabIconSvg(tab));
        const label = document.createElement('span');
        label.className = 'studio-tab-label';
        label.textContent = labelText;
        titleWrap.appendChild(label);
        chip.appendChild(titleWrap);
        chip.addEventListener('pointerdown', (e) => beginTabPointerDrag(chip, tab, e));
        chip.addEventListener('mousedown', (e) => {
            if (e.button === 1)
                e.preventDefault();
        });
        chip.addEventListener('click', (e) => {
            const target = e.target;
            if (target && target.closest('.studio-tab-close'))
                return;
            setStudioTab(tab);
        });
        chip.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openTabContextMenu(tab, e.clientX, e.clientY);
        });
        chip.addEventListener('keydown', (e) => {
            if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey)
                return;
            const chips = [...strip.querySelectorAll('.studio-tab')];
            const curIdx = chips.indexOf(chip);
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setStudioTab(tab);
            }
            else if (e.key === 'ArrowRight' && chips.length > 1) {
                e.preventDefault();
                chips[(curIdx + 1) % chips.length]?.focus();
            }
            else if (e.key === 'ArrowLeft' && chips.length > 1) {
                e.preventDefault();
                chips[(curIdx - 1 + chips.length) % chips.length]?.focus();
            }
            else if (e.key === 'Home' && chips.length > 0) {
                e.preventDefault();
                chips[0]?.focus();
            }
            else if (e.key === 'End' && chips.length > 0) {
                e.preventDefault();
                chips[chips.length - 1]?.focus();
            }
        });
        if (closable) {
            chip.addEventListener('auxclick', (e) => {
                if (e.button === 1 && e.buttons === 0) {
                    e.preventDefault();
                    e.stopPropagation();
                    closeStudioTab(tab);
                }
            });
            const closeBtn = document.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'studio-tab-close';
            closeBtn.setAttribute('aria-label', `Close ${labelText}`);
            closeBtn.title = `Close ${labelText}`;
            closeBtn.appendChild(createCloseIconSvg());
            closeBtn.addEventListener('pointerdown', (e) => {
                // Prevent pressing × from initiating tab drag or capturing pointer
                e.stopPropagation();
            });
            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                closeStudioTab(tab);
            });
            chip.appendChild(closeBtn);
        }
        strip.appendChild(chip);
    });
    strip.appendChild(makeSlot(openTabs.length, true));
    // Hide "+" Start launcher button when Start tab is already open in strip
    if (dom.studioNewTabBtn) {
        dom.studioNewTabBtn.hidden = openTabs.includes('start');
    }
    rebuildSecondarySplitOptions();
    scrollActiveTabIntoView();
    window.requestAnimationFrame(scrollActiveTabIntoView);
}
function syncStudioPanes() {
    const effectiveSplit = state.studioSplit && canCoexistInSplit(state.studioTab, state.studioSecondaryTab);
    state.studioSplit = effectiveSplit;
    dom.appEl.classList.toggle('studio-split', effectiveSplit);
    applySplitRatioVar();
    if (dom.studioSplitBar)
        dom.studioSplitBar.classList.toggle('open', effectiveSplit);
    if (dom.studioSplitBtn) {
        dom.studioSplitBtn.classList.toggle('active', effectiveSplit);
        dom.studioSplitBtn.setAttribute('aria-pressed', effectiveSplit ? 'true' : 'false');
    }
    renderStudioTabs();
    const primaryHost = paneHostKind(state.studioTab);
    const secondaryHost = effectiveSplit ? paneHostKind(state.studioSecondaryTab) : '';
    document.querySelectorAll('.studio-pane').forEach((p) => {
        const t = p.getAttribute('data-pane') || '';
        const isPrimary = t === primaryHost;
        const isSecondary = effectiveSplit && t === secondaryHost;
        p.classList.toggle('active', isPrimary || isSecondary);
        p.classList.toggle('pane-primary', isPrimary);
        p.classList.toggle('pane-secondary', isSecondary);
    });
}
function notifyVisibleTabs() {
    if (!dom.appEl.classList.contains('studio-open'))
        return;
    if (isStudioTabVisible('files'))
        tabHandlers.onFilesTab();
    if (isStudioTabVisible('canvas')) {
        tabHandlers.onFileTabActivate(activeDocumentTabPath());
    }
    if (isStudioTabVisible('diff'))
        tabHandlers.onDiffTab();
    if (isStudioTabVisible('cli'))
        tabHandlers.onCliTab();
    if (isStudioTabVisible('terminal'))
        tabHandlers.onTerminalActivate();
    else
        tabHandlers.onTerminalDeactivate();
    if (isStudioTabVisible('browser')) {
        tabHandlers.onBrowserActivate();
    }
    else {
        tabHandlers.onBrowserDeactivate();
    }
    tabHandlers.onLayoutResized();
}
export function syncPanelChromeState() {
    const isOpen = dom.appEl.classList.contains('studio-open');
    dom.studioToggleBtn.classList.toggle('active', isOpen);
    dom.studioToggleBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (dom.studioExpandBtn) {
        dom.studioExpandBtn.classList.toggle('active', state.studioExpanded);
        dom.studioExpandBtn.title = state.studioExpanded ? 'Restore panel width' : 'Expand panel (⌘⌥↵)';
    }
    const navPairs = [
        [dom.navFilesBtn, 'files'],
        [dom.navCanvasBtn, 'canvas'],
        [dom.navTerminalBtn, 'terminal'],
        [dom.navBrowserBtn, 'browser'],
        [dom.navCliBtn, 'cli'],
        [dom.navDiffBtn, 'diff']
    ];
    for (const [btn, tab] of navPairs) {
        if (!btn)
            continue;
        btn.classList.toggle('active', isOpen && isStudioTabVisible(tab));
    }
    tabHandlers.onPanelStateChange?.(isOpen, state.studioTab);
}
export function restoreStudioLayoutPreference() {
    const saved = loadPersistedStudioLayout();
    state.studioOpenTabs = saved.openTabs;
    state.studioTab = saved.primaryTab;
    state.studioSplit = saved.splitActive;
    state.studioSecondaryTab = saved.secondaryTab;
    state.studioSplitRatio = saved.splitRatio;
    syncStudioPanes();
}
export function setStudioTab(tab) {
    const nextTab = isValidStudioTab(tab) ? tab : 'start';
    const wasOpen = dom.appEl.classList.contains('studio-open');
    const alreadyVisible = wasOpen && (state.studioTab === nextTab || (state.studioSplit && state.studioSecondaryTab === nextTab));
    if (state.studioTab && state.studioTab !== nextTab && state.studioTab !== 'start') {
        lastActiveStudioTab = state.studioTab;
    }
    if (!state.studioOpenTabs.includes(nextTab)) {
        if (nextTab !== 'start'
            && state.studioOpenTabs.length === 1
            && state.studioOpenTabs[0] === 'start'
            && !state.studioSplit) {
            state.studioOpenTabs = [nextTab];
        }
        else {
            state.studioOpenTabs = [...state.studioOpenTabs, nextTab];
        }
    }
    if (state.studioSplit && !canCoexistInSplit(nextTab, state.studioSecondaryTab)) {
        if (state.studioSecondaryTab === nextTab) {
            // Promote secondary tab cleanly by swapping primary & secondary
            state.studioSecondaryTab = state.studioTab;
        }
        else {
            // Two file:* tabs share the canvas host; keep the split companion on another host
            state.studioSecondaryTab = pickDistinctSecondaryTab(nextTab, state.studioTab, state.studioOpenTabs);
        }
    }
    state.studioTab = nextTab;
    persistCurrentLayout();
    syncStudioPanes();
    syncPanelChromeState();
    notifyVisibleTabs();
    if (alreadyVisible)
        flashStudioPane(nextTab);
}
export function openFileTab(relPath, options = {}) {
    const tabId = makeFileTabId(relPath);
    const alreadyOpen = state.studioOpenTabs.includes(tabId);
    const wasOpen = dom.appEl.classList.contains('studio-open');
    const alreadyVisible = wasOpen && alreadyOpen && (state.studioTab === tabId || (state.studioSplit && state.studioSecondaryTab === tabId));
    if (options.replaceCurrent && !alreadyOpen && isFileTabId(state.studioTab)) {
        const oldTab = state.studioTab;
        const oldPath = filePathFromTabId(oldTab);
        const idx = state.studioOpenTabs.indexOf(oldTab);
        if (idx !== -1) {
            const next = state.studioOpenTabs.slice();
            next[idx] = tabId;
            state.studioOpenTabs = next;
            state.studioTab = tabId;
            if (oldPath)
                tabHandlers.onFileTabClose(oldPath);
        }
    }
    else if (options.splitRight && state.studioTab !== tabId && canCoexistInSplit(state.studioTab, tabId)) {
        if (!dom.appEl.classList.contains('studio-open'))
            openStudio(state.studioTab || 'files');
        if (!state.studioOpenTabs.includes(tabId)) {
            state.studioOpenTabs = [...state.studioOpenTabs, tabId];
        }
        state.studioSplit = true;
        state.studioSecondaryTab = tabId;
    }
    else {
        openStudio(tabId);
        if (alreadyVisible)
            flashStudioPane(tabId);
        return tabId;
    }
    if (!dom.appEl.classList.contains('studio-open')) {
        openStudio();
    }
    else {
        persistCurrentLayout();
        syncStudioPanes();
        syncPanelChromeState();
        notifyVisibleTabs();
        if (alreadyVisible)
            flashStudioPane(tabId);
    }
    return tabId;
}
function teardownTabResource(tab) {
    dynamicTabTitles.delete(tab);
    if (tab === 'browser') {
        tabHandlers.onBrowserClose();
    }
    else if (tab === 'terminal') {
        tabHandlers.onTerminalClose();
    }
    else if (isFileTabId(tab)) {
        const rel = filePathFromTabId(tab);
        if (rel)
            tabHandlers.onFileTabClose(rel);
    }
}
export function closeStudioTab(tab) {
    if (!isValidStudioTab(tab))
        return;
    const idx = state.studioOpenTabs.indexOf(tab);
    if (idx === -1)
        return;
    const isSoleTab = state.studioOpenTabs.length === 1 && !state.studioSplit;
    if (isSoleTab && tab === 'start') {
        return;
    }
    teardownTabResource(tab);
    const remaining = state.studioOpenTabs.filter((t) => t !== tab);
    if (remaining.length === 0) {
        // Sole non-start tab closed: reset to quiet Start and collapse panel cleanly
        state.studioOpenTabs = ['start'];
        state.studioTab = 'start';
        state.studioSplit = false;
        persistCurrentLayout();
        syncStudioPanes();
        closeStudio();
        return;
    }
    state.studioOpenTabs = remaining;
    if (state.studioSplit) {
        if (remaining.length < 2) {
            state.studioSplit = false;
            state.studioTab = remaining[0] || 'start';
        }
        else if (tab === state.studioTab) {
            const nextPrimary = remaining.find((t) => canCoexistInSplit(t, state.studioSecondaryTab))
                || remaining[0]
                || 'start';
            state.studioTab = nextPrimary;
            if (!canCoexistInSplit(state.studioTab, state.studioSecondaryTab)) {
                state.studioSplit = false;
            }
        }
        else if (tab === state.studioSecondaryTab) {
            const nextSecondary = remaining.find((t) => canCoexistInSplit(state.studioTab, t));
            if (nextSecondary) {
                state.studioSecondaryTab = nextSecondary;
            }
            else {
                state.studioSplit = false;
            }
        }
    }
    else if (tab === state.studioTab) {
        // Neighbor selection: left neighbor if available, else right neighbor
        const nextIdx = Math.max(0, Math.min(idx - 1, remaining.length - 1));
        state.studioTab = remaining[nextIdx] || 'start';
    }
    persistCurrentLayout();
    syncStudioPanes();
    syncPanelChromeState();
    notifyVisibleTabs();
    // Keep focus inside studio panel for consecutive keyboard close shortcuts
    if (dom.studioRoot && dom.appEl.classList.contains('studio-open')) {
        const activeEl = document.activeElement;
        if (!activeEl || activeEl === document.body || !dom.studioRoot.contains(activeEl)) {
            dom.studioRoot.focus({ preventScroll: true });
        }
    }
}
export function closeFocusedStudioTab() {
    if (!dom.appEl.classList.contains('studio-open'))
        return;
    if (state.studioOpenTabs.length === 1 && state.studioOpenTabs[0] === 'start' && !state.studioSplit) {
        closeStudio();
        return;
    }
    closeStudioTab(state.studioTab);
}
export function setSecondaryStudioTab(tab) {
    if (!isValidStudioTab(tab))
        return;
    if (!state.studioOpenTabs.includes(tab)) {
        state.studioOpenTabs = [...state.studioOpenTabs, tab];
    }
    if (!canCoexistInSplit(state.studioTab, tab)) {
        const prevPrimary = state.studioTab;
        if (canCoexistInSplit(tab, state.studioSecondaryTab)) {
            state.studioTab = state.studioSecondaryTab;
            state.studioSecondaryTab = tab;
        }
        else {
            state.studioTab = tab;
            state.studioSecondaryTab = pickDistinctSecondaryTab(tab, prevPrimary, state.studioOpenTabs);
        }
    }
    else {
        state.studioSecondaryTab = tab;
    }
    persistCurrentLayout();
    syncStudioPanes();
    syncPanelChromeState();
    notifyVisibleTabs();
}
export function toggleStudioSplit(force) {
    const nextSplit = typeof force === 'boolean' ? force : !state.studioSplit;
    if (nextSplit) {
        if (!dom.appEl.classList.contains('studio-open')) {
            openStudio(state.studioTab || 'start');
        }
        const studioRectW = dom.studioRoot?.getBoundingClientRect().width || state.studioWidth;
        if (!halvesFitWidth(studioRectW) && !state.studioExpanded) {
            state.studioExpanded = true;
            if (window.innerWidth > 960 && window.innerWidth < 1380) {
                dom.appEl.classList.add('sidebar-collapsed');
            }
            syncExpandedStudioWidth();
            dom.appEl.classList.toggle('studio-expanded', true);
        }
        const recentCandidate = lastActiveStudioTab
            && canCoexistInSplit(state.studioTab, lastActiveStudioTab)
            && state.studioOpenTabs.includes(lastActiveStudioTab)
            ? lastActiveStudioTab
            : undefined;
        const otherOpen = recentCandidate
            || state.studioOpenTabs.find((t) => t !== 'start' && canCoexistInSplit(state.studioTab, t))
            || state.studioOpenTabs.find((t) => canCoexistInSplit(state.studioTab, t));
        state.studioSecondaryTab = pickDistinctSecondaryTab(state.studioTab, otherOpen || state.studioSecondaryTab, state.studioOpenTabs);
        if (!state.studioOpenTabs.includes(state.studioSecondaryTab)) {
            state.studioOpenTabs = [...state.studioOpenTabs, state.studioSecondaryTab];
        }
    }
    state.studioSplit = nextSplit;
    persistCurrentLayout();
    syncStudioPanes();
    syncPanelChromeState();
    notifyVisibleTabs();
}
export function swapStudioSplitPanes() {
    if (!state.studioSplit)
        return;
    const prevPrimary = state.studioTab;
    state.studioTab = state.studioSecondaryTab;
    state.studioSecondaryTab = prevPrimary;
    persistCurrentLayout();
    syncStudioPanes();
    syncPanelChromeState();
    notifyVisibleTabs();
}
export function openStudio(tab) {
    closeAllPopovers();
    if (window.innerWidth <= 960)
        dom.appEl.classList.add('sidebar-collapsed');
    if (dom.studioRoot) {
        dom.studioRoot.style.flexBasis = '';
        dom.studioRoot.style.width = '';
    }
    applyStudioWidth(state.studioWidth || DEFAULT_STUDIO_W, false);
    dom.appEl.classList.add('studio-open');
    dom.appEl.classList.toggle('studio-expanded', Boolean(state.studioExpanded));
    if (tab) {
        setStudioTab(tab);
    }
    else {
        syncStudioPanes();
        syncPanelChromeState();
        notifyVisibleTabs();
    }
    setTimeout(scrollActiveTabIntoView, 220);
}
export function closeStudio() {
    closeStudioContextMenu();
    closeAllCustomSelects(false);
    state.studioExpanded = false;
    dom.appEl.classList.remove('studio-open', 'studio-expanded', 'studio-resizing');
    dom.studioResizer.classList.remove('dragging', 'snap-close');
    if (dom.studioRoot) {
        dom.studioRoot.style.flexBasis = '';
        dom.studioRoot.style.width = '';
    }
    tabHandlers.onBrowserDeactivate();
    tabHandlers.onTerminalDeactivate();
    syncPanelChromeState();
}
export function toggleStudioNav(tab) {
    if (dom.appEl.classList.contains('studio-open') && state.studioTab === tab && !state.studioSplit) {
        closeStudio();
    }
    else {
        openStudio(tab);
    }
}
export function toggleStudioMaximize() {
    if (!dom.appEl.classList.contains('studio-open'))
        return;
    state.studioExpanded = !state.studioExpanded;
    if (state.studioExpanded && window.innerWidth > 960 && window.innerWidth < 1380) {
        dom.appEl.classList.add('sidebar-collapsed');
    }
    syncExpandedStudioWidth();
    dom.appEl.classList.toggle('studio-expanded', state.studioExpanded);
    syncPanelChromeState();
    tabHandlers.onLayoutResized();
}
let resizing = false;
let snapClosePending = false;
let resizePointerId = null;
let resizeStartWidth = DEFAULT_STUDIO_W;
export function isStudioResizing() {
    return resizing;
}
export function endStudioResize(cancelled) {
    if (!resizing)
        return;
    resizing = false;
    const shouldSnapClose = !cancelled && snapClosePending;
    snapClosePending = false;
    dom.appEl.classList.remove('studio-resizing');
    dom.studioResizer.classList.remove('dragging', 'snap-close');
    if (resizePointerId !== null) {
        try {
            dom.studioResizer.releasePointerCapture(resizePointerId);
        }
        catch { /* ignore */ }
        resizePointerId = null;
    }
    if (shouldSnapClose) {
        applyStudioWidth(resizeStartWidth, false);
        closeStudio();
    }
    else if (cancelled) {
        applyStudioWidth(resizeStartWidth, false);
        tabHandlers.onLayoutResized();
    }
    else {
        applyStudioWidth(state.studioWidth, true);
        tabHandlers.onLayoutResized();
    }
}
export function bindStudioResizer() {
    dom.studioResizer.addEventListener('pointerdown', (e) => {
        if (resizing || e.button !== 0 || !e.isPrimary)
            return;
        if (!dom.appEl.classList.contains('studio-open') || state.studioExpanded)
            return;
        e.preventDefault();
        resizing = true;
        snapClosePending = false;
        resizeStartWidth = state.studioWidth || DEFAULT_STUDIO_W;
        resizePointerId = e.pointerId;
        dom.appEl.classList.add('studio-resizing');
        dom.studioResizer.classList.add('dragging');
        try {
            dom.studioResizer.setPointerCapture(e.pointerId);
        }
        catch { /* ignore */ }
    });
    dom.studioResizer.addEventListener('pointermove', (e) => {
        if (!resizing || e.pointerId !== resizePointerId)
            return;
        const rawW = window.innerWidth - e.clientX;
        if (rawW < 210) {
            snapClosePending = true;
            dom.studioResizer.classList.add('snap-close');
            return;
        }
        snapClosePending = false;
        dom.studioResizer.classList.remove('snap-close');
        applyStudioWidth(rawW, false);
    });
    dom.studioResizer.addEventListener('pointerup', (e) => { if (e.pointerId === resizePointerId)
        endStudioResize(false); });
    dom.studioResizer.addEventListener('pointercancel', (e) => { if (e.pointerId === resizePointerId)
        endStudioResize(true); });
    dom.studioResizer.addEventListener('lostpointercapture', (e) => { if (e.pointerId === resizePointerId)
        endStudioResize(true); });
    dom.studioResizer.addEventListener('dblclick', () => {
        if (!dom.appEl.classList.contains('studio-open'))
            return;
        state.studioExpanded = false;
        dom.appEl.classList.remove('studio-expanded');
        applyStudioWidth(DEFAULT_STUDIO_W, true);
        syncPanelChromeState();
        tabHandlers.onLayoutResized();
    });
    window.addEventListener('resize', () => {
        closeAllPopovers();
        if (dom.appEl.classList.contains('studio-open') && window.innerWidth > 960) {
            applyStudioWidth(state.studioWidth, false);
            tabHandlers.onLayoutResized();
        }
    });
}
export function bindStudioSplitDivider() {
    const divider = dom.studioSplitDivider;
    const grid = dom.studioPanesGrid;
    if (!divider || !grid)
        return;
    let splitDragging = false;
    let splitPointerId = null;
    const stopSplitDrag = (persist) => {
        if (!splitDragging)
            return;
        splitDragging = false;
        dom.appEl.classList.remove('studio-resizing');
        divider.classList.remove('dragging');
        if (splitPointerId !== null) {
            try {
                divider.releasePointerCapture(splitPointerId);
            }
            catch { /* ignore */ }
            splitPointerId = null;
        }
        if (persist)
            persistCurrentLayout();
        tabHandlers.onLayoutResized();
    };
    divider.addEventListener('pointerdown', (e) => {
        if (splitDragging || e.button !== 0 || !e.isPrimary)
            return;
        if (!state.studioSplit)
            return;
        e.preventDefault();
        splitDragging = true;
        splitPointerId = e.pointerId;
        dom.appEl.classList.add('studio-resizing');
        divider.classList.add('dragging');
        try {
            divider.setPointerCapture(e.pointerId);
        }
        catch { /* ignore */ }
    });
    divider.addEventListener('pointermove', (e) => {
        if (!splitDragging || e.pointerId !== splitPointerId)
            return;
        const rect = grid.getBoundingClientRect();
        if (rect.width <= 0)
            return;
        const rawRatio = (e.clientX - rect.left) / rect.width;
        state.studioSplitRatio = clampSplitRatio(rawRatio);
        applySplitRatioVar();
    });
    divider.addEventListener('pointerup', (e) => { if (e.pointerId === splitPointerId)
        stopSplitDrag(true); });
    divider.addEventListener('pointercancel', (e) => { if (e.pointerId === splitPointerId)
        stopSplitDrag(false); });
    divider.addEventListener('lostpointercapture', (e) => { if (e.pointerId === splitPointerId)
        stopSplitDrag(false); });
    divider.addEventListener('dblclick', () => {
        state.studioSplitRatio = 0.5;
        applySplitRatioVar();
        persistCurrentLayout();
        tabHandlers.onLayoutResized();
    });
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const PORTAL_ID = 'c-select-portal';
const MENU_GAP = 5;
const VIEWPORT_MARGIN = 10;
const MENU_MAX_HEIGHT = 280;
const MENU_MIN_HEIGHT = 96;
const TYPEAHEAD_RESET_MS = 650;
export function classifySelectVariant(id, className, inVaultRow, inSettingRow) {
    const classes = new Set(className.split(/\s+/).filter(Boolean));
    if (id === 'start-shell-select' || classes.has('start-shell-select'))
        return 'micro';
    if (id === 'license-plan-select')
        return 'vault-wide';
    if (id === 'vault-provider-select')
        return 'vault-provider';
    if (id === 'settings-perm-select'
        || id === 'settings-os-sandbox-select'
        || id === 'settings-effort-select'
        || inSettingRow) {
        return 'settings';
    }
    if (inVaultRow)
        return 'vault-wide';
    if (id === 'browser-engine-select'
        || id === 'studio-secondary-select'
        || id === 'artifact-version-select'
        || id === 'term-shell-select'
        || classes.has('pop-select')) {
        return 'compact';
    }
    return 'standard';
}
export function computeSelectMenuPosition(input) {
    const gap = input.gap ?? MENU_GAP;
    const margin = input.margin ?? VIEWPORT_MARGIN;
    const heightCap = input.maxMenuHeight ?? MENU_MAX_HEIGHT;
    const maxAllowedW = Math.max(120, input.viewportWidth - margin * 2);
    const minWidth = Math.min(maxAllowedW, Math.max(0, Math.round(input.anchor.width)));
    const effectiveW = Math.min(maxAllowedW, Math.max(minWidth, Math.round(input.menuWidth)));
    // Align flush with trigger left by default, or flush-right for right-anchored controls / overflow.
    let left = input.alignRight
        ? Math.round(input.anchor.right - effectiveW)
        : Math.round(input.anchor.left);
    if (!input.alignRight && left + effectiveW > input.viewportWidth - margin) {
        left = Math.round(input.anchor.right - effectiveW);
    }
    if (input.alignRight && left < margin) {
        left = Math.round(input.anchor.left);
    }
    left = Math.max(margin, Math.min(Math.max(margin, input.viewportWidth - effectiveW - margin), left));
    const spaceBelow = Math.max(0, input.viewportHeight - input.anchor.bottom - gap - margin);
    const spaceAbove = Math.max(0, input.anchor.top - gap - margin);
    const desiredH = Math.max(36, Math.round(input.menuHeight));
    const placement = (spaceBelow >= desiredH || spaceBelow >= spaceAbove) ? 'bottom' : 'top';
    const availableVertical = placement === 'top' ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(Math.min(MENU_MIN_HEIGHT, Math.max(48, Math.floor(availableVertical))), Math.min(heightCap, Math.floor(availableVertical)));
    const renderedH = Math.min(desiredH, maxHeight);
    const rawTop = placement === 'top'
        ? Math.round(input.anchor.top - renderedH - gap)
        : Math.round(input.anchor.bottom + gap);
    const maxTop = Math.max(margin, input.viewportHeight - renderedH - margin);
    const top = Math.max(margin, Math.min(maxTop, rawTop));
    return {
        left,
        top,
        minWidth,
        maxHeight,
        placement
    };
}
export function computePopoverPosition(input) {
    const gap = input.gap ?? 8;
    const margin = input.margin ?? VIEWPORT_MARGIN;
    const pw = Math.max(120, Math.round(input.popWidth));
    const ph = Math.max(48, Math.round(input.popHeight));
    let left = Math.round(input.anchor.left);
    if (left + pw > input.viewportWidth - margin) {
        left = Math.round(input.anchor.right - pw);
    }
    left = Math.max(margin, Math.min(Math.max(margin, input.viewportWidth - pw - margin), left));
    const spaceBelow = Math.max(0, input.viewportHeight - input.anchor.bottom - gap - margin);
    const spaceAbove = Math.max(0, input.anchor.top - gap - margin);
    let placement;
    if (input.preferUp) {
        placement = (spaceAbove >= ph || spaceAbove >= spaceBelow) ? 'top' : 'bottom';
    }
    else {
        placement = (spaceBelow >= ph || spaceBelow >= spaceAbove) ? 'bottom' : 'top';
    }
    const rawTop = placement === 'top'
        ? Math.round(input.anchor.top - ph - gap)
        : Math.round(input.anchor.bottom + gap);
    const maxTop = Math.max(margin, input.viewportHeight - ph - margin);
    const top = Math.max(margin, Math.min(maxTop, rawTop));
    return { left, top, placement };
}
const controllers = new WeakMap();
let portalEl = null;
let activeController = null;
let activeOptionButtons = [];
let activeHighlightIdx = -1;
let globalsBound = false;
let typeaheadBuffer = '';
let typeaheadSelect = null;
let typeaheadTimer = null;
let beforeOpenHook = null;
export function configureCustomSelectHooks(hooks) {
    beforeOpenHook = hooks.onBeforeOpen ?? null;
}
function createSvgNode(tag, attrs) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, v);
    }
    return el;
}
function createChevronSvg() {
    const svg = createSvgNode('svg', {
        class: 'c-select-chevron',
        viewBox: '0 0 24 24',
        'aria-hidden': 'true'
    });
    svg.appendChild(createSvgNode('polyline', { points: '6 9 12 15 18 9' }));
    return svg;
}
function createCheckSvg() {
    const svg = createSvgNode('svg', {
        class: 'c-select-check',
        viewBox: '0 0 24 24',
        'aria-hidden': 'true'
    });
    svg.appendChild(createSvgNode('polyline', { points: '5 12.5 9.5 17 19 7.5' }));
    return svg;
}
function ensurePortal() {
    if (portalEl && portalEl.isConnected)
        return portalEl;
    const existing = document.getElementById(PORTAL_ID);
    if (existing instanceof HTMLDivElement) {
        portalEl = existing;
        return portalEl;
    }
    const el = document.createElement('div');
    el.id = PORTAL_ID;
    el.className = 'c-select-menu';
    el.setAttribute('role', 'listbox');
    el.hidden = true;
    document.body.appendChild(el);
    portalEl = el;
    return el;
}
function isNativeHidden(select) {
    return Boolean(select.hidden) || select.style.display === 'none';
}
function hasVisibleOptions(select) {
    return Array.from(select.options).some((opt) => !opt.hidden && !opt.closest('optgroup[hidden]'));
}
function resolveOptionLabel(select) {
    const opts = select.options;
    if (opts.length === 0) {
        const fallback = select.getAttribute('data-placeholder')
            || (select.id === 'start-shell-select' || select.id === 'term-shell-select' ? 'Shell' : '');
        return { text: fallback, isPlaceholder: true };
    }
    const idx = select.selectedIndex >= 0 && select.selectedIndex < opts.length ? select.selectedIndex : 0;
    const opt = opts.item(idx);
    return { text: (opt?.textContent || '').trim(), isPlaceholder: false };
}
function setHighlightIndex(nextIdx, scrollIntoView) {
    if (activeOptionButtons.length === 0) {
        activeHighlightIdx = -1;
        return;
    }
    const clamped = Math.max(0, Math.min(activeOptionButtons.length - 1, nextIdx));
    activeHighlightIdx = clamped;
    for (let i = 0; i < activeOptionButtons.length; i += 1) {
        const btn = activeOptionButtons[i];
        const isHot = i === clamped;
        btn.classList.toggle('is-active', isHot);
        if (isHot && portalEl && btn.id) {
            portalEl.setAttribute('aria-activedescendant', btn.id);
        }
    }
    const target = activeOptionButtons[clamped];
    if (scrollIntoView && target) {
        target.scrollIntoView({ block: 'nearest' });
    }
}
function findEnabledOptionIndex(start, direction) {
    const len = activeOptionButtons.length;
    if (len === 0)
        return -1;
    for (let step = 0; step < len; step += 1) {
        const idx = ((start + direction * step) % len + len) % len;
        if (!activeOptionButtons[idx]?.disabled)
            return idx;
    }
    return -1;
}
function selectOptionByNativeIndex(controller, nativeIndex) {
    const { select } = controller;
    if (nativeIndex < 0 || nativeIndex >= select.options.length)
        return;
    const opt = select.options.item(nativeIndex);
    if (!opt || opt.matches(':disabled') || opt.hidden || opt.closest('optgroup[hidden]'))
        return;
    const changed = select.selectedIndex !== nativeIndex;
    select.selectedIndex = nativeIndex;
    controller.closeMenu(true);
    controller.syncFromNative();
    if (changed) {
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
    }
}
function positionActiveMenu() {
    if (!activeController || !portalEl || portalEl.hidden)
        return;
    const rect = activeController.trigger.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || isNativeHidden(activeController.select)) {
        activeController.closeMenu(false);
        return;
    }
    portalEl.style.minWidth = `${Math.round(rect.width)}px`;
    portalEl.style.maxHeight = `${MENU_MAX_HEIGHT}px`;
    const measuredW = portalEl.offsetWidth || rect.width;
    const measuredH = portalEl.scrollHeight || portalEl.offsetHeight || 120;
    const alignRight = Boolean(activeController.wrapper.closest('.pop-row, .setting-row, .deck-terminal-right, .doc-head-actions, .browser-tab-actions'));
    const pos = computeSelectMenuPosition({
        anchor: {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height
        },
        menuWidth: measuredW,
        menuHeight: measuredH,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        alignRight
    });
    portalEl.style.left = `${pos.left}px`;
    portalEl.style.top = `${pos.top}px`;
    portalEl.style.minWidth = `${pos.minWidth}px`;
    portalEl.style.maxHeight = `${pos.maxHeight}px`;
    portalEl.dataset.placement = pos.placement;
}
function renderPortalOptions(controller) {
    const portal = ensurePortal();
    const { select } = controller;
    portal.textContent = '';
    portal.className = `c-select-menu c-select-menu--${controller.variant}`;
    const ariaLabel = select.getAttribute('aria-label');
    if (ariaLabel)
        portal.setAttribute('aria-label', ariaLabel);
    else
        portal.removeAttribute('aria-label');
    activeOptionButtons = [];
    const selectedNativeIdx = select.selectedIndex;
    const idPrefix = `c-opt-${select.id || 'sel'}`;
    const appendOption = (opt) => {
        if (opt.hidden)
            return;
        const nativeIdx = opt.index;
        const isSelected = nativeIdx === selectedNativeIdx;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = `${idPrefix}-${nativeIdx}`;
        btn.className = `c-select-option${isSelected ? ' is-selected' : ''}`;
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
        btn.dataset.value = opt.value;
        btn.dataset.nativeIndex = String(nativeIdx);
        btn.disabled = opt.matches(':disabled');
        btn.tabIndex = -1;
        const labelSpan = document.createElement('span');
        labelSpan.className = 'c-select-option-label';
        labelSpan.textContent = (opt.textContent || '').trim();
        btn.appendChild(labelSpan);
        if (isSelected) {
            btn.appendChild(createCheckSvg());
        }
        const visualIdx = activeOptionButtons.length;
        btn.addEventListener('pointerenter', () => {
            if (!btn.disabled)
                setHighlightIndex(visualIdx, false);
        });
        btn.addEventListener('mousedown', (e) => {
            // Keep focus transition clean and avoid blurring trigger prematurely before click fires.
            e.preventDefault();
        });
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (!btn.disabled)
                selectOptionByNativeIndex(controller, nativeIdx);
        });
        activeOptionButtons.push(btn);
        portal.appendChild(btn);
    };
    for (const child of Array.from(select.children)) {
        if (child instanceof HTMLOptGroupElement) {
            if (child.hidden)
                continue;
            if (child.label) {
                const grp = document.createElement('div');
                grp.className = 'c-select-group-label';
                grp.textContent = child.label;
                portal.appendChild(grp);
            }
            for (const opt of Array.from(child.children)) {
                if (opt instanceof HTMLOptionElement)
                    appendOption(opt);
            }
        }
        else if (child instanceof HTMLOptionElement) {
            appendOption(child);
        }
    }
}
function handleTypeahead(controller, ch, whenOpen) {
    if (typeaheadTimer)
        clearTimeout(typeaheadTimer);
    if (typeaheadSelect !== controller.select)
        typeaheadBuffer = '';
    typeaheadSelect = controller.select;
    typeaheadBuffer = (typeaheadBuffer + ch.toLowerCase()).slice(0, 24);
    typeaheadTimer = setTimeout(() => {
        typeaheadBuffer = '';
        typeaheadTimer = null;
        typeaheadSelect = null;
    }, TYPEAHEAD_RESET_MS);
    const query = typeaheadBuffer;
    if (whenOpen && activeOptionButtons.length > 0) {
        const start = activeHighlightIdx >= 0 ? activeHighlightIdx : 0;
        for (let offset = 0; offset < activeOptionButtons.length; offset += 1) {
            const idx = (start + offset) % activeOptionButtons.length;
            const btn = activeOptionButtons[idx];
            if (!btn || btn.disabled)
                continue;
            const text = (btn.textContent || '').trim().toLowerCase();
            if (text.startsWith(query)) {
                setHighlightIndex(idx, true);
                return;
            }
        }
        return;
    }
    const opts = controller.select.options;
    const start = Math.max(0, controller.select.selectedIndex);
    for (let offset = 1; offset <= opts.length; offset += 1) {
        const idx = (start + offset) % opts.length;
        const opt = opts.item(idx);
        if (!opt || opt.matches(':disabled') || opt.hidden || opt.closest('optgroup[hidden]'))
            continue;
        if ((opt.textContent || '').trim().toLowerCase().startsWith(query)) {
            selectOptionByNativeIndex(controller, idx);
            return;
        }
    }
}
function bindGlobalListeners() {
    if (globalsBound || typeof document === 'undefined' || typeof window === 'undefined')
        return;
    globalsBound = true;
    document.addEventListener('pointerdown', (e) => {
        if (!activeController)
            return;
        const target = e.target;
        if ((portalEl && target && portalEl.contains(target))
            || (target && activeController.wrapper.contains(target))) {
            return;
        }
        if (target instanceof Element && activeController.select.id) {
            const labelEl = target.closest('label[for]');
            if (labelEl instanceof HTMLLabelElement && labelEl.htmlFor === activeController.select.id) {
                return;
            }
        }
        activeController.closeMenu(false);
    }, true);
    document.addEventListener('click', (e) => {
        const target = e.target;
        if (!(target instanceof Element))
            return;
        const labelEl = target.closest('label[for]');
        if (!(labelEl instanceof HTMLLabelElement) || !labelEl.htmlFor)
            return;
        const linked = document.getElementById(labelEl.htmlFor);
        if (!(linked instanceof HTMLSelectElement))
            return;
        const ctrl = controllers.get(linked);
        if (!ctrl || ctrl.trigger.disabled)
            return;
        e.preventDefault();
        e.stopPropagation();
        ctrl.trigger.focus();
        if (activeController === ctrl)
            ctrl.closeMenu(true);
        else
            ctrl.openMenu('selected');
    });
    document.addEventListener('keydown', (e) => {
        if (!activeController)
            return;
        const ctrl = activeController;
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            ctrl.closeMenu(true);
        }
        else if (e.key === 'ArrowDown') {
            e.preventDefault();
            e.stopPropagation();
            const next = findEnabledOptionIndex(activeHighlightIdx + 1, 1);
            if (next >= 0)
                setHighlightIndex(next, true);
        }
        else if (e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopPropagation();
            const prev = findEnabledOptionIndex(activeHighlightIdx <= 0 ? activeOptionButtons.length - 1 : activeHighlightIdx - 1, -1);
            if (prev >= 0)
                setHighlightIndex(prev, true);
        }
        else if (e.key === 'Home') {
            e.preventDefault();
            e.stopPropagation();
            const first = findEnabledOptionIndex(0, 1);
            if (first >= 0)
                setHighlightIndex(first, true);
        }
        else if (e.key === 'End') {
            e.preventDefault();
            e.stopPropagation();
            const last = findEnabledOptionIndex(activeOptionButtons.length - 1, -1);
            if (last >= 0)
                setHighlightIndex(last, true);
        }
        else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            const activeBtn = activeOptionButtons[activeHighlightIdx];
            if (activeBtn && !activeBtn.disabled) {
                const nativeIdx = Number(activeBtn.dataset.nativeIndex);
                if (Number.isInteger(nativeIdx)) {
                    selectOptionByNativeIndex(ctrl, nativeIdx);
                }
            }
            else {
                ctrl.closeMenu(true);
            }
        }
        else if (e.key === 'Tab') {
            ctrl.closeMenu(false);
        }
        else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
            e.preventDefault();
            e.stopPropagation();
            handleTypeahead(ctrl, e.key, true);
        }
    }, true);
    window.addEventListener('resize', () => {
        if (activeController)
            positionActiveMenu();
    });
    window.addEventListener('scroll', (e) => {
        if (!activeController || !portalEl || portalEl.hidden)
            return;
        const target = e.target;
        if (target instanceof Node && portalEl.contains(target))
            return;
        const triggerRect = activeController.trigger.getBoundingClientRect();
        if (target instanceof HTMLElement) {
            const scrollRect = target.getBoundingClientRect();
            if (triggerRect.bottom < scrollRect.top + 4
                || triggerRect.top > scrollRect.bottom - 4
                || triggerRect.right < scrollRect.left + 4
                || triggerRect.left > scrollRect.right - 4) {
                activeController.closeMenu(false);
                return;
            }
        }
        positionActiveMenu();
    }, true);
}
function patchNativePropertySync(select, onMutated) {
    const proto = HTMLSelectElement.prototype;
    for (const prop of ['value', 'selectedIndex']) {
        const desc = Object.getOwnPropertyDescriptor(proto, prop);
        if (!desc || !desc.get || !desc.set)
            continue;
        try {
            Object.defineProperty(select, prop, {
                configurable: true,
                enumerable: desc.enumerable ?? true,
                get() {
                    return desc.get.call(this);
                },
                set(next) {
                    desc.set.call(this, next);
                    onMutated();
                }
            });
        }
        catch {
            // Fall back gracefully if a non-standard environment freezes select properties.
        }
    }
}
export function enhanceSelect(select) {
    if (controllers.has(select))
        return;
    const parent = select.parentNode;
    if (!parent)
        return;
    bindGlobalListeners();
    const inVaultRow = Boolean(select.closest('.vault-row'));
    const inSettingRow = Boolean(select.closest('.setting-row'));
    const variant = classifySelectVariant(select.id || '', select.className || '', inVaultRow, inSettingRow);
    const wrapper = document.createElement('div');
    wrapper.className = `c-select c-select--${variant}`;
    if (select.id)
        wrapper.dataset.selectFor = select.id;
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'c-select-trigger';
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', PORTAL_ID);
    if (select.id)
        trigger.dataset.selectTrigger = select.id;
    const ariaLabel = select.getAttribute('aria-label');
    if (ariaLabel)
        trigger.setAttribute('aria-label', ariaLabel);
    const ariaLabelledBy = select.getAttribute('aria-labelledby');
    if (ariaLabelledBy)
        trigger.setAttribute('aria-labelledby', ariaLabelledBy);
    const valueSpan = document.createElement('span');
    valueSpan.className = 'c-select-value';
    trigger.appendChild(valueSpan);
    trigger.appendChild(createChevronSvg());
    parent.insertBefore(wrapper, select);
    wrapper.appendChild(select);
    wrapper.appendChild(trigger);
    select.classList.add('c-select-native');
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');
    const controller = {
        select,
        wrapper,
        trigger,
        valueSpan,
        variant,
        observer: new MutationObserver(() => {
            controller.syncFromNative();
        }),
        syncFromNative() {
            const hidden = isNativeHidden(select);
            wrapper.hidden = hidden;
            const disabled = select.disabled;
            trigger.disabled = disabled;
            wrapper.classList.toggle('is-disabled', disabled);
            const { text, isPlaceholder } = resolveOptionLabel(select);
            valueSpan.textContent = text;
            valueSpan.classList.toggle('is-placeholder', isPlaceholder);
            if (text)
                trigger.title = text;
            else
                trigger.removeAttribute('title');
            if (activeController === controller) {
                if (hidden || disabled || !hasVisibleOptions(select)) {
                    controller.closeMenu(false);
                }
                else {
                    const value = activeOptionButtons[activeHighlightIdx]?.dataset.value;
                    renderPortalOptions(controller);
                    ensurePortal().classList.add('open');
                    positionActiveMenu();
                    const index = activeOptionButtons.findIndex((btn) => !btn.disabled && btn.dataset.value === value);
                    const selected = activeOptionButtons.findIndex((btn) => btn.classList.contains('is-selected'));
                    setHighlightIndex(index >= 0 ? index : findEnabledOptionIndex(Math.max(0, selected), 1), true);
                }
            }
        },
        openMenu(focusMode = 'selected') {
            if (select.disabled || isNativeHidden(select) || !hasVisibleOptions(select))
                return;
            if (beforeOpenHook)
                beforeOpenHook(wrapper);
            if (activeController && activeController !== controller) {
                activeController.closeMenu(false);
            }
            activeController = controller;
            wrapper.classList.add('is-open');
            trigger.setAttribute('aria-expanded', 'true');
            const portal = ensurePortal();
            renderPortalOptions(controller);
            portal.hidden = false;
            portal.classList.add('open');
            let initialIdx = activeOptionButtons.findIndex((b) => b.classList.contains('is-selected') && !b.disabled);
            if (focusMode === 'first')
                initialIdx = findEnabledOptionIndex(0, 1);
            else if (focusMode === 'last')
                initialIdx = findEnabledOptionIndex(activeOptionButtons.length - 1, -1);
            else if (initialIdx < 0)
                initialIdx = findEnabledOptionIndex(0, 1);
            positionActiveMenu();
            setHighlightIndex(initialIdx, true);
        },
        closeMenu(restoreFocus) {
            if (activeController !== controller)
                return;
            activeController = null;
            activeOptionButtons = [];
            activeHighlightIdx = -1;
            wrapper.classList.remove('is-open');
            trigger.setAttribute('aria-expanded', 'false');
            if (portalEl) {
                portalEl.classList.remove('open');
                portalEl.hidden = true;
                portalEl.textContent = '';
                portalEl.removeAttribute('aria-activedescendant');
            }
            if (restoreFocus && trigger.isConnected && !trigger.disabled) {
                trigger.focus();
            }
        }
    };
    controllers.set(select, controller);
    trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        if (activeController === controller) {
            controller.closeMenu(true);
        }
        else {
            controller.openMenu('selected');
        }
    });
    trigger.addEventListener('keydown', (e) => {
        if (activeController === controller)
            return;
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            controller.openMenu('selected');
        }
        else if (e.key === 'ArrowDown') {
            e.preventDefault();
            e.stopPropagation();
            controller.openMenu('selected');
        }
        else if (e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopPropagation();
            controller.openMenu('last');
        }
        else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
            e.preventDefault();
            handleTypeahead(controller, e.key, false);
        }
    });
    select.addEventListener('change', () => {
        controller.syncFromNative();
    });
    patchNativePropertySync(select, () => {
        controller.syncFromNative();
    });
    controller.observer.observe(select, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['disabled', 'hidden', 'style', 'selected', 'label']
    });
    controller.syncFromNative();
}
export function enhanceAllCustomSelects(root = document) {
    const selects = root.querySelectorAll('select');
    selects.forEach((sel) => enhanceSelect(sel));
}
export function syncCustomSelect(select) {
    if (!select)
        return;
    controllers.get(select)?.syncFromNative();
}
export function closeAllCustomSelects(restoreFocus = false) {
    if (!activeController)
        return false;
    activeController.closeMenu(restoreFocus);
    return true;
}
export function isInsideCustomSelectMenu(target) {
    if (!target)
        return false;
    if (portalEl && portalEl.contains(target))
        return true;
    if (activeController && activeController.wrapper.contains(target))
        return true;
    return false;
}
export function hasOpenCustomSelect() {
    return activeController !== null;
}

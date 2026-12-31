import { announceAlert, announceStatus, dom } from './dom.js';
import { apiUrl, authHeaders, state } from './state.js';
import { closeAllPopovers, positionPopover } from './studioShell.js';
import { setStartWorkspaceLabel } from './studioStart.js';
import { reloadSearchPrefsForWorkspace } from './fileTreePanel.js';
let callbacks = {
    createErrorTurn: () => { }
};
export function configureModelPickerCallbacks(cbs) {
    callbacks = cbs;
}
export async function loadHealth() {
    const res = await fetch(apiUrl('/api/health'), { headers: authHeaders() }).catch(() => null);
    if (!res) {
        dom.wsMetaEl.textContent = 'Local server unreachable';
        return;
    }
    if (!res.ok) {
        dom.wsNameEl.textContent = 'Auth required';
        dom.wsMetaEl.textContent = 'Open URL printed by causyne web';
        callbacks.createErrorTurn('Missing or invalid Skybridge token. Open the URL printed by `causyne web`.');
        return;
    }
    const data = await res.json().catch(() => null);
    if (!data) {
        dom.wsMetaEl.textContent = 'Invalid server response';
        return;
    }
    state.activeProvider = data.provider || 'unconfigured';
    state.activeModel = data.model || 'default';
    state.workspaceRoot = data.workspaceRoot || '';
    state.previewBaseUrl = data.previewBaseUrl || '';
    state.hostPlatform = data.platform || '';
    state.desktopCapabilities = data.desktopCapabilities ?? null;
    dom.wsNameEl.textContent = data.workspaceName || 'Workspace';
    dom.wsNameEl.title = data.workspaceRoot || data.workspaceName || 'Workspace';
    if (data.updateNotice?.kind === 'available' && data.updateNotice.latest) {
        dom.wsMetaEl.textContent = `v${data.version || ''} · v${data.updateNotice.latest} available`;
        dom.wsMetaEl.title = `Causyne Agent v${data.updateNotice.latest} is available. Run "causyne update" to upgrade.`;
    }
    else {
        dom.wsMetaEl.textContent = `v${data.version || ''}`;
        dom.wsMetaEl.title = `Causyne Agent v${data.version || ''}`;
    }
    setStartWorkspaceLabel(data.workspaceName || 'Workspace');
    reloadSearchPrefsForWorkspace();
    if (dom.settingsWsPath)
        dom.settingsWsPath.textContent = data.workspaceRoot || '';
    const cleanModel = String(state.activeModel || '').split('/').pop() || state.activeProvider;
    dom.modelTriggerName.textContent = cleanModel === 'default' ? state.activeProvider : cleanModel;
}
function updateModelRefreshUi() {
    const btn = dom.modelPopover.querySelector('.mp-refresh-btn');
    if (!btn)
        return;
    btn.disabled = state.modelRefreshing;
    btn.textContent = state.modelRefreshing ? 'Refreshing...' : 'Refresh';
}
async function selectModel(provider, model) {
    closeAllPopovers();
    const res = await fetch(apiUrl('/api/model'), {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ provider, model })
    }).catch(() => null);
    if (!res || !res.ok) {
        const err = res ? await res.json().catch(() => null) : null;
        announceAlert(err?.error || 'Could not switch model. Local server unreachable.');
        return;
    }
    const data = await res.json().catch(() => null) ?? {};
    state.activeProvider = data.provider || provider;
    state.activeModel = data.model || model;
    const cleanModel = String(state.activeModel || '').split('/').pop() || state.activeProvider;
    dom.modelTriggerName.textContent = cleanModel === 'default' ? state.activeProvider : cleanModel;
    announceStatus(`Switched model to ${cleanModel}`);
    void loadModels();
}
async function disconnectOpenRouterAccount() {
    const res = await fetch(apiUrl('/api/model'), {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'disconnect', provider: 'openrouter' })
    }).catch(() => null);
    if (!res || !res.ok) {
        const err = res ? await res.json().catch(() => null) : null;
        announceAlert(err?.error || 'Could not disconnect OpenRouter account.');
        return;
    }
    const data = await res.json().catch(() => null) ?? {};
    state.activeProvider = data.provider || state.activeProvider;
    state.activeModel = data.model || state.activeModel;
    state.modelNotice = 'Disconnected OpenRouter account.';
    await loadModels();
}
function fuzzyMatchModelItem(item, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q)
        return true;
    const hay = [
        item.label || '',
        item.category || '',
        item.id || '',
        item.description || '',
        item.value?.providerLabel || ''
    ].join(' ').toLowerCase();
    const tokens = q.split(/\s+/).filter(Boolean);
    for (const tok of tokens) {
        if (hay.includes(tok))
            continue;
        let ti = 0;
        for (let hi = 0; hi < hay.length && ti < tok.length; hi += 1) {
            if (hay[hi] === tok[ti])
                ti += 1;
        }
        if (ti < tok.length)
            return false;
    }
    return true;
}
const MAX_ACP_MODELS = 10;
function buildAcpModelGroups(rawItems) {
    const byPeer = new Map();
    const orderedPeers = [];
    for (const item of rawItems) {
        const key = item.value?.providerId || item.category || 'peer';
        let list = byPeer.get(key);
        if (!list) {
            list = [];
            byPeer.set(key, list);
            orderedPeers.push(key);
        }
        list.push(item);
    }
    const groups = [];
    for (const key of orderedPeers) {
        const peerItems = byPeer.get(key) || [];
        const installedModels = peerItems.filter((it) => it.value?.installed && !it.value?.isToggle);
        if (installedModels.length <= MAX_ACP_MODELS) {
            groups.push({
                key,
                category: peerItems[0]?.category || '',
                primary: peerItems,
                overflow: [],
                providerLabel: peerItems[0]?.value?.providerLabel || key
            });
            continue;
        }
        const first = installedModels[0];
        groups.push({
            key,
            category: first?.category || '',
            primary: installedModels.slice(0, MAX_ACP_MODELS),
            overflow: installedModels.slice(MAX_ACP_MODELS),
            providerLabel: first?.value?.providerLabel || key
        });
    }
    return groups;
}
function makeToggleItem(group, expanded) {
    return {
        id: group.key + (expanded ? ':__load_less__' : ':__load_more__'),
        label: expanded
            ? `Show fewer (top ${MAX_ACP_MODELS})`
            : `Show ${group.overflow.length} more models...`,
        category: group.category,
        description: expanded ? 'collapse' : 'expand',
        value: {
            type: 'toggle',
            isToggle: true,
            action: expanded ? 'collapse' : 'expand',
            peerKey: group.key,
            providerId: group.key,
            modelId: '',
            providerLabel: group.providerLabel,
            installed: true,
            isCurrent: false,
            isConfigured: true
        }
    };
}
function getVisibleModelItems() {
    if (!state.models || !state.models.tabs)
        return [];
    const tab = state.modelTab || state.models.initialTab || 'acp';
    const rawItems = Array.isArray(state.models.tabs[tab]) ? state.models.tabs[tab] : [];
    const q = String(state.modelQuery || '').trim();
    if (q) {
        return rawItems.filter((item) => !(item.value && item.value.isToggle) && fuzzyMatchModelItem(item, q));
    }
    if (tab !== 'acp')
        return rawItems;
    const out = [];
    for (const group of buildAcpModelGroups(rawItems)) {
        for (const it of group.primary)
            out.push(it);
        if (group.overflow.length > 0) {
            const expanded = state.modelExpandedPeers.has(group.key);
            if (expanded) {
                for (const it of group.overflow)
                    out.push(it);
            }
            out.push(makeToggleItem(group, expanded));
        }
    }
    return out;
}
function getVisibleRowButtons(listEl) {
    return Array.from(listEl.querySelectorAll('.mp-row')).filter((btn) => !btn.closest('.mp-overflow-drawer:not(.is-open)'));
}
function updateModelFootCount() {
    const footCount = dom.modelPopover.querySelector('.mp-foot-count');
    if (!footCount)
        return;
    const items = getVisibleModelItems();
    const selectableCount = items.filter((it) => !(it.value && (it.value.isToggle || it.value.type === 'action'))).length;
    footCount.textContent = `${selectableCount}${selectableCount === 1 ? ' model' : ' models'}`;
}
function syncFocusedModelRow(scrollFocused) {
    const listEl = dom.modelPopover.querySelector('.mp-list');
    if (!listEl)
        return;
    const visibleRows = getVisibleRowButtons(listEl);
    if (visibleRows.length === 0) {
        state.modelSelectedIndex = 0;
        return;
    }
    if (state.modelSelectedIndex < 0)
        state.modelSelectedIndex = 0;
    if (state.modelSelectedIndex >= visibleRows.length) {
        state.modelSelectedIndex = visibleRows.length - 1;
    }
    let focusedBtn = null;
    visibleRows.forEach((row, idx) => {
        const active = idx === state.modelSelectedIndex;
        row.classList.toggle('focused', active);
        if (active)
            focusedBtn = row;
    });
    if (scrollFocused && focusedBtn) {
        focusedBtn.scrollIntoView({ block: 'nearest' });
    }
}
function createToggleChevronSvg() {
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('class', 'mp-toggle-chevron');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svgNs, 'path');
    path.setAttribute('d', 'M4 6l4 4 4-4');
    svg.appendChild(path);
    return svg;
}
function applyPeerDrawerState(listEl, peerKey, expanded) {
    const drawers = Array.from(listEl.querySelectorAll('.mp-overflow-drawer'));
    const drawer = drawers.find((el) => el.dataset.peerDrawer === peerKey);
    const toggles = Array.from(listEl.querySelectorAll('.mp-row.toggle'));
    const toggleBtn = toggles.find((el) => el.dataset.peerToggle === peerKey);
    if (!drawer || !toggleBtn)
        return false;
    drawer.classList.toggle('is-open', expanded);
    drawer.setAttribute('aria-hidden', expanded ? 'false' : 'true');
    drawer.querySelectorAll('.mp-row').forEach((row) => {
        row.tabIndex = expanded ? 0 : -1;
        if (!expanded)
            row.classList.remove('focused');
    });
    const overflowCount = Number(toggleBtn.dataset.overflowCount || '0');
    toggleBtn.classList.toggle('is-expanded', expanded);
    toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    toggleBtn.title = peerKey + (expanded ? ':__load_less__' : ':__load_more__');
    const lbl = toggleBtn.querySelector('.mp-row-label');
    if (lbl) {
        lbl.textContent = expanded
            ? `Show fewer (top ${MAX_ACP_MODELS})`
            : `Show ${overflowCount} more models...`;
    }
    const st = toggleBtn.querySelector('.mp-row-status');
    if (st)
        st.textContent = expanded ? 'collapse' : 'expand';
    return true;
}
function togglePeerExpanded(peerKey, scrollFocused) {
    const nextExpanded = !state.modelExpandedPeers.has(peerKey);
    if (nextExpanded)
        state.modelExpandedPeers.add(peerKey);
    else
        state.modelExpandedPeers.delete(peerKey);
    const listEl = dom.modelPopover.querySelector('.mp-list');
    if (!listEl || !applyPeerDrawerState(listEl, peerKey, nextExpanded)) {
        renderModelListOnly(scrollFocused);
        return;
    }
    const visibleRows = getVisibleRowButtons(listEl);
    if (nextExpanded) {
        const drawer = Array.from(listEl.querySelectorAll('.mp-overflow-drawer'))
            .find((el) => el.dataset.peerDrawer === peerKey);
        const firstOverflow = drawer?.querySelector('.mp-row') || null;
        const targetIdx = firstOverflow ? visibleRows.indexOf(firstOverflow) : -1;
        if (targetIdx >= 0)
            state.modelSelectedIndex = targetIdx;
    }
    else {
        const toggleBtn = Array.from(listEl.querySelectorAll('.mp-row.toggle'))
            .find((el) => el.dataset.peerToggle === peerKey) || null;
        const targetIdx = toggleBtn ? visibleRows.indexOf(toggleBtn) : -1;
        if (targetIdx >= 0)
            state.modelSelectedIndex = targetIdx;
    }
    updateModelFootCount();
    syncFocusedModelRow(scrollFocused);
}
function activateModelPickerItem(item, fromKeyboard = false) {
    if (!item || !item.value)
        return;
    const v = item.value;
    if (v.isToggle && v.peerKey) {
        togglePeerExpanded(v.peerKey, fromKeyboard);
        return;
    }
    if (v.type === 'action' && v.action === 'disconnect' && v.providerId === 'openrouter') {
        void disconnectOpenRouterAccount();
        return;
    }
    if (v.type === 'acp' && !v.installed) {
        state.modelNotice = v.setupInstruction || `${v.providerLabel || 'Peer'} is not installed on PATH yet.`;
        renderModelListOnly(false);
        return;
    }
    if ((v.type === 'byok' || v.type === 'free') && !v.isConfigured && v.providerId !== 'ollama') {
        closeAllPopovers();
        if (callbacks.openVaultSettings) {
            callbacks.openVaultSettings();
        }
        else {
            dom.settingsModal.classList.add('open');
        }
        if (dom.vaultProviderSelect && v.providerId) {
            const opt = Array.from(dom.vaultProviderSelect.options).find((o) => o.value === v.providerId);
            if (opt)
                dom.vaultProviderSelect.value = v.providerId;
        }
        dom.vaultStatusEl.textContent = `Add your ${v.envVar || `${v.providerLabel || v.providerId || 'provider'} API key`} to use ${v.modelId || 'this model'}.`;
        dom.vaultKeyInput.focus();
        return;
    }
    state.modelNotice = '';
    if (v.providerId)
        void selectModel(v.providerId, v.modelId || '');
}
function switchModelTab(nextTab) {
    if (state.modelTab === nextTab)
        return;
    state.modelTab = nextTab;
    state.modelSelectedIndex = 0;
    state.modelNotice = '';
    renderModelPopover();
}
export function ensureModelPickerShell() {
    if (dom.modelPopover.querySelector('.mp-head'))
        return;
    dom.modelPopover.textContent = '';
    if (dom.modelPopover.dataset.clickGuardBound !== '1') {
        dom.modelPopover.dataset.clickGuardBound = '1';
        dom.modelPopover.addEventListener('click', (e) => {
            e.stopPropagation();
        });
    }
    const head = document.createElement('div');
    head.className = 'mp-head';
    const topRow = document.createElement('div');
    topRow.className = 'mp-top-row';
    const tabsEl = document.createElement('div');
    tabsEl.className = 'mp-tabs';
    tabsEl.setAttribute('role', 'tablist');
    const tabDefs = [
        { id: 'acp', label: 'ACP' },
        { id: 'byok', label: 'BYOK' },
        { id: 'free', label: 'FREE' }
    ];
    for (const def of tabDefs) {
        const tb = document.createElement('button');
        tb.type = 'button';
        tb.className = 'mp-tab';
        tb.setAttribute('role', 'tab');
        tb.dataset.mptab = def.id;
        tb.textContent = def.label;
        tb.addEventListener('click', (e) => {
            e.stopPropagation();
            switchModelTab(def.id);
        });
        tabsEl.appendChild(tb);
    }
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'mp-refresh-btn';
    refreshBtn.textContent = 'Refresh';
    refreshBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void loadModels('refresh');
    });
    topRow.appendChild(tabsEl);
    topRow.appendChild(refreshBtn);
    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'mp-search';
    searchInput.placeholder = 'Filter models (e.g. gemini, sonnet, deepseek)...';
    searchInput.setAttribute('aria-label', 'Filter models');
    searchInput.addEventListener('input', () => {
        state.modelQuery = searchInput.value || '';
        state.modelSelectedIndex = 0;
        renderModelListOnly(false);
    });
    searchInput.addEventListener('keydown', (e) => {
        const items = getVisibleModelItems();
        const tabOrder = ['acp', 'byok', 'free'];
        const curTabIdx = Math.max(0, tabOrder.indexOf(state.modelTab || 'acp'));
        if (e.key === 'Tab') {
            e.preventDefault();
            const nextIdx = (curTabIdx + (e.shiftKey ? 2 : 1)) % 3;
            switchModelTab(tabOrder[nextIdx] || 'acp');
            return;
        }
        if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !searchInput.value) {
            e.preventDefault();
            const nextIdx = e.key === 'ArrowRight' ? Math.min(2, curTabIdx + 1) : Math.max(0, curTabIdx - 1);
            switchModelTab(tabOrder[nextIdx] || 'acp');
            return;
        }
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (items.length > 0) {
                state.modelSelectedIndex = (state.modelSelectedIndex + 1) % items.length;
                syncFocusedModelRow(true);
            }
            return;
        }
        if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (items.length > 0) {
                state.modelSelectedIndex = (state.modelSelectedIndex - 1 + items.length) % items.length;
                syncFocusedModelRow(true);
            }
            return;
        }
        if (e.key === 'Enter') {
            e.preventDefault();
            if (items.length > 0) {
                const chosen = items[Math.min(state.modelSelectedIndex, items.length - 1)];
                activateModelPickerItem(chosen, true);
            }
            return;
        }
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeAllPopovers();
            dom.modelTriggerBtn.focus();
        }
    });
    head.appendChild(topRow);
    head.appendChild(searchInput);
    const noteEl = document.createElement('div');
    noteEl.className = 'mp-note';
    noteEl.style.display = 'none';
    const listEl = document.createElement('div');
    listEl.className = 'mp-list';
    const footEl = document.createElement('div');
    footEl.className = 'mp-foot';
    const footLeft = document.createElement('span');
    footLeft.textContent = 'Tab switch · ↑↓ navigate · Enter select';
    const footCount = document.createElement('span');
    footCount.className = 'mp-foot-count';
    footEl.appendChild(footLeft);
    footEl.appendChild(footCount);
    dom.modelPopover.appendChild(head);
    dom.modelPopover.appendChild(noteEl);
    dom.modelPopover.appendChild(listEl);
    dom.modelPopover.appendChild(footEl);
}
function createModelRowButton(listEl, item, hiddenInDrawer = false) {
    const v = item.value || {};
    const btn = document.createElement('button');
    btn.type = 'button';
    const isCurrent = Boolean(v.isCurrent);
    const isMuted = (v.type === 'acp' && !v.installed)
        || ((v.type === 'byok' || v.type === 'free') && !v.isConfigured && v.providerId !== 'ollama');
    const isDanger = v.type === 'action' && v.action === 'disconnect';
    btn.className = 'mp-row'
        + (isCurrent ? ' current' : '')
        + (v.isToggle ? ' toggle' : '')
        + (isMuted ? ' muted' : '')
        + (isDanger ? ' danger' : '');
    btn.title = item.id || item.label || '';
    if (hiddenInDrawer)
        btn.tabIndex = -1;
    const lbl = document.createElement('span');
    lbl.className = 'mp-row-label';
    lbl.textContent = item.label || '';
    const st = document.createElement('span');
    st.className = `mp-row-status${isCurrent ? ' is-active' : (v.installed && v.isConfigured ? ' is-ready' : '')}`;
    st.textContent = item.description || '';
    btn.appendChild(lbl);
    if (v.isToggle) {
        const meta = document.createElement('span');
        meta.className = 'mp-toggle-meta';
        meta.appendChild(st);
        meta.appendChild(createToggleChevronSvg());
        btn.appendChild(meta);
    }
    else {
        btn.appendChild(st);
    }
    btn.addEventListener('mouseenter', () => {
        const visibleRows = getVisibleRowButtons(listEl);
        const idx = visibleRows.indexOf(btn);
        if (idx < 0 || state.modelSelectedIndex === idx)
            return;
        state.modelSelectedIndex = idx;
        visibleRows.forEach((row) => row.classList.remove('focused'));
        btn.classList.add('focused');
    });
    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        activateModelPickerItem(item, false);
    });
    return btn;
}
function computeModelListSignature(tab, query, rawItems) {
    const itemSig = rawItems.map((it) => {
        const v = it.value || {};
        return `${it.id || ''}|${it.label || ''}|${it.category || ''}|${it.description || ''}|${v.installed ? 1 : 0}|${v.isCurrent ? 1 : 0}|${v.isConfigured ? 1 : 0}`;
    }).join('\n');
    return `${tab}\u0000${query}\u0000${itemSig}`;
}
function renderModelListOnly(scrollFocused) {
    const listEl = dom.modelPopover.querySelector('.mp-list');
    const noteEl = dom.modelPopover.querySelector('.mp-note');
    if (!listEl)
        return;
    if (noteEl) {
        if (state.modelNotice) {
            noteEl.textContent = state.modelNotice;
            noteEl.style.display = 'block';
        }
        else {
            noteEl.textContent = '';
            noteEl.style.display = 'none';
        }
    }
    const tab = state.modelTab || state.models?.initialTab || 'acp';
    const rawItems = Array.isArray(state.models?.tabs?.[tab]) ? state.models.tabs[tab] : [];
    const q = String(state.modelQuery || '').trim();
    const nextSig = computeModelListSignature(tab, q, rawItems);
    if (listEl.dataset.renderSig === nextSig && listEl.childElementCount > 0) {
        listEl.querySelectorAll('.mp-overflow-drawer').forEach((drawer) => {
            const peerKey = drawer.dataset.peerDrawer || '';
            if (peerKey)
                applyPeerDrawerState(listEl, peerKey, state.modelExpandedPeers.has(peerKey));
        });
        updateModelFootCount();
        syncFocusedModelRow(scrollFocused);
        return;
    }
    listEl.dataset.renderSig = nextSig;
    listEl.textContent = '';
    const visibleItems = getVisibleModelItems();
    updateModelFootCount();
    if (visibleItems.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'mp-empty';
        empty.textContent = q ? 'No models matched your search in this tab.' : 'Loading models...';
        listEl.appendChild(empty);
        state.modelSelectedIndex = 0;
        return;
    }
    let currentCategory = '';
    const appendCategoryHeader = (category) => {
        if (category && category !== currentCategory) {
            currentCategory = category;
            const cat = document.createElement('div');
            cat.className = 'mp-cat';
            cat.textContent = currentCategory;
            listEl.appendChild(cat);
        }
    };
    if (q || tab !== 'acp') {
        for (const item of visibleItems) {
            appendCategoryHeader(item.category || '');
            listEl.appendChild(createModelRowButton(listEl, item, false));
        }
    }
    else {
        for (const group of buildAcpModelGroups(rawItems)) {
            for (const item of group.primary) {
                appendCategoryHeader(item.category || group.category);
                listEl.appendChild(createModelRowButton(listEl, item, false));
            }
            if (group.overflow.length > 0) {
                const expanded = state.modelExpandedPeers.has(group.key);
                const drawer = document.createElement('div');
                drawer.className = `mp-overflow-drawer${expanded ? ' is-open' : ''}`;
                drawer.dataset.peerDrawer = group.key;
                drawer.setAttribute('aria-hidden', expanded ? 'false' : 'true');
                const inner = document.createElement('div');
                inner.className = 'mp-overflow-inner';
                for (const extraItem of group.overflow) {
                    inner.appendChild(createModelRowButton(listEl, extraItem, !expanded));
                }
                drawer.appendChild(inner);
                listEl.appendChild(drawer);
                const toggleItem = makeToggleItem(group, expanded);
                const toggleBtn = createModelRowButton(listEl, toggleItem, false);
                toggleBtn.dataset.peerToggle = group.key;
                toggleBtn.dataset.overflowCount = String(group.overflow.length);
                toggleBtn.classList.toggle('is-expanded', expanded);
                toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
                listEl.appendChild(toggleBtn);
            }
        }
    }
    syncFocusedModelRow(scrollFocused);
}
export function renderModelPopover() {
    ensureModelPickerShell();
    const activeTab = state.modelTab || state.models?.initialTab || 'acp';
    state.modelTab = activeTab;
    const tabsData = state.models?.tabs || {};
    dom.modelPopover.querySelectorAll('.mp-tab').forEach((tb) => {
        const id = tb.dataset.mptab || '';
        const isSelected = id === activeTab;
        tb.classList.toggle('active', isSelected);
        tb.setAttribute('aria-selected', isSelected ? 'true' : 'false');
        const list = Array.isArray(tabsData[id]) ? tabsData[id] : [];
        const hasActive = list.some((it) => Boolean(it?.value?.isCurrent));
        tb.textContent = '';
        if (hasActive) {
            const dot = document.createElement('span');
            dot.className = 'mp-tab-dot';
            tb.appendChild(dot);
        }
        tb.appendChild(document.createTextNode(id === 'acp' ? 'ACP' : (id === 'byok' ? 'BYOK' : 'FREE')));
    });
    const searchInput = dom.modelPopover.querySelector('.mp-search');
    if (searchInput && searchInput.value !== state.modelQuery)
        searchInput.value = state.modelQuery;
    updateModelRefreshUi();
    renderModelListOnly(false);
}
export async function loadModels(mode) {
    const isRefresh = mode === 'refresh';
    const isLive = mode === 'live';
    if (isRefresh || isLive) {
        state.modelRefreshing = true;
        updateModelRefreshUi();
    }
    const qs = isRefresh ? '?refresh=1' : (isLive ? '?live=1' : '');
    try {
        const res = await fetch(apiUrl(`/api/models${qs}`), { headers: authHeaders() }).catch(() => null);
        if (!res || !res.ok)
            return;
        const data = await res.json().catch(() => null);
        if (!data)
            return;
        state.models = data;
        if (!state.modelTab)
            state.modelTab = data.initialTab || 'acp';
        if (data.activeProvider)
            state.activeProvider = data.activeProvider;
        if (data.activeModel)
            state.activeModel = data.activeModel;
        renderModelPopover();
        if (!isRefresh && !isLive && !state.modelLiveHydrated) {
            state.modelLiveHydrated = true;
            void loadModels('live');
        }
    }
    finally {
        if (isRefresh || isLive) {
            state.modelRefreshing = false;
            updateModelRefreshUi();
        }
    }
}
export function bindModelPickerEvents() {
    dom.modelTriggerBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const wasOpen = dom.modelPopover.classList.contains('open');
        closeAllPopovers();
        if (!wasOpen) {
            state.modelQuery = '';
            state.modelNotice = '';
            state.modelSelectedIndex = 0;
            dom.modelTriggerBtn.setAttribute('aria-expanded', 'true');
            renderModelPopover();
            positionPopover(dom.modelPopover, dom.modelTriggerBtn, false);
            const searchInput = dom.modelPopover.querySelector('.mp-search');
            if (searchInput)
                searchInput.focus();
            void loadModels();
        }
    });
}

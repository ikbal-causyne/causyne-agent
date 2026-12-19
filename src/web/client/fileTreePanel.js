import { announceStatus, copyText, dom } from './dom.js';
import { apiUrl, authHeaders, state } from './state.js';
import { createFileIconSvg } from './fileIcons.js';
import { toggleExpandedPathSet } from './studioLayout.js';
import { openStudioContextMenu } from './studioShell.js';
const SEARCH_PREFS_STORAGE_KEY = 'causyne/web/filesSearchPrefs/v1';
const DEFAULT_EXCLUDE_RULES = [
    '.git', '.hg', '.next', '.pnpm-store', '.svn', '.turbo', '.yarn',
    'build', 'coverage', 'dist', 'node_modules', '.venv',
    '.DS_Store', 'Thumbs.db', 'desktop.ini'
];
let treeCallbacks = {
    openFile: async () => { },
    attachWorkspaceFile: () => { },
    downloadWorkspaceFile: async () => { }
};
export function configureFileTreeCallbacks(cbs) {
    treeCallbacks = cbs;
}
const dirCache = new Map();
let dirLoadEpoch = 0;
const expandedDirs = new Set();
const searchExpandedDirs = new Set();
let activeFilePath = null;
let activeSearchQuery = '';
let activeSearchPending = false;
let activeSearchAbort = null;
let searchMatches = [];
let searchTruncated = false;
let searchIncomplete = false;
let searchError = null;
let navDrawerQuery = '';
function prefsStorageKey() {
    const ws = (state.workspaceRoot || 'default').toLowerCase();
    return `${SEARCH_PREFS_STORAGE_KEY}:${ws}`;
}
function loadSearchPrefs() {
    const defaults = {
        showHidden: false,
        respectGitignore: true,
        excludes: [...DEFAULT_EXCLUDE_RULES]
    };
    try {
        const raw = window.localStorage.getItem(prefsStorageKey());
        if (!raw)
            return defaults;
        const parsed = JSON.parse(raw);
        return {
            showHidden: Boolean(parsed.showHidden),
            respectGitignore: parsed.respectGitignore !== false,
            excludes: Array.isArray(parsed.excludes)
                ? parsed.excludes.filter((x) => typeof x === 'string' && x.trim().length > 0)
                : [...DEFAULT_EXCLUDE_RULES]
        };
    }
    catch {
        return defaults;
    }
}
let loadedPrefsKey = prefsStorageKey();
let searchPrefs = loadSearchPrefs();
function ensureWorkspaceSearchPrefsLoaded() {
    const nextKey = prefsStorageKey();
    if (nextKey === loadedPrefsKey)
        return;
    loadedPrefsKey = nextKey;
    searchPrefs = loadSearchPrefs();
    if (dom.filesHiddenToggleBtn) {
        dom.filesHiddenToggleBtn.classList.toggle('active', searchPrefs.showHidden);
        dom.filesHiddenToggleBtn.setAttribute('aria-pressed', searchPrefs.showHidden ? 'true' : 'false');
        dom.filesHiddenToggleBtn.title = searchPrefs.showHidden ? 'Hide dotfiles' : 'Show hidden dotfiles';
    }
    if (dom.filesGitignoreCheck) {
        dom.filesGitignoreCheck.checked = searchPrefs.respectGitignore;
    }
}
function persistSearchPrefs() {
    try {
        window.localStorage.setItem(prefsStorageKey(), JSON.stringify(searchPrefs));
    }
    catch {
        // Ignore storage unavailability
    }
}
export function formatShortSize(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0)
        return '';
    if (bytes < 1024)
        return `${bytes} B`;
    if (bytes < 1024 * 1024)
        return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function createChevronSvg(expanded) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', `ft-chevron${expanded ? ' open' : ''}`);
    svg.setAttribute('aria-hidden', 'true');
    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    poly.setAttribute('points', '9 6 15 12 9 18');
    svg.appendChild(poly);
    return svg;
}
function appendHighlightedName(parent, name, query) {
    const needle = query.trim().toLowerCase();
    if (!needle || needle.includes('/')) {
        parent.textContent = name;
        return;
    }
    const lower = name.toLowerCase();
    let cursor = 0;
    let pos = lower.indexOf(needle, cursor);
    if (pos === -1) {
        parent.textContent = name;
        return;
    }
    while (pos !== -1) {
        if (pos > cursor) {
            parent.appendChild(document.createTextNode(name.slice(cursor, pos)));
        }
        const mark = document.createElement('mark');
        mark.className = 'ft-match-mark';
        mark.textContent = name.slice(pos, pos + needle.length);
        parent.appendChild(mark);
        cursor = pos + needle.length;
        pos = lower.indexOf(needle, cursor);
    }
    if (cursor < name.length) {
        parent.appendChild(document.createTextNode(name.slice(cursor)));
    }
}
async function fetchDirectoryLevel(dir, forceRefresh = false) {
    const existing = dirCache.get(dir);
    if (existing && (existing.status === 'ready' || existing.status === 'loading') && !forceRefresh)
        return;
    const epoch = dirLoadEpoch;
    if (!existing || existing.status === 'error') {
        dirCache.set(dir, { status: 'loading', entries: existing?.entries ?? [], truncated: false, hiddenCount: 0 });
        renderAllTrees();
    }
    const params = new URLSearchParams();
    if (dir)
        params.set('dir', dir);
    if (searchPrefs.showHidden)
        params.set('showHidden', '1');
    const qs = params.toString() ? `?${params.toString()}` : '';
    try {
        const res = await fetch(apiUrl(`/api/files${qs}`), { headers: authHeaders() });
        if (epoch !== dirLoadEpoch)
            return;
        if (!res.ok) {
            dirCache.set(dir, {
                status: 'error',
                entries: existing?.entries ?? [],
                truncated: false,
                hiddenCount: 0,
                error: `Could not read folder (HTTP ${res.status})`
            });
            renderAllTrees();
            return;
        }
        const data = await res.json().catch(() => null);
        if (epoch !== dirLoadEpoch)
            return;
        if (!data) {
            dirCache.set(dir, {
                status: 'error',
                entries: existing?.entries ?? [],
                truncated: false,
                hiddenCount: 0,
                error: 'Received invalid folder listing.'
            });
            renderAllTrees();
            return;
        }
        dirCache.set(dir, {
            status: 'ready',
            entries: Array.isArray(data.entries) ? data.entries : [],
            truncated: Boolean(data.truncated),
            hiddenCount: typeof data.hiddenCount === 'number' ? data.hiddenCount : 0
        });
        renderAllTrees();
    }
    catch {
        if (epoch !== dirLoadEpoch)
            return;
        dirCache.set(dir, {
            status: 'error',
            entries: existing?.entries ?? [],
            truncated: false,
            hiddenCount: 0,
            error: 'Unable to reach workspace.'
        });
        renderAllTrees();
    }
}
async function runWorkspaceSearch(query) {
    const trimmed = query.trim();
    if (activeSearchAbort) {
        try {
            activeSearchAbort.abort();
        }
        catch { /* ignore */ }
        activeSearchAbort = null;
    }
    if (!trimmed) {
        activeSearchQuery = '';
        activeSearchPending = false;
        searchMatches = [];
        searchTruncated = false;
        searchIncomplete = false;
        searchError = null;
        updateSearchStatusBanner();
        renderAllTrees();
        return;
    }
    activeSearchQuery = trimmed;
    activeSearchPending = true;
    searchError = null;
    updateSearchStatusBanner();
    const ctrl = new AbortController();
    activeSearchAbort = ctrl;
    const params = new URLSearchParams();
    params.set('q', trimmed);
    if (searchPrefs.showHidden)
        params.set('showHidden', '1');
    params.set('respectGitignore', searchPrefs.respectGitignore ? '1' : '0');
    params.set('exclude', searchPrefs.excludes.join(','));
    try {
        const res = await fetch(apiUrl(`/api/files/search?${params.toString()}`), {
            headers: authHeaders(),
            signal: ctrl.signal
        });
        if (activeSearchAbort !== ctrl)
            return;
        if (!res.ok) {
            activeSearchPending = false;
            searchError = `Search failed (HTTP ${res.status})`;
            updateSearchStatusBanner();
            renderAllTrees();
            return;
        }
        const data = await res.json();
        if (activeSearchAbort !== ctrl)
            return;
        activeSearchPending = false;
        searchMatches = Array.isArray(data.matches) ? data.matches : [];
        searchTruncated = Boolean(data.truncated);
        searchIncomplete = Boolean(data.incomplete);
        searchExpandedDirs.clear();
        for (const m of searchMatches) {
            const parts = m.path.split(/[\\/]/);
            for (let i = 1; i < parts.length; i += 1) {
                searchExpandedDirs.add(parts.slice(0, i).join('/'));
            }
            if (m.type === 'dir')
                searchExpandedDirs.add(m.path);
        }
        updateSearchStatusBanner();
        renderAllTrees();
    }
    catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError')
            return;
        if (activeSearchAbort !== ctrl)
            return;
        activeSearchPending = false;
        searchError = 'Search request interrupted.';
        updateSearchStatusBanner();
        renderAllTrees();
    }
    finally {
        if (activeSearchAbort === ctrl)
            activeSearchAbort = null;
    }
}
function updateSearchStatusBanner() {
    const statusEl = dom.filesSearchStatus;
    if (!statusEl)
        return;
    if (!activeSearchQuery) {
        statusEl.hidden = true;
        statusEl.textContent = '';
        return;
    }
    statusEl.hidden = false;
    if (activeSearchPending) {
        statusEl.textContent = `Searching for "${activeSearchQuery}"...`;
        return;
    }
    if (searchError) {
        statusEl.textContent = searchError;
        return;
    }
    if (searchMatches.length === 0) {
        const filters = [];
        if (!searchPrefs.showHidden)
            filters.push('hidden files omitted');
        if (searchPrefs.respectGitignore)
            filters.push('.gitignore active');
        if (searchPrefs.excludes.length > 0)
            filters.push(`${searchPrefs.excludes.length} exclusions`);
        statusEl.textContent = filters.length > 0
            ? `No matches (${filters.join(', ')})`
            : 'No matches';
        return;
    }
    const suffix = searchTruncated
        ? ' (showing first 512)'
        : (searchIncomplete ? ' (partial scan limit reached)' : '');
    statusEl.textContent = `${searchMatches.length} match${searchMatches.length === 1 ? '' : 'es'}${suffix}`;
}
function buildSearchLevelMap(matches) {
    const map = new Map();
    const seen = new Set();
    const add = (parent, entry) => {
        const key = `${parent}\0${entry.path}`;
        if (seen.has(key))
            return;
        seen.add(key);
        let list = map.get(parent);
        if (!list) {
            list = [];
            map.set(parent, list);
        }
        list.push(entry);
    };
    for (const m of matches) {
        const parts = m.path.split(/[\\/]/);
        for (let i = 0; i < parts.length - 1; i += 1) {
            const ancestorPath = parts.slice(0, i + 1).join('/');
            const ancestorParent = i === 0 ? '' : parts.slice(0, i).join('/');
            add(ancestorParent, { path: ancestorPath, name: parts[i], type: 'dir', size: 0 });
        }
        const parent = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
        add(parent, m);
    }
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    for (const list of map.values()) {
        list.sort((a, b) => (a.type === b.type ? collator.compare(a.name, b.name) : (a.type === 'dir' ? -1 : 1)));
    }
    return map;
}
function openFileRowMenu(entry, x, y, isDrawer, isSearchMode) {
    const items = [];
    if (entry.type === 'file') {
        items.push({
            label: isDrawer ? 'Open in current tab' : 'Open preview',
            onSelect: () => { void treeCallbacks.openFile(entry.path, { replaceCurrent: isDrawer }); }
        });
        if (isDrawer) {
            items.push({
                label: 'Open in new tab',
                onSelect: () => { void treeCallbacks.openFile(entry.path, { replaceCurrent: false }); }
            });
        }
        items.push({
            label: 'Open in split view',
            onSelect: () => { void treeCallbacks.openFile(entry.path, { splitRight: true }); }
        });
        items.push({
            label: 'Edit file',
            onSelect: () => { void treeCallbacks.openFile(entry.path, { editMode: true, replaceCurrent: isDrawer }); }
        });
        items.push({
            label: 'Add to chat (@file)',
            separatorBefore: true,
            onSelect: () => treeCallbacks.attachWorkspaceFile(entry.path)
        });
        items.push({
            label: 'Copy relative path',
            onSelect: () => {
                copyText(entry.path);
                announceStatus(`Copied ${entry.path}`);
            }
        });
        items.push({
            label: 'Download file',
            onSelect: () => { void treeCallbacks.downloadWorkspaceFile(entry.path); }
        });
    }
    else {
        const activeSet = isSearchMode ? searchExpandedDirs : expandedDirs;
        items.push({
            label: activeSet.has(entry.path) ? 'Collapse folder' : 'Expand folder',
            onSelect: () => { void toggleDirectory(entry.path, isSearchMode); }
        });
        items.push({
            label: 'Copy folder path',
            separatorBefore: true,
            onSelect: () => {
                copyText(entry.path);
                announceStatus(`Copied ${entry.path}`);
            }
        });
    }
    openStudioContextMenu(x, y, items);
}
async function toggleDirectory(dirPath, isSearchMode) {
    const set = isSearchMode ? searchExpandedDirs : expandedDirs;
    const nowExpanded = toggleExpandedPathSet(set, dirPath);
    renderAllTrees();
    if (nowExpanded && !isSearchMode) {
        await fetchDirectoryLevel(dirPath, false);
    }
}
function renderTreeIntoContainer(container, options) {
    const prevScroll = container.scrollTop;
    const activeEl = document.activeElement;
    const focusedPath = activeEl && container.contains(activeEl)
        ? (activeEl.closest('.ft-row')?.dataset.path ?? null)
        : null;
    container.textContent = '';
    const effectiveQuery = options.isDrawer ? (options.queryOverride || '').trim() : activeSearchQuery;
    const inSearchMode = !options.isDrawer && Boolean(effectiveQuery);
    const searchLevels = inSearchMode ? buildSearchLevelMap(searchMatches) : null;
    const frag = document.createDocumentFragment();
    const renderLevel = (dirPath, depth) => {
        if (inSearchMode && searchLevels) {
            const list = searchLevels.get(dirPath) || [];
            for (const entry of list) {
                const isDir = entry.type === 'dir';
                const isOpen = isDir && searchExpandedDirs.has(entry.path);
                frag.appendChild(buildTreeRow(entry, depth, isOpen, true, options.isDrawer, effectiveQuery));
                if (isDir && isOpen)
                    renderLevel(entry.path, depth + 1);
            }
            return;
        }
        const level = dirCache.get(dirPath);
        if (!level || level.status === 'loading') {
            const note = document.createElement('div');
            note.className = 'ft-note';
            note.style.paddingLeft = `${12 + depth * 16}px`;
            note.textContent = 'Loading...';
            frag.appendChild(note);
            return;
        }
        if (level.status === 'error' && level.entries.length === 0) {
            const note = document.createElement('div');
            note.className = 'ft-note ft-note-err';
            note.style.paddingLeft = `${12 + depth * 16}px`;
            note.textContent = level.error || 'Could not read directory.';
            frag.appendChild(note);
            return;
        }
        const drawerFilter = options.isDrawer ? effectiveQuery.toLowerCase() : '';
        const entries = drawerFilter
            ? level.entries.filter((e) => e.type === 'dir' || e.name.toLowerCase().includes(drawerFilter) || e.path.toLowerCase().includes(drawerFilter))
            : level.entries;
        if (entries.length === 0 && depth === 0) {
            const empty = document.createElement('div');
            empty.className = 'ft-empty';
            empty.textContent = level.hiddenCount > 0 && !searchPrefs.showHidden
                ? `Only hidden entries (${level.hiddenCount}). Toggle the eye icon to view dotfiles.`
                : 'No files in this directory.';
            frag.appendChild(empty);
            return;
        }
        if (entries.length === 0 && depth > 0 && !drawerFilter) {
            const empty = document.createElement('div');
            empty.className = 'ft-note';
            empty.style.paddingLeft = `${24 + depth * 16}px`;
            empty.textContent = level.hiddenCount > 0 && !searchPrefs.showHidden
                ? 'Hidden entries not shown'
                : 'Empty folder';
            frag.appendChild(empty);
            return;
        }
        for (const entry of entries) {
            const isDir = entry.type === 'dir';
            const isOpen = isDir && expandedDirs.has(entry.path);
            frag.appendChild(buildTreeRow(entry, depth, isOpen, false, options.isDrawer, drawerFilter));
            if (isDir && isOpen)
                renderLevel(entry.path, depth + 1);
        }
        if (level.truncated) {
            const trunc = document.createElement('div');
            trunc.className = 'ft-note';
            trunc.style.paddingLeft = `${12 + depth * 16}px`;
            trunc.textContent = 'Showing first 1,000 entries.';
            frag.appendChild(trunc);
        }
    };
    if (inSearchMode && !activeSearchPending && searchMatches.length === 0 && !searchError) {
        const empty = document.createElement('div');
        empty.className = 'ft-empty';
        empty.textContent = 'No files match your search.';
        frag.appendChild(empty);
    }
    else {
        renderLevel('', 0);
    }
    container.appendChild(frag);
    container.scrollTop = prevScroll;
    if (focusedPath) {
        const restoreBtn = container.querySelector(`.ft-row[data-path="${CSS.escape(focusedPath)}"] > .ft-row-btn`);
        restoreBtn?.focus({ preventScroll: true });
    }
}
function buildTreeRow(entry, depth, isOpen, isSearchMode, isDrawer, highlightQuery) {
    const isDir = entry.type === 'dir';
    const isActive = !isDir && activeFilePath === entry.path;
    const row = document.createElement('div');
    row.className = `ft-row${isActive ? ' active' : ''}${entry.hidden ? ' is-hidden-dot' : ''}`;
    row.setAttribute('role', 'treeitem');
    row.setAttribute('data-path', entry.path);
    row.setAttribute('data-type', entry.type);
    if (isDir)
        row.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (isActive)
        row.setAttribute('aria-current', 'true');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ft-row-btn';
    btn.style.paddingLeft = `${8 + depth * 16}px`;
    btn.title = entry.path;
    if (isDir) {
        btn.appendChild(createChevronSvg(isOpen));
    }
    else {
        const spacer = document.createElement('span');
        spacer.className = 'ft-chevron-spacer';
        spacer.setAttribute('aria-hidden', 'true');
        btn.appendChild(spacer);
    }
    btn.appendChild(createFileIconSvg(entry.path, isDir, isOpen));
    const nameSpan = document.createElement('span');
    nameSpan.className = 'ft-name';
    appendHighlightedName(nameSpan, entry.name, highlightQuery);
    btn.appendChild(nameSpan);
    if (!isDir && typeof entry.size === 'number' && !isDrawer) {
        const sizeSpan = document.createElement('span');
        sizeSpan.className = 'ft-size';
        sizeSpan.textContent = formatShortSize(entry.size);
        btn.appendChild(sizeSpan);
    }
    btn.addEventListener('click', () => {
        if (isDir) {
            void toggleDirectory(entry.path, isSearchMode);
        }
        else {
            void treeCallbacks.openFile(entry.path, { replaceCurrent: isDrawer });
        }
    });
    row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openFileRowMenu(entry, e.clientX, e.clientY, isDrawer, isSearchMode);
    });
    row.appendChild(btn);
    if (!isDir && !isDrawer) {
        const attachBtn = document.createElement('button');
        attachBtn.type = 'button';
        attachBtn.className = 'ft-quick-btn';
        attachBtn.textContent = '@';
        attachBtn.title = 'Attach to chat prompt';
        attachBtn.setAttribute('aria-label', `Attach ${entry.name} to chat`);
        attachBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            treeCallbacks.attachWorkspaceFile(entry.path);
        });
        row.appendChild(attachBtn);
    }
    return row;
}
export function renderAllTrees() {
    const drawerVisible = Boolean(dom.docNavTree && dom.docNavDrawer && !dom.docNavDrawer.hidden);
    if ((dom.fileListEl || drawerVisible) && !dirCache.has('')) {
        void fetchDirectoryLevel('', false);
        return;
    }
    if (dom.fileListEl) {
        renderTreeIntoContainer(dom.fileListEl, { isDrawer: false });
    }
    if (drawerVisible && dom.docNavTree) {
        renderTreeIntoContainer(dom.docNavTree, { isDrawer: true, queryOverride: navDrawerQuery });
    }
}
export async function revealActiveFileInTree(relPath) {
    if (!relPath || relPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(relPath) || relPath.includes('..')) {
        activeFilePath = null;
        renderAllTrees();
        return;
    }
    activeFilePath = relPath;
    const parts = relPath.split(/[\\/]/);
    if (parts.length > 1) {
        for (let i = 1; i < parts.length; i += 1) {
            const dir = parts.slice(0, i).join('/');
            expandedDirs.add(dir);
            if (!dirCache.has(dir)) {
                await fetchDirectoryLevel(dir, false);
            }
        }
    }
    renderAllTrees();
    const activeEl = dom.fileListEl?.querySelector(`.ft-row[data-path="${CSS.escape(relPath)}"]`);
    activeEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
export async function refreshWorkspaceFileTree(dir = '', query = '') {
    ensureWorkspaceSearchPrefsLoaded();
    if (query.trim()) {
        if (dom.fileFilterEl && dom.fileFilterEl.value !== query)
            dom.fileFilterEl.value = query;
        await runWorkspaceSearch(query);
        return;
    }
    if (dir) {
        expandedDirs.add(dir);
    }
    dirLoadEpoch += 1;
    await fetchDirectoryLevel('', true);
    const openList = [...expandedDirs];
    await Promise.all(openList.map((d) => fetchDirectoryLevel(d, true)));
    if (activeSearchQuery) {
        await runWorkspaceSearch(activeSearchQuery);
    }
}
function renderExcludeRulesList() {
    const list = dom.filesExcludeList;
    if (!list)
        return;
    list.textContent = '';
    for (const rule of searchPrefs.excludes) {
        const chip = document.createElement('span');
        chip.className = 'files-exclude-chip';
        const text = document.createElement('span');
        text.textContent = rule;
        const rem = document.createElement('button');
        rem.type = 'button';
        rem.className = 'files-exclude-rm';
        rem.textContent = '×';
        rem.setAttribute('aria-label', `Remove exclusion ${rule}`);
        rem.addEventListener('click', () => {
            searchPrefs.excludes = searchPrefs.excludes.filter((r) => r !== rule);
            persistSearchPrefs();
            renderExcludeRulesList();
            if (activeSearchQuery)
                void runWorkspaceSearch(activeSearchQuery);
        });
        chip.appendChild(text);
        chip.appendChild(rem);
        list.appendChild(chip);
    }
}
function syncHiddenToggleButton() {
    if (!dom.filesHiddenToggleBtn)
        return;
    dom.filesHiddenToggleBtn.classList.toggle('active', searchPrefs.showHidden);
    dom.filesHiddenToggleBtn.setAttribute('aria-pressed', searchPrefs.showHidden ? 'true' : 'false');
    dom.filesHiddenToggleBtn.title = searchPrefs.showHidden ? 'Hide dotfiles' : 'Show hidden dotfiles';
}
function bindTreeKeyboardNavigation(container, searchInput) {
    const handleKey = (e) => {
        if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey)
            return;
        const rows = [...container.querySelectorAll('.ft-row-btn')];
        const active = document.activeElement;
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (active === searchInput) {
                rows[0]?.focus();
                return;
            }
            const idx = rows.indexOf(active);
            if (idx >= 0 && idx < rows.length - 1)
                rows[idx + 1]?.focus();
        }
        else if (e.key === 'ArrowUp') {
            e.preventDefault();
            const idx = rows.indexOf(active);
            if (idx === 0 && searchInput) {
                searchInput.focus();
            }
            else if (idx > 0) {
                rows[idx - 1]?.focus();
            }
        }
        else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            const row = active?.closest('.ft-row');
            if (!row || row.dataset.type !== 'dir' || !row.dataset.path)
                return;
            const isOpen = row.getAttribute('aria-expanded') === 'true';
            const inSearch = Boolean(activeSearchQuery && container === dom.fileListEl);
            if (e.key === 'ArrowRight' && !isOpen) {
                e.preventDefault();
                void toggleDirectory(row.dataset.path, inSearch);
            }
            else if (e.key === 'ArrowLeft' && isOpen) {
                e.preventDefault();
                void toggleDirectory(row.dataset.path, inSearch);
            }
        }
    };
    container.addEventListener('keydown', handleKey);
    searchInput?.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown')
            handleKey(e);
        else if (e.key === 'Escape' && searchInput.value) {
            e.preventDefault();
            e.stopPropagation();
            searchInput.value = '';
            if (searchInput === dom.fileFilterEl) {
                if (dom.filesSearchClearBtn)
                    dom.filesSearchClearBtn.hidden = true;
                void runWorkspaceSearch('');
            }
            else {
                navDrawerQuery = '';
                renderAllTrees();
            }
        }
    });
}
export function reloadSearchPrefsForWorkspace() {
    searchPrefs = loadSearchPrefs();
    syncHiddenToggleButton();
    if (dom.filesGitignoreCheck)
        dom.filesGitignoreCheck.checked = searchPrefs.respectGitignore;
    renderExcludeRulesList();
}
export function bindFileTreeEvents() {
    reloadSearchPrefsForWorkspace();
    dom.filesSearchToggleBtn?.addEventListener('click', () => {
        if (!dom.filesSearchRow || !dom.filesSearchToggleBtn)
            return;
        const nextOpen = !dom.filesSearchRow.classList.contains('open');
        dom.filesSearchRow.classList.toggle('open', nextOpen);
        dom.filesSearchToggleBtn.classList.toggle('active', nextOpen);
        dom.filesSearchToggleBtn.setAttribute('aria-pressed', nextOpen ? 'true' : 'false');
        if (nextOpen)
            dom.fileFilterEl.focus();
    });
    dom.filesHiddenToggleBtn?.addEventListener('click', () => {
        searchPrefs.showHidden = !searchPrefs.showHidden;
        persistSearchPrefs();
        syncHiddenToggleButton();
        void refreshWorkspaceFileTree();
    });
    dom.filesCollapseBtn?.addEventListener('click', () => {
        expandedDirs.clear();
        searchExpandedDirs.clear();
        renderAllTrees();
    });
    dom.refreshFilesBtn.addEventListener('click', () => {
        void refreshWorkspaceFileTree();
    });
    let searchDebounce = null;
    dom.fileFilterEl.addEventListener('input', () => {
        const val = dom.fileFilterEl.value || '';
        if (dom.filesSearchClearBtn)
            dom.filesSearchClearBtn.hidden = val.length === 0;
        if (searchDebounce)
            clearTimeout(searchDebounce);
        searchDebounce = setTimeout(() => {
            searchDebounce = null;
            void runWorkspaceSearch(val);
        }, 100);
    });
    dom.filesSearchClearBtn?.addEventListener('click', () => {
        dom.fileFilterEl.value = '';
        if (dom.filesSearchClearBtn)
            dom.filesSearchClearBtn.hidden = true;
        void runWorkspaceSearch('');
        dom.fileFilterEl.focus();
    });
    const closeSettingsPop = () => {
        if (dom.filesSearchSettingsPop)
            dom.filesSearchSettingsPop.hidden = true;
        dom.filesSearchSettingsBtn?.setAttribute('aria-expanded', 'false');
    };
    dom.filesSearchSettingsBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!dom.filesSearchSettingsPop)
            return;
        const opening = dom.filesSearchSettingsPop.hidden;
        dom.filesSearchSettingsPop.hidden = !opening;
        dom.filesSearchSettingsBtn?.setAttribute('aria-expanded', opening ? 'true' : 'false');
        if (opening) {
            if (dom.filesGitignoreCheck)
                dom.filesGitignoreCheck.checked = searchPrefs.respectGitignore;
            renderExcludeRulesList();
        }
    });
    dom.filesSettingsCloseBtn?.addEventListener('click', closeSettingsPop);
    dom.filesGitignoreCheck?.addEventListener('change', () => {
        searchPrefs.respectGitignore = Boolean(dom.filesGitignoreCheck?.checked);
        persistSearchPrefs();
        if (activeSearchQuery)
            void runWorkspaceSearch(activeSearchQuery);
    });
    const addExcludeRule = () => {
        const input = dom.filesExcludeInput;
        const errEl = dom.filesExcludeError;
        if (!input)
            return;
        const cleaned = input.value.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        if (!cleaned || cleaned.startsWith('/') || cleaned.startsWith('~') || /[?*[\]{}]/.test(cleaned) || cleaned.split('/').some((s) => s === '.' || s === '..')) {
            if (errEl) {
                errEl.textContent = 'Use a relative literal path without wildcards or "..".';
                errEl.hidden = false;
            }
            return;
        }
        if (errEl)
            errEl.hidden = true;
        searchPrefs.excludes = [cleaned, ...searchPrefs.excludes.filter((r) => r !== cleaned)];
        input.value = '';
        persistSearchPrefs();
        renderExcludeRulesList();
        if (activeSearchQuery)
            void runWorkspaceSearch(activeSearchQuery);
    };
    dom.filesExcludeAddBtn?.addEventListener('click', addExcludeRule);
    dom.filesExcludeInput?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            addExcludeRule();
        }
        else if (e.key === 'Escape') {
            e.stopPropagation();
            closeSettingsPop();
        }
    });
    dom.filesExcludeResetBtn?.addEventListener('click', () => {
        searchPrefs.excludes = [...DEFAULT_EXCLUDE_RULES];
        searchPrefs.respectGitignore = true;
        if (dom.filesGitignoreCheck)
            dom.filesGitignoreCheck.checked = true;
        persistSearchPrefs();
        renderExcludeRulesList();
        if (activeSearchQuery)
            void runWorkspaceSearch(activeSearchQuery);
    });
    dom.docNavSearch?.addEventListener('input', () => {
        navDrawerQuery = dom.docNavSearch?.value || '';
        renderAllTrees();
    });
    bindTreeKeyboardNavigation(dom.fileListEl, dom.fileFilterEl);
    if (dom.docNavTree)
        bindTreeKeyboardNavigation(dom.docNavTree, dom.docNavSearch);
}

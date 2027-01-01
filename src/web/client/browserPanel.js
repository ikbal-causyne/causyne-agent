import { announceAlert, dom } from './dom.js';
import { apiUrl, authHeaders, buildWorkspacePreviewUrl, state, toClientWorkspaceRelativePath } from './state.js';
import { isHtmlOrSvgPath, startsWithSvgDocument } from './validators.js';
import { getActiveOpenDocument } from './filesAndCanvas.js';
import { closeAllPopovers, closeStudioTab, isStudioTabVisible, openStudio, positionPopover, setStudioTabDynamicTitle } from './studioShell.js';
const FRAME_HISTORY_KEY = 'causyne/web/frameLastUrl/v2';
const MAX_FRAME_HISTORY = 100;
const MAX_BROWSER_URL_LENGTH = 16384;
const WEB_BROWSER_SANDBOX = 'allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-pointer-lock allow-modals allow-downloads';
const WEB_BROWSER_ALLOW = "autoplay; fullscreen; gamepad; clipboard-read 'none'; clipboard-write 'none'";
export function parseBrowserAddress(rawInput, appOrigin = window.location.origin) {
    const trimmed = String(rawInput || '').trim();
    if (!trimmed) {
        return { ok: false, reason: 'empty', message: 'Enter a URL to navigate.' };
    }
    if (trimmed.length > MAX_BROWSER_URL_LENGTH) {
        return { ok: false, reason: 'too-long', message: 'URL exceeds the maximum allowed length.' };
    }
    // Negative lookahead prevents host:port (e.g. localhost:3000) from being misread as a URI scheme.
    const hasExplicitScheme = /^[A-Za-z][A-Za-z\d+.-]*:(?!\d+(?:[/?#]|$))/.test(trimmed);
    let candidate = trimmed;
    if (!hasExplicitScheme) {
        const lower = trimmed.toLowerCase();
        const isLocal = /^(?:localhost|127\.0\.0\.1|\[::1\])(?:$|[:/?#])/.test(lower);
        candidate = `${isLocal ? 'http' : 'https'}://${trimmed}`;
    }
    let parsed;
    try {
        parsed = new URL(candidate);
    }
    catch {
        return { ok: false, reason: 'invalid', message: 'Enter a valid http:// or https:// URL.' };
    }
    if (parsed.href.length > MAX_BROWSER_URL_LENGTH) {
        return { ok: false, reason: 'too-long', message: 'URL exceeds the maximum allowed length.' };
    }
    if (parsed.username !== '' || parsed.password !== '') {
        return { ok: false, reason: 'credentials', message: 'URLs containing embedded username or password are not allowed.' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return {
            ok: false,
            reason: 'protocol',
            message: 'Only http:// and https:// URLs are supported. Use Workspace Files to preview local files.'
        };
    }
    try {
        if (appOrigin && parsed.origin === new URL(appOrigin).origin) {
            return { ok: false, reason: 'self-origin', message: 'Refusing to embed Causyne Studio inside itself.' };
        }
    }
    catch {
        // ignore malformed origin
    }
    return { ok: true, url: parsed.href, title: parsed.hostname || parsed.href };
}
let stageResizeObserver = null;
let viewportSyncTimer = null;
let lastRequestedViewportW = 0;
let lastRequestedViewportH = 0;
let lastRenderedLiveTabsSig = '';
let lastLiveBrowserUrl = '';
let browserSessionEpoch = 0;
let activeActionAbort = null;
let pendingClosePromise = null;
let lastFailedUrl = null;
let embedTabCounter = 0;
const embedTabs = [];
let activeEmbedTabId = null;
function createEmptyEmbedTab(withRestore = false) {
    const id = `etab_${++embedTabCounter}`;
    let pendingRestoreUrl = null;
    let pendingRestoreTitle = null;
    if (withRestore) {
        try {
            const saved = window.localStorage.getItem(FRAME_HISTORY_KEY);
            if (saved) {
                const parsed = parseBrowserAddress(saved);
                if (!parsed.ok || /[?#]/.test(parsed.url)) {
                    window.localStorage.removeItem(FRAME_HISTORY_KEY);
                }
                else {
                    pendingRestoreUrl = parsed.url;
                    pendingRestoreTitle = parsed.title;
                }
            }
        }
        catch {
            // ignore storage errors
        }
    }
    return {
        id,
        title: 'New tab',
        mode: 'empty',
        url: '',
        srcdoc: '',
        entries: [],
        index: -1,
        revision: 0,
        loadsForRevision: 0,
        originUnknown: false,
        sandboxEnabled: true,
        loading: false,
        error: null,
        pendingRestoreUrl,
        pendingRestoreTitle
    };
}
function ensureActiveEmbedTab() {
    let found = activeEmbedTabId ? embedTabs.find((t) => t.id === activeEmbedTabId) : undefined;
    if (!found) {
        if (embedTabs.length === 0) {
            found = createEmptyEmbedTab(true);
            embedTabs.push(found);
        }
        else {
            found = embedTabs[0];
        }
        activeEmbedTabId = found.id;
    }
    return found;
}
function extractDisplayLabel(title, url) {
    const cleanTitle = (title || '').trim();
    if (cleanTitle && cleanTitle.toLowerCase() !== 'about:blank')
        return cleanTitle;
    const cleanUrl = (url || '').trim();
    if (!cleanUrl || cleanUrl === 'about:blank')
        return null;
    try {
        const parsed = new URL(cleanUrl);
        return parsed.hostname || cleanUrl;
    }
    catch {
        return cleanUrl;
    }
}
function showBrowserError(message, options = {}) {
    const banner = dom.browserErrorBanner;
    const textEl = dom.browserErrorText;
    if (!banner || !textEl)
        return;
    if (!message) {
        banner.hidden = true;
        textEl.textContent = '';
        lastFailedUrl = null;
        if (dom.browserErrorFallbackBtn)
            dom.browserErrorFallbackBtn.hidden = true;
        if (dom.browserErrorExtBtn)
            dom.browserErrorExtBtn.hidden = true;
        return;
    }
    textEl.textContent = message;
    banner.hidden = false;
    lastFailedUrl = options.fallbackUrl || options.externalUrl || null;
    if (dom.browserErrorFallbackBtn) {
        dom.browserErrorFallbackBtn.hidden = !(state.browserEngine === 'agent' && Boolean(options.fallbackUrl));
    }
    if (dom.browserErrorExtBtn) {
        dom.browserErrorExtBtn.hidden = !Boolean(options.externalUrl);
    }
    announceAlert(message);
}
function setBrowserLoading(loading) {
    if (dom.browserLoadingBar)
        dom.browserLoadingBar.hidden = !loading;
}
function measureStageViewport() {
    const host = dom.browserStage || dom.liveViewportSurface;
    if (!host)
        return null;
    const rect = host.getBoundingClientRect();
    if (rect.width < 200 || rect.height < 180)
        return null;
    return {
        width: Math.max(320, Math.min(2560, Math.round(rect.width))),
        height: Math.max(240, Math.min(1440, Math.round(rect.height)))
    };
}
function syncEngineTogglePills() {
    const isAgent = state.browserEngine === 'agent';
    dom.bmodeAgentBtn.classList.toggle('active', isAgent);
    dom.bmodeFrameBtn.classList.toggle('active', !isAgent);
    dom.browserPillAgent?.classList.toggle('active', isAgent);
    dom.browserPillFrame?.classList.toggle('active', !isAgent);
    dom.browserNativeWinBtn.style.display = isAgent ? 'inline-flex' : 'none';
    dom.browserSyncToggleBtn.style.display = isAgent ? 'inline-flex' : 'none';
    if (!isAgent) {
        dom.browserSyncDrawer.classList.remove('open');
        dom.browserSyncToggleBtn.classList.remove('active');
    }
}
function syncExternalButton(url) {
    const parsed = url ? parseBrowserAddress(url) : null;
    const href = parsed && parsed.ok ? parsed.url : null;
    if (dom.browserExtToolbarBtn) {
        dom.browserExtToolbarBtn.disabled = !href;
        dom.browserExtToolbarBtn.dataset.href = href || '';
    }
    dom.browserOpenExtBtn.style.display = href ? 'flex' : 'none';
}
function syncSandboxUi(tab) {
    const isFrame = state.browserEngine === 'frame';
    if (dom.browserSandboxBtn) {
        dom.browserSandboxBtn.style.display = isFrame ? 'inline-flex' : 'none';
        const sandboxed = tab ? tab.sandboxEnabled : true;
        dom.browserSandboxBtn.classList.toggle('sandbox-off', isFrame && !sandboxed);
        dom.browserSandboxBtn.setAttribute('aria-pressed', (!sandboxed).toString());
        dom.browserSandboxBtn.title = sandboxed
            ? 'Sandbox active (click to temporarily disable restrictions)'
            : 'Sandbox disabled for this page (click to re-enable)';
    }
    if (dom.browserSandboxWarning) {
        dom.browserSandboxWarning.hidden = !(isFrame && tab && !tab.sandboxEnabled);
    }
}
function renderEmbedTabsStrip() {
    if (state.browserEngine !== 'frame')
        return;
    dom.browserTabsEl.setAttribute('role', 'tablist');
    dom.browserTabsEl.textContent = '';
    for (const tab of embedTabs) {
        const isActive = tab.id === activeEmbedTabId;
        const pill = document.createElement('div');
        pill.className = `btab${isActive ? ' active' : ''}`;
        pill.addEventListener('mousedown', (e) => {
            if (e.button === 1)
                e.preventDefault();
        });
        pill.addEventListener('auxclick', (e) => {
            if (e.button === 1 && e.buttons === 0) {
                e.preventDefault();
                closeEmbedTab(tab.id);
            }
        });
        const lbl = document.createElement('button');
        lbl.type = 'button';
        lbl.className = 'btab-label';
        lbl.setAttribute('role', 'tab');
        lbl.setAttribute('aria-selected', isActive ? 'true' : 'false');
        lbl.textContent = tab.title || 'New tab';
        lbl.title = tab.url || tab.title || 'New tab';
        lbl.addEventListener('click', () => switchEmbedTab(tab.id));
        const cls = document.createElement('button');
        cls.type = 'button';
        cls.className = 'btab-close';
        cls.textContent = '×';
        cls.title = 'Close tab';
        cls.setAttribute('aria-label', `Close ${tab.title || 'tab'}`);
        cls.addEventListener('click', (e) => {
            e.stopPropagation();
            closeEmbedTab(tab.id);
        });
        pill.appendChild(lbl);
        pill.appendChild(cls);
        dom.browserTabsEl.appendChild(pill);
    }
    dom.browserNewTabBtn.style.display = 'inline-flex';
    dom.browserTabsEl.appendChild(dom.browserNewTabBtn);
}
function mountFreshIframe(tab) {
    const host = dom.browserFrameHost;
    if (!host)
        return;
    host.textContent = '';
    const iframe = document.createElement('iframe');
    iframe.id = 'browser-frame';
    iframe.className = `browser-frame${state.browserViewport === 'tablet' ? ' vp-tablet' : (state.browserViewport === 'mobile' ? ' vp-mobile' : '')}`;
    iframe.referrerPolicy = 'no-referrer';
    iframe.title = tab.title || 'Embedded web page';
    const rev = tab.revision;
    const tabId = tab.id;
    if (tab.mode === 'srcdoc') {
        iframe.setAttribute('sandbox', tab.staticSrcdoc ? '' : 'allow-scripts');
        iframe.srcdoc = tab.srcdoc;
        tab.loading = false;
    }
    else if (tab.mode === 'url' && tab.url) {
        if (tab.sandboxEnabled) {
            iframe.setAttribute('sandbox', WEB_BROWSER_SANDBOX);
        }
        iframe.setAttribute('allow', WEB_BROWSER_ALLOW);
        iframe.addEventListener('load', () => {
            const cur = embedTabs.find((t) => t.id === tabId);
            if (!cur || cur.revision !== rev)
                return;
            cur.loadsForRevision += 1;
            cur.loading = false;
            if (cur.loadsForRevision > 1 && !cur.workspacePath) {
                cur.originUnknown = true;
            }
            if (cur.workspacePath && activeEmbedTabId === tabId && state.browserEngine === 'frame') {
                try {
                    iframe.focus();
                }
                catch { /* ignore */ }
            }
            if (activeEmbedTabId === tabId && state.browserEngine === 'frame') {
                syncEmbedView();
            }
        });
        iframe.addEventListener('error', () => {
            const cur = embedTabs.find((t) => t.id === tabId);
            if (!cur || cur.revision !== rev)
                return;
            cur.loading = false;
            cur.error = 'The page could not load in the embedded frame. Try Reload or open in system browser.';
            if (activeEmbedTabId === tabId && state.browserEngine === 'frame') {
                syncEmbedView();
            }
        });
        iframe.src = tab.url;
    }
    host.appendChild(iframe);
    dom.browserFrame = iframe;
}
function syncEmbedView(remountIframe = false) {
    if (state.browserEngine !== 'frame')
        return;
    const tab = ensureActiveEmbedTab();
    renderEmbedTabsStrip();
    state.browserMode = tab.mode;
    state.browserUrl = tab.url;
    state.browserSrcdoc = tab.srcdoc;
    state.browserFrameStrictSandbox = tab.mode === 'srcdoc' && tab.staticSrcdoc === true;
    dom.liveViewportSurface.hidden = true;
    dom.liveBrowserImg.style.display = 'none';
    dom.browserAgentBanner.classList.remove('visible');
    const hasContent = tab.mode === 'url' || tab.mode === 'srcdoc';
    const showRestore = !hasContent && Boolean(tab.pendingRestoreUrl);
    if (dom.browserRestoreCard) {
        dom.browserRestoreCard.classList.toggle('visible', showRestore);
        if (showRestore) {
            if (dom.browserRestoreTitle)
                dom.browserRestoreTitle.textContent = tab.pendingRestoreTitle || tab.pendingRestoreUrl || '';
            if (dom.browserRestoreUrl)
                dom.browserRestoreUrl.textContent = tab.pendingRestoreUrl || '';
        }
    }
    dom.browserEmpty.style.display = hasContent || showRestore ? 'none' : 'flex';
    if (dom.browserFrameHost) {
        dom.browserFrameHost.hidden = !hasContent;
    }
    if (hasContent && remountIframe) {
        mountFreshIframe(tab);
    }
    if (document.activeElement !== dom.browserUrlInput) {
        dom.browserUrlInput.value = tab.mode === 'url'
            ? (tab.workspacePath ? tab.workspacePath : tab.url)
            : (tab.mode === 'srcdoc' ? '' : (tab.pendingRestoreUrl || ''));
        dom.browserUrlInput.placeholder = tab.mode === 'srcdoc'
            ? `Preview: ${tab.title}`
            : 'Search or enter URL (e.g. google.com, localhost:3000)';
    }
    dom.browserUrlInput.classList.toggle('is-unknown', tab.originUnknown);
    dom.browserOriginBadge?.classList.toggle('visible', tab.originUnknown);
    if (dom.browserUnknownFooter) {
        dom.browserUnknownFooter.hidden = !tab.originUnknown;
    }
    dom.browserBackBtn.disabled = tab.originUnknown || tab.index <= 0;
    dom.browserFwdBtn.disabled = tab.originUnknown || tab.index < 0 || tab.index >= tab.entries.length - 1;
    dom.browserReloadBtn.disabled = !hasContent && !showRestore;
    setBrowserLoading(tab.loading);
    syncSandboxUi(tab.mode === 'url' ? tab : null);
    syncExternalButton(tab.originUnknown ? null : (tab.url || tab.pendingRestoreUrl || null));
    showBrowserError(tab.error, { externalUrl: tab.url || undefined });
    setStudioTabDynamicTitle('browser', hasContent ? extractDisplayLabel(tab.title, tab.url) : null);
}
function navigateEmbedTabToIndex(tab, nextIndex) {
    const url = tab.entries[nextIndex];
    if (!url)
        return;
    const parsed = parseBrowserAddress(url);
    // A temporary sandbox exception belongs to the current page only.
    if (tab.url !== url || tab.originUnknown) {
        tab.sandboxEnabled = true;
        tab.workspacePath = null;
    }
    tab.index = nextIndex;
    tab.revision += 1;
    tab.loadsForRevision = 0;
    tab.originUnknown = false;
    tab.mode = 'url';
    tab.url = url;
    tab.srcdoc = '';
    tab.title = parsed.ok ? parsed.title : url;
    tab.loading = true;
    tab.error = null;
    tab.pendingRestoreUrl = null;
    tab.pendingRestoreTitle = null;
    syncEmbedView(true);
}
function navigateActiveEmbedTab(rawUrl) {
    const parsed = parseBrowserAddress(rawUrl);
    if (!parsed.ok) {
        showBrowserError(parsed.message);
        return;
    }
    const tab = ensureActiveEmbedTab();
    tab.error = null;
    tab.pendingRestoreUrl = null;
    tab.pendingRestoreTitle = null;
    if (tab.mode === 'url' && tab.url === parsed.url && !tab.originUnknown) {
        // Submitting identical URL reloads cleanly instead of duplicating history
        tab.revision += 1;
        tab.loadsForRevision = 0;
        tab.loading = true;
        syncEmbedView(true);
        return;
    }
    if (tab.index < tab.entries.length - 1) {
        tab.entries = tab.entries.slice(0, tab.index + 1);
    }
    if (tab.entries[tab.entries.length - 1] !== parsed.url) {
        tab.entries.push(parsed.url);
        if (tab.entries.length > MAX_FRAME_HISTORY)
            tab.entries.shift();
    }
    // Keep query strings and fragments in the tab's in-memory history only.
    try {
        if (/[?#]/.test(parsed.url)) {
            window.localStorage.removeItem(FRAME_HISTORY_KEY);
        }
        else {
            window.localStorage.setItem(FRAME_HISTORY_KEY, parsed.url);
        }
    }
    catch { /* ignore */ }
    navigateEmbedTabToIndex(tab, tab.entries.length - 1);
}
function switchEmbedTab(tabId) {
    const found = embedTabs.find((t) => t.id === tabId);
    if (!found)
        return;
    activeEmbedTabId = found.id;
    syncEmbedView(true);
}
function closeEmbedTab(tabId) {
    const idx = embedTabs.findIndex((t) => t.id === tabId);
    if (idx === -1)
        return;
    const wasEmptySingle = embedTabs.length === 1 && embedTabs[0].mode === 'empty' && !embedTabs[0].pendingRestoreUrl;
    embedTabs.splice(idx, 1);
    if (embedTabs.length === 0) {
        if (dom.browserFrameHost)
            dom.browserFrameHost.textContent = '';
        const fresh = createEmptyEmbedTab(false);
        embedTabs.push(fresh);
        activeEmbedTabId = fresh.id;
        syncEmbedView(false);
        if (wasEmptySingle) {
            closeStudioTab('browser');
        }
        return;
    }
    if (activeEmbedTabId === tabId) {
        activeEmbedTabId = embedTabs[Math.max(0, idx - 1)].id;
    }
    syncEmbedView(true);
}
export function syncBrowserViewportToStage(immediate = false) {
    if (state.browserEngine !== 'agent'
        || !state.liveBrowserActive
        || state.liveBrowserVisible
        || state.browserViewport !== 'desktop'
        || !dom.appEl.classList.contains('studio-open')
        || !isStudioTabVisible('browser')) {
        return;
    }
    const measured = measureStageViewport();
    if (!measured)
        return;
    const deltaW = Math.abs(measured.width - state.liveBrowserWidth);
    const deltaH = Math.abs(measured.height - state.liveBrowserHeight);
    if (deltaW < 14 && deltaH < 14)
        return;
    if (Math.abs(measured.width - lastRequestedViewportW) < 8
        && Math.abs(measured.height - lastRequestedViewportH) < 8
        && !immediate) {
        return;
    }
    const dispatch = () => {
        viewportSyncTimer = null;
        if (!state.liveBrowserActive || state.browserEngine !== 'agent' || state.browserViewport !== 'desktop')
            return;
        const latest = measureStageViewport();
        if (!latest)
            return;
        lastRequestedViewportW = latest.width;
        lastRequestedViewportH = latest.height;
        void runBrowserAction({ action: 'viewport', width: latest.width, height: latest.height });
    };
    if (viewportSyncTimer)
        clearTimeout(viewportSyncTimer);
    if (immediate)
        dispatch();
    else
        viewportSyncTimer = setTimeout(dispatch, 140);
}
let liveStreamReconnectTimer = null;
let agentCursorHideTimer = null;
export function stopLiveBrowserStream() {
    if (liveStreamReconnectTimer) {
        clearTimeout(liveStreamReconnectTimer);
        liveStreamReconnectTimer = null;
    }
    if (state.liveStreamAbort) {
        try {
            state.liveStreamAbort.abort();
        }
        catch { /* ignore */ }
        state.liveStreamAbort = null;
    }
    state.liveStreamConnected = false;
}
function showAgentCursorPulse(cursor) {
    const el = dom.liveAgentCursor;
    if (!el || !cursor || !state.liveBrowserActive || state.browserEngine !== 'agent')
        return;
    const imgRect = dom.liveBrowserImg.getBoundingClientRect();
    const stageRect = dom.liveViewportSurface.getBoundingClientRect();
    if (!imgRect.width || !imgRect.height || !state.liveBrowserWidth || !state.liveBrowserHeight)
        return;
    const srcW = dom.liveBrowserImg.naturalWidth || state.liveBrowserWidth;
    const srcH = dom.liveBrowserImg.naturalHeight || state.liveBrowserHeight;
    const boxAspect = imgRect.width / imgRect.height;
    const srcAspect = srcW / srcH;
    let renderW = imgRect.width;
    let renderH = imgRect.height;
    let offsetX = 0;
    let offsetY = 0;
    if (srcAspect > boxAspect) {
        renderH = imgRect.width / srcAspect;
        offsetY = (imgRect.height - renderH) / 2;
    }
    else if (srcAspect < boxAspect) {
        renderW = imgRect.height * srcAspect;
        offsetX = (imgRect.width - renderW) / 2;
    }
    const px = (imgRect.left - stageRect.left) + offsetX + (cursor.x / state.liveBrowserWidth) * renderW;
    const py = (imgRect.top - stageRect.top) + offsetY + (cursor.y / state.liveBrowserHeight) * renderH;
    el.style.left = `${Math.round(px)}px`;
    el.style.top = `${Math.round(py)}px`;
    if (dom.liveAgentCursorLabel) {
        dom.liveAgentCursorLabel.textContent = cursor.label ? `${cursor.kind} ${cursor.label}` : cursor.kind;
    }
    el.hidden = false;
    if (agentCursorHideTimer)
        clearTimeout(agentCursorHideTimer);
    agentCursorHideTimer = setTimeout(() => {
        if (dom.liveAgentCursor)
            dom.liveAgentCursor.hidden = true;
        agentCursorHideTimer = null;
    }, 1800);
}
export function updateAgentBrowserBanner(activity) {
    const active = Boolean(activity && activity.active);
    dom.browserAgentBanner.classList.toggle('visible', active && state.liveBrowserActive);
    dom.liveViewportSurface.classList.toggle('agent-active', active || state.controlOwner === 'agent');
    if (active) {
        const detail = activity?.detail ? `: ${activity.detail}` : '';
        dom.browserAgentBannerText.textContent = `Causyne is browsing${detail}`;
    }
}
export function applyLiveBrowserFrame(data, expectedEpoch) {
    if (!data)
        return;
    if (typeof expectedEpoch === 'number' && expectedEpoch !== browserSessionEpoch)
        return;
    const wasActive = state.liveBrowserActive;
    state.liveBrowserActive = Boolean(data.active);
    if (typeof data.visible === 'boolean')
        state.liveBrowserVisible = data.visible;
    if (data.engine !== undefined)
        state.liveBrowserRuntime = data.engine;
    if (typeof data.enginePreference === 'string') {
        state.liveBrowserPref = data.enginePreference;
        if (dom.browserEngineSelect && dom.browserEngineSelect.value !== data.enginePreference) {
            dom.browserEngineSelect.value = data.enginePreference;
        }
    }
    if (data.enginesAvailable && dom.browserEngineSelect) {
        const optCf = dom.browserEngineSelect.querySelector('option[value=camoufox]');
        const optCh = dom.browserEngineSelect.querySelector('option[value=chromium]');
        if (optCf)
            optCf.textContent = data.enginesAvailable.camoufox ? 'Camoufox' : 'Camoufox (unavailable)';
        if (optCh)
            optCh.textContent = data.enginesAvailable.chromium ? 'Chromium' : 'Chromium (unavailable)';
    }
    if (typeof data.streamMode === 'string')
        state.liveStreamMode = data.streamMode;
    if (typeof data.fps === 'number')
        state.liveFps = data.fps;
    state.controlOwner = data.controlOwner === 'agent' ? 'agent' : 'human';
    if (typeof data.width === 'number' && data.width > 0)
        state.liveBrowserWidth = data.width;
    if (typeof data.height === 'number' && data.height > 0)
        state.liveBrowserHeight = data.height;
    dom.browserHandoffBtn.textContent = state.controlOwner === 'agent' ? 'Take control' : 'Let Causyne browse';
    dom.browserNativeWinBtn.classList.toggle('active', state.liveBrowserVisible);
    dom.browserNativeWinBtn.title = state.liveBrowserVisible ? 'Return browser to panel' : 'Open in desktop window';
    if (data.agentActivity)
        updateAgentBrowserBanner(data.agentActivity);
    if (state.browserEngine !== 'agent')
        return;
    let activeTabTitle;
    let activeTabUrl;
    if (Array.isArray(data.tabs)) {
        for (const tab of data.tabs) {
            if (tab.active) {
                activeTabTitle = tab.title;
                activeTabUrl = tab.url;
            }
        }
        const tabsSig = data.tabs
            .map((t) => `${t.tabId}\0${t.active ? '1' : '0'}\0${t.title || ''}\0${t.url || ''}`)
            .join('\x01');
        if (tabsSig !== lastRenderedLiveTabsSig) {
            lastRenderedLiveTabsSig = tabsSig;
            dom.browserTabsEl.textContent = '';
            for (const tab of data.tabs) {
                const pill = document.createElement('div');
                pill.className = `btab${tab.active ? ' active' : ''}`;
                pill.addEventListener('mousedown', (e) => {
                    if (e.button === 1)
                        e.preventDefault();
                });
                pill.addEventListener('auxclick', (e) => {
                    if (e.button === 1 && e.buttons === 0) {
                        e.preventDefault();
                        void closeLiveTabImmediate(tab.tabId, data.tabs.length <= 1);
                    }
                });
                const isInternalUrl = !tab.url
                    || tab.url === 'about:blank'
                    || tab.url.startsWith('data:')
                    || tab.url.startsWith('chrome-error://')
                    || tab.url.includes('.causyne-preview.invalid');
                const cleanTabUrl = isInternalUrl ? '' : (tab.url || '');
                const lbl = document.createElement('button');
                lbl.type = 'button';
                lbl.className = 'btab-label';
                lbl.textContent = tab.title || cleanTabUrl || 'New tab';
                lbl.title = tab.title || cleanTabUrl || 'New tab';
                lbl.addEventListener('click', () => { void runBrowserAction({ action: 'switchTab', tabId: tab.tabId }); });
                const cls = document.createElement('button');
                cls.type = 'button';
                cls.className = 'btab-close';
                cls.textContent = '×';
                cls.title = 'Close tab';
                cls.setAttribute('aria-label', `Close ${tab.title || 'tab'}`);
                cls.addEventListener('click', (e) => {
                    e.stopPropagation();
                    void closeLiveTabImmediate(tab.tabId, data.tabs.length <= 1);
                });
                pill.appendChild(lbl);
                pill.appendChild(cls);
                dom.browserTabsEl.appendChild(pill);
            }
            dom.browserNewTabBtn.style.display = 'inline-flex';
            dom.browserTabsEl.appendChild(dom.browserNewTabBtn);
        }
    }
    dom.browserRestoreCard?.classList.remove('visible');
    if (dom.browserFrameHost)
        dom.browserFrameHost.hidden = true;
    if (dom.browserUnknownFooter)
        dom.browserUnknownFooter.hidden = true;
    dom.browserOriginBadge?.classList.remove('visible');
    dom.browserUrlInput.classList.remove('is-unknown');
    dom.browserBackBtn.disabled = !state.liveBrowserActive;
    dom.browserFwdBtn.disabled = !state.liveBrowserActive;
    dom.browserReloadBtn.disabled = !state.liveBrowserActive;
    const rawLiveUrl = activeTabUrl || data.url || '';
    const isInternalLive = !rawLiveUrl
        || rawLiveUrl === 'about:blank'
        || rawLiveUrl.startsWith('data:')
        || rawLiveUrl.startsWith('chrome-error://')
        || rawLiveUrl.includes('.causyne-preview.invalid');
    const liveUrl = isInternalLive ? '' : rawLiveUrl;
    syncExternalButton(state.liveBrowserActive && liveUrl ? liveUrl : null);
    if (state.liveBrowserActive) {
        if (liveUrl && liveUrl !== lastLiveBrowserUrl) {
            lastLiveBrowserUrl = liveUrl;
            showBrowserError(null);
        }
        setStudioTabDynamicTitle('browser', extractDisplayLabel(activeTabTitle, liveUrl));
        if (document.activeElement !== dom.browserUrlInput) {
            dom.browserUrlInput.value = liveUrl;
        }
        dom.browserEmpty.style.display = 'none';
        dom.liveViewportSurface.hidden = false;
        if (data.imageBase64) {
            dom.liveBrowserImg.src = `data:${data.mimeType || 'image/jpeg'};base64,${data.imageBase64}`;
            dom.liveBrowserImg.style.display = 'block';
        }
        if (!wasActive) {
            requestAnimationFrame(() => syncBrowserViewportToStage(false));
        }
    }
    else {
        lastLiveBrowserUrl = '';
        setStudioTabDynamicTitle('browser', null);
        if (document.activeElement !== dom.browserUrlInput && wasActive)
            dom.browserUrlInput.value = '';
        dom.liveBrowserImg.style.display = 'none';
        dom.liveViewportSurface.hidden = true;
        dom.browserAgentBanner.classList.remove('visible');
        dom.browserEmpty.style.display = 'flex';
        lastRequestedViewportW = 0;
        lastRequestedViewportH = 0;
    }
}
async function closeLiveTabImmediate(tabId, isLastTab) {
    if (isLastTab) {
        await closeBrowserWorkspace();
        return;
    }
    await runBrowserAction({ action: 'closeTab', tabId });
}
export function startLiveBrowserStream() {
    if (state.liveStreamAbort
        || !dom.appEl.classList.contains('studio-open')
        || !isStudioTabVisible('browser')
        || state.browserEngine !== 'agent') {
        return;
    }
    const streamEpoch = browserSessionEpoch;
    const ctrl = new AbortController();
    state.liveStreamAbort = ctrl;
    void (async () => {
        try {
            const res = await fetch(apiUrl('/api/browser/stream'), {
                headers: authHeaders(),
                signal: ctrl.signal
            });
            if (!res.ok || !res.body)
                return;
            state.liveStreamConnected = true;
            const reader = res.body.getReader();
            const dec = new TextDecoder();
            let buf = '';
            while (true) {
                const step = await reader.read();
                if (step.done)
                    break;
                if (streamEpoch !== browserSessionEpoch)
                    break;
                buf += dec.decode(step.value, { stream: true });
                let nl = buf.indexOf('\n');
                while (nl !== -1) {
                    const line = buf.slice(0, nl).trim();
                    buf = buf.slice(nl + 1);
                    if (line) {
                        try {
                            const ev = JSON.parse(line);
                            if (ev.type === 'agent_activity') {
                                if (ev.controlOwner) {
                                    state.controlOwner = ev.controlOwner === 'agent' ? 'agent' : 'human';
                                    dom.browserHandoffBtn.textContent = state.controlOwner === 'agent'
                                        ? 'Take control'
                                        : 'Let Causyne browse';
                                }
                                updateAgentBrowserBanner(ev.agentActivity);
                            }
                            else if (ev.type === 'cursor') {
                                showAgentCursorPulse(ev.agentCursor);
                            }
                            else if (ev.type === 'frame' || ev.type === 'meta' || ev.type === 'closed') {
                                applyLiveBrowserFrame(ev, streamEpoch);
                            }
                        }
                        catch { /* ignore malformed frame */ }
                    }
                    nl = buf.indexOf('\n');
                }
            }
        }
        catch {
            // Stream aborted cleanly or server closed.
        }
        finally {
            if (state.liveStreamAbort === ctrl) {
                state.liveStreamAbort = null;
                state.liveStreamConnected = false;
                if (!ctrl.signal.aborted
                    && streamEpoch === browserSessionEpoch
                    && state.browserEngine === 'agent'
                    && dom.appEl.classList.contains('studio-open')
                    && isStudioTabVisible('browser')) {
                    if (liveStreamReconnectTimer)
                        clearTimeout(liveStreamReconnectTimer);
                    liveStreamReconnectTimer = setTimeout(() => {
                        liveStreamReconnectTimer = null;
                        startLiveBrowserStream();
                    }, 1500);
                }
            }
        }
    })();
}
export async function refreshLiveBrowserState(ensureStarted) {
    const epoch = browserSessionEpoch;
    const qs = ensureStarted ? '?ensure=1' : '';
    const res = await fetch(apiUrl(`/api/browser/state${qs}`), { headers: authHeaders() }).catch(() => null);
    if (epoch !== browserSessionEpoch)
        return;
    if (!res) {
        if (ensureStarted && state.browserEngine === 'agent') {
            showBrowserError('Live browser could not be reached. Check runtime availability or switch to Embed mode.');
        }
        return;
    }
    const frame = await res.json().catch(() => null);
    // Re-check the epoch: the session can switch while the body is still being read.
    if (epoch !== browserSessionEpoch)
        return;
    if (!res.ok) {
        if (ensureStarted && state.browserEngine === 'agent') {
            showBrowserError(frame?.error || `Live browser failed to start (HTTP ${res.status}).`);
        }
        return;
    }
    if (!frame)
        return;
    applyLiveBrowserFrame(frame, epoch);
}
export async function runBrowserAction(payload) {
    const epoch = browserSessionEpoch;
    const action = String(payload.action || '');
    const isNavLike = action === 'start' || action === 'goto' || action === 'newTab' || action === 'reload' || action === 'back' || action === 'forward';
    let navCtrl = null;
    if (isNavLike) {
        showBrowserError(null);
        setBrowserLoading(true);
        if (activeActionAbort) {
            try {
                activeActionAbort.abort();
            }
            catch { /* ignore */ }
        }
        navCtrl = new AbortController();
        activeActionAbort = navCtrl;
    }
    const signal = navCtrl?.signal;
    const requestedUrl = typeof payload.url === 'string' ? payload.url : undefined;
    if (action !== 'close' && pendingClosePromise) {
        await pendingClosePromise;
        if (epoch !== browserSessionEpoch || signal?.aborted) {
            if (isNavLike && epoch === browserSessionEpoch && (!navCtrl || activeActionAbort === navCtrl)) {
                activeActionAbort = null;
                setBrowserLoading(false);
            }
            return null;
        }
    }
    try {
        const res = await fetch(apiUrl('/api/browser/action'), {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(payload),
            ...(signal ? { signal } : {})
        }).catch(() => null);
        if (epoch !== browserSessionEpoch || signal?.aborted)
            return null;
        if (!res) {
            const parsed = requestedUrl ? parseBrowserAddress(requestedUrl) : null;
            showBrowserError('Live browser request failed. Check runtime availability or switch to Embed mode.', {
                fallbackUrl: parsed && parsed.ok ? parsed.url : undefined,
                externalUrl: parsed && parsed.ok ? parsed.url : undefined
            });
            return null;
        }
        const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        if (epoch !== browserSessionEpoch || signal?.aborted)
            return null;
        if (!res.ok) {
            const parsed = requestedUrl ? parseBrowserAddress(requestedUrl) : null;
            showBrowserError(data.error || `Browser action failed (HTTP ${res.status}).`, {
                fallbackUrl: parsed && parsed.ok ? parsed.url : undefined,
                externalUrl: parsed && parsed.ok ? parsed.url : undefined
            });
            return null;
        }
        showBrowserError(null);
        applyLiveBrowserFrame(data, epoch);
        return data;
    }
    finally {
        if (isNavLike && epoch === browserSessionEpoch && (!navCtrl || activeActionAbort === navCtrl)) {
            activeActionAbort = null;
            setBrowserLoading(false);
        }
    }
}
export async function closeBrowserWorkspace() {
    browserSessionEpoch += 1;
    if (viewportSyncTimer) {
        clearTimeout(viewportSyncTimer);
        viewportSyncTimer = null;
    }
    if (activeActionAbort) {
        try {
            activeActionAbort.abort();
        }
        catch { /* ignore */ }
        activeActionAbort = null;
    }
    stopLiveBrowserStream();
    setBrowserLoading(false);
    showBrowserError(null);
    lastRenderedLiveTabsSig = '';
    lastLiveBrowserUrl = '';
    lastRequestedViewportW = 0;
    lastRequestedViewportH = 0;
    // Immediately clear both carriers optimistically so closing NEVER stalls or leaves ghosts
    const wasLiveActive = state.liveBrowserActive;
    state.liveBrowserActive = false;
    state.browserMode = 'empty';
    state.browserUrl = '';
    state.browserSrcdoc = '';
    state.browserFrameStrictSandbox = false;
    dom.liveBrowserImg.style.display = 'none';
    dom.liveBrowserImg.removeAttribute('src');
    dom.liveViewportSurface.hidden = true;
    dom.browserAgentBanner.classList.remove('visible');
    if (dom.liveAgentCursor)
        dom.liveAgentCursor.hidden = true;
    if (dom.browserFrameHost) {
        dom.browserFrameHost.hidden = true;
        dom.browserFrameHost.textContent = '';
    }
    dom.browserRestoreCard?.classList.remove('visible');
    if (dom.browserUnknownFooter)
        dom.browserUnknownFooter.hidden = true;
    dom.browserOriginBadge?.classList.remove('visible');
    dom.browserUrlInput.classList.remove('is-unknown');
    dom.browserUrlInput.value = '';
    dom.browserEmpty.style.display = 'flex';
    setStudioTabDynamicTitle('browser', null);
    syncExternalButton(null);
    if (state.browserEngine === 'frame') {
        embedTabs.length = 0;
        const fresh = createEmptyEmbedTab(false);
        embedTabs.push(fresh);
        activeEmbedTabId = fresh.id;
        renderEmbedTabsStrip();
        syncSandboxUi(fresh);
        dom.browserBackBtn.disabled = true;
        dom.browserFwdBtn.disabled = true;
        dom.browserReloadBtn.disabled = true;
    }
    else {
        dom.browserTabsEl.textContent = '';
        dom.browserTabsEl.appendChild(dom.browserNewTabBtn);
        dom.browserBackBtn.disabled = true;
        dom.browserFwdBtn.disabled = true;
        dom.browserReloadBtn.disabled = true;
    }
    // Fire backend teardown without blocking UI reset, while serializing any subsequent start/goto behind it
    if (wasLiveActive || state.browserEngine === 'agent') {
        const closeTask = fetch(apiUrl('/api/browser/action'), {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ action: 'close' })
        })
            .catch(() => null)
            .then(() => {
            if (pendingClosePromise === closeTask)
                pendingClosePromise = null;
        });
        pendingClosePromise = closeTask;
    }
}
export function getClientBrowserContext() {
    if (state.browserEngine === 'frame') {
        const tab = ensureActiveEmbedTab();
        return {
            engine: 'frame',
            url: tab.mode === 'url' ? tab.url : '',
            title: tab.title || ''
        };
    }
    return {
        engine: 'agent',
        url: dom.browserUrlInput.value || '',
        title: ''
    };
}
export function setBrowserEngine(engine) {
    const nextEngine = engine === 'frame' ? 'frame' : 'agent';
    const changed = state.browserEngine !== nextEngine;
    state.browserEngine = nextEngine;
    syncEngineTogglePills();
    showBrowserError(null);
    setBrowserLoading(false);
    if (state.browserEngine === 'agent') {
        if (dom.browserFrameHost)
            dom.browserFrameHost.hidden = true;
        if (dom.browserUnknownFooter)
            dom.browserUnknownFooter.hidden = true;
        dom.browserOriginBadge?.classList.remove('visible');
        dom.browserUrlInput.classList.remove('is-unknown');
        dom.browserRestoreCard?.classList.remove('visible');
        syncSandboxUi(null);
        if (changed) {
            lastRenderedLiveTabsSig = '';
            dom.browserTabsEl.textContent = '';
            dom.browserTabsEl.appendChild(dom.browserNewTabBtn);
            if (!state.liveBrowserActive && document.activeElement !== dom.browserUrlInput) {
                dom.browserUrlInput.value = '';
            }
        }
        dom.liveViewportSurface.hidden = !state.liveBrowserActive;
        dom.browserEmpty.style.display = state.liveBrowserActive ? 'none' : 'flex';
        if (state.liveBrowserActive && dom.liveBrowserImg.src) {
            dom.liveBrowserImg.style.display = 'block';
        }
        if (changed || !state.liveStreamConnected) {
            void refreshLiveBrowserState(false);
            startLiveBrowserStream();
        }
    }
    else {
        stopLiveBrowserStream();
        dom.liveBrowserImg.style.display = 'none';
        dom.liveViewportSurface.hidden = true;
        dom.browserAgentBanner.classList.remove('visible');
        if (dom.liveAgentCursor)
            dom.liveAgentCursor.hidden = true;
        syncEmbedView(true);
    }
}
export function openBrowserUrl(rawUrl) {
    const parsed = parseBrowserAddress(rawUrl);
    if (!parsed.ok) {
        openStudio('browser');
        showBrowserError(parsed.message);
        return;
    }
    openStudio('browser');
    setBrowserEngine('agent');
    dom.browserUrlInput.value = parsed.url;
    void runBrowserAction({ action: 'goto', url: parsed.url, ...stageSizePayload() }).then((res) => {
        if (res && res.active) {
            startLiveBrowserStream();
            dom.liveViewportSurface.focus();
        }
    });
}
export function openWorkspaceHtmlPreview(rawRelPath) {
    const rel = toClientWorkspaceRelativePath(rawRelPath);
    if (!rel)
        return;
    const previewUrl = buildWorkspacePreviewUrl(rel, true);
    if (!previewUrl) {
        // Fallback to packed HTML if preview server is unavailable.
        void fetch(apiUrl(`/api/file/pack-html?path=${encodeURIComponent(rel)}`), { headers: authHeaders() })
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => {
            if (data?.html)
                openBrowserArtifact(rel, data.html);
        })
            .catch(() => { });
        return;
    }
    let tab = embedTabs.find((t) => t.workspacePath === rel) ?? null;
    if (!tab) {
        const active = ensureActiveEmbedTab();
        if (active.mode === 'empty' && !active.pendingRestoreUrl) {
            tab = active;
        }
        else {
            tab = createEmptyEmbedTab(false);
            embedTabs.push(tab);
        }
    }
    activeEmbedTabId = tab.id;
    const fileName = rel.split('/').pop() || rel;
    tab.mode = 'url';
    tab.url = previewUrl;
    tab.srcdoc = '';
    tab.workspacePath = rel;
    tab.staticSrcdoc = false;
    tab.title = fileName;
    tab.entries = [previewUrl];
    tab.index = 0;
    tab.originUnknown = false;
    tab.sandboxEnabled = true;
    tab.pendingRestoreUrl = null;
    tab.pendingRestoreTitle = null;
    tab.error = null;
    tab.loading = true;
    tab.loadsForRevision = 0;
    tab.revision += 1;
    openStudio('browser');
    if (state.browserEngine !== 'frame') {
        setBrowserEngine('frame');
    }
    else {
        syncEmbedView(true);
    }
}
export function refreshWorkspaceBrowserPreview(rawRelPath) {
    const rel = toClientWorkspaceRelativePath(rawRelPath);
    if (!rel)
        return;
    const tab = embedTabs.find((t) => t.workspacePath === rel);
    if (!tab)
        return;
    const nextUrl = buildWorkspacePreviewUrl(rel, true);
    if (!nextUrl)
        return;
    tab.url = nextUrl;
    tab.entries = [nextUrl];
    tab.index = 0;
    tab.loadsForRevision = 0;
    tab.originUnknown = false;
    tab.error = null;
    tab.loading = true;
    tab.revision += 1;
    if (activeEmbedTabId === tab.id && state.browserEngine === 'frame' && isStudioTabVisible('browser')) {
        syncEmbedView(true);
    }
}
export function openBrowserArtifact(title, htmlOrSvg) {
    const cleanLabel = (toClientWorkspaceRelativePath(title) || String(title || 'preview.html')).split('/').pop() || 'preview.html';
    const trimmed = String(htmlOrSvg || '').trim();
    const isSvg = startsWithSvgDocument(trimmed);
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const bg = isLight ? '#f4f6f2' : '#141714';
    const wrapped = isSvg
        ? `<!DOCTYPE html><html><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:${bg}">${trimmed}</body></html>`
        : trimmed;
    let tab = ensureActiveEmbedTab();
    if (tab.mode === 'url' && tab.url && !tab.workspacePath) {
        tab = createEmptyEmbedTab(false);
        embedTabs.push(tab);
        activeEmbedTabId = tab.id;
    }
    tab.mode = 'srcdoc';
    tab.url = '';
    tab.srcdoc = wrapped;
    tab.workspacePath = null;
    tab.staticSrcdoc = isSvg;
    tab.title = cleanLabel;
    tab.entries = [];
    tab.index = -1;
    tab.originUnknown = false;
    tab.pendingRestoreUrl = null;
    tab.pendingRestoreTitle = null;
    tab.error = null;
    tab.revision += 1;
    openStudio('browser');
    if (state.browserEngine !== 'frame') {
        setBrowserEngine('frame');
    }
    else {
        syncEmbedView(true);
    }
}
export function restoreSessionBrowserState(saved) {
    if (saved && saved.browserEngine === 'frame') {
        // Use a new tab identity so previous frame callbacks cannot update the restored page.
        const previous = ensureActiveEmbedTab();
        const tab = createEmptyEmbedTab();
        embedTabs[embedTabs.indexOf(previous)] = tab;
        activeEmbedTabId = tab.id;
        if (dom.browserFrameHost) {
            dom.browserFrameHost.textContent = '';
        }
        if (saved.browserMode === 'url' && saved.browserUrl) {
            const parsed = parseBrowserAddress(saved.browserUrl);
            if (parsed.ok) {
                tab.mode = 'url';
                tab.url = parsed.url;
                tab.title = parsed.title;
                tab.entries = [parsed.url];
                tab.index = 0;
            }
        }
        else if (saved.browserMode === 'srcdoc' && saved.browserSrcdoc) {
            tab.mode = 'srcdoc';
            tab.srcdoc = saved.browserSrcdoc;
            tab.title = 'Preview';
            tab.staticSrcdoc = saved.browserFrameStrictSandbox !== false;
        }
        setBrowserEngine('frame');
        return;
    }
    state.browserMode = 'empty';
    state.browserUrl = '';
    state.browserSrcdoc = '';
    state.browserFrameStrictSandbox = false;
    if (dom.browserFrameHost)
        dom.browserFrameHost.textContent = '';
    if (state.browserEngine === 'frame')
        setBrowserEngine('agent');
}
export function mapContainedViewportCoords(clientX, clientY, box, viewportWidth, viewportHeight, naturalWidth = viewportWidth, naturalHeight = viewportHeight) {
    if (box.width <= 0 || box.height <= 0 || viewportWidth <= 0 || viewportHeight <= 0) {
        return null;
    }
    const srcW = naturalWidth > 0 ? naturalWidth : viewportWidth;
    const srcH = naturalHeight > 0 ? naturalHeight : viewportHeight;
    const boxAspect = box.width / box.height;
    const srcAspect = srcW / srcH;
    let renderW = box.width;
    let renderH = box.height;
    let offsetX = 0;
    let offsetY = 0;
    if (srcAspect > boxAspect) {
        renderH = box.width / srcAspect;
        offsetY = (box.height - renderH) / 2;
    }
    else if (srcAspect < boxAspect) {
        renderW = box.height * srcAspect;
        offsetX = (box.width - renderW) / 2;
    }
    const localX = clientX - box.left - offsetX;
    const localY = clientY - box.top - offsetY;
    if (localX < 0 || localY < 0 || localX > renderW || localY > renderH) {
        return null;
    }
    return {
        x: Math.max(0, Math.min(viewportWidth, Math.round((localX / renderW) * viewportWidth))),
        y: Math.max(0, Math.min(viewportHeight, Math.round((localY / renderH) * viewportHeight)))
    };
}
let liveInputChain = Promise.resolve();
async function sendLiveInput(payload) {
    const dispatch = async () => {
        if (!state.liveBrowserActive) {
            await runBrowserAction(Object.assign({ action: payload.kind }, payload));
            return;
        }
        if (state.liveStreamConnected) {
            const res = await fetch(apiUrl('/api/browser/input'), {
                method: 'POST',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify(payload)
            }).catch(() => null);
            if (res) {
                const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
                if (!res.ok || data.ok === false) {
                    if (data.error)
                        showBrowserError(data.error);
                }
            }
        }
        else {
            await runBrowserAction(Object.assign({ action: payload.kind }, payload));
        }
    };
    liveInputChain = liveInputChain.then(dispatch, dispatch);
    return liveInputChain;
}
async function syncChromeTab(port, targetId, includeCookies) {
    dom.cdpSyncStatus.textContent = includeCookies ? 'Importing tab and session...' : 'Opening tab...';
    const res = await fetch(apiUrl('/api/browser/cdp/sync'), {
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ port, targetId, includeCookies })
    }).catch(() => null);
    if (!res) {
        dom.cdpSyncStatus.textContent = 'Import failed.';
        return;
    }
    const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    if (!res.ok) {
        dom.cdpSyncStatus.textContent = data.error || 'Import failed.';
        return;
    }
    setBrowserEngine('agent');
    applyLiveBrowserFrame(data);
    dom.cdpSyncStatus.textContent = `Imported ${data.syncedUrl || 'tab'}`;
}
async function scanLocalChromeTabs() {
    const port = Number(dom.cdpPortInput.value || 9222);
    dom.cdpSyncStatus.textContent = `Checking port ${port}...`;
    dom.cdpTabsList.textContent = '';
    const res = await fetch(apiUrl(`/api/browser/cdp/tabs?port=${encodeURIComponent(String(port))}`), { headers: authHeaders(), redirect: 'error', cache: 'no-store' }).catch(() => null);
    if (!res || !res.ok) {
        dom.cdpSyncStatus.textContent = `No Chrome debugging port found on ${port}. Enable chrome://inspect/#remote-debugging or launch Chrome with --remote-debugging-port=${port}.`;
        return;
    }
    const data = await res.json().catch(() => null);
    const tabs = Array.isArray(data?.tabs) ? data.tabs : [];
    const resolvedPort = typeof data?.port === 'number' && data.port > 0 ? data.port : port;
    dom.cdpSyncStatus.textContent = `${tabs.length} open tab(s) on port ${resolvedPort}`;
    for (const tab of tabs) {
        const row = document.createElement('div');
        row.className = 'sync-row';
        const title = document.createElement('span');
        title.className = 'sync-tab-title';
        title.textContent = tab.title || tab.url || '';
        const openOnly = document.createElement('button');
        openOnly.type = 'button';
        openOnly.className = 'btn-ghost';
        openOnly.textContent = 'Open';
        openOnly.addEventListener('click', () => { void syncChromeTab(resolvedPort, tab.id, false); });
        const syncBtn = document.createElement('button');
        syncBtn.type = 'button';
        syncBtn.className = 'btn-primary';
        syncBtn.textContent = 'Import tab';
        syncBtn.addEventListener('click', () => { void syncChromeTab(resolvedPort, tab.id, true); });
        row.appendChild(title);
        row.appendChild(openOnly);
        row.appendChild(syncBtn);
        dom.cdpTabsList.appendChild(row);
    }
}
async function importExplicitBrowserData() {
    const rawText = (dom.browserImportInput.value || '').trim();
    if (!rawText) {
        dom.cdpSyncStatus.textContent = 'Paste URLs, Bookmarks HTML, or storageState JSON first.';
        return;
    }
    dom.cdpSyncStatus.textContent = 'Importing...';
    const res = await fetch(apiUrl('/api/browser/import'), {
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ rawText, openFirstUrl: true })
    }).catch(() => null);
    if (!res) {
        dom.cdpSyncStatus.textContent = 'Import failed.';
        return;
    }
    const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    if (!res.ok) {
        dom.cdpSyncStatus.textContent = data.error || 'Import failed.';
        return;
    }
    setBrowserEngine('agent');
    applyLiveBrowserFrame(data);
    dom.browserImportInput.value = '';
    dom.cdpSyncStatus.textContent = `Imported ${(data.importedUrls || []).length} URL(s), ${data.importedCookies || 0} cookie(s).`;
}
function stageSizePayload() {
    if (state.browserViewport !== 'desktop')
        return {};
    const measured = measureStageViewport();
    return measured ? { width: measured.width, height: measured.height } : {};
}
export function bindBrowserPanelEvents() {
    syncEngineTogglePills();
    dom.browserMoreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const wasOpen = dom.browserMorePopover.classList.contains('open');
        closeAllPopovers();
        if (!wasOpen) {
            dom.browserMoreBtn.setAttribute('aria-expanded', 'true');
            positionPopover(dom.browserMorePopover, dom.browserMoreBtn, false);
        }
    });
    // Always-working close button: closes active page/session (or cancels in-flight launch), or closes Browser tab if already empty
    dom.browserCloseBtn?.addEventListener('click', () => {
        const isActiveNow = state.browserEngine === 'agent'
            ? (state.liveBrowserActive || Boolean(activeActionAbort))
            : (ensureActiveEmbedTab().mode !== 'empty' || Boolean(ensureActiveEmbedTab().pendingRestoreUrl));
        if (isActiveNow) {
            void closeBrowserWorkspace();
        }
        else {
            closeStudioTab('browser');
        }
    });
    dom.browserPillAgent?.addEventListener('click', () => setBrowserEngine('agent'));
    dom.browserPillFrame?.addEventListener('click', () => setBrowserEngine('frame'));
    dom.bmodeAgentBtn.addEventListener('click', () => { closeAllPopovers(); setBrowserEngine('agent'); });
    dom.bmodeFrameBtn.addEventListener('click', () => { closeAllPopovers(); setBrowserEngine('frame'); });
    dom.browserSandboxBtn?.addEventListener('click', () => {
        if (state.browserEngine !== 'frame')
            return;
        const tab = ensureActiveEmbedTab();
        tab.sandboxEnabled = !tab.sandboxEnabled;
        if (tab.mode === 'url' && tab.url) {
            tab.revision += 1;
            tab.loadsForRevision = 0;
            tab.originUnknown = false;
            tab.loading = true;
            syncEmbedView(true);
        }
        else {
            syncSandboxUi(tab);
        }
    });
    dom.browserExtToolbarBtn?.addEventListener('click', () => {
        const href = dom.browserExtToolbarBtn?.dataset.href;
        if (href)
            window.open(href, '_blank', 'noopener,noreferrer');
    });
    dom.browserErrorDismissBtn?.addEventListener('click', () => {
        if (state.browserEngine === 'frame')
            ensureActiveEmbedTab().error = null;
        showBrowserError(null);
    });
    dom.browserErrorFallbackBtn?.addEventListener('click', () => {
        const target = lastFailedUrl || (dom.browserUrlInput.value || '').trim();
        showBrowserError(null);
        setBrowserEngine('frame');
        if (target)
            navigateActiveEmbedTab(target);
    });
    dom.browserErrorExtBtn?.addEventListener('click', () => {
        const target = lastFailedUrl;
        const parsed = target ? parseBrowserAddress(target) : null;
        if (parsed && parsed.ok)
            window.open(parsed.url, '_blank', 'noopener,noreferrer');
    });
    dom.browserStartBtn.addEventListener('click', () => {
        const typed = (dom.browserUrlInput.value || '').trim();
        setBrowserEngine('agent');
        void runBrowserAction({
            action: 'start',
            ...(typed ? { url: typed } : {}),
            ...stageSizePayload()
        }).then((res) => {
            if (res && res.active) {
                startLiveBrowserStream();
                dom.liveViewportSurface.focus();
            }
        });
    });
    dom.browserStartNativeBtn?.addEventListener('click', () => {
        setBrowserEngine('agent');
        void runBrowserAction({ action: 'setMode', visible: true, ensureStarted: true }).then((res) => {
            if (res && res.active)
                startLiveBrowserStream();
        });
    });
    dom.browserNativeWinBtn.addEventListener('click', () => {
        setBrowserEngine('agent');
        const nextVisible = !state.liveBrowserVisible;
        void runBrowserAction({ action: 'setMode', visible: nextVisible, ensureStarted: true }).then((res) => {
            if (res && res.active)
                startLiveBrowserStream();
        });
    });
    dom.browserEngineSelect.addEventListener('change', () => {
        const pref = dom.browserEngineSelect.value || 'auto';
        void runBrowserAction({ action: 'setMode', enginePreference: pref, ensureStarted: state.liveBrowserActive });
    });
    dom.browserCloseEngineBtn.addEventListener('click', () => {
        closeAllPopovers();
        void closeBrowserWorkspace();
    });
    dom.browserHandoffBtn.addEventListener('click', () => {
        closeAllPopovers();
        const nextAction = state.controlOwner === 'agent' ? 'takeControl' : 'handToAgent';
        void runBrowserAction({ action: nextAction });
    });
    dom.bannerTakeControlBtn.addEventListener('click', () => {
        void runBrowserAction({ action: 'takeControl' }).then(() => dom.liveViewportSurface.focus());
    });
    dom.browserSyncToggleBtn.addEventListener('click', () => {
        const open = dom.browserSyncDrawer.classList.toggle('open');
        dom.browserSyncToggleBtn.classList.toggle('active', open);
        if (open)
            void scanLocalChromeTabs();
    });
    dom.cdpScanBtn.addEventListener('click', () => { void scanLocalChromeTabs(); });
    dom.browserImportBtn.addEventListener('click', () => { void importExplicitBrowserData(); });
    dom.browserNewTabBtn.addEventListener('click', () => {
        if (state.browserEngine === 'frame') {
            const next = createEmptyEmbedTab(false);
            embedTabs.push(next);
            activeEmbedTabId = next.id;
            syncEmbedView(false);
            dom.browserUrlInput.focus();
            return;
        }
        void runBrowserAction({ action: 'newTab', ...stageSizePayload() }).then((res) => {
            if (res && res.active)
                startLiveBrowserStream();
        });
    });
    dom.browserBackBtn.addEventListener('click', () => {
        if (state.browserEngine === 'frame') {
            const tab = ensureActiveEmbedTab();
            if (!tab.originUnknown && tab.index > 0)
                navigateEmbedTabToIndex(tab, tab.index - 1);
            return;
        }
        void runBrowserAction({ action: 'back' });
    });
    dom.browserFwdBtn.addEventListener('click', () => {
        if (state.browserEngine === 'frame') {
            const tab = ensureActiveEmbedTab();
            if (!tab.originUnknown && tab.index >= 0 && tab.index < tab.entries.length - 1) {
                navigateEmbedTabToIndex(tab, tab.index + 1);
            }
            return;
        }
        void runBrowserAction({ action: 'forward' });
    });
    dom.browserRestoreBtn?.addEventListener('click', () => {
        const tab = ensureActiveEmbedTab();
        const url = tab.pendingRestoreUrl;
        tab.pendingRestoreUrl = null;
        tab.pendingRestoreTitle = null;
        if (url)
            navigateActiveEmbedTab(url);
        else
            syncEmbedView(false);
    });
    dom.browserRestoreDismissBtn?.addEventListener('click', () => {
        const tab = ensureActiveEmbedTab();
        tab.pendingRestoreUrl = null;
        tab.pendingRestoreTitle = null;
        try {
            window.localStorage.removeItem(FRAME_HISTORY_KEY);
        }
        catch { /* ignore */ }
        syncEmbedView(false);
    });
    const triggerNavigate = () => {
        const val = (dom.browserUrlInput.value || '').trim();
        if (!val) {
            showBrowserError('Enter a URL to navigate.');
            return;
        }
        if (state.browserEngine === 'frame') {
            const active = ensureActiveEmbedTab();
            if (active.workspacePath && val === active.workspacePath) {
                openWorkspaceHtmlPreview(active.workspacePath);
                return;
            }
            navigateActiveEmbedTab(val);
            return;
        }
        void runBrowserAction({ action: 'goto', url: val, ...stageSizePayload() }).then((res) => {
            if (res && res.active) {
                startLiveBrowserStream();
                dom.liveViewportSurface.focus();
            }
        });
    };
    dom.browserUrlInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            triggerNavigate();
        }
    });
    dom.browserGoBtn?.addEventListener('click', triggerNavigate);
    dom.browserReloadBtn.addEventListener('click', () => {
        if (state.browserEngine === 'agent') {
            void runBrowserAction({ action: 'reload' });
            return;
        }
        const tab = ensureActiveEmbedTab();
        if (tab.mode === 'empty' && tab.pendingRestoreUrl) {
            navigateActiveEmbedTab(tab.pendingRestoreUrl);
            return;
        }
        if (tab.mode === 'url' && tab.workspacePath) {
            const freshUrl = buildWorkspacePreviewUrl(tab.workspacePath, true);
            if (freshUrl)
                tab.url = freshUrl;
            tab.revision += 1;
            tab.loadsForRevision = 0;
            tab.originUnknown = false;
            tab.error = null;
            tab.loading = true;
            syncEmbedView(true);
        }
        else if (tab.mode === 'url' && tab.url) {
            tab.revision += 1;
            tab.loadsForRevision = 0;
            tab.originUnknown = false;
            tab.error = null;
            tab.loading = true;
            syncEmbedView(true);
        }
        else if (tab.mode === 'srcdoc') {
            tab.revision += 1;
            syncEmbedView(true);
        }
    });
    const mapViewportCoords = (e) => {
        const rect = dom.liveBrowserImg.getBoundingClientRect();
        return mapContainedViewportCoords(e.clientX, e.clientY, rect, state.liveBrowserWidth, state.liveBrowserHeight, dom.liveBrowserImg.naturalWidth || state.liveBrowserWidth, dom.liveBrowserImg.naturalHeight || state.liveBrowserHeight);
    };
    const mapMouseButton = (btn) => (btn === 2 ? 'right' : btn === 1 ? 'middle' : 'left');
    dom.liveBrowserImg.draggable = false;
    dom.liveBrowserImg.addEventListener('dragstart', (e) => { e.preventDefault(); });
    let lastMoveSent = 0;
    let activePointerId = null;
    let activePointerBtn = 'left';
    let lastValidPointerPt = null;
    dom.liveBrowserImg.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        dom.liveViewportSurface.focus();
        const pt = mapViewportCoords(e);
        if (!pt)
            return;
        state.pointerDragging = true;
        activePointerId = e.pointerId;
        activePointerBtn = mapMouseButton(e.button);
        lastValidPointerPt = pt;
        try {
            dom.liveBrowserImg.setPointerCapture(e.pointerId);
        }
        catch { /* ignore */ }
        void sendLiveInput({ kind: 'mousedown', x: pt.x, y: pt.y, button: activePointerBtn });
    });
    dom.liveBrowserImg.addEventListener('pointermove', (e) => {
        const now = Date.now();
        if (!state.pointerDragging && document.activeElement !== dom.liveViewportSurface)
            return;
        if (now - lastMoveSent < (state.pointerDragging ? 35 : 90))
            return;
        lastMoveSent = now;
        const pt = mapViewportCoords(e);
        if (pt) {
            lastValidPointerPt = pt;
            void sendLiveInput({ kind: 'mousemove', x: pt.x, y: pt.y });
        }
    });
    const finishPointerDrag = (e) => {
        if (!state.pointerDragging)
            return;
        state.pointerDragging = false;
        if (activePointerId !== null) {
            try {
                dom.liveBrowserImg.releasePointerCapture(activePointerId);
            }
            catch { /* ignore */ }
            activePointerId = null;
        }
        const pt = mapViewportCoords(e) ?? lastValidPointerPt;
        if (pt) {
            lastValidPointerPt = pt;
            void sendLiveInput({ kind: 'mouseup', x: pt.x, y: pt.y, button: mapMouseButton(e.button) });
        }
    };
    dom.liveBrowserImg.addEventListener('pointerup', finishPointerDrag);
    dom.liveBrowserImg.addEventListener('pointercancel', finishPointerDrag);
    dom.liveBrowserImg.addEventListener('lostpointercapture', () => {
        if (state.pointerDragging && lastValidPointerPt) {
            void sendLiveInput({ kind: 'mouseup', x: lastValidPointerPt.x, y: lastValidPointerPt.y, button: activePointerBtn });
        }
        state.pointerDragging = false;
        activePointerId = null;
    });
    dom.liveBrowserImg.addEventListener('dblclick', (e) => {
        // Prevent native image text/drag selection; double-click is already delivered by the 2 mousedown/mouseup cycles.
        e.preventDefault();
    });
    dom.liveBrowserImg.addEventListener('contextmenu', (e) => {
        // Prevent host browser menu; right-click is already delivered by pointerdown/pointerup with button="right".
        e.preventDefault();
    });
    let wheelTimer = null;
    let wheelDx = 0;
    let wheelDy = 0;
    let wheelPt = null;
    dom.liveBrowserImg.addEventListener('wheel', (e) => {
        e.preventDefault();
        const scale = e.deltaMode === 1 ? 40 : (e.deltaMode === 2 ? 400 : 1);
        wheelDx += e.deltaX * scale;
        wheelDy += e.deltaY * scale;
        const pt = mapViewportCoords(e);
        if (pt)
            wheelPt = pt;
        if (wheelTimer)
            return;
        wheelTimer = setTimeout(() => {
            const dx = Math.round(wheelDx);
            const dy = Math.round(wheelDy);
            const targetPt = wheelPt;
            wheelDx = 0;
            wheelDy = 0;
            wheelTimer = null;
            void sendLiveInput({
                kind: 'wheel',
                deltaX: dx,
                deltaY: dy,
                ...(targetPt ? { x: targetPt.x, y: targetPt.y } : {})
            });
        }, 55);
    }, { passive: false });
    const keyMap = {
        Enter: 'Enter', Backspace: 'Backspace', Delete: 'Delete', Tab: 'Tab', Escape: 'Escape',
        ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
        Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert',
        Pause: 'Pause', ' ': 'Space',
        Shift: 'Shift', Control: 'Control', Meta: 'Meta', Alt: 'Alt',
        F1: 'F1', F2: 'F2', F3: 'F3', F4: 'F4', F5: 'F5', F6: 'F6',
        F7: 'F7', F8: 'F8', F9: 'F9', F10: 'F10', F11: 'F11', F12: 'F12'
    };
    const heldLiveKeys = new Set();
    const resolveGameKey = (e) => {
        if (keyMap[e.key])
            return keyMap[e.key];
        if (e.key.length === 1)
            return e.key;
        if (/^Key[A-Z]$/.test(e.code))
            return e.code.slice(3).toLowerCase();
        if (/^Digit[0-9]$/.test(e.code))
            return e.code.slice(5);
        return null;
    };
    dom.liveViewportSurface.addEventListener('keydown', (e) => {
        if (!state.liveBrowserActive || state.browserEngine !== 'agent')
            return;
        if (e.isComposing || e.keyCode === 229)
            return;
        const mod = e.metaKey || e.ctrlKey;
        if (mod && e.key.toLowerCase() === 'v')
            return;
        e.preventDefault();
        e.stopPropagation();
        const mapped = resolveGameKey(e);
        if (!mapped)
            return;
        if ((mod || e.altKey) && mapped !== 'Control' && mapped !== 'Meta' && mapped !== 'Alt' && mapped !== 'Shift') {
            const mods = [];
            if (e.ctrlKey)
                mods.push('Control');
            if (e.metaKey)
                mods.push('Meta');
            if (e.altKey)
                mods.push('Alt');
            if (e.shiftKey)
                mods.push('Shift');
            void sendLiveInput({ kind: 'key', key: `${mods.join('+')}+${mapped.length === 1 ? mapped.toLowerCase() : mapped}` });
            return;
        }
        if (e.repeat && heldLiveKeys.has(mapped)) {
            // Allow repeat pulses for navigation/editing keys without flooding held-key state
            if (mapped.startsWith('Arrow') || mapped === 'Backspace' || mapped === 'Delete') {
                void sendLiveInput({ kind: 'keydown', key: mapped });
            }
            return;
        }
        heldLiveKeys.add(mapped);
        void sendLiveInput({ kind: 'keydown', key: mapped });
    });
    dom.liveViewportSurface.addEventListener('keyup', (e) => {
        if (!state.liveBrowserActive || state.browserEngine !== 'agent')
            return;
        const mapped = resolveGameKey(e);
        if (!mapped || !heldLiveKeys.has(mapped))
            return;
        e.preventDefault();
        e.stopPropagation();
        heldLiveKeys.delete(mapped);
        void sendLiveInput({ kind: 'keyup', key: mapped });
    });
    dom.liveViewportSurface.addEventListener('blur', () => {
        if (heldLiveKeys.size === 0)
            return;
        const keys = [...heldLiveKeys];
        heldLiveKeys.clear();
        for (const k of keys) {
            void sendLiveInput({ kind: 'keyup', key: k });
        }
    });
    dom.liveViewportSurface.addEventListener('compositionend', (e) => {
        if (!state.liveBrowserActive || state.browserEngine !== 'agent')
            return;
        const txt = e.data || '';
        if (txt)
            void sendLiveInput({ kind: 'paste', text: txt });
    });
    dom.liveViewportSurface.addEventListener('paste', (e) => {
        if (!state.liveBrowserActive || state.browserEngine !== 'agent')
            return;
        const txt = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
        if (!txt)
            return;
        e.preventDefault();
        void sendLiveInput({ kind: 'paste', text: txt });
    });
    dom.browserSnapshotBtn.addEventListener('click', async () => {
        closeAllPopovers();
        const data = await runBrowserAction({ action: 'snapshot' });
        if (data && data.snapshot) {
            openStudio('cli');
            dom.cliConsoleEl.textContent = data.snapshot;
            dom.cliStatusEl.textContent = `Page structure (${data.refsCount || 0} interactive elements)`;
        }
    });
    dom.browserDemoBtn.addEventListener('click', () => {
        closeAllPopovers();
        const activeDoc = getActiveOpenDocument();
        if (activeDoc && !activeDoc.isDraftOnly && /\.html?$/i.test(activeDoc.path)) {
            openWorkspaceHtmlPreview(activeDoc.path);
            return;
        }
        const content = (activeDoc?.content || dom.fileContentInput.value || '').trim();
        const pathLabel = activeDoc?.path || dom.filePathInput.value || 'preview.html';
        if (content && (content.startsWith('<') || isHtmlOrSvgPath(pathLabel))) {
            openBrowserArtifact(pathLabel, content);
        }
        else {
            openBrowserArtifact('preview.html', '<!DOCTYPE html><html><body style="margin:0;padding:32px;background:#141714;color:#ecefe9;font-family:system-ui">'
                + '<h2 style="margin:0 0 8px;font-weight:500">Document preview</h2>'
                + '<p style="color:#a0a79c">Open an HTML or SVG file in Workspace Files to preview it here.</p></body></html>');
        }
    });
    dom.browserOpenExtBtn.addEventListener('click', () => {
        closeAllPopovers();
        const href = dom.browserExtToolbarBtn?.dataset.href;
        if (href)
            window.open(href, '_blank', 'noopener,noreferrer');
    });
    document.querySelectorAll('[data-vp]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const vp = btn.getAttribute('data-vp') || 'desktop';
            state.browserViewport = vp;
            document.querySelectorAll('[data-vp]').forEach((b) => b.classList.toggle('active', b === btn));
            dom.browserFrame?.classList.toggle('vp-tablet', vp === 'tablet');
            dom.browserFrame?.classList.toggle('vp-mobile', vp === 'mobile');
            if (state.browserEngine === 'agent' && state.liveBrowserActive) {
                if (vp === 'desktop') {
                    syncBrowserViewportToStage(true);
                }
                else {
                    const dims = vp === 'mobile' ? { width: 390, height: 844 } : { width: 768, height: 900 };
                    void runBrowserAction({ action: 'viewport', width: dims.width, height: dims.height });
                }
            }
        });
    });
    if (dom.browserStage && typeof ResizeObserver !== 'undefined') {
        stageResizeObserver = new ResizeObserver(() => {
            syncBrowserViewportToStage(false);
        });
        stageResizeObserver.observe(dom.browserStage);
    }
    window.addEventListener('beforeunload', () => {
        stopLiveBrowserStream();
        stageResizeObserver?.disconnect();
        if (viewportSyncTimer)
            clearTimeout(viewportSyncTimer);
    });
}

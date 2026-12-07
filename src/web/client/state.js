import { dom, maybeById } from './dom.js';
export const DRAFT_KEY = 'causyne/web/composerDraft/v1';
export const THEME_KEY = 'causyne/web/theme/v1';
export const DENSITY_KEY = 'causyne/web/density/v1';
export const AUTOSCROLL_KEY = 'causyne/web/autoScroll/v1';
export const PERMISSION_PRESET_KEY = 'causyne/web/permissionPreset/v1';
export const LEGACY_MODE_KEY = 'causyne/web/autonomyMode/v1';
export const STUDIO_WIDTH_KEY = 'causyne/web/studioWidth/v1';
export const DEFAULT_STUDIO_W = 480;
let autoScrollEnabled = true;
export function isAutoScrollEnabled() {
    return autoScrollEnabled;
}
export function applyDensity(density) {
    const next = density === 'compact' ? 'compact' : 'comfortable';
    document.documentElement.setAttribute('data-density', next);
    try {
        window.localStorage.setItem(DENSITY_KEY, next);
    }
    catch { /* ignore */ }
}
export function applyAutoScrollPref(enabled) {
    autoScrollEnabled = Boolean(enabled);
    try {
        window.localStorage.setItem(AUTOSCROLL_KEY, autoScrollEnabled ? '1' : '0');
    }
    catch { /* ignore */ }
}
const hashParams = new URLSearchParams((window.location.hash || '').replace(/^#/, ''));
export const TOKEN_STORE_KEY = `causyne/web/token:${window.location.origin}`;
let sessionToken = hashParams.get('token') || '';
if (sessionToken) {
    try {
        window.sessionStorage.setItem(TOKEN_STORE_KEY, sessionToken);
    }
    catch { /* ignore */ }
    try {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    catch { /* ignore */ }
}
else {
    try {
        sessionToken = window.sessionStorage.getItem(TOKEN_STORE_KEY) || '';
    }
    catch { /* ignore */ }
}
let apiBase = '';
try {
    const qs = new URLSearchParams(window.location.search || '');
    const bridge = (qs.get('bridge') || '').trim();
    if (bridge) {
        const parsed = new URL(bridge);
        const host = parsed.hostname.toLowerCase();
        if (parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost')) {
            apiBase = parsed.origin;
        }
    }
}
catch {
    // Ignore invalid bridge parameter.
}
export function apiUrl(p) {
    return apiBase + p;
}
export function authHeaders(extra) {
    return Object.assign({ Authorization: `Bearer ${sessionToken}` }, extra || {});
}
export const state = {
    sessionId: null,
    sessions: [],
    models: null,
    modelTab: null,
    modelQuery: '',
    modelExpandedPeers: new Set(),
    modelSelectedIndex: 0,
    modelRefreshing: false,
    modelLiveHydrated: false,
    modelNotice: '',
    activeProvider: 'unconfigured',
    activeModel: 'default',
    permissionPreset: 'workspace-write',
    defaultPermissionPreset: 'workspace-write',
    workspaceRoot: '',
    previewBaseUrl: '',
    lastScrollTop: 0,
    attachments: [],
    inlineComments: [],
    docPreviewDevice: 'desktop',
    docPreviewRotated: false,
    docInspectActive: false,
    currentDir: '',
    parentDir: '',
    studioTab: 'start',
    studioOpenTabs: ['start'],
    studioSplit: false,
    studioSecondaryTab: 'terminal',
    studioSplitRatio: 0.5,
    studioExpanded: false,
    studioWidth: DEFAULT_STUDIO_W,
    terminalSessions: [],
    activeTerminalId: null,
    availableShells: [],
    canvasPreviewMode: false,
    canvasDirty: false,
    artifactVersions: new Map(),
    sessionWorkspaces: new Map(),
    sessionSwitchSeq: 0,
    usageTokens: 0,
    diffScope: 'session',
    browserEngine: 'agent',
    browserMode: 'empty',
    browserUrl: '',
    browserSrcdoc: '',
    browserViewport: 'desktop',
    browserFrameStrictSandbox: false,
    liveBrowserActive: false,
    liveBrowserVisible: false,
    liveBrowserRuntime: null,
    liveBrowserPref: 'auto',
    liveStreamMode: 'idle',
    liveStreamAbort: null,
    liveStreamConnected: false,
    liveFps: 0,
    pointerDragging: false,
    liveBrowserWidth: 1280,
    liveBrowserHeight: 800,
    controlOwner: 'human',
    cliCommands: [],
    mentionMode: 'file',
    mentionItems: [],
    mentionIndex: 0,
    mentionStart: -1,
    diffStaged: false,
    isComposing: false,
    stickToBottom: true,
    activeController: null,
    activeTurn: null,
    activePrompt: '',
    gameStatus: null,
    gameLaunching: false
};
function cleanLivenessLabel(raw) {
    const text = String(raw || '').trim();
    if (!text)
        return 'Working';
    const actingMatch = text.match(/^Acting:\s*([^\s]+)/i);
    if (actingMatch) {
        const tool = (actingMatch[1] || '').toLowerCase();
        if (tool.includes('browser'))
            return 'Browsing';
        if (tool.includes('sysrun') || tool.includes('bash') || tool.includes('shell'))
            return 'Running command';
        if (tool.includes('read'))
            return 'Reading';
        if (tool.includes('edit') || tool.includes('write') || tool.includes('patch'))
            return 'Editing';
        if (tool.includes('search') || tool.includes('grep') || tool.includes('glob'))
            return 'Searching';
        const clean = (actingMatch[1] || '').replace(/^causyne[-_]browser[_:]/i, '').replace(/[_-]+/g, ' ').trim();
        return clean ? `${clean.charAt(0).toUpperCase()}${clean.slice(1)}` : 'Working';
    }
    const stripped = text.replace(/causyne[-_]browser[_:]/gi, '').replace(/\.\.\.$/, '').trim();
    const chars = Array.from(stripped);
    return chars.length > 32 ? `${chars.slice(0, 31).join('').trimEnd()}…` : (stripped || 'Working');
}
export function setLiveness(active, label) {
    const isActive = Boolean(active);
    dom.livenessPill.classList.toggle('active', isActive);
    dom.appEl.classList.toggle('is-processing', isActive);
    const cleanLabel = label ? cleanLivenessLabel(label) : '';
    if (cleanLabel)
        dom.livenessText.textContent = cleanLabel;
    if (state.activeTurn && typeof state.activeTurn.setActivity === 'function') {
        state.activeTurn.setActivity(isActive, cleanLabel || 'Thinking');
    }
}
export function toClientWorkspaceRelativePath(rawPath, workspaceRoot = state.workspaceRoot) {
    let cleaned = String(rawPath || '').trim().replace(/^["'`]+|["'`]+$/g, '');
    if (!cleaned)
        return '';
    if (cleaned.toLowerCase().startsWith('file://')) {
        cleaned = cleaned.slice('file://'.length);
        const hashIdx = cleaned.indexOf('#');
        if (hashIdx >= 0)
            cleaned = cleaned.slice(0, hashIdx);
        const queryIdx = cleaned.indexOf('?');
        if (queryIdx >= 0)
            cleaned = cleaned.slice(0, queryIdx);
        try {
            cleaned = decodeURIComponent(cleaned);
        }
        catch { /* keep raw */ }
        if (/^\/[A-Za-z]:[\\/]/.test(cleaned))
            cleaned = cleaned.slice(1);
    }
    cleaned = cleaned.replace(/^\\\\\?\\/, '').replace(/\\/g, '/').replace(/^\.\//, '');
    const root = String(workspaceRoot || '').trim().replace(/^\\\\\?\\/, '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (root) {
        const isWin = /^[A-Za-z]:\//.test(root);
        const cmpPath = isWin ? cleaned.toLowerCase() : cleaned;
        const cmpRoot = isWin ? root.toLowerCase() : root;
        if (cmpPath.startsWith(`${cmpRoot}/`)) {
            cleaned = cleaned.slice(root.length + 1);
        }
        else if (cleaned.startsWith('/private/') && cmpPath.slice('/private'.length).startsWith(`${cmpRoot}/`)) {
            cleaned = cleaned.slice('/private'.length + root.length + 1);
        }
    }
    return cleaned.replace(/^\/+/, '').replace(/^\.\//, '');
}
export function buildWorkspacePreviewUrl(relPath, cacheBust = true, enableInspector = false) {
    const base = (state.previewBaseUrl || '').replace(/\/+$/, '');
    const rel = toClientWorkspaceRelativePath(relPath);
    if (!base || !rel || rel.startsWith('/'))
        return null;
    const segments = rel.split('/').filter(Boolean);
    if (segments.some((seg) => seg === '..' || seg === '.'))
        return null;
    const encoded = segments.map((seg) => encodeURIComponent(seg)).join('/');
    if (!encoded)
        return null;
    const params = [];
    if (cacheBust)
        params.push(`_v=${Date.now()}`);
    if (enableInspector)
        params.push('_inspect=1');
    return params.length > 0 ? `${base}/${encoded}?${params.join('&')}` : `${base}/${encoded}`;
}
export function applyTheme(theme) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    if (dom.themeToggleBtn)
        dom.themeToggleBtn.textContent = next === 'light' ? 'Dark' : 'Light';
    try {
        window.localStorage.setItem(THEME_KEY, next);
    }
    catch { /* ignore */ }
}
export function clampStudioWidth(raw) {
    const n = Number(raw);
    const sidebarW = dom.appEl.classList.contains('sidebar-collapsed') || window.innerWidth <= 960 ? 0 : 256;
    const minW = 320;
    const maxByChat = Math.max(minW, window.innerWidth - sidebarW - 360);
    const maxW = Math.max(minW, Math.min(Math.floor(window.innerWidth * 0.72), maxByChat));
    const base = Number.isFinite(n) && n > 0 ? Math.round(n) : DEFAULT_STUDIO_W;
    return Math.max(minW, Math.min(maxW, base));
}
export function syncExpandedStudioWidth() {
    const sidebarW = dom.appEl.classList.contains('sidebar-collapsed') || window.innerWidth <= 960 ? 0 : 256;
    const available = Math.max(360, window.innerWidth - sidebarW - 380);
    const expandedW = Math.min(1040, Math.max(360, available));
    document.documentElement.style.setProperty('--studio-expanded-w', `${expandedW}px`);
}
export function applyStudioWidth(px, persist) {
    const clamped = clampStudioWidth(px);
    state.studioWidth = clamped;
    document.documentElement.style.setProperty('--studio-w', `${clamped}px`);
    syncExpandedStudioWidth();
    if (dom.studioRoot) {
        dom.studioRoot.style.flexBasis = '';
        dom.studioRoot.style.width = '';
    }
    if (persist) {
        try {
            window.localStorage.setItem(STUDIO_WIDTH_KEY, String(clamped));
        }
        catch { /* ignore */ }
    }
}
export function setStageMode(hasMessages) {
    dom.stageEl.classList.toggle('is-empty', !hasMessages);
    dom.stageEl.classList.toggle('has-messages', hasMessages);
}
export function updateComposerMetrics() {
    dom.promptInput.style.height = 'auto';
    const nextH = Math.min(200, Math.max(26, dom.promptInput.scrollHeight));
    dom.promptInput.style.height = `${nextH}px`;
    const hasText = Boolean((dom.promptInput.value || '').trim()) || state.inlineComments.length > 0;
    const streaming = state.activeController !== null;
    dom.sendBtn.classList.toggle('ready', !streaming && hasText);
    dom.sendBtn.classList.toggle('stopping', streaming);
    dom.sendBtn.setAttribute('aria-label', streaming ? 'Stop response' : 'Send message');
    const iconSend = maybeById('icon-send');
    const iconStop = maybeById('icon-stop');
    if (iconSend)
        iconSend.style.display = streaming ? 'none' : 'block';
    if (iconStop)
        iconStop.style.display = streaming ? 'block' : 'none';
    try {
        if (dom.promptInput.value)
            window.localStorage.setItem(DRAFT_KEY, dom.promptInput.value);
        else
            window.localStorage.removeItem(DRAFT_KEY);
    }
    catch { /* ignore */ }
}
let threadSpacerEl = null;
let spacerHeightPx = 0;
let pinnedScrollTop = 0;
let lastProgrammaticTop = null;
let lastProgrammaticAt = 0;
let smoothTargetTop = null;
let pendingScrollRaf = 0;
let threadResizeObserver = null;
function ensureThreadSpacerEl() {
    if (!dom.threadWrapEl)
        return null;
    if (!threadSpacerEl || !threadSpacerEl.isConnected) {
        threadSpacerEl = document.createElement('div');
        threadSpacerEl.id = 'thread-spacer';
        threadSpacerEl.className = 'thread-spacer';
        threadSpacerEl.setAttribute('aria-hidden', 'true');
        threadSpacerEl.style.height = '0px';
        threadSpacerEl.style.display = 'none';
        spacerHeightPx = 0;
        dom.threadWrapEl.appendChild(threadSpacerEl);
    }
    else if (dom.threadWrapEl.lastElementChild !== threadSpacerEl) {
        dom.threadWrapEl.appendChild(threadSpacerEl);
    }
    return threadSpacerEl;
}
function setThreadSpacerHeight(px) {
    const next = Math.max(0, Math.round(px));
    if (next === spacerHeightPx && threadSpacerEl)
        return;
    const el = ensureThreadSpacerEl();
    if (!el)
        return;
    spacerHeightPx = next;
    if (next <= 0) {
        el.style.height = '0px';
        el.style.display = 'none';
    }
    else {
        el.style.display = 'block';
        el.style.height = `${next}px`;
    }
}
function realContentMetrics() {
    const scroller = dom.threadWrapEl;
    if (!scroller)
        return { realContentHeight: 0, realFloor: 0, clientHeight: 0 };
    const clientHeight = scroller.clientHeight;
    const realContentHeight = Math.max(0, scroller.scrollHeight - spacerHeightPx);
    const realFloor = Math.max(0, realContentHeight - clientHeight);
    return { realContentHeight, realFloor, clientHeight };
}
export function resetThreadViewport() {
    pinnedScrollTop = 0;
    lastProgrammaticTop = null;
    lastProgrammaticAt = 0;
    smoothTargetTop = null;
    if (pendingScrollRaf) {
        window.cancelAnimationFrame(pendingScrollRaf);
        pendingScrollRaf = 0;
    }
    setThreadSpacerHeight(0);
    state.stickToBottom = true;
    if (dom.threadWrapEl) {
        dom.threadWrapEl.scrollTop = 0;
        state.lastScrollTop = 0;
    }
    dom.scrollBottomBtn?.classList.remove('visible');
}
export function reclaimThreadSpacer() {
    if (!dom.threadWrapEl)
        return;
    const { realFloor } = realContentMetrics();
    if (pinnedScrollTop <= 0) {
        if (spacerHeightPx > 0) {
            const safeKeep = state.stickToBottom
                ? 0
                : Math.min(spacerHeightPx, Math.max(0, Math.round(dom.threadWrapEl.scrollTop - realFloor)));
            setThreadSpacerHeight(safeKeep);
        }
        return;
    }
    if (realFloor >= pinnedScrollTop) {
        pinnedScrollTop = 0;
        setThreadSpacerHeight(0);
        return;
    }
    setThreadSpacerHeight(Math.max(0, pinnedScrollTop - realFloor));
}
export function pinUserTurnInViewport(userTurnEl) {
    const scroller = dom.threadWrapEl;
    if (!scroller || !userTurnEl.isConnected)
        return;
    const scrollerRect = scroller.getBoundingClientRect();
    const userRect = userTurnEl.getBoundingClientRect();
    const userOffsetInScroller = userRect.top - scrollerRect.top + scroller.scrollTop;
    // First turn (or already near top of scroller): never install artificial spacer room or push the turn upward.
    if (userOffsetInScroller <= 32) {
        pinnedScrollTop = 0;
        setThreadSpacerHeight(0);
        state.stickToBottom = true;
        lastProgrammaticTop = 0;
        smoothTargetTop = null;
        if (scroller.scrollTop !== 0)
            scroller.scrollTop = 0;
        state.lastScrollTop = 0;
        dom.scrollBottomBtn?.classList.remove('visible');
        return;
    }
    const targetTop = Math.max(0, Math.round(userOffsetInScroller - 16));
    const { realContentHeight, clientHeight } = realContentMetrics();
    const neededSpacer = Math.max(0, Math.round(targetTop + clientHeight - realContentHeight));
    pinnedScrollTop = targetTop;
    setThreadSpacerHeight(neededSpacer);
    state.stickToBottom = true;
    const reducedMotion = typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reducedMotion && typeof scroller.scrollTo === 'function') {
        smoothTargetTop = targetTop;
        lastProgrammaticTop = targetTop;
        scroller.scrollTo({ top: targetTop, behavior: 'smooth' });
    }
    else {
        smoothTargetTop = null;
        lastProgrammaticTop = targetTop;
        scroller.scrollTop = targetTop;
    }
    state.lastScrollTop = scroller.scrollTop;
    dom.scrollBottomBtn?.classList.remove('visible');
}
export function bindThreadViewportObserver() {
    if (!dom.threadWrapEl || !dom.threadEl)
        return;
    ensureThreadSpacerEl();
    const scroller = dom.threadWrapEl;
    const cancelMotion = () => {
        if (smoothTargetTop !== null) {
            smoothTargetTop = null;
            lastProgrammaticTop = null;
            if (typeof scroller.scrollTo === 'function') {
                scroller.scrollTo({ top: scroller.scrollTop, behavior: 'instant' });
            }
        }
    };
    scroller.addEventListener('wheel', cancelMotion, { passive: true });
    scroller.addEventListener('touchstart', cancelMotion, { passive: true });
    scroller.addEventListener('pointerdown', cancelMotion, { passive: true });
    scroller.addEventListener('scroll', () => {
        const curTop = scroller.scrollTop;
        if (smoothTargetTop !== null) {
            if (Math.abs(curTop - smoothTargetTop) <= 4) {
                smoothTargetTop = null;
                lastProgrammaticTop = curTop;
            }
            state.lastScrollTop = curTop;
            return;
        }
        if (lastProgrammaticTop !== null && (Math.abs(curTop - lastProgrammaticTop) <= 4 || (performance.now() - lastProgrammaticAt) < 80)) {
            lastProgrammaticTop = null;
            state.lastScrollTop = curTop;
            return;
        }
        lastProgrammaticTop = null;
        const { realFloor } = realContentMetrics();
        const effectiveFloor = Math.max(pinnedScrollTop, realFloor);
        const gap = Math.max(0, effectiveFloor - curTop);
        const scrollingUp = curTop < state.lastScrollTop - 1;
        if (scrollingUp) {
            if (pinnedScrollTop > 0 && curTop < pinnedScrollTop - 24) {
                pinnedScrollTop = 0;
                state.stickToBottom = false;
            }
            else if (gap > 24) {
                state.stickToBottom = false;
            }
            if (pinnedScrollTop === 0 && spacerHeightPx > 0) {
                setThreadSpacerHeight(Math.min(spacerHeightPx, Math.max(0, Math.round(curTop - realFloor))));
            }
        }
        else if (gap <= 24 && (pinnedScrollTop > 0 || spacerHeightPx === 0)) {
            state.stickToBottom = true;
        }
        state.lastScrollTop = curTop;
        const updatedFloor = Math.max(pinnedScrollTop, realFloor);
        const updatedGap = Math.max(0, updatedFloor - curTop);
        dom.scrollBottomBtn?.classList.toggle('visible', updatedGap > 72 && !state.stickToBottom);
    }, { passive: true });
    if (typeof ResizeObserver !== 'undefined' && !threadResizeObserver) {
        threadResizeObserver = new ResizeObserver(() => {
            scheduleThreadViewportSync();
        });
        threadResizeObserver.observe(dom.threadEl);
        threadResizeObserver.observe(scroller);
    }
}
function applyThreadViewportSync() {
    const scroller = dom.threadWrapEl;
    if (!scroller)
        return;
    reclaimThreadSpacer();
    if (autoScrollEnabled && state.stickToBottom && smoothTargetTop === null) {
        const { realFloor } = realContentMetrics();
        const target = Math.max(pinnedScrollTop, realFloor);
        if (Math.abs(scroller.scrollTop - target) > 1) {
            lastProgrammaticTop = target;
            lastProgrammaticAt = performance.now();
            scroller.scrollTop = target;
            state.lastScrollTop = scroller.scrollTop;
        }
    }
}
function scheduleThreadViewportSync() {
    if (pendingScrollRaf)
        return;
    pendingScrollRaf = window.requestAnimationFrame(() => {
        pendingScrollRaf = 0;
        applyThreadViewportSync();
    });
}
export function scrollToBottom(force, smooth = false, releasePin = false) {
    const scroller = dom.threadWrapEl;
    if (!scroller)
        return;
    if (releasePin) {
        pinnedScrollTop = 0;
    }
    if (force) {
        state.stickToBottom = true;
    }
    if (!force && !smooth && !releasePin) {
        if (autoScrollEnabled && state.stickToBottom) {
            scheduleThreadViewportSync();
        }
        else if (spacerHeightPx > 0 || pinnedScrollTop > 0) {
            scheduleThreadViewportSync();
        }
        return;
    }
    if (pendingScrollRaf) {
        window.cancelAnimationFrame(pendingScrollRaf);
        pendingScrollRaf = 0;
    }
    reclaimThreadSpacer();
    if (!force && !(autoScrollEnabled && state.stickToBottom))
        return;
    const { realFloor } = realContentMetrics();
    const target = Math.max(pinnedScrollTop, realFloor);
    if (!force && !releasePin && smoothTargetTop !== null && target <= smoothTargetTop + 2) {
        return;
    }
    const reducedMotion = typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (smooth && !reducedMotion && typeof scroller.scrollTo === 'function' && Math.abs(scroller.scrollTop - target) > 24) {
        smoothTargetTop = target;
        lastProgrammaticTop = target;
        lastProgrammaticAt = performance.now();
        scroller.scrollTo({ top: target, behavior: 'smooth' });
    }
    else {
        smoothTargetTop = null;
        lastProgrammaticTop = target;
        lastProgrammaticAt = performance.now();
        if (Math.abs(scroller.scrollTop - target) > 0.5) {
            scroller.scrollTop = target;
        }
    }
    state.lastScrollTop = scroller.scrollTop;
    state.stickToBottom = true;
    dom.scrollBottomBtn?.classList.remove('visible');
}
export function syncUsagePill(tokens) {
    state.usageTokens = Number(tokens) > 0 ? Number(tokens) : 0;
    if (dom.usagePill) {
        if (state.usageTokens > 0) {
            dom.usagePill.textContent = `${state.usageTokens.toLocaleString()} tok`;
            dom.usagePill.classList.add('visible');
        }
        else {
            dom.usagePill.textContent = '';
            dom.usagePill.classList.remove('visible');
        }
    }
}
export function restorePersistedPreferences() {
    try {
        const savedTheme = window.localStorage.getItem(THEME_KEY);
        if (savedTheme === 'light' || savedTheme === 'dark')
            applyTheme(savedTheme);
        const savedDensity = window.localStorage.getItem(DENSITY_KEY);
        if (savedDensity === 'compact' || savedDensity === 'comfortable')
            applyDensity(savedDensity);
        const savedAutoScroll = window.localStorage.getItem(AUTOSCROLL_KEY);
        if (savedAutoScroll === '0' || savedAutoScroll === '1')
            applyAutoScrollPref(savedAutoScroll === '1');
        const savedPreset = window.localStorage.getItem(PERMISSION_PRESET_KEY);
        if (savedPreset === 'read-only' || savedPreset === 'workspace-write' || savedPreset === 'danger-full-access') {
            state.permissionPreset = savedPreset;
            state.defaultPermissionPreset = savedPreset;
        }
        else {
            const legacyMode = window.localStorage.getItem(LEGACY_MODE_KEY);
            if (legacyMode === 'A')
                state.permissionPreset = 'read-only';
            else if (legacyMode === 'C')
                state.permissionPreset = 'danger-full-access';
            else if (legacyMode === 'B')
                state.permissionPreset = 'workspace-write';
            state.defaultPermissionPreset = state.permissionPreset;
        }
        const savedDraft = window.localStorage.getItem(DRAFT_KEY);
        if (savedDraft)
            dom.promptInput.value = savedDraft;
        const savedW = window.localStorage.getItem(STUDIO_WIDTH_KEY);
        if (savedW)
            applyStudioWidth(savedW, false);
    }
    catch { /* ignore */ }
    if (window.innerWidth <= 960)
        dom.appEl.classList.add('sidebar-collapsed');
}

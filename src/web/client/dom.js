export function byId(id) {
    return document.getElementById(id);
}
export function maybeById(id) {
    return document.getElementById(id);
}
export const dom = {
    appEl: byId('app'),
    stageEl: byId('stage'),
    threadWrapEl: byId('thread-wrap'),
    threadEl: byId('thread'),
    scrollBottomBtn: byId('scroll-bottom-btn'),
    ariaStatusEl: maybeById('aria-status'),
    ariaAlertEl: maybeById('aria-alert'),
    sidebarBackdrop: byId('sidebar-backdrop'),
    closeSidebarBtn: byId('close-sidebar-btn'),
    openSidebarBtn: byId('open-sidebar-btn'),
    newChatBtn: byId('new-chat-btn'),
    navFilesBtn: byId('nav-files-btn'),
    navCanvasBtn: byId('nav-canvas-btn'),
    navTerminalBtn: maybeById('nav-terminal-btn'),
    navBrowserBtn: byId('nav-browser-btn'),
    navGameBtn: maybeById('nav-game-btn'),
    navGameBadge: maybeById('nav-game-badge'),
    navCliBtn: byId('nav-cli-btn'),
    navDiffBtn: byId('nav-diff-btn'),
    navSettingsBtn: byId('nav-settings-btn'),
    sessionSearchEl: byId('session-search'),
    sessionListEl: byId('session-list'),
    wsNameEl: byId('ws-pill'),
    wsMetaEl: byId('ws-meta'),
    modelTriggerBtn: byId('model-trigger'),
    modelTriggerName: byId('model-trigger-name'),
    modelPopover: byId('model-popover'),
    usagePill: byId('usage-pill'),
    permTriggerBtn: byId('perm-trigger'),
    permTriggerIcon: byId('perm-trigger-icon'),
    permTriggerLabel: byId('perm-trigger-label'),
    permPopover: byId('perm-popover'),
    permConfirmModal: byId('perm-confirm-modal'),
    permConfirmClose: byId('perm-confirm-close'),
    permConfirmTitle: byId('perm-confirm-title'),
    permConfirmDesc: byId('perm-confirm-desc'),
    permConfirmCheck: byId('perm-confirm-check'),
    permConfirmCancel: byId('perm-confirm-cancel'),
    permConfirmOk: byId('perm-confirm-ok'),
    settingsPermSelect: maybeById('settings-perm-select'),
    studioToggleBtn: byId('studio-toggle-btn'),
    studioTabs: maybeById('studio-tabs'),
    studioNewTabBtn: maybeById('studio-new-tab-btn'),
    studioSplitBtn: maybeById('studio-split-btn'),
    studioSplitBar: maybeById('studio-split-bar'),
    studioSecondarySelect: maybeById('studio-secondary-select'),
    studioSplitSwapBtn: maybeById('studio-split-swap-btn'),
    studioSplitCloseBtn: maybeById('studio-split-close-btn'),
    studioPanesGrid: maybeById('studio-panes-grid'),
    studioSplitDivider: maybeById('studio-split-divider'),
    studioDropOverlay: maybeById('studio-drop-overlay'),
    studioContextMenu: maybeById('studio-context-menu'),
    studioExpandBtn: maybeById('studio-expand-btn'),
    studioCloseBtn: byId('studio-close-btn'),
    studioResizer: byId('studio-resizer'),
    studioRoot: maybeById('studio-pane-root'),
    startFilesBtn: maybeById('start-files-btn'),
    startTerminalBtn: maybeById('start-terminal-btn'),
    startShellSelect: maybeById('start-shell-select'),
    startBrowserBtn: maybeById('start-browser-btn'),
    startMoreBtn: maybeById('start-more-btn'),
    startMoreShelf: maybeById('start-more-shelf'),
    startEditorBtn: maybeById('start-editor-btn'),
    startDiffBtn: maybeById('start-diff-btn'),
    startCliBtn: maybeById('start-cli-btn'),
    startGameBtn: maybeById('start-game-btn'),
    startSettingsBtn: maybeById('start-settings-btn'),
    startKbdFiles: maybeById('start-kbd-files'),
    startKbdTerminal: maybeById('start-kbd-terminal'),
    startKbdBrowser: maybeById('start-kbd-browser'),
    filesRootLabel: maybeById('files-root-label'),
    filesHiddenToggleBtn: maybeById('files-hidden-toggle-btn'),
    filesCollapseBtn: maybeById('files-collapse-btn'),
    filesSearchToggleBtn: maybeById('files-search-toggle-btn'),
    filesSearchRow: maybeById('files-search-row'),
    filesSearchSettingsBtn: maybeById('files-search-settings-btn'),
    filesSearchClearBtn: maybeById('files-search-clear-btn'),
    filesSearchSettingsPop: maybeById('files-search-settings-pop'),
    filesSettingsCloseBtn: maybeById('files-settings-close-btn'),
    filesGitignoreCheck: maybeById('files-gitignore-check'),
    filesExcludeInput: maybeById('files-exclude-input'),
    filesExcludeAddBtn: maybeById('files-exclude-add-btn'),
    filesExcludeError: maybeById('files-exclude-error'),
    filesExcludeList: maybeById('files-exclude-list'),
    filesExcludeResetBtn: maybeById('files-exclude-reset-btn'),
    filesSearchStatus: maybeById('files-search-status'),
    docPathLabel: maybeById('doc-path-label'),
    docEditBtn: maybeById('doc-edit-btn'),
    docWrapBtn: maybeById('doc-wrap-btn'),
    docReloadBtn: maybeById('doc-reload-btn'),
    docCopyBtn: maybeById('doc-copy-btn'),
    docAttachBtn: maybeById('doc-attach-btn'),
    docRevealBtn: maybeById('doc-reveal-btn'),
    docMoreBtn: maybeById('doc-more-btn'),
    docNavToggleBtn: maybeById('doc-nav-toggle-btn'),
    docChangeBanner: maybeById('doc-change-banner'),
    docChangeReloadBtn: maybeById('doc-change-reload-btn'),
    docChangeDismissBtn: maybeById('doc-change-dismiss-btn'),
    docWorkspaceRow: maybeById('doc-workspace-row'),
    docLoadingView: maybeById('doc-loading-view'),
    docErrorView: maybeById('doc-error-view'),
    docErrorTitle: maybeById('doc-error-title'),
    docErrorDetail: maybeById('doc-error-detail'),
    docErrorRetryBtn: maybeById('doc-error-retry-btn'),
    docErrorDownloadBtn: maybeById('doc-error-download-btn'),
    docCodeView: maybeById('doc-code-view'),
    docImageStage: maybeById('doc-image-stage'),
    docImageScroll: maybeById('doc-image-scroll'),
    docImageEl: maybeById('doc-image-el'),
    docZoomOutBtn: maybeById('doc-zoom-out-btn'),
    docZoomFitBtn: maybeById('doc-zoom-fit-btn'),
    docZoomInBtn: maybeById('doc-zoom-in-btn'),
    docZoom100Btn: maybeById('doc-zoom-100-btn'),
    docImageDims: maybeById('doc-image-dims'),
    docPdfFrame: maybeById('doc-pdf-frame'),
    docMediaStage: maybeById('doc-media-stage'),
    docTableView: maybeById('doc-table-view'),
    docTableFilter: maybeById('doc-table-filter'),
    docTableMeta: maybeById('doc-table-meta'),
    docTableScroll: maybeById('doc-table-scroll'),
    docBinaryView: maybeById('doc-binary-view'),
    docBinaryIcon: maybeById('doc-binary-icon'),
    docBinaryName: maybeById('doc-binary-name'),
    docBinaryMeta: maybeById('doc-binary-meta'),
    docBinaryDownloadBtn: maybeById('doc-binary-download-btn'),
    docBinaryCopyPathBtn: maybeById('doc-binary-copy-path-btn'),
    docNavResizer: maybeById('doc-nav-resizer'),
    docNavDrawer: maybeById('doc-nav-drawer'),
    docNavCloseBtn: maybeById('doc-nav-close-btn'),
    docNavSearch: maybeById('doc-nav-search'),
    docNavTree: maybeById('doc-nav-tree'),
    docHtmlStage: maybeById('doc-html-stage'),
    docDeviceBezel: maybeById('doc-device-bezel'),
    docDeviceLabel: maybeById('doc-device-label'),
    docPreviewBar: maybeById('doc-preview-bar'),
    docPreviewTools: maybeById('doc-preview-tools'),
    docInspectBtn: maybeById('doc-inspect-btn'),
    docDeviceGroup: maybeById('doc-device-group'),
    docDeviceRotateBtn: maybeById('doc-device-rotate-btn'),
    docHtmlInteractiveWrap: maybeById('doc-html-interactive-wrap'),
    docHtmlInteractiveCheck: maybeById('doc-html-interactive-check'),
    termTabs: maybeById('term-tabs'),
    termNewBtn: maybeById('term-new-btn'),
    termShellSelect: maybeById('term-shell-select'),
    termSigintBtn: maybeById('term-sigint-btn'),
    termClearBtn: maybeById('term-clear-btn'),
    termControlBanner: maybeById('term-control-banner'),
    termControlText: maybeById('term-control-text'),
    termTakeControlBtn: maybeById('term-take-control-btn'),
    termEmpty: maybeById('term-empty'),
    termEmptyStartBtn: maybeById('term-empty-start-btn'),
    termViewport: maybeById('term-viewport'),
    termStatus: maybeById('term-status'),
    termMeta: maybeById('term-meta'),
    browserStage: maybeById('browser-stage'),
    browserFrameHost: maybeById('browser-frame-host'),
    browserPillFrame: maybeById('browser-pill-frame'),
    browserPillAgent: maybeById('browser-pill-agent'),
    browserCloseBtn: maybeById('browser-close-btn'),
    browserGoBtn: maybeById('browser-go-btn'),
    browserExtToolbarBtn: maybeById('browser-ext-toolbar-btn'),
    browserSandboxBtn: maybeById('browser-sandbox-btn'),
    browserSandboxWarning: maybeById('browser-sandbox-warning'),
    browserLoadingBar: maybeById('browser-loading-bar'),
    browserErrorBanner: maybeById('browser-error-banner'),
    browserErrorText: maybeById('browser-error-text'),
    browserErrorFallbackBtn: maybeById('browser-error-fallback-btn'),
    browserErrorExtBtn: maybeById('browser-error-ext-btn'),
    browserErrorDismissBtn: maybeById('browser-error-dismiss-btn'),
    browserUnknownFooter: maybeById('browser-unknown-footer'),
    browserOriginBadge: maybeById('browser-origin-badge'),
    browserRestoreCard: maybeById('browser-restore-card'),
    browserRestoreTitle: maybeById('browser-restore-title'),
    browserRestoreUrl: maybeById('browser-restore-url'),
    browserRestoreBtn: maybeById('browser-restore-btn'),
    browserRestoreDismissBtn: maybeById('browser-restore-dismiss-btn'),
    liveAgentCursor: maybeById('live-agent-cursor'),
    liveAgentCursorLabel: maybeById('live-agent-cursor-label'),
    chatForm: byId('chat-form'),
    composerPill: byId('composer-pill'),
    composerChipsEl: byId('composer-chips'),
    mentionPopover: byId('mention-popover'),
    plusBtn: byId('plus-btn'),
    plusPopover: byId('plus-popover'),
    promptInput: byId('prompt-input'),
    sendBtn: byId('send-btn'),
    heroHelpBtn: byId('hero-help-btn'),
    fileFilterEl: byId('file-filter'),
    fileUpBtn: byId('file-up-btn'),
    refreshFilesBtn: byId('refresh-files'),
    fileListEl: byId('file-list'),
    filePathInput: byId('file-path-input'),
    fileContentInput: byId('file-content-input'),
    canvasPreviewEl: byId('canvas-preview'),
    canvasHtmlFrame: byId('canvas-html-frame'),
    canvasCodeBtn: byId('canvas-code-btn'),
    canvasModeBtn: byId('canvas-mode-btn'),
    artifactVersionSelect: byId('artifact-version-select'),
    canvasDownloadBtn: byId('canvas-download-btn'),
    canvasRefineBtn: byId('canvas-refine-btn'),
    saveFileBtn: byId('save-file-btn'),
    fileStatusEl: byId('file-status'),
    browserUrlInput: byId('browser-url-input'),
    browserBackBtn: byId('browser-back-btn'),
    browserFwdBtn: byId('browser-fwd-btn'),
    browserReloadBtn: byId('browser-reload-btn'),
    browserFrame: byId('browser-frame'),
    liveViewportSurface: byId('live-viewport-surface'),
    liveBrowserImg: byId('live-browser-img'),
    browserAgentBanner: byId('browser-agent-banner'),
    browserAgentBannerText: byId('browser-agent-banner-text'),
    bannerTakeControlBtn: byId('banner-take-control-btn'),
    browserTabsRow: byId('browser-tabs-row'),
    browserTabsEl: byId('browser-tabs'),
    browserNewTabBtn: byId('browser-new-tab-btn'),
    browserMoreBtn: byId('browser-more-btn'),
    browserMorePopover: byId('browser-more-popover'),
    bmodeAgentBtn: byId('bmode-agent-btn'),
    bmodeFrameBtn: byId('bmode-frame-btn'),
    browserEngineSelect: byId('browser-engine-select'),
    browserNativeWinBtn: byId('browser-native-win-btn'),
    browserHandoffBtn: byId('browser-handoff-btn'),
    browserSyncToggleBtn: byId('browser-sync-toggle-btn'),
    browserSyncDrawer: byId('browser-sync-drawer'),
    cdpPortInput: byId('cdp-port-input'),
    cdpScanBtn: byId('cdp-scan-btn'),
    cdpTabsList: byId('cdp-tabs-list'),
    cdpSyncStatus: byId('cdp-sync-status'),
    browserImportInput: byId('browser-import-input'),
    browserImportBtn: byId('browser-import-btn'),
    browserStartBtn: byId('browser-start-btn'),
    browserStartNativeBtn: maybeById('browser-start-native-btn'),
    browserCloseEngineBtn: byId('browser-close-engine-btn'),
    browserSnapshotBtn: byId('browser-snapshot-btn'),
    browserEmpty: byId('browser-empty'),
    browserDemoBtn: byId('browser-demo-btn'),
    browserOpenExtBtn: byId('browser-open-ext-btn'),
    cliCmdInput: byId('cli-cmd-input'),
    cliRunBtn: byId('cli-run-btn'),
    cliStatsEl: byId('cli-stats'),
    cliQuickGrid: byId('cli-quick-grid'),
    cliConsoleEl: byId('cli-console'),
    cliStatusEl: byId('cli-status'),
    cliProbeBtn: byId('cli-probe-btn'),
    vaultProviderSelect: byId('vault-provider-select'),
    vaultKeyInput: byId('vault-key-input'),
    vaultSaveBtn: byId('vault-save-btn'),
    vaultStatusEl: byId('vault-status'),
    diffScopeSessionBtn: maybeById('diff-scope-session'),
    diffScopeWorkspaceBtn: maybeById('diff-scope-workspace'),
    diffStagedToggle: byId('diff-staged-toggle'),
    diffUndoBtn: maybeById('diff-undo-btn'),
    diffRedoBtn: maybeById('diff-redo-btn'),
    diffCheckpointBar: maybeById('diff-checkpoint-bar'),
    refreshDiffBtn: byId('refresh-diff-btn'),
    diffSummaryEl: byId('diff-summary'),
    diffListEl: byId('diff-list'),
    settingsModal: byId('settings-modal'),
    settingsCloseBtn: byId('settings-close-btn'),
    settingsMobileTitle: maybeById('settings-mobile-title'),
    settingsPersonalizationDot: maybeById('settings-personalization-dot'),
    themeToggleBtn: byId('theme-toggle-btn'),
    settingsCompactToggle: maybeById('settings-compact-toggle'),
    settingsAutoScrollToggle: maybeById('settings-autoscroll-toggle'),
    settingsRuntimeMeta: maybeById('settings-runtime-meta'),
    settingsVersionPill: maybeById('settings-version-pill'),
    settingsSandboxDesc: maybeById('settings-sandbox-desc'),
    settingsSandboxBadge: maybeById('settings-sandbox-badge'),
    settingsOsSandboxSelect: maybeById('settings-os-sandbox-select'),
    settingsEffortSelect: maybeById('settings-effort-select'),
    settingsBudgetEnabled: maybeById('settings-budget-enabled'),
    settingsBudgetTask: maybeById('settings-budget-task'),
    settingsBudgetDay: maybeById('settings-budget-day'),
    settingsBudgetCost: maybeById('settings-budget-cost'),
    settingsBudgetHardstop: maybeById('settings-budget-hardstop'),
    settingsCompactPct: maybeById('settings-compact-pct'),
    settingsAutoCompactEnabled: maybeById('settings-autocompact-enabled'),
    settingsConfigStatus: maybeById('settings-config-status'),
    settingsConfigSaveBtn: maybeById('settings-config-save-btn'),
    personalizationScopeProjectBtn: maybeById('personalization-scope-project'),
    personalizationScopeGlobalBtn: maybeById('personalization-scope-global'),
    personalizationDocTitle: maybeById('personalization-doc-title'),
    personalizationDocDesc: maybeById('personalization-doc-desc'),
    personalizationSaveBtn: maybeById('personalization-save-btn'),
    personalizationInstructionsInput: maybeById('personalization-instructions-input'),
    personalizationFilePath: maybeById('personalization-file-path'),
    personalizationByteCount: maybeById('personalization-byte-count'),
    personalizationStatusMsg: maybeById('personalization-status-msg'),
    personalizationActiveRules: maybeById('personalization-active-rules'),
    personalizationMemoryDesc: maybeById('personalization-memory-desc'),
    personalizationMemoryStats: maybeById('personalization-memory-stats'),
    personalizationMemEnableDesc: maybeById('personalization-mem-enable-desc'),
    personalizationMemoryEnabled: maybeById('personalization-memory-enabled'),
    personalizationMemoryToolAssisted: maybeById('personalization-memory-tool-assisted'),
    personalizationMemDeleteDesc: maybeById('personalization-mem-delete-desc'),
    personalizationMemoryDeleteBtn: maybeById('personalization-memory-delete-btn'),
    personalizationMemoryConfirmBtn: maybeById('personalization-memory-confirm-btn'),
    personalizationMemoryCancelBtn: maybeById('personalization-memory-cancel-btn'),
    personalizationMemoryStatus: maybeById('personalization-memory-status'),
    vaultConfiguredList: maybeById('vault-configured-list'),
    settingsMcpRefreshBtn: maybeById('settings-mcp-refresh-btn'),
    settingsMcpList: maybeById('settings-mcp-list'),
    settingsHooksList: maybeById('settings-hooks-list'),
    settingsHooksStatus: maybeById('settings-hooks-status'),
    settingsPluginsRoot: maybeById('settings-plugins-root'),
    settingsPluginsList: maybeById('settings-plugins-list'),
    settingsPluginsStatus: maybeById('settings-plugins-status'),
    doctorLoadBtn: byId('doctor-load-btn'),
    doctorPre: byId('doctor-pre'),
    settingsWsPath: maybeById('settings-ws-path'),
    licenseSummaryEl: maybeById('license-summary'),
    licenseBadgeEl: maybeById('license-badge'),
    licenseMeterWrap: maybeById('license-meter-wrap'),
    licenseMeterFill: maybeById('license-meter-fill'),
    licenseSupportNote: maybeById('license-support-note'),
    licensePlanSelect: maybeById('license-plan-select'),
    licenseUpgradeBtn: maybeById('license-upgrade-btn'),
    licensePortalBtn: maybeById('license-portal-btn'),
    licenseRefreshBtn: maybeById('license-refresh-btn'),
    licenseRecoveryInput: maybeById('license-recovery-input'),
    licenseRecoverBtn: maybeById('license-recover-btn'),
    licenseStatusMsg: maybeById('license-status-msg')
};
export function announceStatus(msg) {
    if (dom.ariaStatusEl)
        dom.ariaStatusEl.textContent = msg;
}
export function announceAlert(msg) {
    if (dom.ariaAlertEl)
        dom.ariaAlertEl.textContent = msg;
}
const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, v);
    }
    return el;
}
export function createActionSvg(name) {
    const filled = name === 'thumbsUpFilled' || name === 'thumbsDownFilled';
    const svg = svgEl('svg', {
        viewBox: '0 0 24 24',
        width: '15',
        height: '15',
        fill: filled ? 'currentColor' : 'none',
        stroke: 'currentColor',
        'stroke-width': filled ? '1.2' : '1.75',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'aria-hidden': 'true'
    });
    if (name === 'copy') {
        svg.appendChild(svgEl('rect', { x: '9', y: '9', width: '13', height: '13', rx: '2.2' }));
        svg.appendChild(svgEl('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }));
    }
    else if (name === 'check') {
        svg.appendChild(svgEl('polyline', { points: '20 6 9 17 4 12' }));
    }
    else if (name === 'thumbsUp' || name === 'thumbsUpFilled') {
        svg.appendChild(svgEl('path', {
            d: 'M7 10v11H4a1.5 1.5 0 0 1-1.5-1.5v-8A1.5 1.5 0 0 1 4 10h3Zm0 0 3.7-6.8a1.9 1.9 0 0 1 3.3 1.2V10h5.2a2 2 0 0 1 1.95 2.43l-1.35 6A2.2 2.2 0 0 1 17.65 20H7'
        }));
    }
    else if (name === 'thumbsDown' || name === 'thumbsDownFilled') {
        svg.appendChild(svgEl('path', {
            d: 'M17 14V3h3a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 20 14h-3Zm0 0-3.7 6.8a1.9 1.9 0 0 1-3.3-1.2V14H4.8a2 2 0 0 1-1.95-2.43l1.35-6A2.2 2.2 0 0 1 6.35 4H17'
        }));
    }
    else if (name === 'fork') {
        svg.appendChild(svgEl('circle', { cx: '6', cy: '6', r: '2.5' }));
        svg.appendChild(svgEl('circle', { cx: '18', cy: '6', r: '2.5' }));
        svg.appendChild(svgEl('circle', { cx: '6', cy: '18', r: '2.5' }));
        svg.appendChild(svgEl('path', { d: 'M6 8.5v7' }));
        svg.appendChild(svgEl('path', { d: 'M18 8.5v1a4 4 0 0 1-4 4H6' }));
    }
    else if (name === 'undo') {
        svg.appendChild(svgEl('polyline', { points: '9 14 4 9 9 4' }));
        svg.appendChild(svgEl('path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' }));
    }
    else if (name === 'redo') {
        svg.appendChild(svgEl('polyline', { points: '15 14 20 9 15 4' }));
        svg.appendChild(svgEl('path', { d: 'M4 20v-7a4 4 0 0 1 4-4h12' }));
    }
    else if (name === 'retry') {
        svg.appendChild(svgEl('path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }));
        svg.appendChild(svgEl('polyline', { points: '3 3 3 8 8 8' }));
    }
    else if (name === 'canvas') {
        svg.appendChild(svgEl('rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }));
        svg.appendChild(svgEl('line', { x1: '14', y1: '4', x2: '14', y2: '20' }));
    }
    else if (name === 'edit') {
        svg.appendChild(svgEl('path', { d: 'M12 20h9' }));
        svg.appendChild(svgEl('path', { d: 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z' }));
    }
    return svg;
}
const copyResetTimers = new WeakMap();
export function copyText(text, btn) {
    const showCopied = () => {
        if (!btn)
            return;
        const existingTimer = copyResetTimers.get(btn);
        if (existingTimer)
            window.clearTimeout(existingTimer);
        if (btn.dataset.iconAction === 'copy') {
            const prevTitle = btn.getAttribute('title') || 'Copy';
            const prevAria = btn.getAttribute('aria-label') || 'Copy';
            btn.textContent = '';
            btn.appendChild(createActionSvg('check'));
            btn.classList.add('is-copied');
            btn.setAttribute('title', 'Copied');
            btn.setAttribute('aria-label', 'Copied');
            const timer = window.setTimeout(() => {
                btn.textContent = '';
                btn.appendChild(createActionSvg('copy'));
                btn.classList.remove('is-copied');
                btn.setAttribute('title', prevTitle);
                btn.setAttribute('aria-label', prevAria);
            }, 1500);
            copyResetTimers.set(btn, timer);
            return;
        }
        const prev = btn.textContent;
        btn.textContent = 'Copied';
        const timer = window.setTimeout(() => { btn.textContent = prev; }, 1400);
        copyResetTimers.set(btn, timer);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(showCopied).catch(() => {
            showCopied();
        });
    }
    else {
        showCopied();
    }
}
export function cloneCausyneMark(extraClass) {
    const tpl = document.getElementById('causyne-mark-svg');
    if (!tpl)
        return null;
    const clone = tpl.cloneNode(true);
    clone.removeAttribute('id');
    if (extraClass)
        clone.classList.add(extraClass);
    return clone;
}

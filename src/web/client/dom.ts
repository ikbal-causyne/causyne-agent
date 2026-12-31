export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

export function maybeById<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

export const dom = {
  appEl: byId<HTMLDivElement>('app'),
  stageEl: byId<HTMLElement>('stage'),
  threadWrapEl: byId<HTMLElement>('thread-wrap'),
  threadEl: byId<HTMLDivElement>('thread'),
  scrollBottomBtn: byId<HTMLButtonElement>('scroll-bottom-btn'),
  ariaStatusEl: maybeById<HTMLDivElement>('aria-status'),
  ariaAlertEl: maybeById<HTMLDivElement>('aria-alert'),
  sidebarBackdrop: byId<HTMLDivElement>('sidebar-backdrop'),
  closeSidebarBtn: byId<HTMLButtonElement>('close-sidebar-btn'),
  openSidebarBtn: byId<HTMLButtonElement>('open-sidebar-btn'),
  newChatBtn: byId<HTMLButtonElement>('new-chat-btn'),
  navFilesBtn: byId<HTMLButtonElement>('nav-files-btn'),
  navCanvasBtn: byId<HTMLButtonElement>('nav-canvas-btn'),
  navTerminalBtn: maybeById<HTMLButtonElement>('nav-terminal-btn'),
  navBrowserBtn: byId<HTMLButtonElement>('nav-browser-btn'),
  navGameBtn: maybeById<HTMLButtonElement>('nav-game-btn'),
  navGameBadge: maybeById<HTMLSpanElement>('nav-game-badge'),
  navCliBtn: byId<HTMLButtonElement>('nav-cli-btn'),
  navDiffBtn: byId<HTMLButtonElement>('nav-diff-btn'),
  navSettingsBtn: byId<HTMLButtonElement>('nav-settings-btn'),
  sessionSearchEl: byId<HTMLInputElement>('session-search'),
  sessionListEl: byId<HTMLDivElement>('session-list'),
  wsNameEl: byId<HTMLSpanElement>('ws-pill'),
  wsMetaEl: byId<HTMLSpanElement>('ws-meta'),
  modelTriggerBtn: byId<HTMLButtonElement>('model-trigger'),
  modelTriggerName: byId<HTMLSpanElement>('model-trigger-name'),
  modelPopover: byId<HTMLDivElement>('model-popover'),
  usagePill: byId<HTMLSpanElement>('usage-pill'),
  permTriggerBtn: byId<HTMLButtonElement>('perm-trigger'),
  permTriggerIcon: byId<HTMLSpanElement>('perm-trigger-icon'),
  permTriggerLabel: byId<HTMLSpanElement>('perm-trigger-label'),
  permPopover: byId<HTMLDivElement>('perm-popover'),
  permConfirmModal: byId<HTMLDivElement>('perm-confirm-modal'),
  permConfirmClose: byId<HTMLButtonElement>('perm-confirm-close'),
  permConfirmTitle: byId<HTMLHeadingElement>('perm-confirm-title'),
  permConfirmDesc: byId<HTMLParagraphElement>('perm-confirm-desc'),
  permConfirmCheck: byId<HTMLInputElement>('perm-confirm-check'),
  permConfirmCancel: byId<HTMLButtonElement>('perm-confirm-cancel'),
  permConfirmOk: byId<HTMLButtonElement>('perm-confirm-ok'),
  settingsPermSelect: maybeById<HTMLSelectElement>('settings-perm-select'),
  studioToggleBtn: byId<HTMLButtonElement>('studio-toggle-btn'),
  studioTabs: maybeById<HTMLDivElement>('studio-tabs'),
  studioNewTabBtn: maybeById<HTMLButtonElement>('studio-new-tab-btn'),
  studioSplitBtn: maybeById<HTMLButtonElement>('studio-split-btn'),
  studioSplitBar: maybeById<HTMLDivElement>('studio-split-bar'),
  studioSecondarySelect: maybeById<HTMLSelectElement>('studio-secondary-select'),
  studioSplitSwapBtn: maybeById<HTMLButtonElement>('studio-split-swap-btn'),
  studioSplitCloseBtn: maybeById<HTMLButtonElement>('studio-split-close-btn'),
  studioPanesGrid: maybeById<HTMLDivElement>('studio-panes-grid'),
  studioSplitDivider: maybeById<HTMLDivElement>('studio-split-divider'),
  studioDropOverlay: maybeById<HTMLDivElement>('studio-drop-overlay'),
  studioContextMenu: maybeById<HTMLDivElement>('studio-context-menu'),
  studioExpandBtn: maybeById<HTMLButtonElement>('studio-expand-btn'),
  studioCloseBtn: byId<HTMLButtonElement>('studio-close-btn'),
  studioResizer: byId<HTMLDivElement>('studio-resizer'),
  studioRoot: maybeById<HTMLElement>('studio-pane-root'),
  startFilesBtn: maybeById<HTMLButtonElement>('start-files-btn'),
  startTerminalBtn: maybeById<HTMLButtonElement>('start-terminal-btn'),
  startShellSelect: maybeById<HTMLSelectElement>('start-shell-select'),
  startBrowserBtn: maybeById<HTMLButtonElement>('start-browser-btn'),
  startMoreBtn: maybeById<HTMLButtonElement>('start-more-btn'),
  startMoreShelf: maybeById<HTMLDivElement>('start-more-shelf'),
  startEditorBtn: maybeById<HTMLButtonElement>('start-editor-btn'),
  startDiffBtn: maybeById<HTMLButtonElement>('start-diff-btn'),
  startCliBtn: maybeById<HTMLButtonElement>('start-cli-btn'),
  startGameBtn: maybeById<HTMLButtonElement>('start-game-btn'),
  startSettingsBtn: maybeById<HTMLButtonElement>('start-settings-btn'),
  startKbdFiles: maybeById<HTMLElement>('start-kbd-files'),
  startKbdTerminal: maybeById<HTMLElement>('start-kbd-terminal'),
  startKbdBrowser: maybeById<HTMLElement>('start-kbd-browser'),
  filesRootLabel: maybeById<HTMLSpanElement>('files-root-label'),
  filesHiddenToggleBtn: maybeById<HTMLButtonElement>('files-hidden-toggle-btn'),
  filesCollapseBtn: maybeById<HTMLButtonElement>('files-collapse-btn'),
  filesSearchToggleBtn: maybeById<HTMLButtonElement>('files-search-toggle-btn'),
  filesSearchRow: maybeById<HTMLDivElement>('files-search-row'),
  filesSearchSettingsBtn: maybeById<HTMLButtonElement>('files-search-settings-btn'),
  filesSearchClearBtn: maybeById<HTMLButtonElement>('files-search-clear-btn'),
  filesSearchSettingsPop: maybeById<HTMLDivElement>('files-search-settings-pop'),
  filesSettingsCloseBtn: maybeById<HTMLButtonElement>('files-settings-close-btn'),
  filesGitignoreCheck: maybeById<HTMLInputElement>('files-gitignore-check'),
  filesExcludeInput: maybeById<HTMLInputElement>('files-exclude-input'),
  filesExcludeAddBtn: maybeById<HTMLButtonElement>('files-exclude-add-btn'),
  filesExcludeError: maybeById<HTMLDivElement>('files-exclude-error'),
  filesExcludeList: maybeById<HTMLDivElement>('files-exclude-list'),
  filesExcludeResetBtn: maybeById<HTMLButtonElement>('files-exclude-reset-btn'),
  filesSearchStatus: maybeById<HTMLDivElement>('files-search-status'),
  docPathLabel: maybeById<HTMLButtonElement>('doc-path-label'),
  docEditBtn: maybeById<HTMLButtonElement>('doc-edit-btn'),
  docWrapBtn: maybeById<HTMLButtonElement>('doc-wrap-btn'),
  docReloadBtn: maybeById<HTMLButtonElement>('doc-reload-btn'),
  docCopyBtn: maybeById<HTMLButtonElement>('doc-copy-btn'),
  docAttachBtn: maybeById<HTMLButtonElement>('doc-attach-btn'),
  docRevealBtn: maybeById<HTMLButtonElement>('doc-reveal-btn'),
  docMoreBtn: maybeById<HTMLButtonElement>('doc-more-btn'),
  docNavToggleBtn: maybeById<HTMLButtonElement>('doc-nav-toggle-btn'),
  docChangeBanner: maybeById<HTMLDivElement>('doc-change-banner'),
  docChangeReloadBtn: maybeById<HTMLButtonElement>('doc-change-reload-btn'),
  docChangeDismissBtn: maybeById<HTMLButtonElement>('doc-change-dismiss-btn'),
  docWorkspaceRow: maybeById<HTMLDivElement>('doc-workspace-row'),
  docLoadingView: maybeById<HTMLDivElement>('doc-loading-view'),
  docErrorView: maybeById<HTMLDivElement>('doc-error-view'),
  docErrorTitle: maybeById<HTMLDivElement>('doc-error-title'),
  docErrorDetail: maybeById<HTMLDivElement>('doc-error-detail'),
  docErrorRetryBtn: maybeById<HTMLButtonElement>('doc-error-retry-btn'),
  docErrorDownloadBtn: maybeById<HTMLButtonElement>('doc-error-download-btn'),
  docCodeView: maybeById<HTMLDivElement>('doc-code-view'),
  docImageStage: maybeById<HTMLDivElement>('doc-image-stage'),
  docImageScroll: maybeById<HTMLDivElement>('doc-image-scroll'),
  docImageEl: maybeById<HTMLImageElement>('doc-image-el'),
  docZoomOutBtn: maybeById<HTMLButtonElement>('doc-zoom-out-btn'),
  docZoomFitBtn: maybeById<HTMLButtonElement>('doc-zoom-fit-btn'),
  docZoomInBtn: maybeById<HTMLButtonElement>('doc-zoom-in-btn'),
  docZoom100Btn: maybeById<HTMLButtonElement>('doc-zoom-100-btn'),
  docImageDims: maybeById<HTMLSpanElement>('doc-image-dims'),
  docPdfFrame: maybeById<HTMLIFrameElement>('doc-pdf-frame'),
  docMediaStage: maybeById<HTMLDivElement>('doc-media-stage'),
  docTableView: maybeById<HTMLDivElement>('doc-table-view'),
  docTableFilter: maybeById<HTMLInputElement>('doc-table-filter'),
  docTableMeta: maybeById<HTMLSpanElement>('doc-table-meta'),
  docTableScroll: maybeById<HTMLDivElement>('doc-table-scroll'),
  docBinaryView: maybeById<HTMLDivElement>('doc-binary-view'),
  docBinaryIcon: maybeById<HTMLDivElement>('doc-binary-icon'),
  docBinaryName: maybeById<HTMLDivElement>('doc-binary-name'),
  docBinaryMeta: maybeById<HTMLDivElement>('doc-binary-meta'),
  docBinaryDownloadBtn: maybeById<HTMLButtonElement>('doc-binary-download-btn'),
  docBinaryCopyPathBtn: maybeById<HTMLButtonElement>('doc-binary-copy-path-btn'),
  docNavResizer: maybeById<HTMLDivElement>('doc-nav-resizer'),
  docNavDrawer: maybeById<HTMLElement>('doc-nav-drawer'),
  docNavCloseBtn: maybeById<HTMLButtonElement>('doc-nav-close-btn'),
  docNavSearch: maybeById<HTMLInputElement>('doc-nav-search'),
  docNavTree: maybeById<HTMLDivElement>('doc-nav-tree'),
  docHtmlStage: maybeById<HTMLDivElement>('doc-html-stage'),
  docDeviceBezel: maybeById<HTMLDivElement>('doc-device-bezel'),
  docDeviceLabel: maybeById<HTMLSpanElement>('doc-device-label'),
  docPreviewBar: maybeById<HTMLDivElement>('doc-preview-bar'),
  docPreviewTools: maybeById<HTMLDivElement>('doc-preview-tools'),
  docInspectBtn: maybeById<HTMLButtonElement>('doc-inspect-btn'),
  docDeviceGroup: maybeById<HTMLDivElement>('doc-device-group'),
  docDeviceRotateBtn: maybeById<HTMLButtonElement>('doc-device-rotate-btn'),
  docHtmlInteractiveWrap: maybeById<HTMLLabelElement>('doc-html-interactive-wrap'),
  docHtmlInteractiveCheck: maybeById<HTMLInputElement>('doc-html-interactive-check'),
  termTabs: maybeById<HTMLDivElement>('term-tabs'),
  termNewBtn: maybeById<HTMLButtonElement>('term-new-btn'),
  termShellSelect: maybeById<HTMLSelectElement>('term-shell-select'),
  termSigintBtn: maybeById<HTMLButtonElement>('term-sigint-btn'),
  termClearBtn: maybeById<HTMLButtonElement>('term-clear-btn'),
  termControlBanner: maybeById<HTMLDivElement>('term-control-banner'),
  termControlText: maybeById<HTMLSpanElement>('term-control-text'),
  termTakeControlBtn: maybeById<HTMLButtonElement>('term-take-control-btn'),
  termEmpty: maybeById<HTMLDivElement>('term-empty'),
  termEmptyStartBtn: maybeById<HTMLButtonElement>('term-empty-start-btn'),
  termViewport: maybeById<HTMLDivElement>('term-viewport'),
  termStatus: maybeById<HTMLSpanElement>('term-status'),
  termMeta: maybeById<HTMLSpanElement>('term-meta'),
  browserStage: maybeById<HTMLDivElement>('browser-stage'),
  browserFrameHost: maybeById<HTMLDivElement>('browser-frame-host'),
  browserPillFrame: maybeById<HTMLButtonElement>('browser-pill-frame'),
  browserPillAgent: maybeById<HTMLButtonElement>('browser-pill-agent'),
  browserCloseBtn: maybeById<HTMLButtonElement>('browser-close-btn'),
  browserGoBtn: maybeById<HTMLButtonElement>('browser-go-btn'),
  browserExtToolbarBtn: maybeById<HTMLButtonElement>('browser-ext-toolbar-btn'),
  browserSandboxBtn: maybeById<HTMLButtonElement>('browser-sandbox-btn'),
  browserSandboxWarning: maybeById<HTMLDivElement>('browser-sandbox-warning'),
  browserLoadingBar: maybeById<HTMLDivElement>('browser-loading-bar'),
  browserErrorBanner: maybeById<HTMLDivElement>('browser-error-banner'),
  browserErrorText: maybeById<HTMLSpanElement>('browser-error-text'),
  browserErrorFallbackBtn: maybeById<HTMLButtonElement>('browser-error-fallback-btn'),
  browserErrorExtBtn: maybeById<HTMLButtonElement>('browser-error-ext-btn'),
  browserErrorDismissBtn: maybeById<HTMLButtonElement>('browser-error-dismiss-btn'),
  browserUnknownFooter: maybeById<HTMLDivElement>('browser-unknown-footer'),
  browserOriginBadge: maybeById<HTMLSpanElement>('browser-origin-badge'),
  browserRestoreCard: maybeById<HTMLDivElement>('browser-restore-card'),
  browserRestoreTitle: maybeById<HTMLDivElement>('browser-restore-title'),
  browserRestoreUrl: maybeById<HTMLDivElement>('browser-restore-url'),
  browserRestoreBtn: maybeById<HTMLButtonElement>('browser-restore-btn'),
  browserRestoreDismissBtn: maybeById<HTMLButtonElement>('browser-restore-dismiss-btn'),
  liveAgentCursor: maybeById<HTMLDivElement>('live-agent-cursor'),
  liveAgentCursorLabel: maybeById<HTMLSpanElement>('live-agent-cursor-label'),
  chatForm: byId<HTMLFormElement>('chat-form'),
  composerPill: byId<HTMLDivElement>('composer-pill'),
  composerChipsEl: byId<HTMLDivElement>('composer-chips'),
  mentionPopover: byId<HTMLDivElement>('mention-popover'),
  plusBtn: byId<HTMLButtonElement>('plus-btn'),
  plusPopover: byId<HTMLDivElement>('plus-popover'),
  promptInput: byId<HTMLTextAreaElement>('prompt-input'),
  sendBtn: byId<HTMLButtonElement>('send-btn'),
  heroHelpBtn: byId<HTMLButtonElement>('hero-help-btn'),
  fileFilterEl: byId<HTMLInputElement>('file-filter'),
  fileUpBtn: byId<HTMLButtonElement>('file-up-btn'),
  refreshFilesBtn: byId<HTMLButtonElement>('refresh-files'),
  fileListEl: byId<HTMLDivElement>('file-list'),
  filePathInput: byId<HTMLInputElement>('file-path-input'),
  fileContentInput: byId<HTMLTextAreaElement>('file-content-input'),
  canvasPreviewEl: byId<HTMLDivElement>('canvas-preview'),
  canvasHtmlFrame: byId<HTMLIFrameElement>('canvas-html-frame'),
  canvasCodeBtn: byId<HTMLButtonElement>('canvas-code-btn'),
  canvasModeBtn: byId<HTMLButtonElement>('canvas-mode-btn'),
  artifactVersionSelect: byId<HTMLSelectElement>('artifact-version-select'),
  canvasDownloadBtn: byId<HTMLButtonElement>('canvas-download-btn'),
  canvasRefineBtn: byId<HTMLButtonElement>('canvas-refine-btn'),
  saveFileBtn: byId<HTMLButtonElement>('save-file-btn'),
  fileStatusEl: byId<HTMLSpanElement>('file-status'),
  browserUrlInput: byId<HTMLInputElement>('browser-url-input'),
  browserBackBtn: byId<HTMLButtonElement>('browser-back-btn'),
  browserFwdBtn: byId<HTMLButtonElement>('browser-fwd-btn'),
  browserReloadBtn: byId<HTMLButtonElement>('browser-reload-btn'),
  browserFrame: byId<HTMLIFrameElement>('browser-frame'),
  liveViewportSurface: byId<HTMLDivElement>('live-viewport-surface'),
  liveBrowserImg: byId<HTMLImageElement>('live-browser-img'),
  browserAgentBanner: byId<HTMLDivElement>('browser-agent-banner'),
  browserAgentBannerText: byId<HTMLSpanElement>('browser-agent-banner-text'),
  bannerTakeControlBtn: byId<HTMLButtonElement>('banner-take-control-btn'),
  browserTabsRow: byId<HTMLDivElement>('browser-tabs-row'),
  browserTabsEl: byId<HTMLDivElement>('browser-tabs'),
  browserNewTabBtn: byId<HTMLButtonElement>('browser-new-tab-btn'),
  browserMoreBtn: byId<HTMLButtonElement>('browser-more-btn'),
  browserMorePopover: byId<HTMLDivElement>('browser-more-popover'),
  bmodeAgentBtn: byId<HTMLButtonElement>('bmode-agent-btn'),
  bmodeFrameBtn: byId<HTMLButtonElement>('bmode-frame-btn'),
  browserEngineSelect: byId<HTMLSelectElement>('browser-engine-select'),
  browserNativeWinBtn: byId<HTMLButtonElement>('browser-native-win-btn'),
  browserHandoffBtn: byId<HTMLButtonElement>('browser-handoff-btn'),
  browserSyncToggleBtn: byId<HTMLButtonElement>('browser-sync-toggle-btn'),
  browserSyncDrawer: byId<HTMLDivElement>('browser-sync-drawer'),
  cdpPortInput: byId<HTMLInputElement>('cdp-port-input'),
  cdpScanBtn: byId<HTMLButtonElement>('cdp-scan-btn'),
  cdpTabsList: byId<HTMLDivElement>('cdp-tabs-list'),
  cdpSyncStatus: byId<HTMLSpanElement>('cdp-sync-status'),
  browserImportInput: byId<HTMLTextAreaElement>('browser-import-input'),
  browserImportBtn: byId<HTMLButtonElement>('browser-import-btn'),
  browserStartBtn: byId<HTMLButtonElement>('browser-start-btn'),
  browserStartNativeBtn: maybeById<HTMLButtonElement>('browser-start-native-btn'),
  browserCloseEngineBtn: byId<HTMLButtonElement>('browser-close-engine-btn'),
  browserSnapshotBtn: byId<HTMLButtonElement>('browser-snapshot-btn'),
  browserEmpty: byId<HTMLDivElement>('browser-empty'),
  browserDemoBtn: byId<HTMLButtonElement>('browser-demo-btn'),
  browserOpenExtBtn: byId<HTMLButtonElement>('browser-open-ext-btn'),
  cliCmdInput: byId<HTMLInputElement>('cli-cmd-input'),
  cliRunBtn: byId<HTMLButtonElement>('cli-run-btn'),
  cliStatsEl: byId<HTMLDivElement>('cli-stats'),
  cliQuickGrid: byId<HTMLDivElement>('cli-quick-grid'),
  cliConsoleEl: byId<HTMLPreElement>('cli-console'),
  cliStatusEl: byId<HTMLSpanElement>('cli-status'),
  cliProbeBtn: byId<HTMLButtonElement>('cli-probe-btn'),
  vaultProviderSelect: byId<HTMLSelectElement>('vault-provider-select'),
  vaultKeyInput: byId<HTMLInputElement>('vault-key-input'),
  vaultSaveBtn: byId<HTMLButtonElement>('vault-save-btn'),
  vaultStatusEl: byId<HTMLDivElement>('vault-status'),
  diffScopeSessionBtn: maybeById<HTMLButtonElement>('diff-scope-session'),
  diffScopeWorkspaceBtn: maybeById<HTMLButtonElement>('diff-scope-workspace'),
  diffStagedToggle: byId<HTMLButtonElement>('diff-staged-toggle'),
  diffUndoBtn: maybeById<HTMLButtonElement>('diff-undo-btn'),
  diffRedoBtn: maybeById<HTMLButtonElement>('diff-redo-btn'),
  diffCheckpointBar: maybeById<HTMLDivElement>('diff-checkpoint-bar'),
  refreshDiffBtn: byId<HTMLButtonElement>('refresh-diff-btn'),
  diffSummaryEl: byId<HTMLSpanElement>('diff-summary'),
  diffListEl: byId<HTMLDivElement>('diff-list'),
  settingsModal: byId<HTMLDivElement>('settings-modal'),
  settingsCloseBtn: byId<HTMLButtonElement>('settings-close-btn'),
  settingsMobileTitle: maybeById<HTMLDivElement>('settings-mobile-title'),
  settingsPersonalizationDot: maybeById<HTMLSpanElement>('settings-personalization-dot'),
  themeToggleBtn: byId<HTMLButtonElement>('theme-toggle-btn'),
  settingsCompactToggle: maybeById<HTMLInputElement>('settings-compact-toggle'),
  settingsAutoScrollToggle: maybeById<HTMLInputElement>('settings-autoscroll-toggle'),
  settingsRuntimeMeta: maybeById<HTMLDivElement>('settings-runtime-meta'),
  settingsVersionPill: maybeById<HTMLSpanElement>('settings-version-pill'),
  settingsSandboxDesc: maybeById<HTMLDivElement>('settings-sandbox-desc'),
  settingsSandboxBadge: maybeById<HTMLSpanElement>('settings-sandbox-badge'),
  settingsOsSandboxSelect: maybeById<HTMLSelectElement>('settings-os-sandbox-select'),
  settingsEffortSelect: maybeById<HTMLSelectElement>('settings-effort-select'),
  settingsBudgetEnabled: maybeById<HTMLInputElement>('settings-budget-enabled'),
  settingsBudgetTask: maybeById<HTMLInputElement>('settings-budget-task'),
  settingsBudgetDay: maybeById<HTMLInputElement>('settings-budget-day'),
  settingsBudgetCost: maybeById<HTMLInputElement>('settings-budget-cost'),
  settingsBudgetHardstop: maybeById<HTMLInputElement>('settings-budget-hardstop'),
  settingsCompactPct: maybeById<HTMLInputElement>('settings-compact-pct'),
  settingsAutoCompactEnabled: maybeById<HTMLInputElement>('settings-autocompact-enabled'),
  settingsConfigStatus: maybeById<HTMLSpanElement>('settings-config-status'),
  settingsConfigSaveBtn: maybeById<HTMLButtonElement>('settings-config-save-btn'),
  personalizationScopeProjectBtn: maybeById<HTMLButtonElement>('personalization-scope-project'),
  personalizationScopeGlobalBtn: maybeById<HTMLButtonElement>('personalization-scope-global'),
  personalizationDocTitle: maybeById<HTMLDivElement>('personalization-doc-title'),
  personalizationDocDesc: maybeById<HTMLDivElement>('personalization-doc-desc'),
  personalizationSaveBtn: maybeById<HTMLButtonElement>('personalization-save-btn'),
  personalizationInstructionsInput: maybeById<HTMLTextAreaElement>('personalization-instructions-input'),
  personalizationFilePath: maybeById<HTMLSpanElement>('personalization-file-path'),
  personalizationByteCount: maybeById<HTMLSpanElement>('personalization-byte-count'),
  personalizationStatusMsg: maybeById<HTMLDivElement>('personalization-status-msg'),
  personalizationActiveRules: maybeById<HTMLDivElement>('personalization-active-rules'),
  personalizationMemoryDesc: maybeById<HTMLDivElement>('personalization-memory-desc'),
  personalizationMemoryStats: maybeById<HTMLSpanElement>('personalization-memory-stats'),
  personalizationMemEnableDesc: maybeById<HTMLDivElement>('personalization-mem-enable-desc'),
  personalizationMemoryEnabled: maybeById<HTMLInputElement>('personalization-memory-enabled'),
  personalizationMemoryToolAssisted: maybeById<HTMLInputElement>('personalization-memory-tool-assisted'),
  personalizationMemDeleteDesc: maybeById<HTMLDivElement>('personalization-mem-delete-desc'),
  personalizationMemoryDeleteBtn: maybeById<HTMLButtonElement>('personalization-memory-delete-btn'),
  personalizationMemoryConfirmBtn: maybeById<HTMLButtonElement>('personalization-memory-confirm-btn'),
  personalizationMemoryCancelBtn: maybeById<HTMLButtonElement>('personalization-memory-cancel-btn'),
  personalizationMemoryStatus: maybeById<HTMLDivElement>('personalization-memory-status'),
  vaultConfiguredList: maybeById<HTMLDivElement>('vault-configured-list'),
  settingsMcpRefreshBtn: maybeById<HTMLButtonElement>('settings-mcp-refresh-btn'),
  settingsMcpList: maybeById<HTMLDivElement>('settings-mcp-list'),
  settingsHooksList: maybeById<HTMLDivElement>('settings-hooks-list'),
  settingsHooksStatus: maybeById<HTMLDivElement>('settings-hooks-status'),
  settingsPluginsRoot: maybeById<HTMLDivElement>('settings-plugins-root'),
  settingsPluginsList: maybeById<HTMLDivElement>('settings-plugins-list'),
  settingsPluginsStatus: maybeById<HTMLDivElement>('settings-plugins-status'),
  doctorLoadBtn: byId<HTMLButtonElement>('doctor-load-btn'),
  doctorPre: byId<HTMLPreElement>('doctor-pre'),
  settingsWsPath: maybeById<HTMLDivElement>('settings-ws-path'),
  licenseSummaryEl: maybeById<HTMLDivElement>('license-summary'),
  licenseBadgeEl: maybeById<HTMLSpanElement>('license-badge'),
  licenseMeterWrap: maybeById<HTMLDivElement>('license-meter-wrap'),
  licenseMeterFill: maybeById<HTMLDivElement>('license-meter-fill'),
  licenseSupportNote: maybeById<HTMLDivElement>('license-support-note'),
  licensePlanSelect: maybeById<HTMLSelectElement>('license-plan-select'),
  licenseUpgradeBtn: maybeById<HTMLButtonElement>('license-upgrade-btn'),
  licensePortalBtn: maybeById<HTMLButtonElement>('license-portal-btn'),
  licenseRefreshBtn: maybeById<HTMLButtonElement>('license-refresh-btn'),
  licenseRecoveryInput: maybeById<HTMLInputElement>('license-recovery-input'),
  licenseRecoverBtn: maybeById<HTMLButtonElement>('license-recover-btn'),
  licenseStatusMsg: maybeById<HTMLDivElement>('license-status-msg')
};

export function announceStatus(msg: string): void {
  if (dom.ariaStatusEl) dom.ariaStatusEl.textContent = msg;
}

export function announceAlert(msg: string): void {
  if (dom.ariaAlertEl) dom.ariaAlertEl.textContent = msg;
}

export type ActionIconName =
  | 'copy'
  | 'check'
  | 'thumbsUp'
  | 'thumbsUpFilled'
  | 'thumbsDown'
  | 'thumbsDownFilled'
  | 'fork'
  | 'undo'
  | 'redo'
  | 'retry'
  | 'canvas'
  | 'edit';

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, v);
  }
  return el;
}

export function createActionSvg(name: ActionIconName): SVGSVGElement {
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
  }) as SVGSVGElement;

  if (name === 'copy') {
    svg.appendChild(svgEl('rect', { x: '9', y: '9', width: '13', height: '13', rx: '2.2' }));
    svg.appendChild(svgEl('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }));
  } else if (name === 'check') {
    svg.appendChild(svgEl('polyline', { points: '20 6 9 17 4 12' }));
  } else if (name === 'thumbsUp' || name === 'thumbsUpFilled') {
    svg.appendChild(svgEl('path', {
      d: 'M7 10v11H4a1.5 1.5 0 0 1-1.5-1.5v-8A1.5 1.5 0 0 1 4 10h3Zm0 0 3.7-6.8a1.9 1.9 0 0 1 3.3 1.2V10h5.2a2 2 0 0 1 1.95 2.43l-1.35 6A2.2 2.2 0 0 1 17.65 20H7'
    }));
  } else if (name === 'thumbsDown' || name === 'thumbsDownFilled') {
    svg.appendChild(svgEl('path', {
      d: 'M17 14V3h3a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 20 14h-3Zm0 0-3.7 6.8a1.9 1.9 0 0 1-3.3-1.2V14H4.8a2 2 0 0 1-1.95-2.43l1.35-6A2.2 2.2 0 0 1 6.35 4H17'
    }));
  } else if (name === 'fork') {
    svg.appendChild(svgEl('circle', { cx: '6', cy: '6', r: '2.5' }));
    svg.appendChild(svgEl('circle', { cx: '18', cy: '6', r: '2.5' }));
    svg.appendChild(svgEl('circle', { cx: '6', cy: '18', r: '2.5' }));
    svg.appendChild(svgEl('path', { d: 'M6 8.5v7' }));
    svg.appendChild(svgEl('path', { d: 'M18 8.5v1a4 4 0 0 1-4 4H6' }));
  } else if (name === 'undo') {
    svg.appendChild(svgEl('polyline', { points: '9 14 4 9 9 4' }));
    svg.appendChild(svgEl('path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' }));
  } else if (name === 'redo') {
    svg.appendChild(svgEl('polyline', { points: '15 14 20 9 15 4' }));
    svg.appendChild(svgEl('path', { d: 'M4 20v-7a4 4 0 0 1 4-4h12' }));
  } else if (name === 'retry') {
    svg.appendChild(svgEl('path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }));
    svg.appendChild(svgEl('polyline', { points: '3 3 3 8 8 8' }));
  } else if (name === 'canvas') {
    svg.appendChild(svgEl('rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }));
    svg.appendChild(svgEl('line', { x1: '14', y1: '4', x2: '14', y2: '20' }));
  } else if (name === 'edit') {
    svg.appendChild(svgEl('path', { d: 'M12 20h9' }));
    svg.appendChild(svgEl('path', { d: 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z' }));
  }
  return svg;
}

const copyResetTimers = new WeakMap<HTMLElement, number>();

export function copyText(text: string, btn?: HTMLElement | null): void {
  const showCopied = (): void => {
    if (!btn) return;
    const existingTimer = copyResetTimers.get(btn);
    if (existingTimer) window.clearTimeout(existingTimer);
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
  } else {
    showCopied();
  }
}

export function cloneCausyneMark(extraClass?: string): SVGSVGElement | null {
  const tpl = document.getElementById('causyne-mark-svg');
  if (!tpl) return null;
  const clone = tpl.cloneNode(true) as SVGSVGElement;
  clone.removeAttribute('id');
  if (extraClass) clone.classList.add(extraClass);
  return clone;
}

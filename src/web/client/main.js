import { byId, dom } from './dom.js';
import { apiUrl, applyStudioWidth, authHeaders, bindThreadViewportObserver, restorePersistedPreferences, scrollToBottom, state, updateComposerMetrics } from './state.js';
import { configureMarkdownCallbacks } from './markdown.js';
import { bindStudioResizer, bindStudioSplitDivider, closeAllPopovers, closeFocusedStudioTab, closeStudio, closeStudioTab, configureStudioTabHandlers, endStudioResize, isStudioResizing, isStudioTabVisible, openStudio, positionPopover, restoreStudioLayoutPreference, setSecondaryStudioTab, swapStudioSplitPanes, toggleStudioMaximize, toggleStudioNav, toggleStudioSplit } from './studioShell.js';
import { isFileTabId, makeFileTabId } from './studioLayout.js';
import { bindStudioStartEvents, configureStudioStartCallbacks } from './studioStart.js';
import { bindTerminalPanelEvents, closeAllTerminalSessions, deactivateTerminalPanel, fitActiveTerminal, focusActiveTerminal, loadTerminalSessions, openNewTerminalSession } from './terminalPanel.js';
import { configureFileContextMenuCallbacks } from './fileContextMenu.js';
import { downloadWorkspaceFile, openWorkspaceDocument } from './documentPreview.js';
import { toggleDirectoryFromExternal } from './fileTreePanel.js';
import { bindFilesAndCanvasEvents, configureFilesAndCanvasCallbacks, loadFiles, onDocumentTabActivated, onDocumentTabClosed, openFile, openInCanvas, refreshOpenDocument, saveFile, togglePreviewFileNavigator } from './filesAndCanvas.js';
import { bindDiffPanelEvents, closeCheckpointPreviewBar, configureDiffPanelCallbacks, isCheckpointPreviewBarOpen, loadCheckpoints, loadDiff } from './diffPanel.js';
import { bindBrowserPanelEvents, closeBrowserWorkspace, openBrowserArtifact, openBrowserUrl, openWorkspaceHtmlPreview, refreshLiveBrowserState, startLiveBrowserStream, stopLiveBrowserStream, syncBrowserViewportToStage } from './browserPanel.js';
import { bindCliPanelEvents, configureCliPanelCallbacks, loadCliCommands, loadCliOverview, renderCliQuickGrid, runCliCommand } from './cliPanel.js';
import { bindGameLauncherEvents, loadGameStatus } from './gameLauncherUi.js';
import { bindModelPickerEvents, configureModelPickerCallbacks, loadHealth, loadModels } from './modelPicker.js';
import { applyPermissionPresetUi, bindPermissionPresetEvents, closePermissionConfirmModal, loadPermissionPresets } from './permissionPresetsUi.js';
import { bindSettingsModalEvents, configureSettingsModalCallbacks, openSettingsModal } from './settingsModal.js';
import { appendUserTurn, closeRewindPopover, configureTurnViewCallbacks, createAssistantTurn, isRewindPopoverOpen, syncResponsePanelButtons } from './turnView.js';
import { addInlineCommentRef, attachWorkspaceFile, bindComposerEvents, configureComposerCallbacks } from './composer.js';
import { bindInlineCommentEvents, configureInlineCommentCallbacks, hideInlineCommentPopover, isInlineCommentPopoverOpen } from './inlineComments.js';
import { closeAllCustomSelects, enhanceAllCustomSelects, isInsideCustomSelectMenu } from './customSelect.js';
import { getCurrentDocumentPath } from './documentPreview.js';
import { configureSessionsCallbacks, forkConversation, loadSessions, loadSessionTranscript, previewRewindConversation, renderSessionList, rewindConversation, saveCurrentSessionWorkspace, startFreshChat, submitMessageFeedback } from './sessions.js';
import { attachToActiveSessionStream, resumeTaskPrompt, stopActiveRun, submitPrompt } from './chatStream.js';
function wireModuleCallbacks() {
    configureMarkdownCallbacks({
        openFile,
        openInCanvas,
        openBrowserArtifact
    });
    configureStudioTabHandlers({
        onFilesTab: () => { void loadFiles('', dom.fileFilterEl.value || ''); },
        onFileTabActivate: (relPath) => { onDocumentTabActivated(relPath); },
        onFileTabClose: (relPath) => { onDocumentTabClosed(relPath); },
        onDiffTab: () => { void loadDiff(); },
        onCliTab: () => { void loadCliOverview(); },
        onTerminalActivate: () => {
            void loadTerminalSessions().then(() => {
                fitActiveTerminal();
            });
        },
        onTerminalDeactivate: deactivateTerminalPanel,
        onTerminalClose: () => { void closeAllTerminalSessions(); },
        onBrowserActivate: () => {
            if (state.browserEngine === 'agent') {
                void refreshLiveBrowserState(false).then(() => {
                    syncBrowserViewportToStage(false);
                    if (state.liveBrowserActive)
                        dom.liveViewportSurface.focus();
                });
                startLiveBrowserStream();
            }
        },
        onBrowserDeactivate: stopLiveBrowserStream,
        onBrowserClose: () => { void closeBrowserWorkspace(); },
        onLayoutResized: () => {
            fitActiveTerminal();
            syncBrowserViewportToStage(false);
        },
        onPanelStateChange: (isOpen) => {
            if (!isOpen || !isStudioTabVisible(makeFileTabId('response.idoc.md'))) {
                state.activeResponsePanelTurnId = null;
            }
            syncResponsePanelButtons();
        }
    });
    configureStudioStartCallbacks({
        openNewTerminal: openNewTerminalSession,
        openSettings: openSettingsModal,
        launchGameStudio: () => { dom.navGameBtn?.click(); }
    });
    configureFilesAndCanvasCallbacks({
        attachWorkspaceFile,
        saveCurrentSessionWorkspace,
        refreshDiffIfOpen: () => { if (isStudioTabVisible('diff'))
            void loadDiff(); }
    });
    configureFileContextMenuCallbacks({
        openFile: (relPath, opts) => openWorkspaceDocument(relPath, opts),
        attachWorkspaceFile,
        downloadWorkspaceFile,
        openTerminalInDir: async (relDir) => {
            openStudio('terminal');
            await openNewTerminalSession(undefined, relDir);
            focusActiveTerminal();
        },
        toggleFolder: (dirPath) => toggleDirectoryFromExternal(dirPath),
        onFileMutated: async (ev) => {
            if ((ev.kind === 'delete' || ev.kind === 'rename' || ev.kind === 'move') && ev.oldPath) {
                const oldTab = makeFileTabId(ev.oldPath);
                if (state.studioOpenTabs.includes(oldTab)) {
                    closeStudioTab(oldTab);
                }
                if ((ev.kind === 'rename' || ev.kind === 'move') && ev.newPath) {
                    await openWorkspaceDocument(ev.newPath);
                }
            }
            await loadFiles(state.currentDir, dom.fileFilterEl.value || '');
            if (isStudioTabVisible('diff'))
                void loadDiff();
        }
    });
    configureDiffPanelCallbacks({
        openFile,
        saveCurrentSessionWorkspace,
        refreshFiles: () => loadFiles(state.currentDir, dom.fileFilterEl.value || ''),
        refreshRestoredFiles: (paths) => {
            for (const p of paths)
                refreshOpenDocument(p);
        },
        reloadActiveSession: async () => {
            if (state.sessionId)
                await loadSessionTranscript(state.sessionId);
        }
    });
    configureCliPanelCallbacks({
        startFreshChat,
        appendUserTurn,
        loadHealth,
        onWorkspaceStateChanged: () => {
            void loadCheckpoints();
            void loadSessions();
            if (dom.appEl.classList.contains('studio-open')) {
                if (isStudioTabVisible('diff'))
                    void loadDiff();
                if (isStudioTabVisible('files'))
                    void loadFiles(state.currentDir, dom.fileFilterEl.value || '');
            }
        }
    });
    configureModelPickerCallbacks({
        createErrorTurn: (message) => {
            const turn = createAssistantTurn('');
            turn.addError(message);
            return turn;
        },
        openVaultSettings: () => openSettingsModal('vault')
    });
    configureSettingsModalCallbacks({
        loadHealth,
        loadModels
    });
    configureTurnViewCallbacks({
        openFile,
        openInCanvas,
        toggleResponsePanel: (turnPanelId, content) => {
            const responseTabId = makeFileTabId('response.idoc.md');
            const studioIsOpen = dom.appEl.classList.contains('studio-open');
            const showingResponse = studioIsOpen && isStudioTabVisible(responseTabId);
            if (studioIsOpen && (state.activeResponsePanelTurnId === turnPanelId || (showingResponse && !state.activeResponsePanelTurnId))) {
                state.activeResponsePanelTurnId = null;
                closeStudio();
                syncResponsePanelButtons();
                return;
            }
            state.activeResponsePanelTurnId = turnPanelId;
            openInCanvas('response.idoc.md', content, true);
            syncResponsePanelButtons();
        },
        openWorkspaceHtmlPreview,
        openBrowserUrl,
        openBrowserArtifact,
        openSettingsForUpgrade: () => openSettingsModal('billing'),
        submitPrompt,
        resumeTask: resumeTaskPrompt,
        forkConversation,
        previewRewind: previewRewindConversation,
        rewindConversation,
        submitFeedback: submitMessageFeedback
    });
    configureComposerCallbacks({
        submitPrompt,
        stopActiveRun,
        runCliCommand
    });
    configureInlineCommentCallbacks({
        getActiveDocumentPath: getCurrentDocumentPath,
        addCommentToChat: addInlineCommentRef,
        sendCommentNow: async (ref) => {
            const prompt = (ref.comment || '').trim() || `Review and explain this selected snippet in ${ref.path || 'the open file'}.`;
            await submitPrompt(prompt, ref.path ? [ref.path] : [], [ref]);
        }
    });
    configureSessionsCallbacks({
        attachToActiveSessionStream
    });
}
function bindShellAndNavigationEvents() {
    bindThreadViewportObserver();
    dom.scrollBottomBtn.addEventListener('click', () => scrollToBottom(true, true, true));
    const syncSidebarAriaState = () => {
        const expanded = !dom.appEl.classList.contains('sidebar-collapsed');
        dom.openSidebarBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        dom.closeSidebarBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    };
    syncSidebarAriaState();
    dom.closeSidebarBtn.addEventListener('click', () => {
        dom.appEl.classList.add('sidebar-collapsed');
        syncSidebarAriaState();
        if (dom.appEl.classList.contains('studio-open'))
            applyStudioWidth(state.studioWidth, false);
    });
    dom.openSidebarBtn.addEventListener('click', () => {
        if (window.innerWidth <= 960 && dom.appEl.classList.contains('studio-open'))
            closeStudio();
        dom.appEl.classList.remove('sidebar-collapsed');
        syncSidebarAriaState();
        if (dom.appEl.classList.contains('studio-open'))
            applyStudioWidth(state.studioWidth, false);
    });
    dom.sidebarBackdrop.addEventListener('click', () => {
        dom.appEl.classList.add('sidebar-collapsed');
        syncSidebarAriaState();
        if (window.innerWidth <= 960 && dom.appEl.classList.contains('studio-open'))
            closeStudio();
    });
    dom.newChatBtn.addEventListener('click', () => { void startFreshChat(); });
    dom.navFilesBtn.addEventListener('click', () => toggleStudioNav('files'));
    dom.navCanvasBtn.addEventListener('click', () => toggleStudioNav('canvas'));
    dom.navTerminalBtn?.addEventListener('click', () => toggleStudioNav('terminal'));
    dom.navBrowserBtn.addEventListener('click', () => toggleStudioNav('browser'));
    dom.navCliBtn.addEventListener('click', () => toggleStudioNav('cli'));
    dom.navDiffBtn.addEventListener('click', () => toggleStudioNav('diff'));
    dom.studioToggleBtn.addEventListener('click', () => {
        if (dom.appEl.classList.contains('studio-open'))
            closeStudio();
        else
            openStudio(state.studioTab || 'start');
    });
    dom.studioNewTabBtn?.addEventListener('click', () => { openStudio('start'); });
    dom.studioSplitBtn?.addEventListener('click', () => { toggleStudioSplit(); });
    dom.studioSecondarySelect?.addEventListener('change', () => {
        if (dom.studioSecondarySelect)
            setSecondaryStudioTab(dom.studioSecondarySelect.value);
    });
    dom.studioSplitSwapBtn?.addEventListener('click', swapStudioSplitPanes);
    dom.studioSplitCloseBtn?.addEventListener('click', () => toggleStudioSplit(false));
    if (dom.studioExpandBtn)
        dom.studioExpandBtn.addEventListener('click', toggleStudioMaximize);
    dom.studioCloseBtn.addEventListener('click', closeStudio);
    dom.plusBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const wasOpen = dom.plusPopover.classList.contains('open');
        closeAllPopovers();
        if (!wasOpen) {
            dom.plusBtn.setAttribute('aria-expanded', 'true');
            positionPopover(dom.plusPopover, dom.plusBtn, true);
        }
    });
    byId('plus-attach-file').addEventListener('click', () => { closeAllPopovers(); openStudio('files'); dom.fileFilterEl?.focus(); });
    byId('plus-new-idoc').addEventListener('click', () => {
        closeAllPopovers();
        openInCanvas('docs/plan.idoc.md', '# Causyne idoc\n\n## Goal\n\n- \n', false);
    });
    byId('plus-open-browser').addEventListener('click', () => { closeAllPopovers(); openStudio('browser'); dom.browserUrlInput?.focus(); });
    byId('plus-open-diff').addEventListener('click', () => { closeAllPopovers(); openStudio('diff'); });
    byId('plus-open-doctor').addEventListener('click', () => {
        closeAllPopovers();
        openSettingsModal('diagnostics');
    });
    const eventHitsElement = (e, el) => {
        if (!el)
            return false;
        const target = e.target;
        if (target && el.contains(target))
            return true;
        if (typeof e.composedPath === 'function') {
            return e.composedPath().includes(el);
        }
        return false;
    };
    document.addEventListener('click', (e) => {
        const target = e.target;
        if (!eventHitsElement(e, dom.modelPopover) && !eventHitsElement(e, dom.modelTriggerBtn)
            && !eventHitsElement(e, dom.plusPopover) && !eventHitsElement(e, dom.plusBtn)
            && !eventHitsElement(e, dom.permPopover) && !eventHitsElement(e, dom.permTriggerBtn)
            && !eventHitsElement(e, dom.browserMorePopover) && !eventHitsElement(e, dom.browserMoreBtn)
            && !eventHitsElement(e, dom.mentionPopover)
            && !eventHitsElement(e, dom.studioContextMenu)
            && !isInsideCustomSelectMenu(target)) {
            closeAllPopovers();
        }
        if (dom.filesSearchSettingsPop && !dom.filesSearchSettingsPop.hidden
            && !eventHitsElement(e, dom.filesSearchSettingsPop)
            && !eventHitsElement(e, dom.filesSearchSettingsBtn)) {
            dom.filesSearchSettingsPop.hidden = true;
            dom.filesSearchSettingsBtn?.setAttribute('aria-expanded', 'false');
        }
    });
    dom.sessionSearchEl.addEventListener('input', renderSessionList);
    document.addEventListener('keydown', (e) => {
        const activeEl = document.activeElement;
        if (activeEl
            && ((dom.liveViewportSurface.contains(activeEl) && state.liveBrowserActive)
                || activeEl === dom.canvasHtmlFrame
                || activeEl === dom.browserFrame))
            return;
        const inTerminal = Boolean(dom.termViewport
            && document.activeElement
            && dom.termViewport.contains(document.activeElement)
            && state.activeTerminalId);
        if (inTerminal && !(e.ctrlKey && !e.metaKey && !e.altKey && e.key === '`'))
            return;
        const mod = e.metaKey || e.ctrlKey;
        if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === '`') {
            e.preventDefault();
            openStudio('terminal');
            if (state.terminalSessions.length === 0)
                void openNewTerminalSession();
            else
                focusActiveTerminal();
        }
        else if (mod && e.altKey && e.key.toLowerCase() === 'p') {
            e.preventDefault();
            if (dom.appEl.classList.contains('studio-open') && (isFileTabId(state.studioTab) || state.studioTab === 'canvas')) {
                togglePreviewFileNavigator(true);
            }
            else {
                openStudio('files');
                dom.fileFilterEl?.focus();
            }
        }
        else if (mod && e.altKey && e.key.toLowerCase() === 't') {
            e.preventDefault();
            openStudio('browser');
            dom.browserUrlInput?.focus();
        }
        else if (mod && e.altKey && e.key.toLowerCase() === 'w') {
            if (dom.appEl.classList.contains('studio-open')) {
                e.preventDefault();
                closeFocusedStudioTab();
            }
        }
        else if (mod && e.altKey && e.key === 'Enter') {
            e.preventDefault();
            if (!dom.appEl.classList.contains('studio-open'))
                openStudio(state.studioTab || 'start');
            toggleStudioMaximize();
        }
        else if (mod && e.key.toLowerCase() === 'b') {
            e.preventDefault();
            if (window.innerWidth <= 960 && dom.appEl.classList.contains('sidebar-collapsed') && dom.appEl.classList.contains('studio-open'))
                closeStudio();
            dom.appEl.classList.toggle('sidebar-collapsed');
            syncSidebarAriaState();
            if (dom.appEl.classList.contains('studio-open'))
                applyStudioWidth(state.studioWidth, false);
        }
        else if (mod && e.key === '\\') {
            e.preventDefault();
            if (dom.appEl.classList.contains('studio-open'))
                toggleStudioSplit();
            else
                openStudio(state.studioTab || 'start');
        }
        else if (mod && e.shiftKey && e.key.toLowerCase() === 'o') {
            e.preventDefault();
            void startFreshChat();
        }
        else if (mod && e.key.toLowerCase() === 's' && dom.appEl.classList.contains('studio-open') && isStudioTabVisible('canvas')) {
            e.preventDefault();
            void saveFile();
        }
        else if (e.key === 'Escape') {
            if (e.defaultPrevented)
                return;
            if (isStudioResizing()) {
                endStudioResize(true);
                return;
            }
            if (closeAllCustomSelects(true))
                return;
            if (dom.permConfirmModal.classList.contains('open')) {
                closePermissionConfirmModal();
                return;
            }
            if (dom.settingsModal.classList.contains('open')) {
                closeAllCustomSelects(false);
                dom.settingsModal.classList.remove('open');
                return;
            }
            if (dom.filesSearchSettingsPop && !dom.filesSearchSettingsPop.hidden) {
                dom.filesSearchSettingsPop.hidden = true;
                dom.filesSearchSettingsBtn?.setAttribute('aria-expanded', 'false');
                return;
            }
            if (isRewindPopoverOpen()) {
                closeRewindPopover();
                return;
            }
            if (isInlineCommentPopoverOpen()) {
                hideInlineCommentPopover();
                return;
            }
            if (isCheckpointPreviewBarOpen()) {
                closeCheckpointPreviewBar();
                return;
            }
            if (dom.modelPopover.classList.contains('open')
                || dom.plusPopover.classList.contains('open')
                || dom.permPopover.classList.contains('open')
                || dom.browserMorePopover.classList.contains('open')
                || dom.mentionPopover.classList.contains('open')
                || Boolean(dom.studioContextMenu && dom.studioContextMenu.classList.contains('open'))) {
                closeAllPopovers();
                return;
            }
            if (document.activeElement === dom.browserUrlInput
                || document.activeElement === dom.cdpPortInput
                || document.activeElement === dom.browserImportInput) {
                document.activeElement.blur();
                return;
            }
            const escTarget = e.target;
            const inEditable = escTarget instanceof HTMLElement
                && (escTarget.tagName === 'INPUT' || escTarget.tagName === 'TEXTAREA' || escTarget.tagName === 'SELECT' || escTarget.isContentEditable);
            if (!inEditable && document.querySelector('.decision-card:not(.is-settled)')) {
                return;
            }
            if (dom.appEl.classList.contains('studio-open')) {
                closeStudio();
                return;
            }
            if (state.activeController) {
                void stopActiveRun();
            }
        }
    });
}
function startBackgroundPollers() {
    setInterval(() => {
        if (dom.appEl.classList.contains('studio-open')
            && isStudioTabVisible('browser')
            && state.browserEngine === 'agent'
            && !state.liveStreamConnected
            && (state.liveBrowserActive || Boolean(state.activeController))) {
            void refreshLiveBrowserState(false);
            startLiveBrowserStream();
        }
    }, 2000);
    setInterval(() => {
        if (!state.activeController && state.sessions.some((s) => s.running)) {
            void loadSessions();
        }
    }, 4000);
}
function startGuiWindowPresence() {
    const clientId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
        ? `gui-${crypto.randomUUID()}`
        : `gui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    let unloading = false;
    let activeAbort = null;
    let reconnectTimer = null;
    const connect = async () => {
        if (unloading)
            return;
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        const ctrl = new AbortController();
        activeAbort = ctrl;
        try {
            const res = await fetch(apiUrl(`/api/gui/presence?clientId=${encodeURIComponent(clientId)}`), {
                headers: authHeaders(),
                signal: ctrl.signal
            });
            if (!res.ok || !res.body) {
                if (res.status === 401 || res.status === 403)
                    return;
                throw new Error(`HTTP ${res.status}`);
            }
            const reader = res.body.getReader();
            while (!unloading) {
                const chunk = await reader.read();
                if (chunk.done)
                    break;
            }
        }
        catch {
            // Transient drop or unload abort
        }
        finally {
            if (activeAbort === ctrl)
                activeAbort = null;
            if (!unloading) {
                reconnectTimer = setTimeout(() => { void connect(); }, 1500);
            }
        }
    };
    const notifyClosing = () => {
        if (unloading)
            return;
        unloading = true;
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        try {
            activeAbort?.abort();
        }
        catch { /* ignore */ }
        try {
            void fetch(apiUrl('/api/gui/window-closing'), {
                method: 'POST',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ clientId }),
                keepalive: true
            });
        }
        catch {
            // ignore unload network errors
        }
    };
    // pagehide is final; beforeunload can be cancelled and would leave presence torn down.
    window.addEventListener('pagehide', notifyClosing);
    window.addEventListener('pageshow', (ev) => {
        if (ev.persisted) {
            unloading = false;
            void connect();
        }
    });
    void connect();
}
function bootstrap() {
    restorePersistedPreferences();
    restoreStudioLayoutPreference();
    enhanceAllCustomSelects();
    wireModuleCallbacks();
    bindStudioResizer();
    bindStudioSplitDivider();
    bindStudioStartEvents();
    bindFilesAndCanvasEvents();
    bindDiffPanelEvents();
    bindBrowserPanelEvents();
    bindTerminalPanelEvents();
    bindCliPanelEvents();
    bindGameLauncherEvents();
    bindModelPickerEvents();
    bindPermissionPresetEvents();
    bindSettingsModalEvents();
    bindComposerEvents();
    bindInlineCommentEvents();
    bindShellAndNavigationEvents();
    startBackgroundPollers();
    startGuiWindowPresence();
    applyPermissionPresetUi(state.permissionPreset);
    updateComposerMetrics();
    renderCliQuickGrid();
    dom.promptInput.focus();
    void loadHealth();
    void loadPermissionPresets(state.sessionId);
    void loadGameStatus();
    void loadTerminalSessions();
    void loadSessions();
    void loadCheckpoints();
    void loadFiles('', '');
    void loadCliCommands();
    window.__causyneStudioBooted = true;
}
bootstrap();

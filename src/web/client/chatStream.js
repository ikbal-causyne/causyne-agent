import { announceStatus, dom } from './dom.js';
import { apiUrl, authHeaders, setLiveness, state, syncUsagePill, updateComposerMetrics } from './state.js';
import { isStudioTabVisible, openStudio } from './studioShell.js';
import { getClientBrowserContext, refreshLiveBrowserState, refreshWorkspaceBrowserPreview, setBrowserEngine, startLiveBrowserStream } from './browserPanel.js';
import { loadTerminalSessions } from './terminalPanel.js';
import { loadFiles, refreshOpenDocument } from './filesAndCanvas.js';
import { loadDiff, loadCheckpoints, syncDiffControlsUi } from './diffPanel.js';
import { appendUserTurn, createAssistantTurn } from './turnView.js';
import { loadSessionTranscript, loadSessions } from './sessions.js';
import { presetToLegacyMode, syncPermissionPresetLock } from './permissionPresetsUi.js';
export async function stopActiveRun() {
    const sid = state.sessionId || undefined;
    const ctrl = state.activeController;
    const turn = state.activeTurn;
    const promptCopy = state.activePrompt;
    await fetch(apiUrl('/api/stop'), {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ sessionId: sid })
    }).catch(() => { });
    const waitStart = Date.now();
    while (ctrl && state.activeController === ctrl && (Date.now() - waitStart) < 400) {
        await new Promise((r) => setTimeout(r, 40));
    }
    if (ctrl && state.activeController === ctrl) {
        try {
            ctrl.abort();
        }
        catch { /* ignore */ }
        state.activeController = null;
        state.activeTurn = null;
        state.activePrompt = '';
        if (turn) {
            turn.addInterrupted('You stopped Causyne\u2019s response.', promptCopy);
            turn.finish();
        }
    }
    setLiveness(false, '');
    syncPermissionPresetLock(false);
    updateComposerMetrics();
    announceStatus('Response stopped.');
    void loadSessions();
    void loadCheckpoints();
}
export async function consumeNdjsonStream(res, assistant, runSeq, promptForRetry, userTurn) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let receivedTerminal = false;
    let receivedIdle = false;
    while (true) {
        const step = await reader.read();
        if (step.done)
            break;
        if (runSeq !== state.sessionSwitchSeq)
            break;
        buf += decoder.decode(step.value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
            if (!line.trim())
                continue;
            let ev = null;
            try {
                ev = JSON.parse(line);
            }
            catch {
                continue;
            }
            if (!ev)
                continue;
            if (ev.type === 'heartbeat') {
                continue;
            }
            else if (ev.type === 'idle') {
                receivedIdle = true;
                receivedTerminal = true;
                continue;
            }
            else if (ev.type === 'session_bound' && ev.sessionId) {
                const prevDraft = state.sessionWorkspaces.get('__draft__');
                if (prevDraft && !state.sessionId) {
                    state.sessionWorkspaces.set(ev.sessionId, prevDraft);
                    state.sessionWorkspaces.delete('__draft__');
                }
                state.sessionId = ev.sessionId;
                assistant.setMessageMeta({ sessionId: ev.sessionId });
                userTurn?.setMeta({ sessionId: ev.sessionId });
                syncDiffControlsUi();
                void loadSessions();
            }
            else if (ev.type === 'agent_reasoning' || ev.type === 'reasoning_chunk') {
                assistant.updateReasoning(ev);
                setLiveness(true, 'Reasoning...');
            }
            else if (ev.type === 'agent_plan') {
                assistant.updatePlan(ev);
            }
            else if (ev.type === 'status' && ev.message) {
                setLiveness(true, ev.message);
            }
            else if (ev.type === 'agent_activity' && ev.activity) {
                setLiveness(true, ev.activity);
            }
            else if (ev.type === 'step_start' || ev.type === 'tool_start') {
                assistant.addStepStart(ev);
                const tStartLow = String(ev.tool || '').toLowerCase();
                if (tStartLow.includes('browser')) {
                    openStudio('browser');
                    if (state.browserEngine !== 'agent')
                        setBrowserEngine('agent');
                    startLiveBrowserStream();
                }
                else if (tStartLow === 'terminal_pty' || tStartLow === 'terminal.pty') {
                    openStudio('terminal');
                    void loadTerminalSessions();
                }
            }
            else if (ev.type === 'step_complete' || ev.type === 'tool_result') {
                assistant.addStepEnd(ev, ev.success === false);
                const tLow = String(ev.tool || '').toLowerCase();
                if (tLow.includes('browser')) {
                    void refreshLiveBrowserState(false);
                }
                else if (tLow === 'terminal_pty' || tLow === 'terminal.pty') {
                    void loadTerminalSessions();
                }
                else if (/(write|edit|patch|delete|move|forge)/.test(tLow)) {
                    if (dom.appEl.classList.contains('studio-open') && isStudioTabVisible('diff')) {
                        void loadDiff();
                    }
                    if (dom.appEl.classList.contains('studio-open') && isStudioTabVisible('files')) {
                        void loadFiles(state.currentDir, dom.fileFilterEl.value || '');
                    }
                }
            }
            else if (ev.type === 'step_error') {
                assistant.addStepEnd(ev, true);
            }
            else if (ev.type === 'code_progress') {
                assistant.upsertCodeProgress(ev);
                if (ev.phase === 'done') {
                    if (typeof ev.path === 'string' && ev.path.trim()) {
                        refreshOpenDocument(ev.path);
                        refreshWorkspaceBrowserPreview(ev.path);
                    }
                    if (dom.appEl.classList.contains('studio-open')) {
                        if (isStudioTabVisible('diff'))
                            void loadDiff();
                        if (isStudioTabVisible('files'))
                            void loadFiles(state.currentDir, dom.fileFilterEl.value || '');
                    }
                }
            }
            else if (ev.type === 'ui_surface_create' || ev.type === 'ui_surface_components') {
                assistant.upsertUiSurface?.(ev);
            }
            else if (ev.type === 'ui_surface_data' && typeof ev.surfaceId === 'string' && typeof ev.path === 'string') {
                assistant.updateUiSurfaceData?.(ev.surfaceId, ev.path, ev.value);
            }
            else if (ev.type === 'ui_surface_delete' && typeof ev.surfaceId === 'string') {
                assistant.deleteUiSurface?.(ev.surfaceId);
            }
            else if (ev.type === 'approval_request') {
                assistant.addApproval(ev);
            }
            else if (ev.type === 'decision_request' && ev.request) {
                assistant.addDecision(ev.request);
            }
            else if (ev.type === 'decision_result') {
                const resolvedReqId = String(ev.request?.id || ev.answer?.requestId || '');
                assistant.resolveDecisionCard?.(resolvedReqId, ev.answer ?? null);
            }
            else if (ev.type === 'usage_update') {
                const total = Number(ev.totalTokens || ev.sessionTokens || ev.promptTokens || 0);
                if (total > 0)
                    syncUsagePill(total);
            }
            else if (ev.type === 'agent_chunk' && ev.delta) {
                assistant.appendText(ev.delta);
                setLiveness(true, 'Responding...');
            }
            else if (ev.type === 'agent_message' && typeof ev.content === 'string') {
                assistant.setText(ev.content, Boolean(ev.streaming), ev.streamId ?? null);
                if (ev.streaming) {
                    setLiveness(true, 'Responding...');
                }
            }
            else if ((ev.type === 'notice' || ev.type === 'budget_warning' || ev.type === 'warning') && ev.message) {
                if (ev.nativeStep === true) {
                    assistant.addNativeStep(ev, ev.type === 'warning' || ev.nativeFailed === true);
                    const actLower = String(ev.actionName || ev.message || '').toLowerCase();
                    if (actLower.includes('browser')) {
                        openStudio('browser');
                        if (state.browserEngine !== 'agent')
                            setBrowserEngine('agent');
                        startLiveBrowserStream();
                        void refreshLiveBrowserState(false);
                    }
                    else if (dom.appEl.classList.contains('studio-open')
                        && isStudioTabVisible('diff')
                        && /(write|edit|patch|delete|move)/.test(actLower)) {
                        void loadDiff();
                    }
                }
                else {
                    assistant.addNotice(ev.message);
                }
            }
            else if (ev.type === 'stopped') {
                receivedTerminal = true;
                assistant.setMessageMeta({
                    ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
                    ...(typeof ev.displayIndex === 'number' ? { displayIndex: ev.displayIndex } : {}),
                    ...(typeof ev.sourceMessageIndex === 'number' ? { sourceMessageIndex: ev.sourceMessageIndex } : {}),
                    ...(typeof ev.userSourceMessageIndex === 'number' ? { userSourceMessageIndex: ev.userSourceMessageIndex } : {})
                });
                userTurn?.setMeta({
                    ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
                    ...(typeof ev.userSourceMessageIndex === 'number' ? { sourceMessageIndex: ev.userSourceMessageIndex } : {})
                });
                assistant.addInterrupted('You stopped Causyne\u2019s response.', promptForRetry, Boolean(ev.resumable));
            }
            else if (ev.type === 'done') {
                receivedTerminal = true;
                assistant.setMessageMeta({
                    ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
                    ...(typeof ev.displayIndex === 'number' ? { displayIndex: ev.displayIndex } : {}),
                    ...(typeof ev.sourceMessageIndex === 'number' ? { sourceMessageIndex: ev.sourceMessageIndex } : {}),
                    ...(typeof ev.userSourceMessageIndex === 'number' ? { userSourceMessageIndex: ev.userSourceMessageIndex } : {})
                });
                userTurn?.setMeta({
                    ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
                    ...(typeof ev.userSourceMessageIndex === 'number' ? { sourceMessageIndex: ev.userSourceMessageIndex } : {})
                });
            }
            else if (ev.type === 'error') {
                receivedTerminal = true;
                assistant.addError(ev.message || 'Task error.', promptForRetry, ev.code || '', Boolean(ev.resumable));
            }
        }
    }
    return { receivedTerminal, receivedIdle };
}
export async function attachToActiveSessionStream(sessionId, promptForRetry, runSeq) {
    const assistant = createAssistantTurn(promptForRetry);
    const controller = new AbortController();
    state.activeController = controller;
    state.activeTurn = assistant;
    state.activePrompt = promptForRetry || '';
    syncPermissionPresetLock(true);
    updateComposerMetrics();
    setLiveness(true, 'Continuing in background...');
    let shouldReloadFinished = false;
    try {
        const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/stream`), {
            headers: authHeaders(),
            signal: controller.signal
        });
        if (runSeq !== state.sessionSwitchSeq)
            return;
        if (!res.ok || !res.body) {
            assistant.finish();
            return;
        }
        const streamResult = await consumeNdjsonStream(res, assistant, runSeq, promptForRetry);
        if (runSeq === state.sessionSwitchSeq) {
            if (streamResult.receivedIdle) {
                shouldReloadFinished = true;
            }
            else if (!streamResult.receivedTerminal) {
                assistant.addInterrupted('Causyne\u2019s response was interrupted.', promptForRetry);
            }
            assistant.finish();
            if (dom.appEl.classList.contains('studio-open')) {
                if (isStudioTabVisible('files'))
                    void loadFiles(state.currentDir, dom.fileFilterEl.value || '');
                if (isStudioTabVisible('diff'))
                    void loadDiff();
            }
        }
    }
    catch (err) {
        const isAbort = err instanceof Error && err.name === 'AbortError';
        if (runSeq === state.sessionSwitchSeq && !isAbort) {
            assistant.addInterrupted('Causyne\u2019s response was interrupted.', promptForRetry);
        }
        assistant.finish();
    }
    finally {
        if (state.activeController === controller) {
            state.activeController = null;
            state.activeTurn = null;
            state.activePrompt = '';
            setLiveness(false, '');
            syncPermissionPresetLock(false);
            updateComposerMetrics();
        }
        void loadSessions();
        void loadCheckpoints();
        if (shouldReloadFinished && runSeq === state.sessionSwitchSeq) {
            void loadSessionTranscript(sessionId);
        }
    }
}
export async function resumeTaskPrompt(originalPrompt) {
    await submitPrompt(originalPrompt || 'Continue from where you stopped.', [], [], { resume: true, displayPrompt: 'Continue from where you stopped' });
}
export async function submitPrompt(promptText, attachList, inlineComments = [], opts = {}) {
    const prompt = (promptText || '').trim();
    const isResume = opts.resume === true && Boolean(state.sessionId);
    if ((!prompt && !isResume) || state.activeController)
        return;
    const runSeq = state.sessionSwitchSeq;
    const mergedAttach = [...attachList];
    for (const ref of inlineComments) {
        if (ref.path && !mergedAttach.includes(ref.path) && mergedAttach.length < 6) {
            mergedAttach.push(ref.path);
        }
    }
    const inlinePaths = new Set(inlineComments.map((ref) => ref.path).filter((p) => Boolean(p)));
    const displayTags = [
        ...mergedAttach.filter((p) => !inlinePaths.has(p)),
        ...inlineComments.map((ref) => {
            const shortFile = ref.path ? (ref.path.split('/').pop() || ref.path) : 'Selection';
            if (ref.kind === 'element') {
                return `UI ${ref.selector || ref.tag || 'element'} (${shortFile})`;
            }
            if (ref.startLine) {
                return `${shortFile}:L${ref.startLine}${ref.endLine && ref.endLine !== ref.startLine ? `-L${ref.endLine}` : ''}`;
            }
            return `${shortFile} (selection)`;
        })
    ];
    const visibleUserText = opts.displayPrompt || prompt || 'Continue from where you stopped';
    const userTurn = appendUserTurn(visibleUserText, displayTags, true);
    const assistant = createAssistantTurn(prompt);
    const controller = new AbortController();
    state.activeController = controller;
    state.activeTurn = assistant;
    state.activePrompt = prompt;
    syncPermissionPresetLock(true);
    updateComposerMetrics();
    setLiveness(true, isResume ? 'Resuming from checkpoint...' : 'Thinking...');
    announceStatus(isResume ? 'Resuming task from checkpoint...' : 'Causyne is working...');
    try {
        const res = await fetch(apiUrl('/api/chat'), {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
                prompt,
                ...(isResume ? { resume: true } : {}),
                permissionPreset: state.permissionPreset,
                mode: presetToLegacyMode(state.permissionPreset),
                sessionId: state.sessionId || undefined,
                attachments: mergedAttach,
                ...(inlineComments.length > 0 ? { inlineComments } : {}),
                browserContext: getClientBrowserContext()
            }),
            signal: controller.signal
        });
        if (runSeq !== state.sessionSwitchSeq)
            return;
        if (!res.ok || !res.body) {
            const errData = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
            assistant.addError(errData.error || 'Request failed.', prompt, '', isResume);
            return;
        }
        let streamResult = await consumeNdjsonStream(res, assistant, runSeq, prompt, userTurn);
        // If the transport dropped before a terminal frame while the backend run may still be alive,
        // attempt one clean reattach to the session stream before declaring interruption.
        if (runSeq === state.sessionSwitchSeq && !streamResult.receivedTerminal && state.sessionId && !controller.signal.aborted) {
            setLiveness(true, 'Reconnecting to active run...');
            const reattachRes = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(state.sessionId)}/stream`), { headers: authHeaders(), signal: controller.signal }).catch(() => null);
            if (reattachRes && reattachRes.ok && reattachRes.body && runSeq === state.sessionSwitchSeq) {
                streamResult = await consumeNdjsonStream(reattachRes, assistant, runSeq, prompt, userTurn);
            }
        }
        if (runSeq === state.sessionSwitchSeq) {
            if (!streamResult.receivedTerminal) {
                assistant.addInterrupted('Causyne\u2019s response was interrupted.', prompt, true);
            }
            assistant.finish();
            announceStatus('Response complete.');
            if (dom.appEl.classList.contains('studio-open')) {
                if (isStudioTabVisible('files'))
                    void loadFiles(state.currentDir, dom.fileFilterEl.value || '');
                if (isStudioTabVisible('diff'))
                    void loadDiff();
            }
        }
    }
    catch (err) {
        const isAbort = err instanceof Error && err.name === 'AbortError';
        if (runSeq === state.sessionSwitchSeq && !isAbort) {
            assistant.addInterrupted('Causyne\u2019s response was interrupted.', prompt, true);
        }
        assistant.finish();
    }
    finally {
        if (state.activeController === controller) {
            state.activeController = null;
            state.activeTurn = null;
            state.activePrompt = '';
            setLiveness(false, '');
            syncPermissionPresetLock(false);
            updateComposerMetrics();
        }
        void loadSessions();
        void loadCheckpoints();
    }
}

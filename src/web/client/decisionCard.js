const SVG_NS = 'http://www.w3.org/2000/svg';
function createCheckSvg() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M3.5 8.5l3 3 6-6.5');
    svg.appendChild(path);
    return svg;
}
function formatKindLabel(kind) {
    const clean = String(kind || '').trim().toLowerCase();
    if (clean === 'architecture')
        return 'Architecture';
    if (clean === 'product')
        return 'Product';
    if (clean === 'data')
        return 'Data';
    if (clean === 'security')
        return 'Security';
    if (clean === 'workflow')
        return 'Workflow';
    return 'Decision';
}
function normalizeOptions(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    for (let i = 0; i < raw.length && i < 6; i += 1) {
        const item = raw[i];
        if (!item || typeof item !== 'object')
            continue;
        const label = String(item.label || item.id || '').trim();
        if (!label)
            continue;
        out.push({
            id: String(item.id || `option-${i + 1}`).trim(),
            label,
            description: String(item.description || '').trim(),
            recommended: item.recommended === true
        });
    }
    return out;
}
function normalizeQuestions(reqObj) {
    const rawQuestions = Array.isArray(reqObj.questions) && reqObj.questions.length > 0
        ? reqObj.questions
        : [{
                id: reqObj.id || 'q-1',
                ...(reqObj.header ? { header: reqObj.header } : {}),
                ...(reqObj.question ? { question: reqObj.question } : {}),
                ...(reqObj.reason ? { reason: reqObj.reason } : {}),
                ...(reqObj.multiSelect !== undefined ? { multiSelect: reqObj.multiSelect } : {}),
                ...(reqObj.allowCustom !== undefined ? { allowCustom: reqObj.allowCustom } : {}),
                ...(reqObj.options ? { options: reqObj.options } : {})
            }];
    return rawQuestions.slice(0, 4).map((q, idx) => ({
        id: String(q.id || `q-${idx + 1}`),
        header: String(q.header || reqObj.header || '').trim(),
        question: String(q.question || reqObj.question || 'Choose how to proceed:').trim(),
        reason: String(q.reason || reqObj.reason || '').trim(),
        multiSelect: q.multiSelect === true,
        allowCustom: q.allowCustom !== false,
        options: normalizeOptions(q.options)
    }));
}
function isEditableElement(target) {
    if (!(target instanceof HTMLElement))
        return false;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')
        return true;
    return target.isContentEditable;
}
export function formatMultiStepDecisionSummary(questions, answers) {
    const parts = [];
    for (let i = 0; i < answers.length; i += 1) {
        const a = answers[i];
        if (!a || a.skipped || !a.label)
            continue;
        const heading = questions[i]?.header?.trim() || `Q${i + 1}`;
        parts.push(`${heading}: ${a.label}`);
    }
    return parts.join(' | ');
}
export function mountDecisionCard(reqObj, onSubmit) {
    const requestId = String(reqObj.id || `dec-${Date.now()}`);
    const kindLabel = formatKindLabel(reqObj.kind);
    const questions = normalizeQuestions(reqObj);
    const drafts = questions.map(() => ({
        selectedIds: [],
        otherOpen: false,
        otherText: '',
        skipped: false
    }));
    let activeStep = 0;
    let focusedIndex = 0;
    let settled = false;
    let submitting = false;
    const root = document.createElement('div');
    root.className = 'decision-card';
    root.dataset.requestId = requestId;
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', questions[0]?.header || kindLabel);
    const isMultiStep = questions.length > 1;
    function buildAnswerForStep(stepIdx) {
        const q = questions[stepIdx];
        const d = drafts[stepIdx];
        const customTrimmed = d.otherText.trim();
        const chosenOptions = q.options.filter((opt) => d.selectedIds.includes(opt.id));
        if (d.skipped) {
            return {
                questionId: q.id,
                question: q.question,
                optionId: null,
                selectedOptionIds: [],
                label: '',
                custom: false,
                skipped: true
            };
        }
        if (q.multiSelect) {
            const parts = chosenOptions.map((o) => o.label);
            if (customTrimmed)
                parts.push(customTrimmed);
            return {
                questionId: q.id,
                question: q.question,
                optionId: chosenOptions[0]?.id ?? null,
                selectedOptionIds: chosenOptions.map((o) => o.id),
                label: parts.join('; '),
                custom: Boolean(customTrimmed),
                skipped: parts.length === 0
            };
        }
        if (customTrimmed && (d.otherOpen || chosenOptions.length === 0)) {
            return {
                questionId: q.id,
                question: q.question,
                optionId: null,
                selectedOptionIds: [],
                label: customTrimmed,
                custom: true,
                skipped: false
            };
        }
        const picked = chosenOptions[0];
        if (picked) {
            return {
                questionId: q.id,
                question: q.question,
                optionId: picked.id,
                selectedOptionIds: [picked.id],
                label: picked.label,
                custom: false,
                skipped: false
            };
        }
        return {
            questionId: q.id,
            question: q.question,
            optionId: null,
            selectedOptionIds: [],
            label: '',
            custom: false,
            skipped: true
        };
    }
    function hasValidAnswer(stepIdx) {
        const built = buildAnswerForStep(stepIdx);
        return !built.skipped && Boolean(built.label.trim());
    }
    function renderSettled(answer) {
        root.classList.add('is-settled');
        root.textContent = '';
        const wrap = document.createElement('div');
        wrap.className = 'decision-settled';
        const left = document.createElement('div');
        left.className = 'decision-settled-head';
        const iconWrap = document.createElement('span');
        const isSkipped = !answer || answer.skipped === true || !String(answer.label || '').trim();
        iconWrap.className = `decision-settled-icon${isSkipped ? ' is-skipped' : ''}`;
        iconWrap.setAttribute('aria-hidden', 'true');
        if (isSkipped) {
            iconWrap.textContent = '–';
        }
        else {
            iconWrap.appendChild(createCheckSvg());
        }
        left.appendChild(iconWrap);
        const badge = document.createElement('span');
        badge.className = 'cui-badge cui-badge-neutral';
        badge.textContent = questions[0]?.header || kindLabel;
        left.appendChild(badge);
        const summary = document.createElement('span');
        summary.className = 'decision-settled-answer';
        if (isSkipped) {
            summary.textContent = 'Skipped';
            summary.classList.add('is-skipped');
        }
        else {
            summary.textContent = String(answer?.label || '').trim();
        }
        left.appendChild(summary);
        wrap.appendChild(left);
        const qText = questions[0]?.question || '';
        if (qText) {
            const qSub = document.createElement('div');
            qSub.className = 'decision-settled-q';
            qSub.textContent = isMultiStep ? `${questions.length} decisions confirmed` : qText;
            wrap.appendChild(qSub);
        }
        root.appendChild(wrap);
    }
    function cleanupKeyListener() {
        document.removeEventListener('keydown', onDocumentKeyDown);
    }
    async function finalizeSubmission(skippedAll) {
        if (settled || submitting)
            return;
        submitting = true;
        cleanupKeyListener();
        let payload;
        if (skippedAll) {
            payload = {
                requestId,
                optionId: null,
                selectedOptionIds: [],
                label: '',
                custom: false,
                skipped: true
            };
        }
        else if (!isMultiStep) {
            const single = buildAnswerForStep(0);
            payload = {
                requestId,
                optionId: single.optionId,
                selectedOptionIds: single.selectedOptionIds,
                label: single.label,
                custom: single.custom,
                skipped: single.skipped
            };
        }
        else {
            const allAnswers = questions.map((_, idx) => buildAnswerForStep(idx));
            const summaryLabel = formatMultiStepDecisionSummary(questions, allAnswers);
            const firstAnswered = allAnswers.find((a) => !a.skipped && a.label);
            payload = {
                requestId,
                optionId: firstAnswered?.optionId ?? null,
                selectedOptionIds: allAnswers.flatMap((a) => a.selectedOptionIds),
                label: summaryLabel,
                custom: allAnswers.some((a) => a.custom),
                skipped: summaryLabel.length === 0,
                answers: allAnswers
            };
        }
        settled = true;
        renderSettled({
            requestId,
            optionId: payload.optionId,
            ...(payload.selectedOptionIds ? { selectedOptionIds: payload.selectedOptionIds } : {}),
            label: payload.label,
            custom: payload.custom,
            ...(payload.skipped ? { skipped: true } : {})
        });
        try {
            await onSubmit(payload);
        }
        catch {
            // keep settled UI even if network fails cleanly
        }
    }
    function selectOption(stepIdx, opt) {
        if (settled || submitting)
            return;
        const q = questions[stepIdx];
        const d = drafts[stepIdx];
        d.skipped = false;
        if (q.multiSelect) {
            const exists = d.selectedIds.includes(opt.id);
            d.selectedIds = exists
                ? d.selectedIds.filter((id) => id !== opt.id)
                : [...d.selectedIds, opt.id];
            renderActive();
            return;
        }
        d.selectedIds = [opt.id];
        d.otherOpen = false;
        d.otherText = '';
        if (isMultiStep && stepIdx < questions.length - 1) {
            activeStep += 1;
            focusedIndex = 0;
            renderActive();
            return;
        }
        void finalizeSubmission(false);
    }
    function activateOther(stepIdx) {
        if (settled || submitting)
            return;
        const q = questions[stepIdx];
        const d = drafts[stepIdx];
        d.skipped = false;
        if (!q.multiSelect) {
            d.selectedIds = [];
        }
        d.otherOpen = true;
        focusedIndex = q.options.length;
        renderActive(true);
    }
    function submitOther(stepIdx) {
        if (settled || submitting)
            return;
        const d = drafts[stepIdx];
        const trimmed = d.otherText.trim();
        if (!trimmed)
            return;
        d.skipped = false;
        if (isMultiStep && stepIdx < questions.length - 1) {
            activeStep += 1;
            focusedIndex = 0;
            renderActive();
            return;
        }
        void finalizeSubmission(false);
    }
    function onDocumentKeyDown(ev) {
        if (settled || submitting || !root.isConnected) {
            cleanupKeyListener();
            return;
        }
        if (ev.isComposing || ev.metaKey || ev.ctrlKey || ev.altKey)
            return;
        if (isEditableElement(ev.target))
            return;
        // Only respond if this is the most recent active decision card in the thread.
        const activeCards = document.querySelectorAll('.decision-card:not(.is-settled)');
        if (activeCards.length > 0 && activeCards[activeCards.length - 1] !== root)
            return;
        const q = questions[activeStep];
        const totalChoices = q.options.length + (q.allowCustom ? 1 : 0);
        if (totalChoices <= 0)
            return;
        if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            focusedIndex = (focusedIndex + 1) % totalChoices;
            renderActive();
            return;
        }
        if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            focusedIndex = (focusedIndex - 1 + totalChoices) % totalChoices;
            renderActive();
            return;
        }
        if (ev.key === 'Escape') {
            ev.preventDefault();
            void finalizeSubmission(true);
            return;
        }
        if (/^[1-9]$/.test(ev.key)) {
            const idx = Number.parseInt(ev.key, 10) - 1;
            if (idx >= 0 && idx < q.options.length) {
                ev.preventDefault();
                focusedIndex = idx;
                selectOption(activeStep, q.options[idx]);
            }
            else if (q.allowCustom && idx === q.options.length) {
                ev.preventDefault();
                activateOther(activeStep);
            }
            return;
        }
        if (ev.key === 'Enter') {
            ev.preventDefault();
            if (focusedIndex < q.options.length) {
                selectOption(activeStep, q.options[focusedIndex]);
            }
            else if (q.allowCustom && focusedIndex === q.options.length) {
                activateOther(activeStep);
            }
        }
    }
    function renderActive(focusOtherInput = false) {
        if (settled)
            return;
        const q = questions[activeStep];
        const d = drafts[activeStep];
        const totalChoices = q.options.length + (q.allowCustom ? 1 : 0);
        if (focusedIndex >= totalChoices)
            focusedIndex = 0;
        root.textContent = '';
        // 1. Header row: kind pill + header title + multi-step counter
        const head = document.createElement('div');
        head.className = 'decision-head';
        const headLeft = document.createElement('div');
        headLeft.className = 'decision-head-left';
        const kindPill = document.createElement('span');
        kindPill.className = 'cui-badge cui-badge-lime decision-kind-pill';
        const dot = document.createElement('span');
        dot.className = 'cui-badge-dot';
        dot.setAttribute('aria-hidden', 'true');
        kindPill.appendChild(dot);
        const kindTxt = document.createElement('span');
        kindTxt.textContent = kindLabel;
        kindPill.appendChild(kindTxt);
        headLeft.appendChild(kindPill);
        if (q.header && q.header.toLowerCase() !== kindLabel.toLowerCase()) {
            const titleSpan = document.createElement('span');
            titleSpan.className = 'decision-header-title';
            titleSpan.textContent = q.header;
            headLeft.appendChild(titleSpan);
        }
        head.appendChild(headLeft);
        if (isMultiStep) {
            const stepPill = document.createElement('span');
            stepPill.className = 'cui-badge cui-badge-neutral decision-step-badge';
            stepPill.textContent = `${activeStep + 1} of ${questions.length}`;
            head.appendChild(stepPill);
        }
        root.appendChild(head);
        // 2. Question prompt + optional durable-consequence reason
        const qBlock = document.createElement('div');
        qBlock.className = 'decision-prompt-block';
        const qEl = document.createElement('div');
        qEl.className = 'decision-q';
        qEl.textContent = q.question;
        qBlock.appendChild(qEl);
        if (q.reason) {
            const reasonEl = document.createElement('div');
            reasonEl.className = 'decision-reason';
            reasonEl.textContent = q.reason;
            qBlock.appendChild(reasonEl);
        }
        root.appendChild(qBlock);
        // 3. Numbered Choice Cards (options 1..N + always-available "Other" card)
        const optsWrap = document.createElement('div');
        optsWrap.className = 'decision-options';
        optsWrap.setAttribute('role', q.multiSelect ? 'group' : 'radiogroup');
        optsWrap.setAttribute('aria-label', q.question);
        const choiceCards = [];
        const syncFocusedCard = (nextIdx) => {
            if (focusedIndex === nextIdx)
                return;
            focusedIndex = nextIdx;
            choiceCards.forEach((card, cardIdx) => {
                card.classList.toggle('is-focused', cardIdx === nextIdx);
            });
        };
        for (let idx = 0; idx < q.options.length; idx += 1) {
            const opt = q.options[idx];
            const isSelected = d.selectedIds.includes(opt.id);
            const isFocused = focusedIndex === idx;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = [
                'decision-opt-btn',
                isSelected ? 'is-selected' : '',
                isFocused ? 'is-focused' : ''
            ].filter(Boolean).join(' ');
            btn.setAttribute('role', q.multiSelect ? 'checkbox' : 'radio');
            btn.setAttribute('aria-checked', isSelected ? 'true' : 'false');
            btn.dataset.optionId = opt.id;
            const keycap = document.createElement('span');
            keycap.className = `decision-keycap${isSelected ? ' is-selected' : ''}`;
            if (q.multiSelect && isSelected) {
                keycap.appendChild(createCheckSvg());
            }
            else {
                keycap.textContent = String(idx + 1);
            }
            btn.appendChild(keycap);
            const content = document.createElement('span');
            content.className = 'decision-opt-content';
            const topRow = document.createElement('span');
            topRow.className = 'decision-opt-top';
            const lbl = document.createElement('span');
            lbl.className = 'decision-opt-label';
            lbl.textContent = opt.label;
            topRow.appendChild(lbl);
            if (opt.recommended) {
                const rec = document.createElement('span');
                rec.className = 'cui-badge cui-badge-lime decision-rec-pill';
                rec.textContent = 'Recommended';
                topRow.appendChild(rec);
            }
            content.appendChild(topRow);
            if (opt.description) {
                const desc = document.createElement('span');
                desc.className = 'decision-opt-desc';
                desc.textContent = opt.description;
                content.appendChild(desc);
            }
            btn.appendChild(content);
            btn.addEventListener('mouseenter', () => syncFocusedCard(idx));
            btn.addEventListener('click', () => {
                focusedIndex = idx;
                selectOption(activeStep, opt);
            });
            choiceCards.push(btn);
            optsWrap.appendChild(btn);
        }
        // 4. "Other" choice card (automatically appended as last numbered option)
        let otherInputEl = null;
        if (q.allowCustom) {
            const otherIdx = q.options.length;
            const isOtherFocused = focusedIndex === otherIdx;
            const otherWrap = document.createElement('div');
            otherWrap.className = [
                'decision-other-card',
                d.otherOpen ? 'is-expanded' : '',
                isOtherFocused ? 'is-focused' : ''
            ].filter(Boolean).join(' ');
            const otherTrigger = document.createElement('button');
            otherTrigger.type = 'button';
            otherTrigger.className = 'decision-other-trigger';
            otherTrigger.setAttribute('aria-expanded', d.otherOpen ? 'true' : 'false');
            otherTrigger.dataset.optionId = '__other__';
            const otherKeycap = document.createElement('span');
            otherKeycap.className = `decision-keycap${d.otherOpen ? ' is-selected' : ''}`;
            otherKeycap.textContent = String(otherIdx + 1);
            otherTrigger.appendChild(otherKeycap);
            const otherContent = document.createElement('span');
            otherContent.className = 'decision-opt-content';
            const otherTop = document.createElement('span');
            otherTop.className = 'decision-opt-top';
            const otherLbl = document.createElement('span');
            otherLbl.className = 'decision-opt-label';
            otherLbl.textContent = 'Other';
            otherTop.appendChild(otherLbl);
            otherContent.appendChild(otherTop);
            const otherDesc = document.createElement('span');
            otherDesc.className = 'decision-opt-desc';
            otherDesc.textContent = 'Type your own direction, constraints, or custom answer';
            otherContent.appendChild(otherDesc);
            otherTrigger.appendChild(otherContent);
            otherTrigger.addEventListener('mouseenter', () => syncFocusedCard(otherIdx));
            otherTrigger.addEventListener('click', () => {
                if (d.otherOpen) {
                    otherInputEl?.focus();
                    return;
                }
                activateOther(activeStep);
            });
            choiceCards.push(otherWrap);
            otherWrap.appendChild(otherTrigger);
            if (d.otherOpen) {
                const inputRow = document.createElement('div');
                inputRow.className = 'decision-other-panel';
                const input = document.createElement('input');
                input.type = 'text';
                input.className = 'decision-custom-input';
                input.placeholder = 'Describe what Causyne should do instead...';
                input.value = d.otherText;
                input.maxLength = 400;
                otherInputEl = input;
                const sendBtn = document.createElement('button');
                sendBtn.type = 'button';
                sendBtn.className = 'cui-btn cui-btn-primary cui-btn-sm decision-other-submit';
                sendBtn.textContent = isMultiStep && activeStep < questions.length - 1 ? 'Next' : 'Submit';
                sendBtn.disabled = !d.otherText.trim();
                input.addEventListener('input', () => {
                    d.otherText = input.value;
                    sendBtn.disabled = !d.otherText.trim();
                });
                input.addEventListener('keydown', (e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter' && !e.isComposing) {
                        e.preventDefault();
                        submitOther(activeStep);
                    }
                    else if (e.key === 'Escape') {
                        e.preventDefault();
                        d.otherOpen = false;
                        renderActive();
                    }
                });
                sendBtn.addEventListener('click', () => submitOther(activeStep));
                inputRow.appendChild(input);
                if (!q.multiSelect)
                    inputRow.appendChild(sendBtn);
                otherWrap.appendChild(inputRow);
            }
            optsWrap.appendChild(otherWrap);
        }
        root.appendChild(optsWrap);
        // 5. Footer: keyboard hint + navigation / skip / multi-select submit
        const footer = document.createElement('div');
        footer.className = 'decision-footer';
        const hint = document.createElement('span');
        hint.className = 'decision-hint';
        hint.textContent = totalChoices > 1
            ? `Keys 1-${totalChoices} to choose · Esc to skip`
            : 'Enter to confirm · Esc to skip';
        footer.appendChild(hint);
        const actions = document.createElement('div');
        actions.className = 'decision-footer-actions';
        if (isMultiStep && activeStep > 0) {
            const backBtn = document.createElement('button');
            backBtn.type = 'button';
            backBtn.className = 'cui-btn cui-btn-ghost cui-btn-sm';
            backBtn.textContent = 'Back';
            backBtn.addEventListener('click', () => {
                activeStep = Math.max(0, activeStep - 1);
                focusedIndex = 0;
                renderActive();
            });
            actions.appendChild(backBtn);
        }
        const skipBtn = document.createElement('button');
        skipBtn.type = 'button';
        skipBtn.className = 'cui-btn cui-btn-ghost cui-btn-sm decision-skip-btn';
        skipBtn.textContent = 'Skip';
        skipBtn.addEventListener('click', () => {
            if (isMultiStep && activeStep < questions.length - 1) {
                d.skipped = true;
                activeStep += 1;
                focusedIndex = 0;
                renderActive();
                return;
            }
            void finalizeSubmission(true);
        });
        actions.appendChild(skipBtn);
        if (q.multiSelect || (isMultiStep && hasValidAnswer(activeStep))) {
            const confirmBtn = document.createElement('button');
            confirmBtn.type = 'button';
            confirmBtn.className = 'cui-btn cui-btn-primary cui-btn-sm';
            confirmBtn.textContent = isMultiStep && activeStep < questions.length - 1 ? 'Next' : 'Confirm';
            confirmBtn.disabled = !hasValidAnswer(activeStep);
            confirmBtn.addEventListener('click', () => {
                if (isMultiStep && activeStep < questions.length - 1) {
                    activeStep += 1;
                    focusedIndex = 0;
                    renderActive();
                    return;
                }
                void finalizeSubmission(false);
            });
            actions.appendChild(confirmBtn);
        }
        footer.appendChild(actions);
        root.appendChild(footer);
        if (focusOtherInput && otherInputEl) {
            otherInputEl.focus();
        }
    }
    document.addEventListener('keydown', onDocumentKeyDown);
    renderActive();
    return {
        root,
        requestId,
        settle(answer) {
            if (settled)
                return;
            settled = true;
            cleanupKeyListener();
            renderSettled(answer);
        },
        dispose() {
            cleanupKeyListener();
        }
    };
}

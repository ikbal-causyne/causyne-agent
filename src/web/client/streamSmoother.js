function solveBarrierBisect(fn, lo, hi) {
    if (lo >= hi)
        return hi;
    let a = lo;
    let b = hi;
    if (fn(a) >= 0)
        return a;
    if (fn(b) <= 0)
        return b;
    for (let k = 0; k < 22 && (b - a) > 0.05; k += 1) {
        const mid = (a + b) * 0.5;
        if (fn(mid) <= 0)
            a = mid;
        else
            b = mid;
    }
    return a;
}
function snapToWordBoundary(text, fromLen, rawNext, total) {
    const clamped = Math.min(total, Math.max(fromLen + 1, rawNext));
    if (clamped >= total)
        return total;
    const maxLookahead = Math.min(total, clamped + 10);
    for (let i = clamped; i < maxLookahead; i += 1) {
        const ch = text[i];
        if (ch === ' ' || ch === '\n' || ch === '\t') {
            return i + 1;
        }
    }
    return clamped;
}
export function createStreamSmoother(onRender) {
    let fullText = '';
    let shownLen = 0;
    let vel = 180;
    let lastT = 0;
    let startMs = 0;
    let wasIdle = true;
    let lastRenderedText = '';
    let lastRenderedStreaming = null;
    const arrivals = [[-9999, 0]];
    let done = false;
    let rafId = 0;
    const alpha = 0.9;
    const gamma = 1e-5;
    const reducedMotion = Boolean(typeof window !== 'undefined'
        && window.matchMedia
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    function emitRender(visibleText, isStreaming, len) {
        if (visibleText === lastRenderedText && isStreaming === lastRenderedStreaming)
            return;
        lastRenderedText = visibleText;
        lastRenderedStreaming = isStreaming;
        onRender(visibleText, isStreaming, len);
    }
    function step() {
        rafId = 0;
        const total = fullText.length;
        if (reducedMotion || total === 0) {
            shownLen = total;
            wasIdle = true;
            emitRender(fullText, !done, shownLen);
            return;
        }
        if (shownLen >= total) {
            wasIdle = true;
            if (done)
                emitRender(fullText, false, total);
            return;
        }
        const nowSec = (performance.now() - startMs) / 1000;
        if (wasIdle) {
            lastT = Math.max(0, nowSec - 0.016);
            wasIdle = false;
        }
        // Clamp frame delta to [4ms, 50ms] so network/tool pauses never cause velocity spikes or burst leaps.
        const dt = Math.min(0.05, Math.max(0.004, nowSec - lastT));
        const upper = total + (done ? 140 : 0);
        const lagTarget = 0.92 * nowSec - 0.14;
        let minChars = 0;
        for (let idx = arrivals.length - 1; idx >= 0; idx -= 1) {
            const pair = arrivals[idx];
            if (pair[0] < lagTarget) {
                minChars = pair[1];
                break;
            }
        }
        const lo = Math.max(shownLen, Math.min(total, done ? total : minChars));
        const rawNext = done && (total - shownLen) <= 28
            ? total
            : solveBarrierBisect((x) => {
                const d = (x - shownLen) / dt;
                return 2 * (done ? gamma * 0.01 : gamma) * (1 / dt) * (d - vel)
                    - 1 / Math.max(1e-4, x - lo)
                    + 1 / Math.max(1e-4, upper - x);
            }, lo, upper);
        const nextBoundary = done && rawNext >= total - 4
            ? total
            : snapToWordBoundary(fullText, shownLen, Math.round(rawNext), total);
        const instV = (nextBoundary - shownLen) / dt;
        vel = Math.max(90, Math.min(1800, alpha * vel + (1 - alpha) * instV));
        shownLen = nextBoundary;
        lastT = nowSec;
        emitRender(fullText.slice(0, shownLen), !done || shownLen < total, shownLen);
        if (shownLen < total)
            rafId = window.requestAnimationFrame(step);
        else {
            wasIdle = true;
            if (done)
                emitRender(fullText, false, total);
        }
    }
    function schedule() {
        if (!rafId)
            rafId = window.requestAnimationFrame(step);
    }
    return {
        push(delta) {
            if (!delta)
                return;
            done = false;
            if (!startMs) {
                startMs = performance.now();
                lastT = 0;
            }
            fullText += delta;
            const tSec = (performance.now() - startMs) / 1000;
            arrivals.push([tSec, fullText.length]);
            if (arrivals.length > 120)
                arrivals.shift();
            schedule();
        },
        setFull(text, streaming) {
            const nextFull = String(text || '');
            if (nextFull === fullText && streaming === !done)
                return;
            if (!nextFull.startsWith(fullText)) {
                // Compute longest common prefix so minor sanitization trims never rewind shownLen unnecessarily.
                let common = 0;
                const limit = Math.min(shownLen, nextFull.length, fullText.length);
                while (common < limit && fullText[common] === nextFull[common])
                    common += 1;
                shownLen = Math.min(shownLen, Math.max(common, Math.min(shownLen, nextFull.length)));
            }
            fullText = nextFull;
            if (!streaming) {
                if (rafId) {
                    window.cancelAnimationFrame(rafId);
                    rafId = 0;
                }
                done = true;
                wasIdle = true;
                shownLen = fullText.length;
                emitRender(fullText, false, shownLen);
                return;
            }
            done = false;
            if (!startMs) {
                startMs = performance.now();
                lastT = 0;
            }
            arrivals.push([(performance.now() - startMs) / 1000, fullText.length]);
            if (arrivals.length > 120)
                arrivals.shift();
            schedule();
        },
        flush() {
            done = true;
            wasIdle = true;
            if (rafId) {
                window.cancelAnimationFrame(rafId);
                rafId = 0;
            }
            shownLen = fullText.length;
            emitRender(fullText, false, shownLen);
        },
        getText() {
            return fullText;
        }
    };
}

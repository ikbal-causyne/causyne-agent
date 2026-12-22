/**
 * Causyne Agent — Stateful Streaming Think-Tag Separator
 *
 * Cleanly separates inline `<think>...</think>` reasoning emitted inside
 * `delta.content` by OpenAI-compatible gateways and resold model lanes from
 * visible answer text, using a linear O(n) character/substring state machine
 * (zero backtracking regexes, zero single-pass HTML tag sanitizers).
 *
 * Handles three real-world provider shapes:
 *  1. Paired `<think>...</think>` split across arbitrary SSE chunk boundaries.
 *  2. Unclosed leading `<think>` where a model finishes normally with no text
 *     after the tag (re-emitted as visible text on `flush({ stepCompleted: true })`).
 *  3. Orphan `</think>` where an upstream chat template prefilled `<think>`:
 *     strips literal `</think>` markers and, when `implicitOpen` is armed for
 *     a known-leaking lane, buffers up to `IMPLICIT_OPEN_BUDGET_CHARS` leading
 *     characters to classify content before `</think>` as reasoning.
 */
const OPEN_TAG = '<think>';
const CLOSE_TAG = '</think>';
export const IMPLICIT_OPEN_BUDGET_CHARS = 4_000;
export const MID_PROSE_THINK_BUDGET_CHARS = 1_000;
/**
 * Longest suffix of `text` that is a proper prefix of `OPEN_TAG` or `CLOSE_TAG`
 * (e.g. `"hello<th"` -> 3) so split tags across SSE chunks are never broken.
 */
function pendingTagPrefixLength(text) {
    const maxCheck = Math.min(text.length, CLOSE_TAG.length - 1);
    for (let len = maxCheck; len >= 1; len--) {
        const suffix = text.slice(text.length - len);
        if (OPEN_TAG.startsWith(suffix) || CLOSE_TAG.startsWith(suffix)) {
            return len;
        }
    }
    return 0;
}
/**
 * Pure linear scanner returning visible text with paired `<think>...</think>`
 * blocks and orphan `</think>` markers removed (never uses regex tag stripping).
 */
export function stripInlineThinkBlocksLinear(input) {
    if (!input)
        return '';
    let out = '';
    let cursor = 0;
    while (cursor < input.length) {
        const openIdx = input.indexOf(OPEN_TAG, cursor);
        const closeIdx = input.indexOf(CLOSE_TAG, cursor);
        if (openIdx === -1 && closeIdx === -1) {
            out += input.slice(cursor);
            break;
        }
        if (closeIdx !== -1 && (openIdx === -1 || closeIdx < openIdx)) {
            // Orphan closing tag: keep surrounding prose, drop marker.
            out += input.slice(cursor, closeIdx);
            cursor = closeIdx + CLOSE_TAG.length;
            continue;
        }
        // Found `<think>`
        out += input.slice(cursor, openIdx);
        const endIdx = input.indexOf(CLOSE_TAG, openIdx + OPEN_TAG.length);
        if (endIdx === -1) {
            // Unclosed think block at tail
            break;
        }
        cursor = endIdx + CLOSE_TAG.length;
    }
    return out;
}
export class ThinkTagStream {
    mode;
    pending = '';
    holdBuffer = '';
    headThinkBuffer = '';
    emittedVisibleText = false;
    leakedOrphanClose = false;
    constructor(options = {}) {
        this.mode = options.implicitOpen ? 'implicit-hold' : 'text';
    }
    get detectedLaneLeak() {
        return this.leakedOrphanClose;
    }
    push(chunk) {
        if (!chunk)
            return [];
        const out = [];
        this.pending += chunk;
        while (this.pending.length > 0) {
            if (this.mode === 'implicit-hold') {
                const closeIdx = this.pending.indexOf(CLOSE_TAG);
                if (closeIdx !== -1) {
                    this.leakedOrphanClose = true;
                    const reasoningText = this.holdBuffer + this.pending.slice(0, closeIdx);
                    this.holdBuffer = '';
                    this.pending = this.pending.slice(closeIdx + CLOSE_TAG.length);
                    this.mode = 'text';
                    if (reasoningText)
                        out.push({ type: 'reasoning', text: reasoningText });
                    continue;
                }
                const openIdx = this.pending.indexOf(OPEN_TAG);
                if (openIdx !== -1) {
                    const leading = this.holdBuffer + this.pending.slice(0, openIdx);
                    this.holdBuffer = '';
                    this.pending = this.pending.slice(openIdx + OPEN_TAG.length);
                    if (leading.trim().length > 0) {
                        this.emittedVisibleText = true;
                        out.push({ type: 'text', text: leading });
                        this.mode = 'mid-think-hold';
                    }
                    else {
                        this.mode = 'head-think';
                    }
                    continue;
                }
                const keep = pendingTagPrefixLength(this.pending);
                const safe = this.pending.slice(0, this.pending.length - keep);
                this.pending = this.pending.slice(this.pending.length - keep);
                this.holdBuffer += safe;
                if (this.holdBuffer.length >= IMPLICIT_OPEN_BUDGET_CHARS) {
                    const released = this.holdBuffer;
                    this.holdBuffer = '';
                    this.mode = 'text';
                    this.emittedVisibleText = true;
                    out.push({ type: 'text', text: released });
                }
                break;
            }
            if (this.mode === 'head-think') {
                const closeIdx = this.pending.indexOf(CLOSE_TAG);
                if (closeIdx !== -1) {
                    const reasoningPart = this.pending.slice(0, closeIdx);
                    this.pending = this.pending.slice(closeIdx + CLOSE_TAG.length);
                    this.headThinkBuffer = '';
                    this.mode = 'text';
                    if (reasoningPart)
                        out.push({ type: 'reasoning', text: reasoningPart });
                    continue;
                }
                const keep = pendingTagPrefixLength(this.pending);
                const safe = this.pending.slice(0, this.pending.length - keep);
                this.pending = this.pending.slice(this.pending.length - keep);
                if (safe) {
                    this.headThinkBuffer += safe;
                    out.push({ type: 'reasoning', text: safe });
                }
                break;
            }
            if (this.mode === 'mid-think-hold') {
                const closeIdx = this.pending.indexOf(CLOSE_TAG);
                if (closeIdx !== -1) {
                    const reasoningPart = this.holdBuffer + this.pending.slice(0, closeIdx);
                    this.holdBuffer = '';
                    this.pending = this.pending.slice(closeIdx + CLOSE_TAG.length);
                    this.mode = 'text';
                    if (reasoningPart)
                        out.push({ type: 'reasoning', text: reasoningPart });
                    continue;
                }
                const keep = pendingTagPrefixLength(this.pending);
                const safe = this.pending.slice(0, this.pending.length - keep);
                this.pending = this.pending.slice(this.pending.length - keep);
                this.holdBuffer += safe;
                if (this.holdBuffer.length >= MID_PROSE_THINK_BUDGET_CHARS) {
                    // Literal prose quoting `<think>` mid-answer — release verbatim as text.
                    const released = OPEN_TAG + this.holdBuffer;
                    this.holdBuffer = '';
                    this.mode = 'text';
                    this.emittedVisibleText = true;
                    out.push({ type: 'text', text: released });
                }
                break;
            }
            // mode === 'text'
            const openIdx = this.pending.indexOf(OPEN_TAG);
            const closeIdx = this.pending.indexOf(CLOSE_TAG);
            if (closeIdx !== -1 && (openIdx === -1 || closeIdx < openIdx)) {
                this.leakedOrphanClose = true;
                const before = this.pending.slice(0, closeIdx);
                this.pending = this.pending.slice(closeIdx + CLOSE_TAG.length);
                if (before) {
                    if (before.trim().length > 0)
                        this.emittedVisibleText = true;
                    out.push({ type: 'text', text: before });
                }
                continue;
            }
            if (openIdx !== -1) {
                const before = this.pending.slice(0, openIdx);
                this.pending = this.pending.slice(openIdx + OPEN_TAG.length);
                if (before) {
                    if (before.trim().length > 0)
                        this.emittedVisibleText = true;
                    out.push({ type: 'text', text: before });
                }
                this.mode = this.emittedVisibleText ? 'mid-think-hold' : 'head-think';
                continue;
            }
            const keep = pendingTagPrefixLength(this.pending);
            const safe = this.pending.slice(0, this.pending.length - keep);
            this.pending = this.pending.slice(this.pending.length - keep);
            if (safe) {
                if (safe.trim().length > 0)
                    this.emittedVisibleText = true;
                out.push({ type: 'text', text: safe });
            }
            break;
        }
        return out;
    }
    flush(options = {}) {
        const out = [];
        const tail = this.pending;
        this.pending = '';
        if (this.mode === 'implicit-hold') {
            const text = this.holdBuffer + tail;
            this.holdBuffer = '';
            this.mode = 'text';
            if (text) {
                this.emittedVisibleText = true;
                out.push({ type: 'text', text });
            }
            return out;
        }
        if (this.mode === 'mid-think-hold') {
            const text = OPEN_TAG + this.holdBuffer + tail;
            this.holdBuffer = '';
            this.mode = 'text';
            if (text) {
                this.emittedVisibleText = true;
                out.push({ type: 'text', text });
            }
            return out;
        }
        if (this.mode === 'head-think') {
            const fullThought = this.headThinkBuffer + tail;
            this.headThinkBuffer = '';
            this.mode = 'text';
            if (options.stepCompleted && !this.emittedVisibleText && fullThought.trim().length > 0) {
                // Model completed normally with an unclosed leading think block and no
                // answer after it: emit as visible text so the user does not see silence.
                this.emittedVisibleText = true;
                out.push({ type: 'text', text: fullThought });
            }
            else if (tail) {
                out.push({ type: 'reasoning', text: tail });
            }
            return out;
        }
        if (tail) {
            if (tail.trim().length > 0)
                this.emittedVisibleText = true;
            out.push({ type: 'text', text: tail });
        }
        return out;
    }
}

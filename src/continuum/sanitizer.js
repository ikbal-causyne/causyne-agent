// Sanitizer for cross-agent prompt wrappers and verbose tool dumps.
// Authorship: Strict TypeScript (Causyne Agent).
/** Strip bulky system wrapper tags and metadata blocks from user prompt. */
export function cleanUserText(text) {
    if (!text)
        return '';
    let str = String(text);
    str = str.replace(/<\/?USER_REQUEST>/gi, '');
    if (/<ADDITIONAL_METADATA>/i.test(str)) {
        str = str.split(/<ADDITIONAL_METADATA>/i)[0] || '';
    }
    if (/<environment_context>/i.test(str)) {
        const parts = str.split(/<\/environment_context>/i);
        if (parts.length > 1) {
            str = parts.slice(1).join('\n');
        }
    }
    if (/<causyne_universal_skills>/i.test(str)) {
        const parts = str.split(/<\/causyne_universal_skills>/i);
        if (parts.length > 1) {
            str = parts.slice(1).join('\n');
        }
    }
    if (str.includes('## My request:')) {
        const parts = str.split('## My request:');
        if (parts.length > 1) {
            str = parts.slice(1).join('\n');
        }
    }
    // Remove common internal system instruction blocks if embedded inside user turn
    str = str.replace(/\[System Instructions\][\s\S]*?(?=\[User\]|\n\n[a-zA-Z0-9]|$)/gi, '');
    const lines = str
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line.length > 0);
    return lines.join('\n').trim();
}
/** Summarize and truncate excessive tool dump text while preserving answer & rationale. */
export function cleanAssistantText(text, maxChars = 2000) {
    if (!text)
        return '';
    const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 2000;
    if (limit === 0)
        return '';
    const str = String(text).trim();
    const chars = Array.from(str);
    if (chars.length <= limit) {
        return str;
    }
    if (limit === 1) {
        return chars[0] ?? '';
    }
    const fullMarker = '\n\n... [output condensed for context efficiency] ...\n\n';
    const marker = limit > fullMarker.length + 1 ? fullMarker : '…';
    const remaining = limit - marker.length;
    const head = Math.ceil(remaining / 2);
    const tail = remaining - head;
    return chars.slice(0, head).join('') + marker + (tail > 0 ? chars.slice(-tail).join('') : '');
}
/** Extract a clean, meaningful title from the first user request. */
export function deriveSessionTitle(firstPrompt, fallback = 'Untitled Session') {
    const clean = cleanUserText(firstPrompt).replace(/\s+/g, ' ').trim();
    if (!clean)
        return fallback;
    const characters = Array.from(clean);
    return characters.length > 60 ? `${characters.slice(0, 57).join('')}…` : clean;
}

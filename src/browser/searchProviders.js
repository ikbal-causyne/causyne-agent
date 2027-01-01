import { isIP } from 'node:net';
import { isPrivateAddress } from './urlPolicy.js';
const MAX_PROVIDER_BYTES = 2 * 1024 * 1024;
const MAX_RESULT_URL_LENGTH = 4_096;
const MAX_RESULTS = 10;
const SEARCH_TIMEOUT_MS = 15_000;
function decodeEntities(value) {
    const named = { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"' };
    return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity) => {
        const normalized = entity.toLowerCase();
        if (normalized.startsWith('#')) {
            const point = normalized.startsWith('#x')
                ? Number.parseInt(normalized.slice(2), 16)
                : Number.parseInt(normalized.slice(1), 10);
            return Number.isInteger(point) && point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
                ? String.fromCodePoint(point) : full;
        }
        return Object.hasOwn(named, normalized) ? named[normalized] : full;
    });
}
function stripMarkupLinear(input) {
    // Unwrap CDATA markers iteratively without single-pass tag regexes (CodeQL-safe).
    let text = input;
    let cdataStart = text.indexOf('<![CDATA[');
    while (cdataStart !== -1) {
        const cdataEnd = text.indexOf(']]>', cdataStart + 9);
        if (cdataEnd === -1)
            break;
        text = text.slice(0, cdataStart) + text.slice(cdataStart + 9, cdataEnd) + text.slice(cdataEnd + 3);
        cdataStart = text.indexOf('<![CDATA[');
    }
    const out = [];
    let inTag = false;
    let quote = null;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inTag) {
            if (quote) {
                if (ch === quote)
                    quote = null;
            }
            else if (ch === '"' || ch === "'") {
                quote = ch;
            }
            else if (ch === '>') {
                inTag = false;
                out.push(' ');
            }
        }
        else if (ch === '<') {
            inTag = true;
            quote = null;
        }
        else {
            out.push(ch);
        }
    }
    return out.join('');
}
function cleanMarkup(value) {
    // Strip tags linearly, decode HTML entities, then strip any newly revealed angle brackets.
    const stripped = stripMarkupLinear(decodeEntities(stripMarkupLinear(value)));
    return stripped
        .replace(/[<>]/g, ' ')
        .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}
export function publicResultUrl(value) {
    try {
        if (value.length > MAX_RESULT_URL_LENGTH)
            return null;
        const parsed = new URL(decodeEntities(value));
        if (parsed.href.length > MAX_RESULT_URL_LENGTH || !['http:', 'https:'].includes(parsed.protocol))
            return null;
        const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
        if (parsed.username || parsed.password || host === 'localhost' ||
            host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') ||
            host.endsWith('.invalid') || host.endsWith('.test') || host.endsWith('.example') ||
            host.endsWith('.onion') || host === 'localhost.localdomain' ||
            (isIP(host) !== 0 && isPrivateAddress(host)))
            return null;
        if (/(^|\.)(bing|duckduckgo)\.com$/i.test(parsed.hostname))
            return null;
        return parsed.href;
    }
    catch {
        return null;
    }
}
export function parseBingRss(xml) {
    const results = [];
    const seen = new Set();
    for (const item of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
        const body = item[1] ?? '';
        const title = cleanMarkup(body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
        const url = publicResultUrl(cleanMarkup(body.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? ''));
        const snippet = cleanMarkup(body.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i)?.[1] ?? '');
        if (!title || !url || seen.has(url))
            continue;
        seen.add(url);
        results.push({ title: title.slice(0, 300), url, snippet: snippet.slice(0, 500), engine: 'bing-rss' });
        if (results.length >= MAX_RESULTS)
            break;
    }
    return results;
}
function findResultAnchorsLinear(html, classPattern) {
    const hits = [];
    const lower = html.toLowerCase();
    let cursor = 0;
    while (cursor < html.length) {
        const start = lower.indexOf('<a', cursor);
        if (start === -1)
            break;
        const afterTag = lower[start + 2] ?? '';
        if (afterTag !== ' ' && afterTag !== '\t' && afterTag !== '\n' && afterTag !== '\r') {
            cursor = start + 2;
            continue;
        }
        const openEnd = html.indexOf('>', start + 2);
        if (openEnd === -1)
            break;
        const attrs = html.slice(start + 2, openEnd);
        const closeStart = lower.indexOf('</a>', openEnd + 1);
        if (closeStart === -1)
            break;
        cursor = closeStart + 4;
        const classMatch = /\bclass\s*=\s*(?:"([^"]{0,512})"|'([^']{0,512})')/i.exec(attrs);
        const classVal = classMatch?.[1] ?? classMatch?.[2] ?? '';
        if (!classPattern.test(classVal))
            continue;
        const hrefMatch = /\bhref\s*=\s*(?:"([^"]{1,4096})"|'([^']{1,4096})')/i.exec(attrs);
        const href = hrefMatch?.[1] ?? hrefMatch?.[2] ?? '';
        if (!href)
            continue;
        hits.push({ index: start, href, innerHtml: html.slice(openEnd + 1, closeStart) });
        if (hits.length >= MAX_RESULTS * 3)
            break;
    }
    return hits;
}
export function parseDuckDuckGoHtml(html) {
    const results = [];
    const seen = new Set();
    const anchors = findResultAnchorsLinear(html, /\bresult__a\b/);
    for (const [index, anchor] of anchors.entries()) {
        let href = decodeEntities(anchor.href);
        try {
            const candidate = new URL(href, 'https://html.duckduckgo.com/');
            if ((candidate.hostname === 'duckduckgo.com' || candidate.hostname.endsWith('.duckduckgo.com')) && candidate.pathname.startsWith('/l/')) {
                href = candidate.searchParams.get('uddg') ?? href;
            }
        }
        catch {
            continue;
        }
        const url = publicResultUrl(href);
        const title = cleanMarkup(anchor.innerHtml);
        const tail = html.slice(anchor.index, anchors[index + 1]?.index ?? html.length);
        const snippetMarker = tail.indexOf('result__snippet');
        let snippet = '';
        if (snippetMarker !== -1) {
            const tagEnd = tail.indexOf('>', snippetMarker);
            if (tagEnd !== -1) {
                const endA = tail.indexOf('</a>', tagEnd + 1);
                const endDiv = tail.indexOf('</div>', tagEnd + 1);
                const closePos = endA !== -1 && (endDiv === -1 || endA < endDiv) ? endA : endDiv;
                if (closePos !== -1)
                    snippet = cleanMarkup(tail.slice(tagEnd + 1, closePos));
            }
        }
        if (!title || !url || seen.has(url))
            continue;
        seen.add(url);
        results.push({ title: title.slice(0, 300), url, snippet: snippet.slice(0, 500), engine: 'duckduckgo-html' });
        if (results.length >= MAX_RESULTS)
            break;
    }
    return results;
}
export function parseDuckDuckGoLite(html) {
    const results = [];
    const seen = new Set();
    const anchors = findResultAnchorsLinear(html, /\bresult-link\b/);
    for (const [index, anchor] of anchors.entries()) {
        let href = decodeEntities(anchor.href);
        try {
            const candidate = new URL(href, 'https://lite.duckduckgo.com/');
            if ((candidate.hostname === 'duckduckgo.com' || candidate.hostname.endsWith('.duckduckgo.com')) && candidate.pathname.startsWith('/l/')) {
                href = candidate.searchParams.get('uddg') ?? href;
            }
        }
        catch {
            continue;
        }
        const url = publicResultUrl(href);
        const title = cleanMarkup(anchor.innerHtml);
        const tail = html.slice(anchor.index, anchors[index + 1]?.index ?? html.length);
        const snippetMarker = tail.indexOf('result-snippet');
        let snippet = '';
        if (snippetMarker !== -1) {
            const tagEnd = tail.indexOf('>', snippetMarker);
            if (tagEnd !== -1) {
                const closeTd = tail.toLowerCase().indexOf('</td>', tagEnd + 1);
                if (closeTd !== -1)
                    snippet = cleanMarkup(tail.slice(tagEnd + 1, closeTd));
            }
        }
        if (!title || !url || seen.has(url))
            continue;
        seen.add(url);
        results.push({ title: title.slice(0, 300), url, snippet: snippet.slice(0, 500), engine: 'duckduckgo-lite' });
        if (results.length >= MAX_RESULTS)
            break;
    }
    return results;
}
async function readBoundedText(response) {
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_PROVIDER_BYTES) {
        await response.body?.cancel().catch(() => { });
        throw new Error('search response is too large');
    }
    if (!response.body)
        return '';
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            size += value.byteLength;
            if (size > MAX_PROVIDER_BYTES) {
                await reader.cancel().catch(() => { });
                throw new Error('search response is too large');
            }
            chunks.push(value);
        }
    }
    finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), size).toString('utf8');
}
const MAX_PROVIDER_REDIRECTS = 3;
function isAllowedProviderRedirect(rawLocation, currentUrl, allowedDomain) {
    try {
        const next = new URL(rawLocation, currentUrl);
        if (next.protocol !== 'https:' || next.port || next.username || next.password)
            return null;
        const host = next.hostname.toLowerCase().replace(/\.$/, '');
        if (host !== allowedDomain && !host.endsWith(`.${allowedDomain}`))
            return null;
        if (isIP(host) !== 0 && isPrivateAddress(host))
            return null;
        return next.href;
    }
    catch {
        return null;
    }
}
async function fetchProviderWithSafeRedirects(fetchImpl, initialUrl, allowedDomain, headers, signal) {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= MAX_PROVIDER_REDIRECTS; hop += 1) {
        signal.throwIfAborted();
        const response = await fetchImpl(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            signal,
            headers
        });
        if (signal.aborted) {
            await response.body?.cancel().catch(() => { });
            signal.throwIfAborted();
        }
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location') ?? '';
            await response.body?.cancel().catch(() => { });
            if (![301, 302, 303, 307, 308].includes(response.status) || !location || hop >= MAX_PROVIDER_REDIRECTS) {
                throw new Error(`HTTP ${response.status} redirect rejected`);
            }
            const safeNext = isAllowedProviderRedirect(location, currentUrl, allowedDomain);
            if (!safeNext) {
                throw new Error('Search provider redirected to an unauthorized destination');
            }
            currentUrl = safeNext;
            continue;
        }
        return response;
    }
    throw new Error('Too many search provider redirects');
}
export async function searchPublicWeb(query, options = {}) {
    const cleaned = String(query ?? '').trim();
    if (!cleaned || cleaned.length > 1_000)
        throw new Error('Search query must contain 1-1000 characters');
    const fetchImpl = options.fetchImpl ?? fetch;
    const providers = [
        {
            engine: 'duckduckgo-html',
            allowedDomain: 'duckduckgo.com',
            url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleaned)}`,
            parse: parseDuckDuckGoHtml,
            accept: 'text/html,application/xhtml+xml'
        },
        {
            engine: 'bing-rss',
            allowedDomain: 'bing.com',
            url: `https://www.bing.com/search?format=rss&q=${encodeURIComponent(cleaned)}`,
            parse: parseBingRss,
            accept: 'application/rss+xml,application/xml,text/xml'
        },
        {
            engine: 'duckduckgo-lite',
            allowedDomain: 'duckduckgo.com',
            url: `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(cleaned)}`,
            parse: parseDuckDuckGoLite,
            accept: 'text/html,application/xhtml+xml'
        }
    ];
    const failures = [];
    for (const provider of providers) {
        if (options.signal?.aborted)
            throw options.signal.reason ?? new Error('Search cancelled');
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
        const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
        try {
            const response = await fetchProviderWithSafeRedirects(fetchImpl, provider.url, provider.allowedDomain, {
                Accept: provider.accept,
                'Accept-Language': 'en-US,en;q=0.8',
                'User-Agent': 'Causyne-Agent/1.10 (+https://causyne.com)'
            }, signal);
            if (!response.ok || response.status === 206 || response.headers.has('content-range')) {
                await response.body?.cancel().catch(() => { });
                throw new Error(`HTTP ${response.status}`);
            }
            const text = await readBoundedText(response);
            signal.throwIfAborted();
            const results = provider.parse(text);
            if (results.length > 0)
                return results;
            failures.push(`${provider.engine}: no results`);
        }
        catch (error) {
            if (options.signal?.aborted)
                throw error;
            failures.push(`${provider.engine}: ${error instanceof Error ? error.message : String(error)}`);
        }
        finally {
            clearTimeout(timeout);
        }
    }
    throw new Error(`Lightweight search providers exhausted. ${failures.join('; ')}`);
}

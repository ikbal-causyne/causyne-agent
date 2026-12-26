/**
 * Causyne Agent — Hardened Real-Time SSE & NDJSON Streaming for BYOK Providers
 *
 * Brings real-time token & reasoning streaming (`onChunk`, `onReasoningChunk`)
 * to all BYOK providers (OpenAI / OpenAI-Compatible / Muse, Anthropic, Gemini,
 * DeepSeek, xAI, Moonshot, Qwen, DashScope, and Ollama) while inheriting every
 * transport guarantee from `byokHttp.ts`:
 *   - Endpoint URL validation & `redirect: 'error'`
 *   - Cooperative AbortSignal (`Esc` / `/stop`) + bounded timeout
 *   - Strict SSE/NDJSON line buffer cap (4 MiB) & total stream cap (32 MiB)
 *   - Secret redaction, ANSI sanitization & `Retry-After` preservation
 *   - Graceful fallback when an upstream proxy returns non-streaming JSON
 */
import { safeParseJsonObject } from './wireNormalizer.js';
import { ThinkTagStream } from './thinkTagStream.js';
import { MAX_PROVIDER_ERROR_BYTES, MAX_PROVIDER_JSON_BYTES, MAX_SSE_BUFFER_BYTES, ProviderHttpError, parseRetryAfterMs, readBoundedResponseText, recordProviderDiagnostic, redactProviderSecrets, safeProviderFetch } from './byokHttp.js';
export function wantsStreaming(options) {
    if (!options || typeof options !== 'object')
        return false;
    const candidate = options;
    return typeof candidate.onChunk === 'function' || typeof candidate.onReasoningChunk === 'function';
}
function getHeader(response, name) {
    const headers = response.headers;
    if (headers && typeof headers.get === 'function') {
        return headers.get(name) ?? '';
    }
    return '';
}
function isJsonContentType(contentType) {
    const mediaType = (contentType.split(';')[0] ?? '').trim().toLowerCase();
    return mediaType === 'application/json' || mediaType.endsWith('+json');
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function buildMidStreamError(providerLabel, errPayload, secrets) {
    const errObj = isRecord(errPayload) ? errPayload : null;
    const rawMessage = typeof errPayload === 'string'
        ? errPayload
        : (errObj && typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errPayload ?? 'unknown'));
    const cleanMsg = redactProviderSecrets(rawMessage, secrets);
    const errType = errObj && typeof errObj.type === 'string' ? errObj.type.toLowerCase() : '';
    const errCodeRaw = errObj ? (errObj.status ?? errObj.code) : undefined;
    const numericCode = typeof errCodeRaw === 'number' && Number.isInteger(errCodeRaw) && errCodeRaw >= 400 && errCodeRaw <= 599
        ? errCodeRaw
        : (typeof errCodeRaw === 'string' && /^\d{3}$/.test(errCodeRaw) ? Number(errCodeRaw) : null);
    let status = numericCode;
    if (status === null) {
        const combined = `${errType} ${cleanMsg}`.toLowerCase();
        if (combined.includes('overloaded'))
            status = 529;
        else if (combined.includes('rate_limit') || combined.includes('rate limit') || combined.includes('too many requests'))
            status = 429;
        else if (combined.includes('authentication_error') || combined.includes('unauthorized'))
            status = 401;
        else if (combined.includes('permission_error') || combined.includes('forbidden'))
            status = 403;
        else if (combined.includes('invalid_request_error') || combined.includes('context_length_exceeded'))
            status = 400;
        else if (combined.includes('api_error') || combined.includes('server_error') || combined.includes('internal_error'))
            status = 500;
    }
    if (status !== null) {
        recordProviderDiagnostic({
            providerLabel,
            status,
            code: errType || undefined,
            errorText: cleanMsg,
            secrets
        });
        return new ProviderHttpError(`${providerLabel} stream error (${status}): ${cleanMsg}`, {
            status,
            code: errType || undefined
        });
    }
    return new Error(`${providerLabel} stream error: ${cleanMsg}`);
}
async function openHardenedStream(options) {
    const { response, cleanup, resetTimeout } = await safeProviderFetch(options);
    if (!response.ok) {
        try {
            const rawError = await readBoundedResponseText(response, options.maxErrorBytes ?? MAX_PROVIDER_ERROR_BYTES, { truncate: true, label: options.providerLabel }).catch(() => '');
            const cleanError = redactProviderSecrets(rawError, options.secrets);
            const retryAfterMs = parseRetryAfterMs(getHeader(response, 'retry-after') || null);
            recordProviderDiagnostic({
                providerLabel: options.providerLabel,
                url: options.url,
                status: response.status,
                retryAfterMs,
                errorText: cleanError,
                secrets: options.secrets
            });
            if (options.onHttpError) {
                options.onHttpError({
                    status: response.status,
                    errorText: cleanError,
                    retryAfterMs,
                    response
                });
            }
            const retryNote = retryAfterMs !== undefined
                ? ` (retry after ${Math.ceil(retryAfterMs / 1000)}s)`
                : '';
            throw new ProviderHttpError(`${options.providerLabel} API Error (${response.status})${retryNote}: ${cleanError}`, { status: response.status, retryAfterMs });
        }
        finally {
            cleanup();
        }
    }
    const contentType = getHeader(response, 'content-type');
    const hasStreamReader = Boolean(response.body && typeof response.body.getReader === 'function');
    // If the endpoint responded with regular JSON (or a minimal unit-test mock without a stream),
    // parse it safely rather than failing stream consumption.
    if (!hasStreamReader || isJsonContentType(contentType)) {
        try {
            if (!hasStreamReader && typeof response.text !== 'function' && typeof response.json === 'function') {
                const parsed = await response.json();
                return { mode: 'json', data: isRecord(parsed) ? parsed : {} };
            }
            const rawText = await readBoundedResponseText(response, options.maxBytes ?? MAX_PROVIDER_JSON_BYTES, { truncate: false, label: options.providerLabel });
            const cleanText = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
            try {
                const parsed = JSON.parse(cleanText);
                return { mode: 'json', data: isRecord(parsed) ? parsed : {} };
            }
            catch {
                const preview = redactProviderSecrets(rawText.slice(0, 240), options.secrets);
                throw new Error(`${options.providerLabel} returned a non-JSON response (HTTP ${response.status}): ${preview}`);
            }
        }
        finally {
            cleanup();
        }
    }
    return { mode: 'stream', response, cleanup, resetTimeout };
}
async function consumeSseStream(response, providerLabel, maxBytes, onEvent, signal, onActivity) {
    const safeMaxBytes = typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes >= 1
        ? Math.floor(maxBytes)
        : MAX_PROVIDER_JSON_BYTES;
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let totalBytes = 0;
    let currentEvent = '';
    let dataLines = [];
    let sawFirstLine = false;
    let eventBytes = 0;
    const flushEvent = () => {
        if (dataLines.length === 0) {
            currentEvent = '';
            eventBytes = 0;
            return;
        }
        const payload = dataLines.join('\n');
        const eventName = currentEvent || 'message';
        currentEvent = '';
        dataLines = [];
        eventBytes = 0;
        onEvent({ event: eventName, data: payload });
    };
    const processLine = (rawLine) => {
        let stripped = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (!sawFirstLine) {
            sawFirstLine = true;
            if (stripped.charCodeAt(0) === 0xfeff)
                stripped = stripped.slice(1);
        }
        const line = stripped;
        if (line === '') {
            flushEvent();
            return;
        }
        if (line.startsWith(':'))
            return; // SSE comment / keep-alive
        if (line.startsWith('event:')) {
            const val = line.slice(6);
            currentEvent = (val.startsWith(' ') ? val.slice(1) : val).trim();
            return;
        }
        if (line.startsWith('data:')) {
            const value = line.slice(5);
            const entry = value.startsWith(' ') ? value.slice(1) : value;
            eventBytes += Buffer.byteLength(entry, 'utf8') + 1;
            if (eventBytes > MAX_SSE_BUFFER_BYTES) {
                throw new Error(`${providerLabel} SSE event payload exceeded safety limit (${MAX_SSE_BUFFER_BYTES} bytes).`);
            }
            dataLines.push(entry);
        }
    };
    try {
        while (true) {
            if (signal?.aborted) {
                await reader.cancel().catch(() => { });
                throw signal.reason ?? new DOMException('Aborted', 'AbortError');
            }
            const { done, value } = await reader.read();
            if (done)
                break;
            if (!value)
                continue;
            onActivity?.();
            totalBytes += value.byteLength;
            if (totalBytes > safeMaxBytes) {
                await reader.cancel().catch(() => { });
                throw new Error(`${providerLabel} stream exceeded maximum allowed size (${safeMaxBytes} bytes).`);
            }
            buffer += decoder.decode(value, { stream: true });
            if (Buffer.byteLength(buffer, 'utf8') > MAX_SSE_BUFFER_BYTES) {
                await reader.cancel().catch(() => { });
                throw new Error(`${providerLabel} SSE event buffer exceeded safety limit (${MAX_SSE_BUFFER_BYTES} bytes).`);
            }
            let newlineIdx = buffer.search(/[\r\n]/);
            while (newlineIdx !== -1) {
                // Retain a trailing CR until the next chunk to distinguish CRLF.
                if (buffer[newlineIdx] === '\r' && newlineIdx === buffer.length - 1)
                    break;
                const delimiterLength = buffer.slice(newlineIdx, newlineIdx + 2) === '\r\n' ? 2 : 1;
                const line = buffer.slice(0, newlineIdx);
                buffer = buffer.slice(newlineIdx + delimiterLength);
                processLine(line);
                newlineIdx = buffer.search(/[\r\n]/);
            }
        }
        buffer += decoder.decode();
        if (buffer.length > 0) {
            for (const tailLine of buffer.split(/\r\n|\r|\n/)) {
                processLine(tailLine);
            }
        }
        flushEvent();
    }
    catch (error) {
        await reader.cancel().catch(() => { });
        throw error;
    }
    finally {
        reader.releaseLock();
    }
}
async function consumeNdjsonStream(response, providerLabel, maxBytes, onObject, signal, onActivity) {
    const safeMaxBytes = typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes >= 1
        ? Math.floor(maxBytes)
        : MAX_PROVIDER_JSON_BYTES;
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let totalBytes = 0;
    const processLine = (rawLine) => {
        const stripped = rawLine.charCodeAt(0) === 0xfeff ? rawLine.slice(1) : rawLine;
        const trimmed = stripped.trim();
        if (!trimmed)
            return;
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        }
        catch {
            return;
        }
        if (isRecord(parsed))
            onObject(parsed);
    };
    try {
        while (true) {
            if (signal?.aborted) {
                await reader.cancel().catch(() => { });
                throw signal.reason ?? new DOMException('Aborted', 'AbortError');
            }
            const { done, value } = await reader.read();
            if (done)
                break;
            if (!value)
                continue;
            onActivity?.();
            totalBytes += value.byteLength;
            if (totalBytes > safeMaxBytes) {
                await reader.cancel().catch(() => { });
                throw new Error(`${providerLabel} stream exceeded maximum allowed size (${safeMaxBytes} bytes).`);
            }
            buffer += decoder.decode(value, { stream: true });
            if (Buffer.byteLength(buffer, 'utf8') > MAX_SSE_BUFFER_BYTES) {
                await reader.cancel().catch(() => { });
                throw new Error(`${providerLabel} NDJSON line buffer exceeded safety limit (${MAX_SSE_BUFFER_BYTES} bytes).`);
            }
            let newlineIdx = buffer.indexOf('\n');
            while (newlineIdx !== -1) {
                const line = buffer.slice(0, newlineIdx);
                buffer = buffer.slice(newlineIdx + 1);
                processLine(line);
                newlineIdx = buffer.indexOf('\n');
            }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
            processLine(buffer);
        }
    }
    catch (error) {
        await reader.cancel().catch(() => { });
        throw error;
    }
    finally {
        reader.releaseLock();
    }
}
/**
 * Streams an OpenAI-compatible `/chat/completions` request via SSE and returns
 * a standard OpenAI chat-completion JSON shape (`choices[0].message` + `usage`)
 * so callers reuse the exact same `normalizeOpenAIChatChoiceResponse` pipeline.
 */
export async function streamOpenAICompatibleChat(options) {
    const streamPayload = {
        ...options.payload,
        stream: true,
        stream_options: { include_usage: true }
    };
    let opened;
    try {
        opened = await openHardenedStream({
            ...options,
            headers: {
                Accept: 'text/event-stream, application/json',
                ...(options.headers ?? {})
            },
            body: JSON.stringify(streamPayload)
        });
    }
    catch (err) {
        const errMsg = err instanceof Error ? err.message.toLowerCase() : '';
        const isStreamOpts400 = err instanceof ProviderHttpError
            && err.status === 400
            && (errMsg.includes('stream_options') || errMsg.includes('include_usage') || errMsg.includes('unrecognized') || errMsg.includes('extra_forbidden'));
        if (!isStreamOpts400)
            throw err;
        const fallbackPayload = { ...options.payload, stream: true };
        opened = await openHardenedStream({
            ...options,
            headers: {
                Accept: 'text/event-stream, application/json',
                ...(options.headers ?? {})
            },
            body: JSON.stringify(fallbackPayload)
        });
    }
    if (opened.mode === 'json') {
        if (isRecord(opened.data.error)) {
            throw buildMidStreamError(options.providerLabel, opened.data.error, options.secrets);
        }
        const choices = Array.isArray(opened.data.choices) ? opened.data.choices : [];
        const first = isRecord(choices[0]) ? choices[0] : null;
        const message = first && isRecord(first.message) ? first.message : null;
        if (message) {
            const reasoning = typeof message.reasoning_content === 'string'
                ? message.reasoning_content
                : (typeof message.reasoning === 'string' ? message.reasoning : '');
            if (reasoning && options.onReasoningChunk)
                options.onReasoningChunk(reasoning);
            if (typeof message.content === 'string' && message.content && options.onChunk) {
                options.onChunk(message.content);
            }
        }
        return opened.data;
    }
    let content = '';
    let reasoningContent = '';
    let usage;
    let finishReason = null;
    const thinkStream = new ThinkTagStream();
    const emitThinkSegments = (segments) => {
        for (const seg of segments) {
            if (!seg.text)
                continue;
            if (seg.type === 'reasoning') {
                reasoningContent += seg.text;
                options.onReasoningChunk?.(seg.text);
            }
            else {
                content += seg.text;
                options.onChunk?.(seg.text);
            }
        }
    };
    const toolCallMap = new Map();
    const emittedReadyToolIndices = new Set();
    let activeToolIndex = null;
    const emitReadyToolIndex = (idx) => {
        if (!options.onToolCallReady || emittedReadyToolIndices.has(idx))
            return;
        const item = toolCallMap.get(idx);
        if (!item || !item.id || !item.function.name)
            return;
        emittedReadyToolIndices.add(idx);
        try {
            options.onToolCallReady({
                id: item.id,
                type: 'function',
                function: { name: item.function.name, arguments: item.function.arguments }
            });
        }
        catch {
            // Never abort streaming if a speculative prefetch observer throws.
        }
    };
    try {
        await consumeSseStream(opened.response, options.providerLabel, options.maxBytes ?? MAX_PROVIDER_JSON_BYTES, ({ data }) => {
            const trimmed = data.trim();
            if (!trimmed || trimmed === '[DONE]')
                return;
            let parsed;
            try {
                parsed = JSON.parse(trimmed);
            }
            catch {
                return;
            }
            if (!isRecord(parsed))
                return;
            if (isRecord(parsed.error)) {
                throw buildMidStreamError(options.providerLabel, parsed.error, options.secrets);
            }
            if (isRecord(parsed.usage)) {
                usage = parsed.usage;
            }
            const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
            const first = isRecord(choices[0]) ? choices[0] : null;
            if (!first)
                return;
            if (typeof first.finish_reason === 'string')
                finishReason = first.finish_reason;
            const delta = isRecord(first.delta) ? first.delta : null;
            if (!delta)
                return;
            const rChunk = typeof delta.reasoning_content === 'string'
                ? delta.reasoning_content
                : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
            if (rChunk) {
                reasoningContent += rChunk;
                options.onReasoningChunk?.(rChunk);
            }
            if (typeof delta.content === 'string' && delta.content.length > 0) {
                emitThinkSegments(thinkStream.push(delta.content));
            }
            else if (Array.isArray(delta.content)) {
                for (const part of delta.content) {
                    if (isRecord(part) && typeof part.text === 'string' && part.text.length > 0) {
                        emitThinkSegments(thinkStream.push(part.text));
                    }
                }
            }
            if (Array.isArray(delta.tool_calls)) {
                for (let pos = 0; pos < delta.tool_calls.length; pos++) {
                    const tc = delta.tool_calls[pos];
                    if (!isRecord(tc))
                        continue;
                    let idx;
                    if (typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0) {
                        idx = tc.index;
                    }
                    else if (typeof tc.id === 'string' && tc.id) {
                        const match = [...toolCallMap.entries()].find(([, item]) => item.id === tc.id);
                        if (match) {
                            idx = match[0];
                        }
                        else if (toolCallMap.get(pos)?.id && toolCallMap.get(pos)?.id !== tc.id) {
                            idx = Math.max(-1, ...toolCallMap.keys()) + 1;
                        }
                        else {
                            idx = pos;
                        }
                    }
                    else {
                        idx = pos;
                    }
                    let entry = toolCallMap.get(idx);
                    if (!entry) {
                        if (activeToolIndex !== null && activeToolIndex !== idx) {
                            emitReadyToolIndex(activeToolIndex);
                        }
                        activeToolIndex = idx;
                        entry = { id: '', type: 'function', function: { name: '', arguments: '' } };
                        toolCallMap.set(idx, entry);
                    }
                    else if (activeToolIndex !== null && activeToolIndex !== idx) {
                        emitReadyToolIndex(activeToolIndex);
                        activeToolIndex = idx;
                    }
                    if (typeof tc.id === 'string' && tc.id)
                        entry.id = tc.id;
                    if (isRecord(tc.function)) {
                        if (typeof tc.function.name === 'string' && tc.function.name) {
                            entry.function.name += tc.function.name;
                        }
                        if (typeof tc.function.arguments === 'string' && tc.function.arguments) {
                            entry.function.arguments += tc.function.arguments;
                        }
                    }
                }
            }
        }, options.signal, opened.resetTimeout);
    }
    finally {
        opened.cleanup();
    }
    emitThinkSegments(thinkStream.flush({
        stepCompleted: Boolean(finishReason && finishReason !== 'length' && finishReason !== 'max_tokens')
    }));
    const orderedToolCalls = [...toolCallMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, tc]) => tc);
    const message = {
        role: 'assistant',
        content
    };
    if (reasoningContent)
        message.reasoning_content = reasoningContent;
    if (orderedToolCalls.length > 0)
        message.tool_calls = orderedToolCalls;
    return {
        choices: [{ index: 0, message, finish_reason: finishReason }],
        ...(usage ? { usage } : {})
    };
}
/**
 * Streams an Anthropic `/v1/messages` request via SSE and reconstructs the
 * canonical Anthropic Messages JSON response (`content` blocks including signed
 * `thinking` blocks, `tool_use` inputs, and full cache-aware `usage`).
 */
export async function streamAnthropicMessages(options) {
    const streamPayload = {
        ...options.payload,
        stream: true
    };
    const opened = await openHardenedStream({
        ...options,
        headers: {
            Accept: 'text/event-stream, application/json',
            ...(options.headers ?? {})
        },
        body: JSON.stringify(streamPayload)
    });
    if (opened.mode === 'json') {
        if (opened.data.type === 'error' || isRecord(opened.data.error)) {
            const errObj = isRecord(opened.data.error) ? opened.data.error : opened.data;
            throw buildMidStreamError(options.providerLabel, errObj, options.secrets);
        }
        const blocks = Array.isArray(opened.data.content) ? opened.data.content : [];
        for (const block of blocks) {
            if (!isRecord(block))
                continue;
            if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
                options.onReasoningChunk?.(block.thinking);
            }
            else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
                options.onChunk?.(block.text);
            }
        }
        return opened.data;
    }
    const blockMap = new Map();
    const usage = {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0
    };
    let stopReason;
    const applyUsage = (u) => {
        if (typeof u.input_tokens === 'number' && Number.isFinite(u.input_tokens) && u.input_tokens >= 0)
            usage.input_tokens = u.input_tokens;
        if (typeof u.output_tokens === 'number' && Number.isFinite(u.output_tokens) && u.output_tokens >= 0)
            usage.output_tokens = u.output_tokens;
        if (typeof u.cache_read_input_tokens === 'number' && Number.isFinite(u.cache_read_input_tokens) && u.cache_read_input_tokens >= 0)
            usage.cache_read_input_tokens = u.cache_read_input_tokens;
        if (typeof u.cache_creation_input_tokens === 'number' && Number.isFinite(u.cache_creation_input_tokens) && u.cache_creation_input_tokens >= 0)
            usage.cache_creation_input_tokens = u.cache_creation_input_tokens;
    };
    try {
        await consumeSseStream(opened.response, options.providerLabel, options.maxBytes ?? MAX_PROVIDER_JSON_BYTES, ({ data }) => {
            const trimmed = data.trim();
            if (!trimmed)
                return;
            let parsed;
            try {
                parsed = JSON.parse(trimmed);
            }
            catch {
                return;
            }
            if (!isRecord(parsed))
                return;
            const eventType = typeof parsed.type === 'string' ? parsed.type : '';
            if (eventType === 'error') {
                const errObj = isRecord(parsed.error) ? parsed.error : parsed;
                throw buildMidStreamError(options.providerLabel, errObj, options.secrets);
            }
            if (eventType === 'message_start' && isRecord(parsed.message) && isRecord(parsed.message.usage)) {
                applyUsage(parsed.message.usage);
                return;
            }
            if (eventType === 'message_delta') {
                if (isRecord(parsed.delta) && typeof parsed.delta.stop_reason === 'string') {
                    stopReason = parsed.delta.stop_reason;
                }
                if (isRecord(parsed.usage)) {
                    applyUsage(parsed.usage);
                }
                return;
            }
            if (eventType === 'content_block_start' && typeof parsed.index === 'number' && Number.isInteger(parsed.index) && parsed.index >= 0 && isRecord(parsed.content_block)) {
                const initial = { ...parsed.content_block };
                if (initial.type === 'text' && typeof initial.text === 'string' && initial.text) {
                    options.onChunk?.(initial.text);
                }
                else if (initial.type === 'thinking' && typeof initial.thinking === 'string' && initial.thinking) {
                    options.onReasoningChunk?.(initial.thinking);
                }
                blockMap.set(parsed.index, { block: initial, partialJson: '' });
                return;
            }
            if (eventType === 'content_block_delta' && typeof parsed.index === 'number' && isRecord(parsed.delta)) {
                const acc = blockMap.get(parsed.index);
                if (!acc)
                    return;
                const delta = parsed.delta;
                const deltaType = typeof delta.type === 'string' ? delta.type : '';
                if (deltaType === 'text_delta' && typeof delta.text === 'string') {
                    acc.block.text = `${typeof acc.block.text === 'string' ? acc.block.text : ''}${delta.text}`;
                    if (delta.text)
                        options.onChunk?.(delta.text);
                }
                else if (deltaType === 'thinking_delta' && typeof delta.thinking === 'string') {
                    acc.block.thinking = `${typeof acc.block.thinking === 'string' ? acc.block.thinking : ''}${delta.thinking}`;
                    if (delta.thinking)
                        options.onReasoningChunk?.(delta.thinking);
                }
                else if (deltaType === 'signature_delta' && typeof delta.signature === 'string') {
                    acc.block.signature = `${typeof acc.block.signature === 'string' ? acc.block.signature : ''}${delta.signature}`;
                }
                else if (deltaType === 'input_json_delta' && typeof delta.partial_json === 'string') {
                    acc.partialJson += delta.partial_json;
                }
                return;
            }
            if (eventType === 'content_block_stop' && typeof parsed.index === 'number') {
                const acc = blockMap.get(parsed.index);
                if (acc && acc.block.type === 'tool_use' && typeof acc.block.name === 'string' && acc.block.name) {
                    const rawJson = acc.partialJson.trim();
                    if (rawJson.length > 0) {
                        try {
                            const parsedArgs = JSON.parse(rawJson);
                            if (isRecord(parsedArgs)) {
                                acc.block.input = parsedArgs;
                                options.onToolCallReady?.({
                                    id: typeof acc.block.id === 'string' && acc.block.id ? acc.block.id : `toolu_${parsed.index}`,
                                    type: 'function',
                                    function: { name: acc.block.name, arguments: rawJson }
                                });
                            }
                        }
                        catch {
                            // Keep raw partial JSON intact so downstream truncated-write guards detect truncation.
                            acc.block._rawPartialJson = acc.partialJson;
                        }
                    }
                    else if (isRecord(acc.block.input)) {
                        options.onToolCallReady?.({
                            id: typeof acc.block.id === 'string' && acc.block.id ? acc.block.id : `toolu_${parsed.index}`,
                            type: 'function',
                            function: { name: acc.block.name, arguments: JSON.stringify(acc.block.input) }
                        });
                    }
                }
            }
        }, options.signal, opened.resetTimeout);
    }
    finally {
        opened.cleanup();
    }
    const contentBlocks = [...blockMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, acc]) => {
        if (acc.block.type === 'tool_use' && acc.partialJson.trim().length > 0) {
            const rawJson = acc.partialJson.trim();
            let parsedStrict = null;
            try {
                const candidate = JSON.parse(rawJson);
                if (isRecord(candidate))
                    parsedStrict = candidate;
            }
            catch {
                parsedStrict = null;
            }
            if (parsedStrict && stopReason !== 'max_tokens') {
                acc.block.input = parsedStrict;
            }
            else {
                // Never auto-balance truncated Anthropic tool_use JSON: preserve the raw prefix
                // so selfRepairToolCall / truncatedWriteGuard rejects half-written files cleanly.
                acc.block._rawPartialJson = acc.partialJson;
            }
        }
        return acc.block;
    });
    return { content: contentBlocks, usage, ...(stopReason ? { stop_reason: stopReason } : {}) };
}
/**
 * Converts a Gemini `:generateContent` endpoint URL to `:streamGenerateContent?alt=sse`
 * while preserving the host, model path, and avoiding any API key in the query string.
 */
export function buildGeminiStreamUrl(generateContentUrl) {
    const parsed = new URL(generateContentUrl);
    parsed.searchParams.delete('key');
    if (parsed.pathname.endsWith(':generateContent')) {
        parsed.pathname = `${parsed.pathname.slice(0, -':generateContent'.length)}:streamGenerateContent`;
    }
    parsed.searchParams.set('alt', 'sse');
    return parsed.toString();
}
/**
 * Streams a Gemini `:streamGenerateContent?alt=sse` response and reconstructs
 * the standard Gemini response (`candidates[0].content.parts`, `usageMetadata`,
 * plus optional accumulated `reasoningContent` from `thought: true` parts).
 */
export async function streamGeminiGenerateContent(options) {
    const streamUrl = buildGeminiStreamUrl(options.url);
    const opened = await openHardenedStream({
        ...options,
        url: streamUrl,
        headers: {
            Accept: 'text/event-stream, application/json',
            ...(options.headers ?? {})
        },
        body: JSON.stringify(options.payload)
    });
    if (opened.mode === 'json') {
        if (isRecord(opened.data.error)) {
            throw buildMidStreamError(options.providerLabel, opened.data.error, options.secrets);
        }
        const candidates = Array.isArray(opened.data.candidates) ? opened.data.candidates : [];
        const first = isRecord(candidates[0]) ? candidates[0] : null;
        const content = first && isRecord(first.content) ? first.content : null;
        const parts = content && Array.isArray(content.parts) ? content.parts : [];
        let reasoning = '';
        for (const part of parts) {
            if (!isRecord(part) || typeof part.text !== 'string' || !part.text)
                continue;
            if (part.thought === true) {
                reasoning += part.text;
                options.onReasoningChunk?.(part.text);
            }
            else {
                options.onChunk?.(part.text);
            }
        }
        return reasoning ? { ...opened.data, reasoningContent: reasoning } : opened.data;
    }
    let textContent = '';
    let reasoningContent = '';
    const functionCallParts = [];
    let usageMetadata;
    let promptFeedback;
    let finishReason;
    let sawCandidate = false;
    try {
        await consumeSseStream(opened.response, options.providerLabel, options.maxBytes ?? MAX_PROVIDER_JSON_BYTES, ({ data }) => {
            const trimmed = data.trim();
            if (!trimmed || trimmed === '[DONE]')
                return;
            let parsed;
            try {
                parsed = JSON.parse(trimmed);
            }
            catch {
                return;
            }
            if (!isRecord(parsed))
                return;
            if (isRecord(parsed.error)) {
                throw buildMidStreamError(options.providerLabel, parsed.error, options.secrets);
            }
            if (isRecord(parsed.usageMetadata)) {
                usageMetadata = parsed.usageMetadata;
            }
            if (isRecord(parsed.promptFeedback)) {
                promptFeedback = parsed.promptFeedback;
            }
            const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
            const first = isRecord(candidates[0]) ? candidates[0] : null;
            if (!first)
                return;
            sawCandidate = true;
            if (typeof first.finishReason === 'string')
                finishReason = first.finishReason;
            const content = isRecord(first.content) ? first.content : null;
            const parts = content && Array.isArray(content.parts) ? content.parts : [];
            for (const part of parts) {
                if (!isRecord(part))
                    continue;
                if (typeof part.text === 'string' && part.text.length > 0) {
                    if (part.thought === true) {
                        reasoningContent += part.text;
                        options.onReasoningChunk?.(part.text);
                    }
                    else {
                        textContent += part.text;
                        options.onChunk?.(part.text);
                    }
                }
                else if (isRecord(part.functionCall)) {
                    const fcPart = { functionCall: part.functionCall };
                    const sig = typeof part.thoughtSignature === 'string' ? part.thoughtSignature : (typeof part.thought_signature === 'string' ? part.thought_signature : undefined);
                    if (sig)
                        fcPart.thoughtSignature = sig;
                    const callIdx = functionCallParts.length;
                    functionCallParts.push(fcPart);
                    if (options.onToolCallReady && typeof part.functionCall.name === 'string' && part.functionCall.name) {
                        const rawId = typeof part.functionCall.id === 'string' && part.functionCall.id
                            ? part.functionCall.id
                            : `call_gemini_stream_${callIdx}`;
                        let serialized = '{}';
                        try {
                            serialized = JSON.stringify(isRecord(part.functionCall.args) ? part.functionCall.args : {});
                        }
                        catch {
                            serialized = '{}';
                        }
                        options.onToolCallReady({
                            id: rawId,
                            type: 'function',
                            function: { name: part.functionCall.name, arguments: serialized },
                            ...(sig ? { thoughtSignature: sig } : {})
                        });
                    }
                }
            }
        }, options.signal, opened.resetTimeout);
    }
    finally {
        opened.cleanup();
    }
    const finalParts = [];
    if (textContent)
        finalParts.push({ text: textContent });
    finalParts.push(...functionCallParts);
    return {
        candidates: sawCandidate ? [{ content: { role: 'model', parts: finalParts }, ...(finishReason ? { finishReason } : {}) }] : [],
        ...(usageMetadata ? { usageMetadata } : {}),
        ...(promptFeedback ? { promptFeedback } : {}),
        ...(reasoningContent ? { reasoningContent } : {})
    };
}
/**
 * Streams an Ollama `/api/chat` request via NDJSON (`stream: true`) and returns
 * the standard Ollama response shape (`message.content`, `message.thinking`,
 * `message.tool_calls`, `prompt_eval_count`, `eval_count`).
 */
export async function streamOllamaChat(options) {
    const streamPayload = {
        ...options.payload,
        stream: true
    };
    const opened = await openHardenedStream({
        ...options,
        headers: {
            Accept: 'application/x-ndjson, application/json',
            ...(options.headers ?? {})
        },
        body: JSON.stringify(streamPayload)
    });
    if (opened.mode === 'json') {
        if (typeof opened.data.error === 'string' && opened.data.error) {
            throw buildMidStreamError(options.providerLabel, opened.data.error, options.secrets);
        }
        if (isRecord(opened.data.error)) {
            throw buildMidStreamError(options.providerLabel, opened.data.error, options.secrets);
        }
        const msg = isRecord(opened.data.message) ? opened.data.message : null;
        if (msg) {
            if (typeof msg.thinking === 'string' && msg.thinking)
                options.onReasoningChunk?.(msg.thinking);
            if (typeof msg.content === 'string' && msg.content)
                options.onChunk?.(msg.content);
        }
        return opened.data;
    }
    let content = '';
    let thinking = '';
    const toolCalls = [];
    const toolCallByKey = new Map();
    let promptEvalCount = 0;
    let evalCount = 0;
    const mergeOllamaToolCall = (rawTc) => {
        if (!isRecord(rawTc))
            return;
        const fn = isRecord(rawTc.function) ? rawTc.function : null;
        if (!fn)
            return;
        const rawId = typeof rawTc.id === 'string' && rawTc.id.trim() ? rawTc.id.trim() : '';
        const fnIndex = typeof fn.index === 'number' && Number.isInteger(fn.index) && fn.index >= 0
            ? fn.index
            : (typeof rawTc.index === 'number' && Number.isInteger(rawTc.index) && rawTc.index >= 0 ? rawTc.index : null);
        const key = rawId ? `id:${rawId}` : (fnIndex !== null ? `idx:${fnIndex}` : '');
        if (key && toolCallByKey.has(key)) {
            const target = toolCallByKey.get(key);
            const targetFn = isRecord(target.function) ? target.function : {};
            if (typeof fn.name === 'string' && fn.name) {
                if (!targetFn.name)
                    targetFn.name = fn.name;
            }
            if (typeof fn.arguments === 'string') {
                targetFn.arguments = typeof targetFn.arguments === 'string'
                    ? (targetFn.arguments === fn.arguments ? targetFn.arguments : `${targetFn.arguments}${fn.arguments}`)
                    : fn.arguments;
            }
            else if (isRecord(fn.arguments)) {
                targetFn.arguments = isRecord(targetFn.arguments)
                    ? { ...targetFn.arguments, ...fn.arguments }
                    : fn.arguments;
            }
            target.function = targetFn;
            return;
        }
        const serializedSig = (() => {
            try {
                return JSON.stringify({ name: fn.name ?? '', arguments: fn.arguments ?? {} });
            }
            catch {
                return '';
            }
        })();
        if (serializedSig && toolCalls.some((existing) => {
            const efn = isRecord(existing.function) ? existing.function : null;
            if (!efn)
                return false;
            try {
                return JSON.stringify({ name: efn.name ?? '', arguments: efn.arguments ?? {} }) === serializedSig;
            }
            catch {
                return false;
            }
        })) {
            return;
        }
        const entry = {
            ...rawTc,
            function: { ...fn }
        };
        toolCalls.push(entry);
        if (key)
            toolCallByKey.set(key, entry);
    };
    try {
        await consumeNdjsonStream(opened.response, options.providerLabel, options.maxBytes ?? MAX_PROVIDER_JSON_BYTES, (chunk) => {
            if (typeof chunk.error === 'string' && chunk.error) {
                throw buildMidStreamError(options.providerLabel, chunk.error, options.secrets);
            }
            if (isRecord(chunk.error)) {
                throw buildMidStreamError(options.providerLabel, chunk.error, options.secrets);
            }
            const msg = isRecord(chunk.message) ? chunk.message : null;
            if (msg) {
                if (typeof msg.thinking === 'string' && msg.thinking.length > 0) {
                    thinking += msg.thinking;
                    options.onReasoningChunk?.(msg.thinking);
                }
                if (typeof msg.content === 'string' && msg.content.length > 0) {
                    content += msg.content;
                    options.onChunk?.(msg.content);
                }
                if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
                    for (const tc of msg.tool_calls)
                        mergeOllamaToolCall(tc);
                }
            }
            if (typeof chunk.prompt_eval_count === 'number' && Number.isFinite(chunk.prompt_eval_count) && chunk.prompt_eval_count >= 0)
                promptEvalCount = chunk.prompt_eval_count;
            if (typeof chunk.eval_count === 'number' && Number.isFinite(chunk.eval_count) && chunk.eval_count >= 0)
                evalCount = chunk.eval_count;
        }, options.signal, opened.resetTimeout);
    }
    finally {
        opened.cleanup();
    }
    const message = { role: 'assistant', content };
    if (thinking)
        message.thinking = thinking;
    if (toolCalls.length > 0)
        message.tool_calls = toolCalls;
    return {
        message,
        prompt_eval_count: promptEvalCount,
        eval_count: evalCount
    };
}

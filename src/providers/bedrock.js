/**
 * Causyne Agent — AWS Bedrock Enterprise Provider (Zero-Dependency Native SigV4 + Converse API)
 *
 * Supports:
 *   - AWS Bedrock Converse (`/converse`) and ConverseStream (`/converse-stream`)
 *   - Native AWS Signature Version 4 (SigV4) signing via `node:crypto`
 *   - Amazon Bedrock API Keys (`AWS_BEARER_TOKEN_BEDROCK` / `ABSK...`) AND IAM credentials
 *     (explicit config, `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`,
 *      or `~/.aws/credentials` INI profile resolution)
 *   - Full tool calling (`toolSpec` / `toolUse` / `toolResult`), prompt caching (`cachePoint`),
 *     streaming AWS EventStream binary framing (`onChunk`, `onReasoningChunk`, `onToolCallReady`),
 *     and enterprise proxy/CA/mTLS via `safeProviderFetch`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LLMProvider } from './base.js';
import { scanAndAdaptToolsForProvider } from '../tools/toolScanner.js';
import { ProviderHttpError, parseRetryAfterMs, readBoundedResponseText, recordProviderDiagnostic, redactProviderSecrets, resolveTemperature, safeProviderFetch, safeProviderFetchJson } from './byokHttp.js';
import { wantsStreaming } from './byokStream.js';
const DEFAULT_BEDROCK_MODEL = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0';
const SAFE_REGION_RE = /^[a-z0-9-]{2,32}$/;
function sha256Hex(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}
function hmacSha256(key, data) {
    return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}
function awsUriEncode(value, encodeSlash = true) {
    return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replace(/%2F/g, encodeSlash ? '%2F' : '/');
}
/**
 * Pure `node:crypto` AWS Signature Version 4 request signer for `bedrock`.
 */
export function signAwsV4Request(params) {
    const parsed = new URL(params.url);
    const service = params.service || 'bedrock';
    const now = params.now ?? new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(params.body);
    const lowerHeaders = new Map();
    for (const [k, v] of Object.entries(params.headers)) {
        lowerHeaders.set(k.toLowerCase().trim(), v.trim());
    }
    lowerHeaders.set('host', parsed.host);
    lowerHeaders.set('x-amz-date', amzDate);
    lowerHeaders.set('x-amz-content-sha256', payloadHash);
    if (params.credentials.sessionToken) {
        lowerHeaders.set('x-amz-security-token', params.credentials.sessionToken);
    }
    const sortedHeaderKeys = [...lowerHeaders.keys()].sort();
    const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${lowerHeaders.get(k).replace(/\s+/g, ' ')}\n`).join('');
    const signedHeaders = sortedHeaderKeys.join(';');
    const canonicalPath = parsed.pathname
        .split('/')
        .map((segment) => awsUriEncode(decodeURIComponent(segment), true))
        .join('/') || '/';
    const queryPairs = [];
    parsed.searchParams.forEach((v, k) => {
        queryPairs.push([awsUriEncode(k, true), awsUriEncode(v, true)]);
    });
    queryPairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');
    const canonicalRequest = [
        params.method.toUpperCase(),
        canonicalPath,
        canonicalQuery,
        canonicalHeaders,
        signedHeaders,
        payloadHash
    ].join('\n');
    const credentialScope = `${dateStamp}/${params.region}/${service}/aws4_request`;
    const stringToSign = [
        'AWS4-HMAC-SHA256',
        amzDate,
        credentialScope,
        sha256Hex(canonicalRequest)
    ].join('\n');
    const kDate = hmacSha256(`AWS4${params.credentials.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, params.region);
    const kService = hmacSha256(kRegion, service);
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
    const authHeader = `AWS4-HMAC-SHA256 Credential=${params.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const out = {};
    for (const [k, v] of Object.entries(params.headers))
        out[k] = v;
    out['X-Amz-Date'] = amzDate;
    out['X-Amz-Content-Sha256'] = payloadHash;
    if (params.credentials.sessionToken) {
        out['X-Amz-Security-Token'] = params.credentials.sessionToken;
    }
    out['Authorization'] = authHeader;
    return out;
}
function readAwsProfileCredentials(profileName, env = process.env) {
    const credFile = env.AWS_SHARED_CREDENTIALS_FILE?.trim() || path.join(os.homedir(), '.aws', 'credentials');
    const result = {};
    try {
        const stat = fs.lstatSync(credFile);
        if (!stat.isSymbolicLink() && stat.isFile() && stat.size <= 256 * 1024) {
            const lines = fs.readFileSync(credFile, 'utf8').split(/\r?\n/);
            let inSection = false;
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line || line.startsWith('#') || line.startsWith(';'))
                    continue;
                if (line.startsWith('[') && line.endsWith(']')) {
                    inSection = line.slice(1, -1).trim() === profileName;
                    continue;
                }
                if (!inSection)
                    continue;
                const eq = line.indexOf('=');
                if (eq <= 0)
                    continue;
                const key = line.slice(0, eq).trim().toLowerCase();
                const val = line.slice(eq + 1).trim();
                if (key === 'aws_access_key_id')
                    result.accessKeyId = val;
                else if (key === 'aws_secret_access_key')
                    result.secretAccessKey = val;
                else if (key === 'aws_session_token')
                    result.sessionToken = val;
                else if (key === 'region')
                    result.region = val;
            }
        }
    }
    catch {
        // ignore missing credentials file
    }
    return result;
}
/**
 * Decodes AWS binary EventStream frames (`application/vnd.amazon.eventstream`) into JSON payloads.
 */
export function decodeAwsEventStreamFrames(buffer) {
    const events = [];
    let offset = 0;
    while (offset + 12 <= buffer.length) {
        const totalLength = buffer.readUInt32BE(offset);
        const headersLength = buffer.readUInt32BE(offset + 4);
        if (totalLength < 16 || totalLength > 16 * 1024 * 1024) {
            throw new Error(`Invalid AWS EventStream frame length: ${totalLength}`);
        }
        if (offset + totalLength > buffer.length)
            break;
        let hPos = offset + 12;
        const hEnd = offset + 12 + headersLength;
        let eventType = '';
        while (hPos < hEnd && hPos < offset + totalLength - 4) {
            const nameLen = buffer.readUInt8(hPos);
            hPos += 1;
            const name = buffer.subarray(hPos, hPos + nameLen).toString('utf8');
            hPos += nameLen;
            const valueType = buffer.readUInt8(hPos);
            hPos += 1;
            if (valueType === 7) {
                const strLen = buffer.readUInt16BE(hPos);
                hPos += 2;
                const val = buffer.subarray(hPos, hPos + strLen).toString('utf8');
                hPos += strLen;
                if (name === ':event-type')
                    eventType = val;
            }
            else if (valueType === 6) {
                const binLen = buffer.readUInt16BE(hPos);
                hPos += 2 + binLen;
            }
            else if (valueType === 0 || valueType === 1) {
                // bool true/false — 0 bytes value
            }
            else if (valueType === 2) {
                hPos += 1;
            }
            else if (valueType === 3) {
                hPos += 2;
            }
            else if (valueType === 4) {
                hPos += 4;
            }
            else if (valueType === 5 || valueType === 8) {
                hPos += 8;
            }
            else if (valueType === 9) {
                hPos += 16;
            }
            else {
                break;
            }
        }
        const payloadStart = hEnd;
        const payloadEnd = offset + totalLength - 4;
        if (payloadEnd >= payloadStart) {
            const rawJson = buffer.subarray(payloadStart, payloadEnd).toString('utf8').trim();
            if (rawJson) {
                try {
                    events.push({ eventType, payload: JSON.parse(rawJson) });
                }
                catch {
                    // ignore non-JSON frame
                }
            }
        }
        offset += totalLength;
    }
    return { events, remainder: offset > 0 ? buffer.subarray(offset) : buffer };
}
function toBedrockMessages(messages, enableCaching) {
    const system = [];
    const out = [];
    for (const msg of messages) {
        if (!msg || typeof msg !== 'object')
            continue;
        if (msg.role === 'system') {
            const text = typeof msg.content === 'string' ? msg.content.trim() : '';
            if (text)
                system.push({ text });
            continue;
        }
        if (msg.role === 'tool') {
            const toolUseId = String(msg.tool_call_id || msg.id || 'tool_0');
            const text = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
            const block = { toolResult: { toolUseId, content: [{ text: text || '(empty)' }] } };
            const prev = out[out.length - 1];
            if (prev && prev.role === 'user') {
                prev.content.push(block);
            }
            else {
                out.push({ role: 'user', content: [block] });
            }
            continue;
        }
        if (msg.role === 'assistant') {
            const blocks = [];
            if (typeof msg.content === 'string' && msg.content.trim()) {
                blocks.push({ text: msg.content });
            }
            if (Array.isArray(msg.tool_calls)) {
                for (const tc of msg.tool_calls) {
                    let parsedInput = {};
                    const rawArgs = tc?.function?.arguments;
                    if (typeof rawArgs === 'string' && rawArgs.trim()) {
                        try {
                            const p = JSON.parse(rawArgs);
                            if (p && typeof p === 'object' && !Array.isArray(p))
                                parsedInput = p;
                        }
                        catch {
                            parsedInput = {};
                        }
                    }
                    else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
                        parsedInput = rawArgs;
                    }
                    blocks.push({
                        toolUse: {
                            toolUseId: String(tc.id || `tc_${blocks.length}`),
                            name: String(tc?.function?.name || ''),
                            input: parsedInput
                        }
                    });
                }
            }
            if (blocks.length > 0)
                out.push({ role: 'assistant', content: blocks });
            continue;
        }
        // User message
        const blocks = [];
        if (typeof msg.content === 'string') {
            blocks.push({ text: msg.content || ' ' });
        }
        else if (Array.isArray(msg.content)) {
            for (const part of msg.content) {
                if (!part || typeof part !== 'object')
                    continue;
                if (part.type === 'text' && typeof part.text === 'string') {
                    blocks.push({ text: part.text });
                }
                else if (part.type === 'image_url' && typeof part.image_url?.url === 'string') {
                    const dataMatch = /^data:image\/(png|jpeg|gif|webp);base64,(.+)$/i.exec(part.image_url.url);
                    if (dataMatch) {
                        blocks.push({
                            image: {
                                format: dataMatch[1].toLowerCase(),
                                source: { bytes: dataMatch[2] }
                            }
                        });
                    }
                }
            }
        }
        if (blocks.length === 0)
            blocks.push({ text: ' ' });
        const prev = out[out.length - 1];
        if (prev && prev.role === 'user') {
            prev.content.push(...blocks);
        }
        else {
            out.push({ role: 'user', content: blocks });
        }
    }
    if (enableCaching && system.length > 0) {
        system.push({ cachePoint: { type: 'default' } });
    }
    return { system, messages: out };
}
export class BedrockProvider extends LLMProvider {
    region;
    awsAccessKeyId;
    awsSecretAccessKey;
    awsSessionToken;
    bearerToken;
    profile;
    enablePromptCaching;
    allowInsecureHttp;
    constructor(config = {}) {
        super(config);
        this.model = String(config.model || process.env.AWS_BEDROCK_MODEL || DEFAULT_BEDROCK_MODEL);
        this.profile = String(config.awsProfile || process.env.AWS_PROFILE || process.env.AWS_DEFAULT_PROFILE || 'default');
        const profileCreds = readAwsProfileCredentials(this.profile);
        const rawRegion = String(config.awsRegion || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || profileCreds.region || 'us-east-1').trim().toLowerCase();
        this.region = SAFE_REGION_RE.test(rawRegion) ? rawRegion : 'us-east-1';
        let ak = String(config.awsAccessKeyId || process.env.AWS_ACCESS_KEY_ID || profileCreds.accessKeyId || '').trim();
        let sk = String(config.awsSecretAccessKey || process.env.AWS_SECRET_ACCESS_KEY || profileCreds.secretAccessKey || '').trim();
        let st = String(config.awsSessionToken || process.env.AWS_SESSION_TOKEN || profileCreds.sessionToken || '').trim();
        let bearer = String(config.awsBearerToken || process.env.AWS_BEARER_TOKEN_BEDROCK || '').trim();
        if (typeof config.apiKey === 'string' && config.apiKey.trim()) {
            const keyStr = config.apiKey.trim();
            if (keyStr.includes(':')) {
                const parts = keyStr.split(':');
                if (!ak && parts[0])
                    ak = parts[0].trim();
                if (!sk && parts[1])
                    sk = parts[1].trim();
                if (!st && parts[2])
                    st = parts[2].trim();
            }
            else if (!bearer) {
                bearer = keyStr;
            }
        }
        this.awsAccessKeyId = ak;
        this.awsSecretAccessKey = sk;
        this.awsSessionToken = st;
        this.bearerToken = bearer;
        this.enablePromptCaching = config.enablePromptCaching !== false;
        this.allowInsecureHttp = config.allowInsecureHttp === true;
    }
    resolveEndpoint(streaming) {
        const encodedModel = encodeURIComponent(this.model);
        const suffix = streaming ? 'converse-stream' : 'converse';
        if (this.baseUrl && this.baseUrl.trim()) {
            const base = this.baseUrl.trim().replace(/\/+$/, '');
            if (base.endsWith('/converse') || base.endsWith('/converse-stream'))
                return base;
            return `${base}/model/${encodedModel}/${suffix}`;
        }
        return `https://bedrock-runtime.${this.region}.amazonaws.com/model/${encodedModel}/${suffix}`;
    }
    buildSignedHeaders(url, body) {
        const baseHeaders = {
            'Content-Type': 'application/json',
            Accept: 'application/json'
        };
        if (this.bearerToken) {
            return {
                headers: { ...baseHeaders, Authorization: `Bearer ${this.bearerToken}` },
                secrets: [this.bearerToken]
            };
        }
        if (!this.awsAccessKeyId || !this.awsSecretAccessKey) {
            throw new Error('AWS Bedrock credentials required. Configure AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY, AWS_BEARER_TOKEN_BEDROCK, or ~/.aws/credentials.');
        }
        const signed = signAwsV4Request({
            method: 'POST',
            url,
            region: this.region,
            service: 'bedrock',
            headers: baseHeaders,
            body,
            credentials: {
                accessKeyId: this.awsAccessKeyId,
                secretAccessKey: this.awsSecretAccessKey,
                ...(this.awsSessionToken ? { sessionToken: this.awsSessionToken } : {})
            }
        });
        return {
            headers: signed,
            secrets: [this.awsSecretAccessKey, this.awsSessionToken].filter(Boolean)
        };
    }
    async chat(messages, options = {}) {
        const opts = options && typeof options === 'object' ? options : {};
        const prepared = this.prepareMessages(messages);
        const { system, messages: bedrockMessages } = toBedrockMessages(prepared, this.enablePromptCaching);
        const payload = {
            messages: bedrockMessages,
            inferenceConfig: {
                temperature: resolveTemperature(opts.temperature, 0.1),
                ...(typeof opts.maxTokens === 'number' && opts.maxTokens >= 1 ? { maxTokens: Math.floor(opts.maxTokens) } : {})
            }
        };
        if (system.length > 0)
            payload.system = system;
        if (Array.isArray(opts.tools) && opts.tools.length > 0) {
            const adapted = scanAndAdaptToolsForProvider(opts.tools, 'anthropic');
            const toolsSpec = adapted.adaptedTools.map((t) => ({
                toolSpec: {
                    name: String(t?.function?.name || t?.name || ''),
                    description: String(t?.function?.description || t?.description || ''),
                    inputSchema: {
                        json: t?.function?.parameters || t?.input_schema || { type: 'object', properties: {} }
                    }
                }
            }));
            if (this.enablePromptCaching && toolsSpec.length > 0) {
                toolsSpec.push({ cachePoint: { type: 'default' } });
            }
            payload.toolConfig = { tools: toolsSpec };
        }
        const bodyStr = JSON.stringify(payload);
        const useStreaming = wantsStreaming(opts);
        const endpoint = this.resolveEndpoint(useStreaming);
        const { headers, secrets } = this.buildSignedHeaders(endpoint, bodyStr);
        if (useStreaming) {
            const { response, cleanup, resetTimeout } = await safeProviderFetch({
                url: endpoint,
                method: 'POST',
                headers,
                body: bodyStr,
                timeoutMs: opts.timeoutMs,
                signal: opts.signal,
                allowInsecureHttp: this.allowInsecureHttp,
                providerLabel: 'AWS Bedrock',
                secrets,
                hasApiKey: true
            });
            try {
                if (!response.ok) {
                    const rawErr = await readBoundedResponseText(response, 32 * 1024, { truncate: true, label: 'AWS Bedrock' }).catch(() => '');
                    const cleanErr = redactProviderSecrets(rawErr, secrets);
                    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
                    recordProviderDiagnostic({ providerLabel: 'AWS Bedrock', url: endpoint, status: response.status, retryAfterMs, errorText: cleanErr, secrets });
                    throw new ProviderHttpError(`AWS Bedrock HTTP ${response.status}: ${cleanErr}`, { status: response.status, retryAfterMs });
                }
                if (!response.body) {
                    throw new Error('AWS Bedrock streaming response had no body.');
                }
                const reader = response.body.getReader();
                let remainder = Buffer.alloc(0);
                let content = '';
                let reasoningContent = '';
                let finishReason = null;
                let promptTokens = 0;
                let completionTokens = 0;
                let cachedPromptTokens = 0;
                let cacheWriteTokens = 0;
                const activeTools = new Map();
                const toolCalls = [];
                while (true) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    resetTimeout();
                    const chunkBuf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
                    remainder = remainder.length > 0 ? Buffer.concat([remainder, chunkBuf]) : chunkBuf;
                    const decoded = decodeAwsEventStreamFrames(remainder);
                    remainder = decoded.remainder;
                    for (const ev of decoded.events) {
                        const p = ev.payload;
                        if (!p || typeof p !== 'object')
                            continue;
                        if (ev.eventType === 'contentBlockStart' && p.start?.toolUse) {
                            const idx = Number(p.contentBlockIndex ?? 0);
                            activeTools.set(idx, {
                                id: String(p.start.toolUse.toolUseId || `bedrock_tc_${idx}`),
                                name: String(p.start.toolUse.name || ''),
                                inputJson: ''
                            });
                        }
                        else if (ev.eventType === 'contentBlockDelta' && p.delta) {
                            if (typeof p.delta.text === 'string' && p.delta.text) {
                                content += p.delta.text;
                                opts.onChunk?.(p.delta.text);
                            }
                            if (typeof p.delta.reasoningContent?.text === 'string' && p.delta.reasoningContent.text) {
                                reasoningContent += p.delta.reasoningContent.text;
                                opts.onReasoningChunk?.(p.delta.reasoningContent.text);
                            }
                            if (p.delta.toolUse && typeof p.delta.toolUse.input === 'string') {
                                const idx = Number(p.contentBlockIndex ?? 0);
                                const slot = activeTools.get(idx);
                                if (slot)
                                    slot.inputJson += p.delta.toolUse.input;
                            }
                        }
                        else if (ev.eventType === 'contentBlockStop') {
                            const idx = Number(p.contentBlockIndex ?? 0);
                            const slot = activeTools.get(idx);
                            if (slot) {
                                const tc = {
                                    id: slot.id,
                                    type: 'function',
                                    function: { name: slot.name, arguments: slot.inputJson || '{}' }
                                };
                                toolCalls.push(tc);
                                opts.onToolCallReady?.(tc);
                                activeTools.delete(idx);
                            }
                        }
                        else if (ev.eventType === 'messageStop' && typeof p.stopReason === 'string') {
                            finishReason = p.stopReason;
                        }
                        else if (ev.eventType === 'metadata' && p.usage) {
                            promptTokens = Number(p.usage.inputTokens || 0);
                            completionTokens = Number(p.usage.outputTokens || 0);
                            cachedPromptTokens = Number(p.usage.cacheReadInputTokens || 0);
                            cacheWriteTokens = Number(p.usage.cacheWriteInputTokens || 0);
                        }
                    }
                }
                return {
                    content,
                    ...(reasoningContent ? { reasoningContent } : {}),
                    ...(toolCalls.length > 0 ? { toolCalls } : {}),
                    finishReason,
                    usage: {
                        promptTokens,
                        completionTokens,
                        ...(cachedPromptTokens > 0 ? { cachedPromptTokens } : {}),
                        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
                        totalTokens: promptTokens + completionTokens,
                        measurement: 'provider_reported',
                        cacheMeasurement: cachedPromptTokens > 0 || cacheWriteTokens > 0 ? 'provider_reported' : 'unavailable'
                    }
                };
            }
            finally {
                cleanup();
            }
        }
        const data = await safeProviderFetchJson({
            url: endpoint,
            method: 'POST',
            headers,
            body: bodyStr,
            timeoutMs: opts.timeoutMs,
            signal: opts.signal,
            allowInsecureHttp: this.allowInsecureHttp,
            providerLabel: 'AWS Bedrock',
            secrets,
            hasApiKey: true
        });
        const blocks = Array.isArray(data?.output?.message?.content) ? data.output.message.content : [];
        let content = '';
        let reasoningContent = '';
        const toolCalls = [];
        for (const block of blocks) {
            if (typeof block?.text === 'string')
                content += block.text;
            if (typeof block?.reasoningContent?.reasoningText?.text === 'string') {
                reasoningContent += block.reasoningContent.reasoningText.text;
            }
            if (block?.toolUse) {
                toolCalls.push({
                    id: String(block.toolUse.toolUseId || `bedrock_tc_${toolCalls.length}`),
                    type: 'function',
                    function: {
                        name: String(block.toolUse.name || ''),
                        arguments: JSON.stringify(block.toolUse.input ?? {})
                    }
                });
            }
        }
        const promptTokens = Number(data?.usage?.inputTokens || 0);
        const completionTokens = Number(data?.usage?.outputTokens || 0);
        const cachedPromptTokens = Number(data?.usage?.cacheReadInputTokens || 0);
        const cacheWriteTokens = Number(data?.usage?.cacheWriteInputTokens || 0);
        return {
            content,
            ...(reasoningContent ? { reasoningContent } : {}),
            ...(toolCalls.length > 0 ? { toolCalls } : {}),
            finishReason: typeof data?.stopReason === 'string' ? data.stopReason : null,
            usage: {
                promptTokens,
                completionTokens,
                ...(cachedPromptTokens > 0 ? { cachedPromptTokens } : {}),
                ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
                totalTokens: promptTokens + completionTokens,
                measurement: 'provider_reported',
                cacheMeasurement: cachedPromptTokens > 0 || cacheWriteTokens > 0 ? 'provider_reported' : 'unavailable'
            }
        };
    }
}

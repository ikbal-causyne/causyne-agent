/**
 * Causyne Agent — Google Cloud Vertex AI Enterprise Provider
 *
 * Zero-dependency support for BOTH Gemini on Vertex AI AND Claude on Vertex AI across
 * regional (`https://<location>-aiplatform.googleapis.com`) and global endpoints.
 *
 * Auth chain:
 *   1. Explicit OAuth2 access token (`config.apiKey` / `VERTEX_ACCESS_TOKEN` / `GOOGLE_OAUTH_ACCESS_TOKEN`)
 *   2. Service Account JSON key (`GOOGLE_APPLICATION_CREDENTIALS` / `config.serviceAccountKeyPath`)
 *      using native `node:crypto` RS256 JWT assertion exchanged at `https://oauth2.googleapis.com/token`
 *   3. Application Default Credentials authorized_user refresh (`~/.config/gcloud/application_default_credentials.json`)
 *   4. `gcloud auth print-access-token` argv-only fallback
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { LLMProvider } from './base.js';
import { scanAndAdaptToolsForProvider } from '../tools/toolScanner.js';
import { ProviderHttpError, parseRetryAfterMs, readBoundedResponseText, recordProviderDiagnostic, redactProviderSecrets, resolveTemperature, safeProviderFetch, safeProviderFetchJson } from './byokHttp.js';
import { wantsStreaming } from './byokStream.js';
import { corporateFetch } from './corporateNetwork.js';
const DEFAULT_VERTEX_MODEL = 'gemini-2.5-pro';
const SAFE_LOCATION_RE = /^[a-z0-9-]{2,32}$/;
const SAFE_PROJECT_RE = /^[a-z0-9-]{3,64}$/;
const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const tokenCache = new Map();
export function buildServiceAccountJwtAssertion(params) {
    const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({
        iss: params.clientEmail,
        scope: params.scope || CLOUD_PLATFORM_SCOPE,
        aud: params.tokenUri || GOOGLE_TOKEN_URI,
        iat: nowSec,
        exp: nowSec + 3600
    })).toString('base64url');
    const signingInput = `${header}.${claims}`;
    const sig = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), params.privateKeyPem).toString('base64url');
    return `${signingInput}.${sig}`;
}
export function buildVertexEndpointUrl(params) {
    const isClaude = params.model.trim().toLowerCase().startsWith('claude');
    const publisher = isClaude ? 'anthropic' : 'google';
    if (params.baseUrl && params.baseUrl.trim()) {
        return { url: params.baseUrl.trim(), publisher };
    }
    const host = params.location === 'global'
        ? 'https://aiplatform.googleapis.com'
        : `https://${params.location}-aiplatform.googleapis.com`;
    const modelEnc = encodeURIComponent(params.model);
    const projEnc = encodeURIComponent(params.project);
    const locEnc = encodeURIComponent(params.location);
    if (isClaude) {
        const action = params.streaming ? 'streamRawPredict' : 'rawPredict';
        return {
            url: `${host}/v1/projects/${projEnc}/locations/${locEnc}/publishers/anthropic/models/${modelEnc}:${action}`,
            publisher
        };
    }
    const action = params.streaming ? 'streamGenerateContent?alt=sse' : 'generateContent';
    return {
        url: `${host}/v1/projects/${projEnc}/locations/${locEnc}/publishers/google/models/${modelEnc}:${action}`,
        publisher
    };
}
function readAdcJson(explicitPath) {
    const candidates = [];
    if (explicitPath && explicitPath.trim())
        candidates.push(explicitPath.trim());
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim())
        candidates.push(process.env.GOOGLE_APPLICATION_CREDENTIALS.trim());
    candidates.push(path.join(os.homedir(), '.config', 'gcloud', 'application_default_credentials.json'));
    for (const filePath of candidates) {
        if (!filePath || filePath.includes('\0'))
            continue;
        try {
            const stat = fs.lstatSync(filePath);
            if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 128 * 1024)
                continue;
            const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
                return parsed;
        }
        catch {
            continue;
        }
    }
    return null;
}
function resolveTrustedGoogleTokenUri(rawUri) {
    if (typeof rawUri !== 'string' || !rawUri.trim())
        return GOOGLE_TOKEN_URI;
    try {
        const parsed = new URL(rawUri.trim());
        const host = parsed.hostname.toLowerCase();
        if (parsed.protocol === 'https:'
            && !parsed.username
            && !parsed.password
            && (host === 'oauth2.googleapis.com' || host.endsWith('.googleapis.com'))) {
            return parsed.toString();
        }
    }
    catch {
        // Fall back to canonical Google OAuth2 token endpoint
    }
    return GOOGLE_TOKEN_URI;
}
export async function resolveVertexAccessToken(options) {
    const direct = (options?.explicitToken || process.env.VERTEX_ACCESS_TOKEN || process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '').trim();
    if (direct)
        return direct;
    const cacheKey = options?.serviceAccountKeyPath || process.env.GOOGLE_APPLICATION_CREDENTIALS || 'adc';
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs > Date.now() + 60_000) {
        return cached.token;
    }
    const doFetch = options?.fetchFn ?? corporateFetch;
    const adc = readAdcJson(options?.serviceAccountKeyPath);
    if (adc && adc.type === 'service_account' && typeof adc.client_email === 'string' && typeof adc.private_key === 'string') {
        const tokenUri = resolveTrustedGoogleTokenUri(adc.token_uri);
        const assertion = buildServiceAccountJwtAssertion({
            clientEmail: adc.client_email,
            privateKeyPem: adc.private_key,
            tokenUri
        });
        const res = await doFetch(tokenUri, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                assertion
            }).toString(),
            redirect: 'error'
        });
        if (!res.ok) {
            throw new Error(`Vertex AI service account token exchange failed with HTTP ${res.status}.`);
        }
        const json = await res.json();
        if (!json.access_token)
            throw new Error('Vertex AI OAuth2 response missing access_token.');
        tokenCache.set(cacheKey, {
            token: json.access_token,
            expiresAtMs: Date.now() + Math.max(300, Number(json.expires_in || 3600)) * 1000
        });
        return json.access_token;
    }
    if (adc && adc.type === 'authorized_user' && typeof adc.client_id === 'string' && typeof adc.client_secret === 'string' && typeof adc.refresh_token === 'string') {
        const res = await doFetch(GOOGLE_TOKEN_URI, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'refresh_token',
                client_id: adc.client_id,
                client_secret: adc.client_secret,
                refresh_token: adc.refresh_token
            }).toString(),
            redirect: 'error'
        });
        if (!res.ok) {
            throw new Error(`Vertex AI ADC refresh failed with HTTP ${res.status}.`);
        }
        const json = await res.json();
        if (!json.access_token)
            throw new Error('Vertex AI ADC response missing access_token.');
        tokenCache.set(cacheKey, {
            token: json.access_token,
            expiresAtMs: Date.now() + Math.max(300, Number(json.expires_in || 3600)) * 1000
        });
        return json.access_token;
    }
    try {
        const token = execFileSync('gcloud', ['auth', 'print-access-token'], {
            encoding: 'utf8',
            timeout: 8000,
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
        if (token) {
            tokenCache.set(cacheKey, { token, expiresAtMs: Date.now() + 45 * 60 * 1000 });
            return token;
        }
    }
    catch {
        // gcloud not installed or not authenticated
    }
    throw new Error('Google Cloud Vertex AI credentials required. Set GOOGLE_APPLICATION_CREDENTIALS, VERTEX_ACCESS_TOKEN, or run `gcloud auth application-default login`.');
}
function buildVertexGeminiBody(messages, opts) {
    const systemParts = [];
    const contents = [];
    const toolNameById = new Map();
    for (const msg of messages) {
        if (!msg || typeof msg !== 'object')
            continue;
        if (msg.role === 'system') {
            if (typeof msg.content === 'string' && msg.content.trim())
                systemParts.push({ text: msg.content });
            continue;
        }
        if (msg.role === 'assistant') {
            const parts = [];
            if (typeof msg.content === 'string' && msg.content)
                parts.push({ text: msg.content });
            if (Array.isArray(msg.tool_calls)) {
                for (const tc of msg.tool_calls) {
                    const name = String(tc?.function?.name || '');
                    if (tc?.id && name)
                        toolNameById.set(String(tc.id), name);
                    let parsedArgs = {};
                    try {
                        const p = JSON.parse(String(tc?.function?.arguments || '{}'));
                        if (p && typeof p === 'object' && !Array.isArray(p))
                            parsedArgs = p;
                    }
                    catch { /* ignore */ }
                    parts.push({
                        functionCall: { name, args: parsedArgs },
                        ...(tc?.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {})
                    });
                }
            }
            if (parts.length > 0)
                contents.push({ role: 'model', parts });
            continue;
        }
        if (msg.role === 'tool') {
            const callId = String(msg.tool_call_id || '');
            const name = String(msg.name || toolNameById.get(callId) || 'tool');
            const output = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
            contents.push({
                role: 'user',
                parts: [{ functionResponse: { name, response: { output } } }]
            });
            continue;
        }
        const text = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
        contents.push({ role: 'user', parts: [{ text: text || ' ' }] });
    }
    const body = {
        contents,
        generationConfig: {
            temperature: resolveTemperature(opts.temperature, 0.1),
            ...(typeof opts.maxTokens === 'number' && opts.maxTokens >= 1 ? { maxOutputTokens: Math.floor(opts.maxTokens) } : {}),
            ...(opts.jsonMode ? { responseMimeType: 'application/json' } : {})
        }
    };
    if (systemParts.length > 0)
        body.systemInstruction = { parts: systemParts };
    if (Array.isArray(opts.tools) && opts.tools.length > 0) {
        const adapted = scanAndAdaptToolsForProvider(opts.tools, 'gemini');
        body.tools = [{
                functionDeclarations: adapted.adaptedTools.map((t) => ({
                    name: String(t?.function?.name || t?.name || ''),
                    description: String(t?.function?.description || t?.description || ''),
                    parameters: t?.function?.parameters || { type: 'OBJECT', properties: {} }
                }))
            }];
    }
    return body;
}
function buildVertexClaudeBody(messages, opts, enableCaching) {
    const system = [];
    const out = [];
    for (const msg of messages) {
        if (!msg || typeof msg !== 'object')
            continue;
        if (msg.role === 'system') {
            if (typeof msg.content === 'string' && msg.content.trim()) {
                system.push({
                    type: 'text',
                    text: msg.content,
                    ...(enableCaching ? { cache_control: { type: 'ephemeral' } } : {})
                });
            }
            continue;
        }
        if (msg.role === 'tool') {
            const block = {
                type: 'tool_result',
                tool_use_id: String(msg.tool_call_id || 'tool_0'),
                content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
            };
            const prev = out[out.length - 1];
            if (prev && prev.role === 'user' && Array.isArray(prev.content))
                prev.content.push(block);
            else
                out.push({ role: 'user', content: [block] });
            continue;
        }
        if (msg.role === 'assistant') {
            const blocks = [];
            if (typeof msg.content === 'string' && msg.content.trim())
                blocks.push({ type: 'text', text: msg.content });
            if (Array.isArray(msg.tool_calls)) {
                for (const tc of msg.tool_calls) {
                    let inputObj = {};
                    try {
                        const p = JSON.parse(String(tc?.function?.arguments || '{}'));
                        if (p && typeof p === 'object' && !Array.isArray(p))
                            inputObj = p;
                    }
                    catch { /* ignore */ }
                    blocks.push({ type: 'tool_use', id: String(tc.id || `tc_${blocks.length}`), name: String(tc?.function?.name || ''), input: inputObj });
                }
            }
            if (blocks.length > 0)
                out.push({ role: 'assistant', content: blocks });
            continue;
        }
        const text = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
        out.push({ role: 'user', content: [{ type: 'text', text: text || ' ' }] });
    }
    const body = {
        anthropic_version: 'vertex-2023-10-16',
        max_tokens: typeof opts.maxTokens === 'number' && opts.maxTokens >= 1 ? Math.floor(opts.maxTokens) : 8192,
        temperature: resolveTemperature(opts.temperature, 0.1),
        messages: out
    };
    if (system.length > 0)
        body.system = system;
    if (Array.isArray(opts.tools) && opts.tools.length > 0) {
        const adapted = scanAndAdaptToolsForProvider(opts.tools, 'anthropic');
        body.tools = adapted.adaptedTools.map((t, i) => ({
            name: String(t?.function?.name || t?.name || ''),
            description: String(t?.function?.description || t?.description || ''),
            input_schema: t?.function?.parameters || t?.input_schema || { type: 'object', properties: {} },
            ...(enableCaching && i === adapted.adaptedTools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {})
        }));
    }
    return body;
}
export class VertexAIProvider extends LLMProvider {
    project;
    location;
    serviceAccountKeyPath;
    enablePromptCaching;
    allowInsecureHttp;
    constructor(config = {}) {
        super(config);
        this.model = String(config.model || process.env.VERTEX_MODEL || DEFAULT_VERTEX_MODEL);
        const adc = readAdcJson(typeof config.serviceAccountKeyPath === 'string' ? config.serviceAccountKeyPath : undefined);
        const rawProject = String(config.vertexProject
            || config.projectId
            || process.env.GOOGLE_CLOUD_PROJECT
            || process.env.GCLOUD_PROJECT
            || process.env.VERTEX_PROJECT_ID
            || adc?.project_id
            || adc?.quota_project_id
            || '').trim();
        this.project = SAFE_PROJECT_RE.test(rawProject) ? rawProject : rawProject;
        const rawLoc = String(config.vertexLocation
            || config.location
            || process.env.GOOGLE_CLOUD_LOCATION
            || process.env.VERTEX_LOCATION
            || 'us-central1').trim().toLowerCase();
        this.location = SAFE_LOCATION_RE.test(rawLoc) ? rawLoc : 'us-central1';
        this.serviceAccountKeyPath = typeof config.serviceAccountKeyPath === 'string' ? config.serviceAccountKeyPath : undefined;
        this.enablePromptCaching = config.enablePromptCaching !== false;
        this.allowInsecureHttp = config.allowInsecureHttp === true;
    }
    async chat(messages, options = {}) {
        const opts = options && typeof options === 'object' ? options : {};
        if (!this.baseUrl && !this.project) {
            throw new Error('Google Cloud Vertex AI requires GOOGLE_CLOUD_PROJECT (or vertexProject in config).');
        }
        const token = await resolveVertexAccessToken({
            explicitToken: this.apiKey,
            serviceAccountKeyPath: this.serviceAccountKeyPath
        });
        const prepared = this.prepareMessages(messages);
        const useStreaming = wantsStreaming(opts);
        const { url, publisher } = buildVertexEndpointUrl({
            project: this.project,
            location: this.location,
            model: this.model,
            streaming: useStreaming,
            baseUrl: this.baseUrl
        });
        const payload = publisher === 'anthropic'
            ? { ...buildVertexClaudeBody(prepared, opts, this.enablePromptCaching), ...(useStreaming ? { stream: true } : {}) }
            : buildVertexGeminiBody(prepared, opts);
        const bodyStr = JSON.stringify(payload);
        const headers = {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
        };
        if (useStreaming) {
            const { response, cleanup, resetTimeout } = await safeProviderFetch({
                url,
                method: 'POST',
                headers,
                body: bodyStr,
                timeoutMs: opts.timeoutMs,
                signal: opts.signal,
                allowInsecureHttp: this.allowInsecureHttp,
                providerLabel: 'Vertex AI',
                secrets: [token],
                hasApiKey: true
            });
            try {
                if (!response.ok) {
                    const rawErr = await readBoundedResponseText(response, 32 * 1024, { truncate: true, label: 'Vertex AI' }).catch(() => '');
                    const cleanErr = redactProviderSecrets(rawErr, [token]);
                    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
                    recordProviderDiagnostic({ providerLabel: 'Vertex AI', url, status: response.status, retryAfterMs, errorText: cleanErr, secrets: [token] });
                    throw new ProviderHttpError(`Vertex AI HTTP ${response.status}: ${cleanErr}`, { status: response.status, retryAfterMs });
                }
                if (!response.body)
                    throw new Error('Vertex AI streaming response had no body.');
                const reader = response.body.getReader();
                const decoder = new TextDecoder();
                let buf = '';
                let content = '';
                let reasoningContent = '';
                let finishReason = null;
                let promptTokens = 0;
                let completionTokens = 0;
                let cachedPromptTokens = 0;
                const toolCalls = [];
                const pendingAnthropicTools = new Map();
                while (true) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    resetTimeout();
                    buf += decoder.decode(value, { stream: true });
                    let nl;
                    while ((nl = buf.indexOf('\n')) !== -1) {
                        const line = buf.slice(0, nl).trim();
                        buf = buf.slice(nl + 1);
                        if (!line.startsWith('data:'))
                            continue;
                        const dataStr = line.slice(5).trim();
                        if (!dataStr || dataStr === '[DONE]')
                            continue;
                        let ev;
                        try {
                            ev = JSON.parse(dataStr);
                        }
                        catch {
                            continue;
                        }
                        if (publisher === 'anthropic') {
                            if (ev.type === 'message_start' && ev.message?.usage) {
                                promptTokens = Number(ev.message.usage.input_tokens || 0);
                                cachedPromptTokens = Number(ev.message.usage.cache_read_input_tokens || 0);
                            }
                            else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
                                pendingAnthropicTools.set(Number(ev.index ?? 0), {
                                    id: String(ev.content_block.id || `vtc_${toolCalls.length}`),
                                    name: String(ev.content_block.name || ''),
                                    json: ''
                                });
                            }
                            else if (ev.type === 'content_block_delta') {
                                if (ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
                                    content += ev.delta.text;
                                    opts.onChunk?.(ev.delta.text);
                                }
                                else if (ev.delta?.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') {
                                    reasoningContent += ev.delta.thinking;
                                    opts.onReasoningChunk?.(ev.delta.thinking);
                                }
                                else if (ev.delta?.type === 'input_json_delta' && typeof ev.delta.partial_json === 'string') {
                                    const slot = pendingAnthropicTools.get(Number(ev.index ?? 0));
                                    if (slot)
                                        slot.json += ev.delta.partial_json;
                                }
                            }
                            else if (ev.type === 'content_block_stop') {
                                const slot = pendingAnthropicTools.get(Number(ev.index ?? 0));
                                if (slot) {
                                    const tc = {
                                        id: slot.id,
                                        type: 'function',
                                        function: { name: slot.name, arguments: slot.json || '{}' }
                                    };
                                    toolCalls.push(tc);
                                    opts.onToolCallReady?.(tc);
                                    pendingAnthropicTools.delete(Number(ev.index ?? 0));
                                }
                            }
                            else if (ev.type === 'message_delta') {
                                if (typeof ev.delta?.stop_reason === 'string')
                                    finishReason = ev.delta.stop_reason;
                                if (typeof ev.usage?.output_tokens === 'number')
                                    completionTokens = ev.usage.output_tokens;
                            }
                        }
                        else {
                            const cand = ev?.candidates?.[0];
                            if (typeof cand?.finishReason === 'string')
                                finishReason = cand.finishReason;
                            const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
                            for (const part of parts) {
                                if (part?.thought && typeof part.text === 'string') {
                                    reasoningContent += part.text;
                                    opts.onReasoningChunk?.(part.text);
                                }
                                else if (typeof part?.text === 'string' && part.text) {
                                    content += part.text;
                                    opts.onChunk?.(part.text);
                                }
                                else if (part?.functionCall) {
                                    const tc = {
                                        id: `vertex_fc_${toolCalls.length}`,
                                        type: 'function',
                                        function: {
                                            name: String(part.functionCall.name || ''),
                                            arguments: JSON.stringify(part.functionCall.args ?? {})
                                        },
                                        ...(typeof part.thoughtSignature === 'string' ? { thoughtSignature: part.thoughtSignature } : {})
                                    };
                                    toolCalls.push(tc);
                                    opts.onToolCallReady?.(tc);
                                }
                            }
                            if (ev?.usageMetadata) {
                                promptTokens = Number(ev.usageMetadata.promptTokenCount || promptTokens);
                                completionTokens = Number(ev.usageMetadata.candidatesTokenCount || completionTokens);
                                cachedPromptTokens = Number(ev.usageMetadata.cachedContentTokenCount || cachedPromptTokens);
                            }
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
                        totalTokens: promptTokens + completionTokens,
                        measurement: 'provider_reported',
                        cacheMeasurement: cachedPromptTokens > 0 ? 'provider_reported' : 'unavailable'
                    }
                };
            }
            finally {
                cleanup();
            }
        }
        const data = await safeProviderFetchJson({
            url,
            method: 'POST',
            headers,
            body: bodyStr,
            timeoutMs: opts.timeoutMs,
            signal: opts.signal,
            allowInsecureHttp: this.allowInsecureHttp,
            providerLabel: 'Vertex AI',
            secrets: [token],
            hasApiKey: true
        });
        if (publisher === 'anthropic') {
            const blocks = Array.isArray(data?.content) ? data.content : [];
            let content = '';
            let reasoningContent = '';
            const toolCalls = [];
            for (const b of blocks) {
                if (b?.type === 'text' && typeof b.text === 'string')
                    content += b.text;
                else if (b?.type === 'thinking' && typeof b.thinking === 'string')
                    reasoningContent += b.thinking;
                else if (b?.type === 'tool_use') {
                    toolCalls.push({
                        id: String(b.id || `vtc_${toolCalls.length}`),
                        type: 'function',
                        function: { name: String(b.name || ''), arguments: JSON.stringify(b.input ?? {}) }
                    });
                }
            }
            const promptTokens = Number(data?.usage?.input_tokens || 0);
            const completionTokens = Number(data?.usage?.output_tokens || 0);
            const cachedPromptTokens = Number(data?.usage?.cache_read_input_tokens || 0);
            return {
                content,
                ...(reasoningContent ? { reasoningContent } : {}),
                ...(toolCalls.length > 0 ? { toolCalls } : {}),
                finishReason: typeof data?.stop_reason === 'string' ? data.stop_reason : null,
                usage: {
                    promptTokens,
                    completionTokens,
                    ...(cachedPromptTokens > 0 ? { cachedPromptTokens } : {}),
                    totalTokens: promptTokens + completionTokens,
                    measurement: 'provider_reported',
                    cacheMeasurement: cachedPromptTokens > 0 ? 'provider_reported' : 'unavailable'
                }
            };
        }
        const cand = data?.candidates?.[0];
        const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
        let content = '';
        let reasoningContent = '';
        const toolCalls = [];
        for (const part of parts) {
            if (part?.thought && typeof part.text === 'string')
                reasoningContent += part.text;
            else if (typeof part?.text === 'string')
                content += part.text;
            else if (part?.functionCall) {
                toolCalls.push({
                    id: `vertex_fc_${toolCalls.length}`,
                    type: 'function',
                    function: {
                        name: String(part.functionCall.name || ''),
                        arguments: JSON.stringify(part.functionCall.args ?? {})
                    },
                    ...(typeof part.thoughtSignature === 'string' ? { thoughtSignature: part.thoughtSignature } : {})
                });
            }
        }
        const promptTokens = Number(data?.usageMetadata?.promptTokenCount || 0);
        const completionTokens = Number(data?.usageMetadata?.candidatesTokenCount || 0);
        const cachedPromptTokens = Number(data?.usageMetadata?.cachedContentTokenCount || 0);
        return {
            content,
            ...(reasoningContent ? { reasoningContent } : {}),
            ...(toolCalls.length > 0 ? { toolCalls } : {}),
            finishReason: typeof cand?.finishReason === 'string' ? cand.finishReason : null,
            usage: {
                promptTokens,
                completionTokens,
                ...(cachedPromptTokens > 0 ? { cachedPromptTokens } : {}),
                totalTokens: promptTokens + completionTokens,
                measurement: 'provider_reported',
                cacheMeasurement: cachedPromptTokens > 0 ? 'provider_reported' : 'unavailable'
            }
        };
    }
}

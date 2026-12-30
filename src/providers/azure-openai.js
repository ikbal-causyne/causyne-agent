/**
 * Causyne Agent — Azure OpenAI & Azure AI Foundry Enterprise Provider
 *
 * Supports:
 *   - Azure OpenAI deployment URLs (`https://<resource>.openai.azure.com/openai/deployments/<deployment>/chat/completions?api-version=...`)
 *   - Azure AI Foundry Inference URLs (`https://<resource>.services.ai.azure.com/models/chat/completions?api-version=...`)
 *   - Both `api-key` header authentication AND Microsoft Entra ID / Azure AD Bearer tokens
 *     (`AZURE_AD_TOKEN`, `config.azureAdToken`, or `az account get-access-token` argv-only fallback)
 *   - Full streaming SSE, tool calling, `response_format` (`json_object` & `json_schema`),
 *     `max_completion_tokens` for reasoning models, and corporate proxy/CA/mTLS transport.
 */
import { execFileSync } from 'node:child_process';
import { LLMProvider } from './base.js';
import { scanAndAdaptToolsForProvider } from '../tools/toolScanner.js';
import { normalizeOpenAIChatChoiceResponse } from './wireNormalizer.js';
import { resolveTemperature, safeProviderFetchJson } from './byokHttp.js';
import { streamOpenAICompatibleChat, wantsStreaming } from './byokStream.js';
const DEFAULT_AZURE_API_VERSION = '2025-01-01-preview';
const COGNITIVE_SERVICES_RESOURCE = 'https://cognitiveservices.azure.com';
let cachedEntraToken = null;
export function buildAzureEndpointUrl(params) {
    const apiVersion = (params.apiVersion || process.env.AZURE_OPENAI_API_VERSION || DEFAULT_AZURE_API_VERSION).trim();
    const rawBase = (params.baseUrl || params.endpoint || process.env.AZURE_OPENAI_ENDPOINT || process.env.AZURE_AI_ENDPOINT || '').trim();
    if (!rawBase) {
        throw new Error('Azure OpenAI requires AZURE_OPENAI_ENDPOINT (or baseUrl in config).');
    }
    const parsed = new URL(rawBase);
    const pathLower = parsed.pathname.toLowerCase();
    if (pathLower.includes('/chat/completions')) {
        if (!parsed.searchParams.has('api-version') && apiVersion) {
            parsed.searchParams.set('api-version', apiVersion);
        }
        return parsed.toString();
    }
    const hostLower = parsed.hostname.toLowerCase();
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (hostLower.endsWith('.services.ai.azure.com') || hostLower.endsWith('.models.ai.azure.com')) {
        parsed.pathname = cleanPath.endsWith('/models') ? `${cleanPath}/chat/completions` : `${cleanPath}/models/chat/completions`;
    }
    else {
        const deployment = (params.deployment || process.env.AZURE_OPENAI_DEPLOYMENT || '').trim();
        if (!deployment) {
            throw new Error('Azure OpenAI requires a deployment name (model, azureDeployment, or AZURE_OPENAI_DEPLOYMENT).');
        }
        parsed.pathname = `${cleanPath}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions`;
    }
    if (!parsed.searchParams.has('api-version') && apiVersion) {
        parsed.searchParams.set('api-version', apiVersion);
    }
    return parsed.toString();
}
function resolveEntraBearerToken(explicitToken) {
    const direct = (explicitToken || process.env.AZURE_AD_TOKEN || '').trim();
    if (direct)
        return direct;
    if (cachedEntraToken && cachedEntraToken.expiresAtMs > Date.now() + 60_000) {
        return cachedEntraToken.token;
    }
    try {
        const token = execFileSync('az', ['account', 'get-access-token', '--resource', COGNITIVE_SERVICES_RESOURCE, '--query', 'accessToken', '-o', 'tsv'], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (token) {
            cachedEntraToken = { token, expiresAtMs: Date.now() + 45 * 60 * 1000 };
            return token;
        }
    }
    catch {
        // az CLI not available or not signed in
    }
    throw new Error('Azure Entra ID token could not be resolved. Set AZURE_AD_TOKEN or sign in with `az login`.');
}
export class AzureOpenAIProvider extends LLMProvider {
    azureEndpoint;
    deployment;
    apiVersion;
    azureAdToken;
    useEntraId;
    reasoningEffort;
    allowInsecureHttp;
    constructor(config = {}) {
        super(config);
        this.azureEndpoint = String(config.baseUrl || config.azureEndpoint || process.env.AZURE_OPENAI_ENDPOINT || process.env.AZURE_AI_ENDPOINT || '').trim();
        this.deployment = String(config.azureDeployment || config.model || process.env.AZURE_OPENAI_DEPLOYMENT || 'gpt-4o').trim();
        this.model = this.deployment;
        this.apiVersion = String(config.apiVersion || process.env.AZURE_OPENAI_API_VERSION || DEFAULT_AZURE_API_VERSION).trim();
        this.apiKey = String(config.apiKey || process.env.AZURE_OPENAI_API_KEY || process.env.AZURE_AI_API_KEY || '').trim();
        this.azureAdToken = String(config.azureAdToken || process.env.AZURE_AD_TOKEN || '').trim();
        this.useEntraId = config.useEntraId === true || (!this.apiKey && Boolean(this.azureAdToken));
        const rawEffort = typeof config.reasoningEffort === 'string' ? config.reasoningEffort.trim().toLowerCase() : '';
        this.reasoningEffort = rawEffort || null;
        this.allowInsecureHttp = config.allowInsecureHttp === true;
    }
    usesMaxCompletionTokens() {
        const m = this.model.toLowerCase();
        return /^(?:o[134]|gpt-[56])(?:$|[-.])/.test(m) && !m.includes('-chat');
    }
    async chat(messages, options = {}) {
        const opts = options && typeof options === 'object' ? options : {};
        const endpoint = buildAzureEndpointUrl({
            baseUrl: this.azureEndpoint,
            deployment: this.deployment,
            apiVersion: this.apiVersion
        });
        const prepared = this.prepareMessages(messages);
        const payload = {
            model: this.model,
            messages: prepared
        };
        const isReasoningModel = this.usesMaxCompletionTokens();
        if (!isReasoningModel) {
            payload.temperature = resolveTemperature(opts.temperature, 0.1);
        }
        if (typeof opts.maxTokens === 'number' && Number.isFinite(opts.maxTokens) && opts.maxTokens >= 1) {
            const limit = Math.floor(opts.maxTokens);
            if (isReasoningModel)
                payload.max_completion_tokens = limit;
            else
                payload.max_tokens = limit;
        }
        if (isReasoningModel && this.reasoningEffort && ['low', 'medium', 'high'].includes(this.reasoningEffort)) {
            payload.reasoning_effort = this.reasoningEffort;
        }
        if (opts.jsonSchema && typeof opts.jsonSchema === 'object') {
            payload.response_format = {
                type: 'json_schema',
                json_schema: {
                    name: 'causyne_structured_output',
                    strict: false,
                    schema: opts.jsonSchema
                }
            };
        }
        else if (opts.jsonMode) {
            payload.response_format = { type: 'json_object' };
        }
        let freeFormPaths = new Map();
        if (Array.isArray(opts.tools) && opts.tools.length > 0) {
            const scanReport = scanAndAdaptToolsForProvider(opts.tools, 'openai');
            payload.tools = scanReport.adaptedTools;
            payload.tool_choice = 'auto';
            freeFormPaths = scanReport.freeFormPaths;
        }
        const headers = { 'Content-Type': 'application/json' };
        const secrets = [];
        if (this.useEntraId || !this.apiKey) {
            const bearer = resolveEntraBearerToken(this.azureAdToken);
            headers['Authorization'] = `Bearer ${bearer}`;
            secrets.push(bearer);
        }
        else {
            headers['api-key'] = this.apiKey;
            secrets.push(this.apiKey);
        }
        const data = wantsStreaming(opts)
            ? await streamOpenAICompatibleChat({
                url: endpoint,
                method: 'POST',
                headers,
                payload,
                timeoutMs: opts.timeoutMs,
                signal: opts.signal,
                allowInsecureHttp: this.allowInsecureHttp,
                providerLabel: 'Azure OpenAI',
                secrets,
                hasApiKey: true,
                onChunk: opts.onChunk,
                onReasoningChunk: opts.onReasoningChunk,
                onToolCallReady: opts.onToolCallReady
            })
            : await safeProviderFetchJson({
                url: endpoint,
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
                timeoutMs: opts.timeoutMs,
                signal: opts.signal,
                allowInsecureHttp: this.allowInsecureHttp,
                providerLabel: 'Azure OpenAI',
                secrets,
                hasApiKey: true
            });
        const normalized = normalizeOpenAIChatChoiceResponse(data, { prefix: 'call_az', freeFormPaths });
        const rawChoices = Array.isArray(data['choices']) ? data['choices'] : [];
        const firstChoice = rawChoices[0] && typeof rawChoices[0] === 'object' ? rawChoices[0] : null;
        const finishReason = firstChoice && (typeof firstChoice['finish_reason'] === 'string' || firstChoice['finish_reason'] === null)
            ? firstChoice['finish_reason']
            : undefined;
        return {
            content: normalized.content,
            toolCalls: normalized.toolCalls,
            reasoningContent: normalized.reasoningContent,
            usage: this.normalizeUsage(normalized.rawUsage),
            ...(finishReason !== undefined ? { finishReason } : {})
        };
    }
}

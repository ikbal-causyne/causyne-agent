import { canonicalModelId } from '../modelIds.js';
import { DEFAULT_MODEL_BY_PROVIDER } from '../modelCatalogue.js';
import { LLMProvider } from './base.js';
import { scanAndAdaptToolsForProvider, normalizeToolName } from '../tools/toolScanner.js';
import { prepareMessagesForAnthropic, safeParseJsonObject, sanitizeProviderToolId, serializeAndDecodeArguments } from './wireNormalizer.js';
import { ProviderHttpError, requireApiKey, resolveTemperature, safeProviderFetchJson } from './byokHttp.js';
import { streamAnthropicMessages, wantsStreaming } from './byokStream.js';
const PROMPT_CACHE_MODELS = [
    'claude-3-7-sonnet',
    'claude-3-5-sonnet',
    'claude-3-5-haiku',
    'claude-3-opus',
    'claude-fable-5',
    'claude-mythos-5',
    'claude-opus-5',
    'claude-sonnet-5',
    'claude-haiku-5',
    'claude-opus-4-8',
    'claude-opus-4-7',
    'claude-opus-4-6',
    'claude-sonnet-4-6',
    'claude-opus-4-5',
    'claude-sonnet-4-5',
    'claude-haiku-4-5'
];
const TOOL_SEARCH_MODELS = [
    'claude-fable-5',
    'claude-mythos-5',
    'claude-opus-5',
    'claude-sonnet-5',
    'claude-haiku-5',
    'claude-opus-4-8',
    'claude-opus-4-7',
    'claude-opus-4-6',
    'claude-sonnet-4-6',
    'claude-opus-4-5',
    'claude-sonnet-4-5',
    'claude-haiku-4-5'
];
const NO_SAMPLING_MODELS = [
    'claude-fable-5',
    'claude-mythos-5',
    'claude-opus-5',
    'claude-opus-4-8',
    'claude-opus-4-7',
    'claude-sonnet-5'
];
const MID_CONVERSATION_SYSTEM_MODELS = [
    'claude-fable-5',
    'claude-mythos-5',
    'claude-opus-5',
    'claude-opus-4-8'
];
const ADAPTIVE_THINKING_MODELS = [
    'claude-fable-5',
    'claude-mythos-5',
    'claude-opus-5',
    'claude-opus-4-8',
    'claude-opus-4-7',
    'claude-opus-4-6',
    'claude-sonnet-5',
    'claude-sonnet-4-6'
];
const THINKS_BY_DEFAULT_MODELS = [
    'claude-fable-5',
    'claude-mythos-5',
    'claude-opus-5'
];
const THINKING_ALWAYS_ON_MODELS = [
    'claude-fable-5',
    'claude-mythos-5'
];
const EFFORT_MODELS = [...ADAPTIVE_THINKING_MODELS, 'claude-opus-4-5'];
const LIMITED_EFFORT_MODELS = ['claude-opus-4-5', 'claude-opus-4-6', 'claude-sonnet-4-6'];
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
function modelMatches(model, list) {
    const normalized = (model || '').toLowerCase();
    return list.some(supported => normalized.startsWith(supported));
}
export class AnthropicProvider extends LLMProvider {
    enableToolSearch;
    enableCaching;
    cacheTtl;
    reasoningEffort;
    showReasoning;
    reasoningBudgetTokens;
    allowInsecureHttp;
    constructor(config = {}) {
        super(config);
        const customUrl = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : '';
        this.baseUrl = customUrl || 'https://api.anthropic.com/v1/messages';
        this.allowInsecureHttp = config.allowInsecureHttp === true;
        this.model = String(canonicalModelId(config.model || DEFAULT_MODEL_BY_PROVIDER['anthropic']) || '');
        this.visionModels = ['*'];
        this.audioModels = [];
        this.imagePayloadFormat = 'anthropic';
        this.preserveThinkingBlocks = true;
        this.preserveReasoningContent = false;
        this.enableToolSearch = config.enableToolSearch !== false;
        this.enableCaching = config.enablePromptCaching !== false;
        this.cacheTtl = config.promptCacheTtl === '1h' ? '1h' : '5m';
        this.reasoningEffort = config.reasoningEffort || null;
        this.showReasoning = config.showReasoning === true;
        this.reasoningBudgetTokens = typeof config.reasoningBudgetTokens === 'number' ? config.reasoningBudgetTokens : null;
    }
    cacheControl() {
        return this.cacheTtl === '5m'
            ? { type: 'ephemeral' }
            : { type: 'ephemeral', ttl: this.cacheTtl };
    }
    supportsToolSearch() {
        if (!this.enableToolSearch)
            return false;
        return modelMatches(this.model, TOOL_SEARCH_MODELS);
    }
    rejectsSamplingParameters() {
        return modelMatches(this.model, NO_SAMPLING_MODELS);
    }
    supportsAdaptiveThinking() {
        return modelMatches(this.model, ADAPTIVE_THINKING_MODELS);
    }
    resolveEffort() {
        if (!modelMatches(this.model, EFFORT_MODELS))
            return null;
        const requested = String(this.reasoningEffort || '').toLowerCase();
        if (!EFFORT_LEVELS.includes(requested))
            return null;
        if (modelMatches(this.model, LIMITED_EFFORT_MODELS) && (requested === 'xhigh' || requested === 'max')) {
            return 'high';
        }
        return requested;
    }
    buildThinking() {
        if (modelMatches(this.model, THINKING_ALWAYS_ON_MODELS))
            return null;
        if (this.reasoningEffort === 'off') {
            if (!modelMatches(this.model, THINKS_BY_DEFAULT_MODELS))
                return null;
            const effort = this.resolveEffort();
            if (effort === 'xhigh' || effort === 'max')
                return null;
            return { type: 'disabled' };
        }
        if (this.supportsAdaptiveThinking()) {
            const thinking = { type: 'adaptive' };
            if (this.showReasoning)
                thinking['display'] = 'summarized';
            return thinking;
        }
        if (this.reasoningBudgetTokens) {
            return { type: 'enabled', budget_tokens: this.reasoningBudgetTokens };
        }
        if (this.reasoningEffort && ['claude-3-7-sonnet', 'claude-sonnet-4', 'claude-opus-4'].some((p) => (this.model || '').toLowerCase().startsWith(p))) {
            const budgetMap = {
                low: 4096,
                medium: 10240,
                high: 24576,
                xhigh: 32768,
                max: 48000,
                ultra: 48000
            };
            const budget = budgetMap[this.reasoningEffort.toLowerCase()];
            if (budget) {
                return { type: 'enabled', budget_tokens: budget };
            }
        }
        return null;
    }
    supportsMidConversationSystem() {
        return modelMatches(this.model, MID_CONVERSATION_SYSTEM_MODELS);
    }
    async chat(messages, options = {}) {
        messages = prepareMessagesForAnthropic(this, messages);
        const systemBlocks = [];
        const anthropicMessages = [];
        const MAX_SYSTEM_CACHE_BREAKPOINTS = 2;
        let totalCacheBreakpoints = 0;
        const toContentBlocks = (val) => {
            if (Array.isArray(val))
                return val.map((item) => (item && typeof item === 'object' ? { ...item } : { type: 'text', text: String(item ?? '') }));
            if (typeof val === 'string' && val.length > 0)
                return [{ type: 'text', text: val }];
            return [];
        };
        const pushAnthropicMessage = (role, content) => {
            const prev = anthropicMessages[anthropicMessages.length - 1];
            if (prev && prev['role'] === role && (role === 'user' || role === 'assistant')) {
                const merged = [...toContentBlocks(prev['content']), ...toContentBlocks(content)];
                prev['content'] = merged.length > 0 ? merged : '';
            }
            else {
                anthropicMessages.push({ role, content });
            }
        };
        const allowInlineSystem = this.supportsMidConversationSystem();
        const anchoredSystemIndices = [];
        for (const msg of messages) {
            if (msg.role === 'system') {
                const isMidConversation = anthropicMessages.length > 0;
                const lastEmitted = anthropicMessages[anthropicMessages.length - 1];
                const sysText = String(msg.content ?? '');
                if (!sysText.trim())
                    continue;
                if (isMidConversation) {
                    if (allowInlineSystem && lastEmitted?.['role'] === 'user') {
                        anthropicMessages.push({ role: 'system', content: sysText });
                    }
                    else {
                        // Keep mid-conversation notices in chronological order without mutating the cached top system prefix.
                        pushAnthropicMessage('user', `<system-reminder>\n${sysText}\n</system-reminder>`);
                    }
                    continue;
                }
                const block = { type: 'text', text: sysText };
                if (msg.cacheAnchor)
                    anchoredSystemIndices.push(systemBlocks.length);
                systemBlocks.push(block);
            }
            else if (msg.role === 'tool') {
                let toolContent = msg.content ?? '';
                if (typeof toolContent !== 'string' && !Array.isArray(toolContent)) {
                    try {
                        toolContent = JSON.stringify(toolContent);
                    }
                    catch {
                        toolContent = String(toolContent);
                    }
                }
                const toolResultBlock = {
                    type: 'tool_result',
                    tool_use_id: sanitizeProviderToolId(msg.tool_call_id, 'toolu', 0),
                    content: toolContent
                };
                const lastMsg = anthropicMessages[anthropicMessages.length - 1];
                if (lastMsg && lastMsg['role'] === 'user' && Array.isArray(lastMsg['content']) && lastMsg['content'][0]?.type === 'tool_result') {
                    lastMsg['content'].push(toolResultBlock);
                }
                else {
                    pushAnthropicMessage('user', [toolResultBlock]);
                }
            }
            else if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
                const contentBlocks = [];
                if (Array.isArray(msg.thinking_blocks)) {
                    contentBlocks.push(...msg.thinking_blocks);
                }
                if (typeof msg.content === 'string' && msg.content.length > 0) {
                    contentBlocks.push({ type: 'text', text: msg.content });
                }
                for (let idx = 0; idx < msg.tool_calls.length; idx++) {
                    const tc = msg.tool_calls[idx];
                    if (!tc || typeof tc !== 'object')
                        continue;
                    const toolName = normalizeToolName(tc.function?.name || '');
                    if (!toolName)
                        continue;
                    contentBlocks.push({
                        type: 'tool_use',
                        id: sanitizeProviderToolId(tc.id, 'toolu', idx),
                        name: toolName,
                        input: safeParseJsonObject(tc.function?.arguments)
                    });
                }
                if (contentBlocks.length > 0) {
                    pushAnthropicMessage('assistant', contentBlocks);
                }
            }
            else {
                const { cacheAnchor: _c, thinking_blocks: rawThinking, reasoning_content: _rc, spillPath: _sp, ...clean } = msg;
                const nextContent = clean.content ?? '';
                if (clean.role === 'assistant' && Array.isArray(rawThinking) && rawThinking.length > 0) {
                    const blocks = [...rawThinking, ...toContentBlocks(nextContent)];
                    pushAnthropicMessage('assistant', blocks);
                }
                else if (clean.role === 'user' || clean.role === 'assistant') {
                    pushAnthropicMessage(clean.role, nextContent);
                }
                else {
                    anthropicMessages.push({ ...clean, content: nextContent });
                }
            }
        }
        // Place up to 2 system cache breakpoints on the first AND last cache-anchored
        // system blocks so the entire static system prefix (base prompt + tools +
        // workspace/instructions + active skill) stays cached under Anthropic's 4-breakpoint limit.
        if (this.enableCaching && anchoredSystemIndices.length > 0) {
            const selectedIndices = anchoredSystemIndices.length <= MAX_SYSTEM_CACHE_BREAKPOINTS
                ? anchoredSystemIndices
                : [anchoredSystemIndices[0], anchoredSystemIndices[anchoredSystemIndices.length - 1]];
            for (const idx of selectedIndices) {
                const targetBlock = systemBlocks[idx];
                if (targetBlock && totalCacheBreakpoints < MAX_SYSTEM_CACHE_BREAKPOINTS) {
                    targetBlock['cache_control'] = this.cacheControl();
                    totalCacheBreakpoints++;
                }
            }
        }
        const apiKey = requireApiKey(this.apiKey, 'Anthropic');
        const payload = {
            model: this.model,
            ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}),
            messages: anthropicMessages,
            max_tokens: typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens) && options.maxTokens >= 1
                ? Math.floor(options.maxTokens)
                : 16000
        };
        const thinking = this.buildThinking();
        const thinkingActive = Boolean(thinking && thinking['type'] !== 'disabled');
        if (!this.rejectsSamplingParameters() && !thinkingActive) {
            payload['temperature'] = resolveTemperature(options.temperature, 0.1);
        }
        if (thinking) {
            if (thinking['type'] === 'enabled' && typeof thinking['budget_tokens'] === 'number' && Number.isFinite(thinking['budget_tokens'])) {
                if (payload['max_tokens'] <= 1024)
                    payload['max_tokens'] = 2048;
                thinking['budget_tokens'] = Math.max(1024, Math.min(Math.floor(thinking['budget_tokens']), payload['max_tokens'] - 1));
            }
            payload['thinking'] = thinking;
        }
        const effort = this.resolveEffort();
        if (effort)
            payload['output_config'] = { ...(payload['output_config'] || {}), effort };
        let freeFormPaths = new Map();
        let toolSearchUsed = false;
        if (options.tools && options.tools.length > 0) {
            const useToolSearch = this.supportsToolSearch();
            const coreToolCount = Number.isInteger(options.coreToolCount) ? options.coreToolCount : options.tools.length;
            const scanReport = scanAndAdaptToolsForProvider(options.tools, 'anthropic', {
                useToolSearch,
                coreToolCount
            });
            const converted = scanReport.adaptedTools;
            freeFormPaths = scanReport.freeFormPaths;
            if (useToolSearch) {
                toolSearchUsed = true;
                payload['tools'] = [
                    { type: 'tool_search_tool_regex_20251119', name: 'tool_search_tool_regex' },
                    ...converted
                ];
            }
            else {
                payload['tools'] = converted;
            }
            if (this.enableCaching && totalCacheBreakpoints < 4) {
                const anchorIndex = useToolSearch
                    ? Math.min(coreToolCount, payload['tools'].length - 1)
                    : payload['tools'].length - 1;
                const anchor = payload['tools'][anchorIndex];
                if (anchor && !anchor.defer_loading && !anchor.type) {
                    anchor.cache_control = this.cacheControl();
                    totalCacheBreakpoints++;
                }
            }
        }
        // Rolling conversation-history cache breakpoint on the latest user turn (within 4-breakpoint limit)
        if (this.enableCaching && totalCacheBreakpoints < 4 && anthropicMessages.length >= 2) {
            for (let i = anthropicMessages.length - 1; i >= 0; i--) {
                const candidate = anthropicMessages[i];
                if (candidate['role'] !== 'user')
                    continue;
                if (typeof candidate['content'] === 'string' && candidate['content'].trim().length > 0) {
                    candidate['content'] = [{ type: 'text', text: candidate['content'], cache_control: this.cacheControl() }];
                    totalCacheBreakpoints++;
                    break;
                }
                if (Array.isArray(candidate['content']) && candidate['content'].length > 0) {
                    const lastBlock = candidate['content'][candidate['content'].length - 1];
                    if (lastBlock && typeof lastBlock === 'object' && !lastBlock.cache_control) {
                        lastBlock.cache_control = this.cacheControl();
                        totalCacheBreakpoints++;
                        break;
                    }
                }
            }
        }
        const endpoint = this.baseUrl || 'https://api.anthropic.com/v1/messages';
        const headers = {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01'
        };
        if (toolSearchUsed) {
            headers['anthropic-beta'] = 'advanced-tool-use-2025-11-20';
        }
        const executeAnthropicRequest = async (reqPayload, reqHeaders) => {
            const requestOpts = {
                url: endpoint,
                method: 'POST',
                headers: reqHeaders,
                signal: options.signal,
                timeoutMs: options.timeoutMs,
                providerLabel: 'Anthropic',
                secrets: [apiKey],
                hasApiKey: true,
                allowInsecureHttp: this.allowInsecureHttp
            };
            return wantsStreaming(options)
                ? await streamAnthropicMessages({
                    ...requestOpts,
                    payload: reqPayload,
                    onChunk: options.onChunk,
                    onReasoningChunk: options.onReasoningChunk,
                    onToolCallReady: options.onToolCallReady
                })
                : await safeProviderFetchJson({
                    ...requestOpts,
                    body: JSON.stringify(reqPayload)
                });
        };
        const hasAdvancedFeature = Boolean(toolSearchUsed || payload['thinking'] || payload['output_config']);
        let data;
        try {
            data = await executeAnthropicRequest(payload, headers);
        }
        catch (err) {
            const isFeatureReject400 = hasAdvancedFeature
                && err instanceof ProviderHttpError
                && err.status === 400
                && /(?:tool_search|defer_loading|anthropic-beta|thinking|output_config|effort|extra inputs|unexpected|not supported)/i.test(err.message);
            if (!isFeatureReject400)
                throw err;
            // Conservative single-shot fallback for Anthropic gateways/proxies/tiers
            // that reject beta tool_search, adaptive thinking, or output_config fields.
            const fallbackPayload = { ...payload };
            delete fallbackPayload['thinking'];
            delete fallbackPayload['output_config'];
            if (toolSearchUsed && Array.isArray(options.tools) && options.tools.length > 0) {
                const plainScan = scanAndAdaptToolsForProvider(options.tools, 'anthropic', {
                    useToolSearch: false
                });
                fallbackPayload['tools'] = plainScan.adaptedTools;
                freeFormPaths = plainScan.freeFormPaths;
            }
            const fallbackHeaders = { ...headers };
            delete fallbackHeaders['anthropic-beta'];
            data = await executeAnthropicRequest(fallbackPayload, fallbackHeaders);
        }
        let content = '';
        const toolCalls = [];
        const thinkingBlocks = [];
        let reasoningContent = '';
        for (const block of (Array.isArray(data['content']) ? data['content'] : [])) {
            if (!block || typeof block !== 'object')
                continue;
            if (block.type === 'thinking' || block.type === 'redacted_thinking') {
                thinkingBlocks.push(block);
                if (typeof block.thinking === 'string')
                    reasoningContent += block.thinking;
            }
            else if (block.type === 'text') {
                content += typeof block.text === 'string' ? block.text : '';
            }
            else if (block.type === 'tool_use') {
                const callName = normalizeToolName(block.name || '');
                if (!callName)
                    continue;
                const serializedArgs = typeof block._rawPartialJson === 'string' && block._rawPartialJson.trim().length > 0
                    ? block._rawPartialJson
                    : serializeAndDecodeArguments(block.input || {}, callName, freeFormPaths);
                toolCalls.push({
                    id: sanitizeProviderToolId(block.id, 'toolu', toolCalls.length),
                    type: 'function',
                    function: {
                        name: callName,
                        arguments: serializedArgs
                    }
                });
            }
        }
        const rawStopReason = typeof data['stop_reason'] === 'string' ? data['stop_reason'] : null;
        const finishReason = rawStopReason === 'max_tokens'
            ? 'max_tokens'
            : rawStopReason === 'end_turn'
                ? 'stop'
                : rawStopReason === 'tool_use'
                    ? 'tool_calls'
                    : rawStopReason;
        const rawUsage = data['usage'];
        const nonNeg = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
        const inputTokens = nonNeg(rawUsage?.input_tokens);
        const cacheReadTokens = nonNeg(rawUsage?.cache_read_input_tokens);
        const cacheCreateTokens = nonNeg(rawUsage?.cache_creation_input_tokens);
        const outputTokens = nonNeg(rawUsage?.output_tokens);
        const totalPromptTokens = inputTokens + cacheReadTokens + cacheCreateTokens;
        return {
            content: content.trim(),
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            thinkingBlocks: thinkingBlocks.length > 0 ? thinkingBlocks : undefined,
            reasoningContent: reasoningContent.trim() || undefined,
            finishReason,
            usage: {
                promptTokens: totalPromptTokens,
                completionTokens: outputTokens,
                cachedPromptTokens: cacheReadTokens,
                cacheWriteMultiplier: this.cacheTtl === '5m' ? 1.25 : 2.0,
                cacheWriteTokens: cacheCreateTokens,
                ...(totalPromptTokens > 0 || outputTokens > 0 ? { measurement: 'provider_reported' } : {})
            }
        };
    }
}

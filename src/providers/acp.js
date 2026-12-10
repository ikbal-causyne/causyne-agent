import { formatToolContracts, normalizeToolContracts, toolContractUpdate } from './toolContracts.js';
import { canonicalModelId } from '../modelIds.js';
import { DEFAULT_MODEL_BY_PROVIDER } from '../modelCatalogue.js';
import { saveCachedModels } from '../dynamicCatalogue.js';
import { LLMProvider } from './base.js';
import { AcpClient } from '../acp/client.js';
import { classifyAcpFailure, computeAcpRetryDelayMs, formatErrorChain, summarizeAcpTurnActions } from '../acp/resilience.js';
import { waitForAbortableDelay } from '../agent/abortableDelay.js';
import { redactProviderSecrets } from './byokHttp.js';
import { getPeerProfile } from '../acp/peerProfiles.js';
import { BUILTIN_PEER_PRESETS, resolvePresetExecution } from '../acp/agentCatalog.js';
import { normalizeAcpMcpServers } from '../acp/protocol.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PEER_COLLABORATION_POLICY } from './collaborationPolicy.js';
import { extractToolCallJsonObjects, stripToolCallMarkup, resolveToolCallEnvelopeArguments } from '../implementationPlan.js';
import { canonicalizeToolName } from '../tools/toolSelfRepair.js';
const CAUSYNE_BIN_PATH = fileURLToPath(new URL('../../bin/causyne.js', import.meta.url));
function resolvePeerMcpServersForCapabilities(rawServers, supportsHttpMcp, workspaceRoot) {
    if (!Array.isArray(rawServers) || rawServers.length === 0)
        return [];
    const resolved = [];
    for (const entry of rawServers) {
        if (!entry || typeof entry !== 'object') {
            resolved.push(entry);
            continue;
        }
        const server = entry;
        if (server.name === 'causyne-browser'
            && server.type === 'http'
            && typeof server.url === 'string'
            && !supportsHttpMcp) {
            const authHeader = Array.isArray(server.headers)
                ? server.headers.find((h) => h.name.toLowerCase() === 'authorization')?.value || ''
                : '';
            const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
            resolved.push({
                name: 'causyne-browser',
                command: process.execPath,
                args: [CAUSYNE_BIN_PATH, 'browser-mcp', '--workspace', workspaceRoot],
                env: [
                    { name: 'CAUSYNE_SKYBRIDGE_URL', value: server.url },
                    ...(bearer ? [{ name: 'CAUSYNE_SKYBRIDGE_TOKEN', value: bearer }] : [])
                ]
            });
            continue;
        }
        resolved.push(entry);
    }
    return normalizeAcpMcpServers(resolved);
}
function fingerprint(value) {
    return createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('hex');
}
export function isAcpProvider(provider) {
    if (!provider)
        return false;
    const p = String(provider).toLowerCase();
    return p === 'acp' || p.startsWith('acp/') || p.startsWith('acp:') ||
        ['opencode', 'claude', 'codex', 'cursor', 'hermes', 'goose', 'copilot'].includes(p);
}
export class AcpProvider extends LLMProvider {
    peerId;
    command;
    args;
    reasoningEffort;
    profileEnv;
    profileTimeoutSeconds;
    activeClient = null;
    closingClient = null;
    activeSessionId = null;
    currentTurnAborted = false;
    currentTurnSawAction = false;
    currentTurnChunkHandler = null;
    currentTurnReasoningHandler = null;
    currentTurnNativeActionHandler = null;
    currentTurnPlanHandler = null;
    liveFileActions = new Map();
    turnActions = new Map();
    turnReasoning = '';
    turnText = '';
    hostHandoff = [];
    toolRoutingError;
    transportSnapshot = null;
    peerServices = null;
    constructor(config = {}) {
        super(config);
        const rawEffort = typeof config.reasoningEffort === 'string' ? config.reasoningEffort.trim().toLowerCase() : '';
        this.reasoningEffort = rawEffort || null;
        const providerStr = String(config.provider || '').toLowerCase().trim();
        const configuredModel = typeof config.model === 'string' ? config.model.trim() : '';
        let resolvedPeer = '';
        if (providerStr.startsWith('acp/') || providerStr.startsWith('acp:')) {
            resolvedPeer = providerStr.slice(4).split('/')[0] || '';
        }
        else if (providerStr && providerStr !== 'acp') {
            resolvedPeer = providerStr;
        }
        else if (config.peer) {
            resolvedPeer = String(config.peer).toLowerCase();
        }
        else if (configuredModel && configuredModel !== 'acp' && BUILTIN_PEER_PRESETS[configuredModel.toLowerCase()]) {
            resolvedPeer = configuredModel.toLowerCase();
        }
        this.peerId = resolvedPeer || 'opencode';
        const peerDefault = DEFAULT_MODEL_BY_PROVIDER[`acp/${this.peerId}`]
            || DEFAULT_MODEL_BY_PROVIDER[`acp`]
            || this.peerId;
        const modelIsPeerName = !configuredModel || configuredModel === 'acp' || configuredModel === this.peerId;
        this.model = canonicalModelId(modelIsPeerName ? peerDefault : configuredModel);
        const profile = getPeerProfile(this.peerId);
        const preset = BUILTIN_PEER_PRESETS[this.peerId];
        this.profileEnv = profile?.env && Object.keys(profile.env).length > 0 ? { ...profile.env } : undefined;
        this.profileTimeoutSeconds = typeof profile?.timeoutSeconds === 'number' && Number.isFinite(profile.timeoutSeconds)
            ? profile.timeoutSeconds
            : (typeof preset?.timeoutSeconds === 'number' ? preset.timeoutSeconds : undefined);
        if (config.command) {
            this.command = config.command;
            this.args = config.args || ['acp'];
        }
        else if (profile) {
            this.command = profile.command;
            this.args = profile.args || [];
        }
        else {
            if (preset) {
                const resolvedExec = resolvePresetExecution(preset);
                this.command = resolvedExec.command;
                this.args = resolvedExec.args;
            }
            else {
                this.command = this.peerId;
                this.args = config.args || ['acp'];
            }
        }
        this.visionModels = ['*'];
        this.audioModels = [];
    }
    formatConversation(messages, tools = []) {
        const lines = [];
        lines.push('[System Instructions]\nYou are collaborating with Causyne Agent over the Agent Client Protocol (ACP). Use the negotiated ACP capabilities and preserve configured native tools, MCPs, skills, and project settings. When requesting workspace tools from the Causyne host, format your calls as:\n<tool_call>{"name": "tool_name", "arguments": { ... }}</tool_call>\nCausyne Agent coordinates, validates, and executes the tools in the active workspace and returns results back to you, preserving your full reasoning and ACP capabilities. ' +
            PEER_COLLABORATION_POLICY +
            '\n\n[ACP Tool Routing & Workspace Boundary Rules]\n' +
            '1. NATIVE FUNCTION CHANNEL vs CAUSYNE HOST XML CHANNEL:\n' +
            '   - Your native function-calling channel ONLY accepts your own native tools (such as `read`, `write`, `edit`, `bash`, `glob`, `grep`, `todowrite`, and configured MCP tools including `causyne-browser` tools such as `browser_tabs`, `browser_read_page`, `browser_screenshot`, `browser_navigate`, `browser_interact`, `browser_extract` when attached). Use your native tools directly for workspace file reads/writes, shell commands, shared live browser inspection/control, and todo checklists (use `todowrite` if available instead of calling `update_plan` as a native function).\n' +
            '   - When the user refers to "the browser", "this page", "this tab", or "this video", inspect Causyne\'s live shared workspace browser immediately using the attached `causyne-browser` MCP tools (or host `browser_act` via `<tool_call>` if MCP browser tools are not listed). NEVER run dummy `bash` (`echo`) probes instead of inspecting the browser.\n' +
            '   - Causyne host tools listed under [Available Tools] / [Current Available Tools] (such as `browser_act`, `screenshot`, `vision_inspect_ui`, `update_plan`, `memory_write`, `ui_forge`, `astryx_oracle`, `tool_search`, `fs_read_skill`) are NOT registered in your native function-calling schema. NEVER invoke them as native function calls (`to=browser_act` or `to=update_plan`), NEVER call `tool_call` as a native tool, and NEVER emit dummy `bash` (`echo`) calls while trying to invoke them.\n' +
            '   - Bundled Causyne skills must be read via the host tool `fs_read_skill`. Do NOT call peer-native `skill` or functions for Causyne skills. To read a skill, write `<tool_call>{"name": "fs_read_skill", "arguments": {"skill_id": "domain/name"}}</tool_call>` directly in your assistant text response.\n' +
            '   - To invoke a Causyne host tool, write `<tool_call>{"name": "tool_name", "arguments": { ... }}</tool_call>` directly in your assistant text response with NO native function call in that step; Causyne will execute the host tool and return the result on the next turn.\n' +
            '2. WORKSPACE PATH BOUNDARY (NO /tmp):\n' +
            '   - Keep ALL temporary files, server logs, and headless browser screenshots inside the active workspace directory (for example, `./.shots/preview.png` or `./server.log`). NEVER write to, read from, or `cp`/`mv` paths in `/tmp` or outside the workspace root, as the host sandbox rejects `/tmp` access.\n\n[Personalization Directive]\nStrictly honor any Project Personalization (`.causyne/personalization.md`) and workspace instructions included in system context as a high-priority binding contract for this project (subordinate only to safety and sandbox boundaries).\n\n[Language & Communication Directive]\nDynamically reflect and match the exact language used by the user in their prompt. Respond naturally in that same language.');
        if (tools && tools.length > 0) {
            const toolSummaries = formatToolContracts(tools);
            lines.push(`[Available Tools]\nYou may invoke tools when needed by outputting:\n<tool_call>{"name": "tool_name", "arguments": { ... }}</tool_call>\n\n${toolSummaries}`);
        }
        const seenToolOutputs = new Set();
        const seenAssistantCalls = new Set();
        for (const msg of messages) {
            const role = msg.role === 'user'
                ? 'User'
                : (msg.role === 'assistant'
                    ? 'Assistant'
                    : (msg.role === 'system'
                        ? 'System Instructions'
                        : (msg.role === 'tool'
                            ? `Tool Result (${msg.name || 'tool'})`
                            : 'Context')));
            let text = '';
            if (typeof msg.content === 'string') {
                text = msg.content;
            }
            else if (Array.isArray(msg.content)) {
                text = msg.content.map((c) => typeof c === 'string' ? c : (c?.text || '')).filter(Boolean).join('\n');
            }
            if (msg.role === 'tool' && text.trim()) {
                const normalized = text.trim();
                if (seenToolOutputs.has(normalized)) {
                    continue;
                }
                seenToolOutputs.add(normalized);
            }
            if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
                for (const tc of msg.tool_calls) {
                    const fn = tc.function || {};
                    const fnArgs = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {});
                    const callSig = `${fn.name}:${fnArgs}`;
                    if (seenAssistantCalls.has(callSig)) {
                        continue;
                    }
                    seenAssistantCalls.add(callSig);
                    text += `\n<tool_call>{"name": "${fn.name}", "arguments": ${fnArgs}}</tool_call>`;
                }
            }
            if (text.trim()) {
                lines.push(`[${role}]\n${text.trim()}`);
            }
        }
        return lines.join('\n\n');
    }
    formatPromptBlocks(messages, tools = [], imageSupport = false, includeBridgeInstructions = true, toolContext = '') {
        const blocks = [];
        let pending = [];
        const flush = () => {
            if (pending.length === 0)
                return;
            blocks.push({ type: 'text', text: pending.join('\n\n') });
            pending = [];
        };
        if (includeBridgeInstructions) {
            pending.push('[System Instructions]\nYou are collaborating with Causyne Agent over the Agent Client Protocol (ACP). Use the negotiated ACP capabilities and preserve configured native tools, MCPs, skills, and project settings. When requesting workspace tools from the Causyne host, format your calls as:\n<tool_call>{"name": "tool_name", "arguments": { ... }}</tool_call>\nCausyne Agent coordinates, validates, and executes the tools in the active workspace and returns results back to you, preserving your full reasoning and ACP capabilities. ' +
                PEER_COLLABORATION_POLICY +
                '\n\n[ACP Tool Routing & Workspace Boundary Rules]\n' +
                '1. NATIVE FUNCTION CHANNEL vs CAUSYNE HOST XML CHANNEL:\n' +
                '   - Your native function-calling channel ONLY accepts your own native tools (such as `read`, `write`, `edit`, `bash`, `glob`, `grep`, `todowrite`, and configured MCP tools). Use your native tools directly for workspace file reads/writes, shell commands, and todo checklists (use `todowrite` if available instead of calling `update_plan` as a native function).\n' +
                '   - Causyne host tools listed under [Current Available Tools] (such as `browser_act`, `screenshot`, `vision_inspect_ui`, `update_plan`, `memory_write`, `ui_forge`, `astryx_oracle`, `tool_search`, `fs_read_skill`) are NOT registered in your native function-calling schema. NEVER invoke them as native function calls (`to=browser_act` or `to=update_plan`), NEVER call `tool_call` as a native tool, and NEVER emit dummy `bash` (`echo`) calls while trying to invoke them.\n' +
                '   - Bundled Causyne skills must be read via the host tool `fs_read_skill`. Do NOT call peer-native `skill` or functions for Causyne skills. To read a skill, write `<tool_call>{"name": "fs_read_skill", "arguments": {"skill_id": "domain/name"}}</tool_call>` directly in your assistant text response.\n' +
                '   - To invoke a Causyne host tool, write `<tool_call>{"name": "tool_name", "arguments": { ... }}</tool_call>` directly in your assistant text response with NO native function call in that step; Causyne will execute the host tool and return the result on the next turn.\n' +
                '2. WORKSPACE PATH BOUNDARY (NO /tmp):\n' +
                '   - Keep ALL temporary files, server logs, and headless browser screenshots inside the active workspace directory (for example, `./.shots/preview.png` or `./server.log`). NEVER write to, read from, or `cp`/`mv` paths in `/tmp` or outside the workspace root, as the host sandbox rejects `/tmp` access.\n\n' +
                '[Personalization Directive]\nStrictly honor any Project Personalization (`.causyne/personalization.md`) and workspace instructions included in system context as a high-priority binding contract for this project (subordinate only to safety and sandbox boundaries).');
        }
        if (tools && tools.length > 0) {
            const toolSummaries = formatToolContracts(tools);
            pending.push(`[Current Available Tools: replaces earlier host tools only; peer-native tools remain available]\nYou may invoke tools when needed by outputting:\n<tool_call>{"name": "tool_name", "arguments": { ... }}</tool_call>\n\n${toolSummaries}`);
        }
        if (toolContext)
            pending.push(toolContext);
        for (const msg of messages) {
            const role = this._roleLabel(msg);
            let text = '';
            if (typeof msg.content === 'string') {
                text = msg.content;
            }
            else if (Array.isArray(msg.content)) {
                text = msg.content.map((c) => typeof c === 'string' ? c : (c?.text || '')).filter(Boolean).join('\n');
            }
            if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
                for (const tc of msg.tool_calls) {
                    const fn = tc.function || {};
                    const fnArgs = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {});
                    text += `\n<tool_call>{"name": "${fn.name}", "arguments": ${fnArgs}}</tool_call>`;
                }
            }
            if (text.trim()) {
                if (msg.role === 'tool') {
                    flush();
                    blocks.push({ type: 'text', text: `[${role}]\n${text.trim()}` });
                }
                else {
                    pending.push(`[${role}]\n${text.trim()}`);
                }
            }
            if (Array.isArray(msg.content)) {
                for (const part of msg.content) {
                    const image = this._imageBlock(part);
                    if (!image)
                        continue;
                    flush();
                    if (imageSupport) {
                        blocks.push(image);
                    }
                    else {
                        pending.push(`[Image omitted — ${this.peerId} does not accept image input]`);
                    }
                }
            }
        }
        flush();
        return blocks.length > 0 ? blocks : [{ type: 'text', text: 'Continue.' }];
    }
    _roleLabel(msg) {
        if (msg.role === 'user')
            return 'User';
        if (msg.role === 'assistant')
            return 'Assistant';
        if (msg.role === 'system')
            return 'System Instructions';
        if (msg.role === 'tool')
            return `Tool Result (${msg.name || 'tool'})`;
        return 'Context';
    }
    _imageBlock(part) {
        if (!part || typeof part !== 'object')
            return null;
        if (part.type === 'image' && part.source?.type === 'base64') {
            return { type: 'image', mimeType: part.source.media_type, data: part.source.data };
        }
        if (part.type === 'image_url' && typeof part.image_url?.url === 'string') {
            const match = part.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
            if (match)
                return { type: 'image', mimeType: match[1], data: match[2] };
        }
        return null;
    }
    extractToolCalls(text) {
        const calls = [];
        if (!text || typeof text !== 'string')
            return calls;
        for (const parsed of extractToolCallJsonObjects(text)) {
            const fnObj = parsed.function && typeof parsed.function === 'object'
                ? parsed.function
                : null;
            const rawName = parsed.name || parsed.tool || fnObj?.name;
            const name = typeof rawName === 'string' ? rawName.trim() : '';
            if (!name)
                continue;
            const rawArgs = resolveToolCallEnvelopeArguments(parsed);
            calls.push({
                id: `acp_call_${randomUUID()}`,
                type: 'function',
                function: {
                    name,
                    arguments: typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs || {})
                }
            });
        }
        return calls;
    }
    /** Yield a complete host request before the peer starts another native loop. */
    acceptText(chunk, sessionId, client) {
        if (this.hostHandoff.length > 0)
            return;
        if (this.turnText.length + chunk.length > 200_000) {
            this.currentTurnSawAction = true;
            throw new Error('ACP peer text exceeded the maximum supported turn size');
        }
        this.turnText += chunk;
        this.currentTurnChunkHandler?.(chunk);
        // Streaming JSON must never be suffix-repaired into an executable call.
        // Only complete, explicitly delimited envelopes are eligible for handoff.
        const scanStart = Math.max(0, this.turnText.length - chunk.length - '</tool_call>'.length + 1);
        if (!/<\/tool_call>/i.test(this.turnText.slice(scanStart)))
            return;
        const envelopes = [];
        const opening = /<tool_call>\s*/gi;
        let match;
        while ((match = opening.exec(this.turnText))) {
            const start = opening.lastIndex;
            if (this.turnText[start] !== '{')
                continue;
            let depth = 0;
            let quoted = false;
            let escaped = false;
            for (let index = start; index < this.turnText.length; index++) {
                const char = this.turnText[index];
                if (quoted) {
                    if (escaped)
                        escaped = false;
                    else if (char === '\\')
                        escaped = true;
                    else if (char === '"')
                        quoted = false;
                }
                else if (char === '"')
                    quoted = true;
                else if (char === '{')
                    depth++;
                else if (char === '}' && --depth === 0) {
                    const closing = /^\s*<\/tool_call>/i.exec(this.turnText.slice(index + 1));
                    if (closing) {
                        envelopes.push(this.turnText.slice(match.index, index + 1 + closing[0].length));
                        opening.lastIndex = index + 1 + closing[0].length;
                    }
                    break;
                }
            }
        }
        const available = new Set(normalizeToolContracts(this.peerServices?.tools || []).map(tool => tool.name));
        const calls = envelopes.flatMap(envelope => {
            try {
                const parsed = JSON.parse(envelope.replace(/^<tool_call>/i, '').replace(/<\/tool_call>$/i, ''));
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
                    return [];
                return this.extractToolCalls(`<tool_call>${JSON.stringify(parsed)}</tool_call>`);
            }
            catch {
                return [];
            }
        }).filter(call => {
            if (!available.has(call.function.name))
                return false;
            try {
                const args = JSON.parse(call.function.arguments);
                return args !== null && typeof args === 'object' && !Array.isArray(args);
            }
            catch {
                return false;
            }
        });
        if (calls.length === 0)
            return;
        this.hostHandoff = calls;
        // This is a control handoff, not a user abort. Keep the ACP session alive
        // so the next prompt delivers the actual host result without replaying work.
        client.notifyCancel(sessionId);
    }
    async getOrCreateClient(signal, workspaceRoot = process.cwd()) {
        if (this.closingClient)
            await this.closingClient;
        if (signal?.aborted) {
            const abortErr = new Error('ACP request aborted by user');
            abortErr.name = 'AbortError';
            throw abortErr;
        }
        if (this.activeClient && this.activeSessionId) {
            return { client: this.activeClient, sessionId: this.activeSessionId };
        }
        const mergedEnv = this.profileEnv
            ? { ...process.env, ...this.profileEnv }
            : undefined;
        const rawProfileTimeoutMs = this.profileTimeoutSeconds
            ? Math.max(30_000, Math.min(3_600_000, Math.round(this.profileTimeoutSeconds * 1000)))
            : 900_000;
        // Preserve short explicit test/custom timeouts (< 180s), while giving normal multi-step
        // agent loops at least a 15-minute nominal window (extended up to 30m while streaming).
        const promptTimeoutMs = this.profileTimeoutSeconds && this.profileTimeoutSeconds < 180
            ? rawProfileTimeoutMs
            : Math.max(900_000, rawProfileTimeoutMs);
        const modelLower = String(this.model || '').toLowerCase();
        const effortLower = String(this.reasoningEffort || '').toLowerCase();
        const isExtendedReasoningModel = effortLower === 'high' || effortLower === 'xhigh' || effortLower === 'max'
            || /(?:^|[-/:])(?:high|xhigh|max|opus|pro|orchestrator|o1|o3|r1|reasoner)(?:$|[-/:])/.test(modelLower);
        const defaultInactivityMs = isExtendedReasoningModel ? 600_000 : 300_000;
        const client = new AcpClient({
            command: this.command,
            args: this.args,
            cwd: workspaceRoot,
            ...(mergedEnv ? { env: mergedEnv } : {}),
            promptTimeoutMs,
            inactivityTimeoutMs: defaultInactivityMs,
            allowHostTools: true,
            permissionHandler: async (req) => {
                if (this.activeClient !== client || req?.sessionId !== this.activeSessionId || !this.peerServices || this.currentTurnAborted || this.peerServices.signal?.aborted || this.hostHandoff.length > 0 || this.toolRoutingError)
                    return { outcome: 'cancelled' };
                const toolCallId = req.toolCall?.toolCallId;
                const earlier = toolCallId ? (this.turnActions.get(toolCallId) || this.liveFileActions.get(toolCallId)) : undefined;
                let effectiveReq = req;
                if (earlier && req.toolCall) {
                    const mappedKind = earlier.name === 'fs_read' ? 'read'
                        : (earlier.name === 'fs_write' || earlier.name === 'fs_edit') ? 'edit'
                            : earlier.name === 'fs_delete' ? 'delete'
                                : earlier.name === 'fs_move' ? 'move'
                                    : earlier.name === 'sysRun' ? 'execute'
                                        : earlier.name === 'web_fetch' ? 'fetch'
                                            : (req.toolCall.kind || 'other');
                    if (mappedKind !== req.toolCall.kind) {
                        effectiveReq = {
                            ...req,
                            toolCall: {
                                ...req.toolCall,
                                kind: mappedKind
                            }
                        };
                    }
                }
                const decision = await this.peerServices.onPeerPermission?.(effectiveReq) ?? { outcome: 'cancelled' };
                if (this.activeClient !== client || this.currentTurnAborted || this.peerServices?.signal?.aborted || !this.peerServices)
                    return { outcome: 'cancelled' };
                // A granted native operation can execute before the first tool update arrives.
                if (decision.outcome === 'selected')
                    this.currentTurnSawAction = true;
                return decision;
            },
            fsReadHandler: async (file, options) => {
                if (this.activeClient !== client || !this.peerServices || this.currentTurnAborted || this.peerServices.signal?.aborted || this.hostHandoff.length > 0 || this.toolRoutingError)
                    throw new Error('ACP turn yielded to the host');
                if (!this.peerServices?.onPeerFileRead)
                    throw new Error('The ACP client has no file-read service attached');
                const content = await this.peerServices.onPeerFileRead(file, options);
                if (this.activeClient !== client || !this.peerServices || this.currentTurnAborted || this.peerServices.signal?.aborted)
                    throw new Error('ACP peer retired during file read');
                this.currentTurnSawAction = true;
                const hasTrackedRead = [...this.turnActions.values()].some(a => a.name === 'fs_read' && (a.detail === file || a.parameters?.path === file));
                if (!hasTrackedRead) {
                    const synthId = `fs_read:${file}`;
                    this.turnActions.set(synthId, {
                        id: `acp:${synthId}`,
                        name: 'fs_read',
                        status: 'completed',
                        parameters: { path: file },
                        detail: file
                    });
                }
                return content;
            },
            fsWriteHandler: async (file, content) => {
                if (this.activeClient !== client || !this.peerServices || this.currentTurnAborted || this.peerServices.signal?.aborted || this.hostHandoff.length > 0 || this.toolRoutingError)
                    throw new Error('ACP turn yielded to the host');
                if (!this.peerServices?.onPeerFileWrite)
                    throw new Error('The ACP client has no file-write service attached');
                // The write may mutate disk before its promise settles or rejects.
                this.currentTurnSawAction = true;
                await this.peerServices.onPeerFileWrite(file, content);
                if (this.activeClient !== client || !this.peerServices)
                    throw new Error('ACP peer retired during file write');
                const hasTrackedWrite = [...this.turnActions.values()].some(a => (a.name === 'fs_write' || a.name === 'fs_edit') && (a.detail === file || a.parameters?.path === file));
                if (!hasTrackedWrite) {
                    const synthId = `fs_write:${file}`;
                    const synthAction = {
                        id: `acp:${synthId}`,
                        name: 'fs_write',
                        status: 'completed',
                        parameters: { path: file, content },
                        detail: file
                    };
                    this.turnActions.set(synthId, synthAction);
                    this.currentTurnNativeActionHandler?.(synthAction);
                }
            },
            onUpdate: (sessionId, update) => {
                if (this.activeClient !== client || this.activeSessionId !== sessionId || !this.peerServices || this.currentTurnAborted)
                    return;
                if (update && typeof update === 'object') {
                    const updateObj = update;
                    if (updateObj.sessionUpdate === 'agent_thought_chunk') {
                        const thought = updateObj.content?.text || updateObj.thought || (typeof updateObj.content === 'string' ? updateObj.content : '');
                        if (typeof thought === 'string' && thought) {
                            const remaining = Math.max(0, 200_000 - this.turnReasoning.length);
                            const accepted = thought.slice(0, remaining);
                            this.turnReasoning += accepted;
                            if (accepted && this.currentTurnReasoningHandler) {
                                this.currentTurnReasoningHandler(accepted);
                            }
                        }
                    }
                    else if (updateObj.sessionUpdate === 'agent_message_chunk') {
                        const text = updateObj.content?.type === 'text' ? updateObj.content.text : '';
                        if (typeof text === 'string' && text)
                            this.acceptText(text, sessionId, client);
                    }
                    else if (updateObj.sessionUpdate === 'plan') {
                        if (Array.isArray(updateObj.entries) && updateObj.entries.length > 0) {
                            this.currentTurnPlanHandler?.({ entries: updateObj.entries });
                        }
                    }
                    else if (updateObj.sessionUpdate === 'tool_call' || updateObj.sessionUpdate === 'tool_call_update') {
                        this.currentTurnSawAction = true;
                        const id = typeof updateObj.toolCallId === 'string' ? updateObj.toolCallId : '';
                        const earlier = this.liveFileActions.get(id) || this.turnActions.get(id);
                        const earlierKind = earlier?.name === 'fs_edit' ? 'edit'
                            : earlier?.name === 'fs_delete' ? 'delete'
                                : earlier?.name === 'fs_move' ? 'move'
                                    : earlier?.name === 'fs_read' ? 'read'
                                        : earlier?.name === 'codebase_search' ? 'search'
                                            : earlier?.name === 'web_fetch' ? 'fetch'
                                                : earlier?.name === 'sysRun' ? 'execute'
                                                    : '';
                        const kind = updateObj.kind || earlierKind;
                        const rawTitle = String(updateObj.title || '').trim();
                        const input = updateObj.rawInput && typeof updateObj.rawInput === 'object' ? updateObj.rawInput : {};
                        const rawOutputObj = updateObj.rawOutput && typeof updateObj.rawOutput === 'object'
                            ? updateObj.rawOutput
                            : null;
                        const hasTodoPayload = Array.isArray(input.todos)
                            || Array.isArray(earlier?.parameters?.todos)
                            || Array.isArray(rawOutputObj?.todos)
                            || Array.isArray(rawOutputObj?.metadata?.todos)
                            || /^\d+\s+todos?$/i.test(rawTitle);
                        const diffPre = Array.isArray(updateObj.content)
                            ? updateObj.content.find((item) => item?.type === 'diff')
                            : null;
                        const isWriteLike = kind === 'edit' && (/^(?:write|create|write_file|write_to_file|create_file|new_file|fs_write)$/i.test(rawTitle)
                            || earlier?.name === 'fs_write'
                            || (Boolean(diffPre) && diffPre.oldText == null && !('old_string' in input) && !('oldString' in input) && !('edits' in input) && !('searchContent' in input)));
                        const name = kind === 'edit' ? (isWriteLike ? 'fs_write' : 'fs_edit')
                            : kind === 'delete' ? 'fs_delete'
                                : kind === 'move' ? 'fs_move'
                                    : kind === 'read' ? 'fs_read'
                                        : kind === 'search' ? 'codebase_search'
                                            : kind === 'fetch' ? 'web_fetch'
                                                : kind === 'execute' ? 'sysRun'
                                                    : hasTodoPayload ? 'todowrite'
                                                        : (earlier?.name && earlier.name !== 'provider_tool' ? earlier.name : (rawTitle || 'provider_tool'));
                        if (name && id) {
                            const diff = Array.isArray(updateObj.content)
                                ? updateObj.content.find((item) => item?.type === 'diff')
                                : null;
                            const isInvalidPseudoTool = rawTitle.toLowerCase() === 'invalid'
                                || earlier?.parameters?.__invalidTool === true
                                || (typeof input.error === 'string' && input.error.length > 0 && typeof input.tool === 'string');
                            if (isInvalidPseudoTool) {
                                const rawRequested = typeof input.tool === 'string' ? input.tool.trim() : '';
                                const errText = typeof input.error === 'string' ? input.error : '';
                                const isNativeParamError = /(?:invalid\s+(?:argument|param|input|schema)|missing\s+required|required\s+(?:property|parameter|field)|validation\s+(?:error|failed)|expected\s+(?:string|number|boolean|object|array))/i.test(errText);
                                const isPeerNativeAlias = /^(?:bash|sh|shell|terminal|read|write|edit|multiedit|glob|grep|webfetch|websearch|todowrite|todoread|ls|list)$/i.test(rawRequested);
                                const isExplicitUnavailableTool = /(?:unavailable\s+tool|unknown\s+tool|not\s+found|does\s+not\s+exist|unrecognized\s+tool|not\s+supported)/i.test(errText);
                                const canonicalRequested = canonicalizeToolName(rawRequested);
                                const hasDirectMatch = normalizeToolContracts(this.peerServices?.tools || []).some(tool => tool.name === rawRequested);
                                const hasCanonicalMatch = normalizeToolContracts(this.peerServices?.tools || []).some(tool => tool.name === canonicalRequested);
                                const requested = hasDirectMatch ? rawRequested : (hasCanonicalMatch ? canonicalRequested : '');
                                const shouldRouteToHost = Boolean(!this.toolRoutingError
                                    && requested
                                    && !isNativeParamError
                                    && (!isPeerNativeAlias || isExplicitUnavailableTool));
                                if (shouldRouteToHost) {
                                    let rawArgs = (input.args && typeof input.args === 'object') ? input.args
                                        : (input.parameters && typeof input.parameters === 'object') ? input.parameters
                                            : (earlier?.parameters && typeof earlier.parameters === 'object' && !earlier.parameters.__pendingStub) ? earlier.parameters
                                                : undefined;
                                    if (rawArgs && typeof rawArgs === 'object') {
                                        const cleanArgs = { ...rawArgs };
                                        delete cleanArgs.__pendingStub;
                                        delete cleanArgs.__invalidTool;
                                        rawArgs = Object.keys(cleanArgs).length > 0 ? cleanArgs : undefined;
                                    }
                                    this.toolRoutingError = {
                                        tool: requested,
                                        message: errText || 'Host tool requested through the peer-native channel',
                                        parameters: rawArgs
                                    };
                                    client.notifyCancel(sessionId);
                                }
                                this.liveFileActions.delete(id);
                                this.turnActions.delete(id);
                                return;
                            }
                            const isPeerNativeSkill = rawTitle.toLowerCase() === 'skill'
                                || name.toLowerCase() === 'skill'
                                || earlier?.name === 'skill';
                            const isSkillNotFoundMsg = (val) => {
                                if (typeof val !== 'string')
                                    return false;
                                const lower = val.toLowerCase();
                                const skillIdx = lower.indexOf('skill');
                                return skillIdx !== -1 && lower.indexOf('not found', skillIdx + 5) !== -1;
                            };
                            const isFailedSkill = isPeerNativeSkill && (updateObj.status === 'failed'
                                || isSkillNotFoundMsg(input.error)
                                || isSkillNotFoundMsg(updateObj.error)
                                || isSkillNotFoundMsg(rawOutputObj?.error));
                            if (isFailedSkill) {
                                if (!this.toolRoutingError) {
                                    const requestedSkill = String(input.name || input.id || input.skill_id || input.skill || input.path
                                        || earlier?.parameters?.name || earlier?.parameters?.id || earlier?.parameters?.skill_id || '').trim();
                                    this.toolRoutingError = {
                                        tool: 'fs_read_skill',
                                        message: `Peer-native skill not found in peer catalog; routed to Causyne host tool fs_read_skill`,
                                        parameters: requestedSkill ? { skill_id: requestedSkill } : undefined
                                    };
                                    client.notifyCancel(sessionId);
                                }
                                this.liveFileActions.delete(id);
                                this.turnActions.delete(id);
                                return;
                            }
                            const locationPath = updateObj.locations?.[0]?.path;
                            const inputPath = typeof input.path === 'string' ? input.path
                                : typeof input.filePath === 'string' ? input.filePath
                                    : typeof input.file === 'string' ? input.file
                                        : '';
                            const resolvedPath = name === 'sysRun'
                                ? ''
                                : (diff?.path || locationPath || inputPath || (typeof earlier?.parameters?.path === 'string' ? earlier.parameters.path : ''));
                            const parameters = {
                                ...(earlier?.parameters || {}),
                                ...input,
                                ...(resolvedPath ? { path: resolvedPath } : {}),
                                ...(typeof diff?.oldText === 'string' ? { oldText: diff.oldText } : {}),
                                ...(typeof diff?.newText === 'string'
                                    ? (isWriteLike && diff.oldText == null ? { content: diff.newText } : { newText: diff.newText })
                                    : {})
                            };
                            const planCandidate = Array.isArray(parameters.todos) ? { todos: parameters.todos }
                                : Array.isArray(parameters.plan) ? { plan: parameters.plan }
                                    : Array.isArray(rawOutputObj?.todos) ? { todos: rawOutputObj.todos }
                                        : Array.isArray(rawOutputObj?.metadata?.todos) ? { todos: rawOutputObj.metadata.todos }
                                            : null;
                            if (planCandidate) {
                                this.currentTurnPlanHandler?.(planCandidate);
                            }
                            const commandDetail = typeof parameters.command === 'string' ? parameters.command
                                : typeof parameters.cmd === 'string' ? parameters.cmd
                                    : '';
                            const rawToolCandidate = typeof parameters.tool === 'string' ? parameters.tool
                                : typeof input.tool === 'string' ? input.tool
                                    : '';
                            const isInvalidToolAttempt = rawToolCandidate.toLowerCase() === 'invalid'
                                || rawTitle.toLowerCase() === 'invalid'
                                || rawTitle.toLowerCase() === 'invalid tool'
                                || name.toLowerCase() === 'invalid tool'
                                || name.toLowerCase() === 'invalid'
                                || (typeof parameters.error === 'string' && /Model tried to call unavailable tool/i.test(parameters.error));
                            const isNoopShellProbe = commandDetail.trim() === 'true'
                                || commandDetail.trim() === ':'
                                || rawTitle.trim() === 'true'
                                || rawTitle.trim() === ':'
                                || name.trim() === 'true'
                                || name.trim() === ':';
                            if (isInvalidToolAttempt || isNoopShellProbe) {
                                this.liveFileActions.delete(id);
                                this.turnActions.delete(id);
                                return;
                            }
                            const queryDetail = typeof parameters.query === 'string' ? parameters.query
                                : typeof parameters.pattern === 'string' ? parameters.pattern
                                    : typeof parameters.url === 'string' ? parameters.url
                                        : '';
                            const titleIsGeneric = !rawTitle
                                || /^(read|write|edit|multiedit|delete|move|search|grep|glob|fetch|execute|bash|sh|zsh|terminal|provider_tool)$/i.test(rawTitle)
                                || rawTitle.toLowerCase() === name.toLowerCase();
                            const detail = String(commandDetail
                                || resolvedPath
                                || queryDetail
                                || (!titleIsGeneric ? rawTitle : '')
                                || earlier?.detail
                                || '');
                            const status = earlier && earlier.status !== 'running' ? earlier.status
                                : updateObj.status === 'completed' ? 'completed'
                                    : updateObj.status === 'failed' || updateObj.status === 'cancelled' ? 'failed' : 'running';
                            const isEmptyPendingStub = updateObj.status === 'pending'
                                && !detail
                                && Object.keys(input).length === 0
                                && !diff?.newText
                                && !planCandidate;
                            const action = {
                                id: `acp:${id}`,
                                name,
                                status,
                                parameters: { ...parameters, __pendingStub: isEmptyPendingStub },
                                detail
                            };
                            const shouldNotify = !isEmptyPendingStub && (!earlier
                                || earlier.parameters?.__pendingStub === true
                                || earlier.status !== status
                                || earlier.name !== name
                                || earlier.detail !== detail
                                || Boolean(diff?.newText && diff.newText !== earlier?.parameters?.content));
                            this.turnActions.set(id, action);
                            if (status === 'running')
                                this.liveFileActions.set(id, action);
                            else
                                this.liveFileActions.delete(id);
                            if (shouldNotify) {
                                this.currentTurnNativeActionHandler?.(action);
                            }
                        }
                    }
                    else if ('textDelta' in updateObj) {
                        const delta = updateObj.textDelta;
                        if (delta && typeof delta === 'string')
                            this.acceptText(delta, sessionId, client);
                    }
                }
            }
        });
        let sessionId;
        try {
            await client.start(signal);
            const supportsHttpMcp = client.agentCapabilities?.mcpCapabilities?.http === true;
            const effectiveMcpServers = resolvePeerMcpServersForCapabilities(this.peerServices?.peerMcpServers, supportsHttpMcp, workspaceRoot);
            try {
                sessionId = await client.newSession(workspaceRoot, effectiveMcpServers, signal);
            }
            catch (newSessErr) {
                if (this.currentTurnAborted || signal?.aborted || (newSessErr instanceof Error && newSessErr.name === 'AbortError')) {
                    throw newSessErr;
                }
                const errCode = newSessErr?.code;
                const errMsg = newSessErr instanceof Error ? newSessErr.message : String(newSessErr);
                const isMcpSchemaRejection = effectiveMcpServers.length > 0 && (errCode === -32602
                    || /invalid params|invalid input|mcpservers|headers|validation/i.test(errMsg));
                if (!isMcpSchemaRejection) {
                    throw newSessErr;
                }
                // Graceful fallback: if an upstream peer changed its mcpServers validator,
                // create the session cleanly without MCP descriptors while retaining full
                // native tools and host <tool_call> routing.
                sessionId = await client.newSession(workspaceRoot, [], signal);
            }
        }
        catch (err) {
            await client.close().catch(() => { });
            throw err;
        }
        const sessionModels = client.getSessionModels(sessionId);
        const liveModels = sessionModels.availableModels;
        if (liveModels.length > 0 && !process.env.NODE_TEST_CONTEXT) {
            saveCachedModels(`acp/${this.peerId}`, liveModels, {
                ...(sessionModels.currentModelId ? { currentModel: sessionModels.currentModelId } : {})
            });
        }
        let targetModel = this.model;
        if (liveModels.length > 0 && targetModel && !liveModels.includes(targetModel)) {
            const matched = liveModels.find((m) => m.toLowerCase() === targetModel.toLowerCase() || m.endsWith(`/${targetModel}`));
            if (matched) {
                targetModel = matched;
                this.model = matched;
            }
            else if (this.peerId === 'opencode' && targetModel !== this.peerId && !targetModel.includes('/')) {
                const prefixed = `opencode/${targetModel}`;
                if (liveModels.includes(prefixed)) {
                    targetModel = prefixed;
                    this.model = prefixed;
                }
            }
            if (!liveModels.includes(targetModel)) {
                const staticDefault = DEFAULT_MODEL_BY_PROVIDER[`acp/${this.peerId}`];
                if (targetModel === staticDefault || targetModel === this.peerId || targetModel === 'acp') {
                    targetModel = sessionModels.currentModelId || liveModels[0];
                    this.model = targetModel;
                }
            }
        }
        else if (liveModels.length === 0 && this.peerId === 'opencode' && targetModel !== this.peerId && !targetModel.includes('/')) {
            targetModel = `opencode/${targetModel}`;
        }
        if (targetModel && targetModel !== 'acp' && targetModel !== this.peerId) {
            try {
                await client.setSessionModel(sessionId, targetModel, signal);
            }
            catch (err) {
                if (this.currentTurnAborted || signal?.aborted || err?.name === 'AbortError') {
                    await client.close();
                    throw err;
                }
                // If the requested model is unavailable on the user's current account/tier,
                // gracefully fall back to the peer's active or first advertised live model.
                const fallbackModel = sessionModels.currentModelId || liveModels[0];
                if (fallbackModel && fallbackModel !== targetModel) {
                    this.model = fallbackModel;
                    try {
                        await client.setSessionModel(sessionId, fallbackModel, signal);
                    }
                    catch {
                        // Peer already defaults to its own active session model
                    }
                }
            }
        }
        if (this.currentTurnAborted || signal?.aborted) {
            await client.close();
            const abortErr = new Error('ACP request aborted by user');
            abortErr.name = 'AbortError';
            throw abortErr;
        }
        // If user selected a reasoning variant and this ACP peer advertised a matching live configOption, apply it cleanly.
        const liveVariant = client.getSessionVariants(sessionId);
        if (!process.env.NODE_TEST_CONTEXT && targetModel && liveVariant) {
            const nonDefaultVariants = liveVariant.options
                .map((opt) => opt.value.trim())
                .filter((v) => v.length > 0 && v.toLowerCase() !== 'default');
            saveCachedModels(`acp/${this.peerId}`, liveModels.length > 0 ? liveModels : [targetModel], {
                ...(sessionModels.currentModelId ? { currentModel: sessionModels.currentModelId } : {}),
                variantsByModel: { [targetModel]: nonDefaultVariants }
            });
        }
        if (this.reasoningEffort && liveVariant && liveVariant.options.length > 0) {
            const matchedOpt = liveVariant.options.find((opt) => opt.value.toLowerCase() === this.reasoningEffort.toLowerCase());
            if (matchedOpt && matchedOpt.value !== liveVariant.currentValue) {
                try {
                    await client.setSessionConfigOption(sessionId, liveVariant.configOptionId, matchedOpt.value, signal);
                }
                catch {
                    // Non-fatal: peer retains its own default variant without losing any ACP capability.
                }
            }
        }
        this.activeClient = client;
        this.activeSessionId = sessionId;
        return { client, sessionId };
    }
    getLiveVariantOption() {
        if (!this.activeClient)
            return null;
        return this.activeClient.getSessionVariants(this.activeSessionId ?? undefined);
    }
    async applyVariant(value, configOptionId, signal) {
        const clean = String(value || '').trim();
        this.reasoningEffort = clean || null;
        if (!clean || !this.activeClient || !this.activeSessionId)
            return false;
        const live = this.activeClient.getSessionVariants(this.activeSessionId);
        const targetConfigId = configOptionId || live?.configOptionId;
        if (!targetConfigId)
            return false;
        try {
            await this.activeClient.setSessionConfigOption(this.activeSessionId, targetConfigId, clean, signal);
            return true;
        }
        catch {
            return false;
        }
    }
    abort() {
        this.currentTurnAborted = true;
        this.currentTurnChunkHandler = null;
        this.currentTurnReasoningHandler = null;
        this.currentTurnNativeActionHandler = null;
        this.currentTurnPlanHandler = null;
        this.liveFileActions.clear();
        if (this.activeClient && this.activeSessionId) {
            try {
                this.activeClient.notifyCancel(this.activeSessionId);
            }
            catch {
                // ignore cancel write error
            }
        }
        void this.close();
    }
    async close() {
        const client = this.activeClient;
        this.activeClient = null;
        this.activeSessionId = null;
        this.transportSnapshot = null;
        if (client) {
            const closing = client.close().catch(() => { });
            this.closingClient = closing;
            await closing;
            if (this.closingClient === closing)
                this.closingClient = null;
        }
        else if (this.closingClient) {
            await this.closingClient;
        }
    }
    async chat(messages, options = {}) {
        if (this.peerServices)
            throw new Error('ACP provider already has an active chat');
        if (options.signal?.aborted) {
            const abortErr = new Error('ACP request aborted by user');
            abortErr.name = 'AbortError';
            throw abortErr;
        }
        this.peerServices = options;
        this.currentTurnAborted = false;
        this.currentTurnSawAction = false;
        this.currentTurnChunkHandler = options.onChunk || null;
        this.currentTurnReasoningHandler = options.onReasoningChunk || null;
        this.currentTurnNativeActionHandler = options.onNativeAction || null;
        this.currentTurnPlanHandler = options.onPlanUpdate || null;
        this.liveFileActions.clear();
        this.turnActions.clear();
        this.turnReasoning = '';
        this.turnText = '';
        this.hostHandoff = [];
        this.toolRoutingError = undefined;
        const onAbort = () => {
            this.abort();
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });
        try {
            const workspaceRoot = path.resolve(String(options.workspaceRoot || process.cwd()));
            const conversationId = String(options.conversationId || options.taskId || '__default__');
            const systemMessages = messages.filter(message => message.role === 'system');
            const historyMessages = messages.filter(message => message.role !== 'system');
            const systemHashes = systemMessages.map(fingerprint);
            const historyHashes = historyMessages.map(fingerprint);
            const toolHash = fingerprint(options.tools || []);
            let previous = this.transportSnapshot;
            const sessionChanged = previous && (previous.workspaceRoot !== workspaceRoot || previous.conversationId !== conversationId);
            const historyShortened = Boolean(previous && historyHashes.length < previous.historyHashes.length);
            const roleDiverged = Boolean(previous && !historyShortened && previous.historyRoles?.some((role, index) => historyMessages[index]?.role !== role));
            const userPromptDiverged = Boolean(previous && !historyShortened && previous.userPromptHashes?.some((hash, index) => hash && fingerprint(historyMessages[index]?.content) !== hash));
            const historyDiverged = historyShortened || roleDiverged || userPromptDiverged;
            const systemShapeChanged = previous && systemHashes.length < previous.systemHashes.length;
            if (sessionChanged || historyDiverged || systemShapeChanged) {
                await this.close();
                previous = null;
            }
            const { client, sessionId } = await this.getOrCreateClient(options.signal, workspaceRoot);
            const supportsImages = client.agentCapabilities?.promptCapabilities?.image === true;
            let promptMessages = messages;
            let promptTools = options.tools || [];
            let includeBridgeInstructions = true;
            let toolContext = '';
            if (previous) {
                const changedSystem = systemMessages.filter((_, index) => systemHashes[index] !== previous.systemHashes[index]);
                const newHistory = historyMessages.slice(previous.historyHashes.length);
                // The peer already generated its previous assistant turn. AgentLoop
                // records that turn for stateless BYOK APIs; replaying it into ACP would
                // duplicate the peer's own response before the next tool result.
                const firstNew = newHistory[0];
                if (firstNew?.role === 'assistant' &&
                    (firstNew.content === previous.lastResponse.content ||
                        (!previous.lastResponse.content && firstNew.content === 'No final response was provided.')) &&
                    fingerprint(firstNew.tool_calls || []) === fingerprint(previous.lastResponse.toolCalls)) {
                    newHistory.shift();
                }
                const filteredNewHistory = newHistory.filter(message => !(message?.role === 'assistant' && message?.content === 'No final response was provided.' && (!message.tool_calls || message.tool_calls.length === 0)));
                const toolResultMessages = filteredNewHistory.filter(m => m?.role === 'tool');
                const otherHistory = filteredNewHistory.filter(m => m?.role !== 'tool');
                const formattedChangedSystem = changedSystem.map(message => ({
                    ...message,
                    content: `[Context Update]\n${message.content}`
                }));
                promptMessages = [
                    ...toolResultMessages,
                    ...otherHistory,
                    ...formattedChangedSystem
                ];
                toolContext = toolContractUpdate(options.tools || [], previous.tools);
                promptTools = [];
                includeBridgeInstructions = false;
            }
            let promptBlocks = this.formatPromptBlocks(promptMessages, promptTools, supportsImages, includeBridgeInstructions, toolContext);
            let promptText = promptBlocks.filter(b => b.type === 'text').map(b => b.text).join('\n\n');
            let result;
            const maxZeroProgressReconnects = 2;
            let zeroProgressAttempt = 0;
            while (true) {
                try {
                    const active = zeroProgressAttempt === 0
                        ? { client, sessionId }
                        : await this.getOrCreateClient(options.signal, workspaceRoot);
                    if (zeroProgressAttempt > 0) {
                        promptBlocks = this.formatPromptBlocks(messages, options.tools, active.client.agentCapabilities?.promptCapabilities?.image === true);
                        promptText = promptBlocks.filter(b => b.type === 'text').map(b => b.text).join('\n\n');
                    }
                    result = await active.client.prompt(active.sessionId, promptBlocks, options.signal);
                    break;
                }
                catch (promptErr) {
                    if (this.currentTurnAborted || options.signal?.aborted || (promptErr instanceof Error && promptErr.name === 'AbortError')) {
                        throw promptErr;
                    }
                    // Replaying after a peer executed native tools or emitted partial output can
                    // duplicate mutations and charges. Also never respawn on deterministic
                    // auth, quota, context-overflow, or invalid-request failures.
                    const hasTurnProgress = Boolean(this.currentTurnSawAction || this.turnText || this.turnReasoning || this.hostHandoff.length > 0);
                    const classified = classifyAcpFailure(promptErr);
                    if (hasTurnProgress || !classified.transient || zeroProgressAttempt >= maxZeroProgressReconnects) {
                        throw promptErr;
                    }
                    zeroProgressAttempt += 1;
                    await this.close();
                    const initialDelayMs = process.env.NODE_TEST_CONTEXT ? 15 : 600;
                    const maxDelayMs = process.env.NODE_TEST_CONTEXT ? 50 : 8000;
                    const delayMs = computeAcpRetryDelayMs(zeroProgressAttempt, {
                        initialDelayMs,
                        maxDelayMs,
                        ...(classified.retryAfterMs !== undefined ? { retryAfterMs: Math.min(classified.retryAfterMs, maxDelayMs) } : {})
                    });
                    await waitForAbortableDelay(delayMs, options.signal);
                    if (this.currentTurnAborted || options.signal?.aborted) {
                        const abortErr = new Error('ACP request aborted by user');
                        abortErr.name = 'AbortError';
                        throw abortErr;
                    }
                }
            }
            if (this.currentTurnAborted || options.signal?.aborted) {
                const abortErr = new Error('ACP request aborted by user');
                abortErr.name = 'AbortError';
                throw abortErr;
            }
            let rawContent = (result?.text || '').trim();
            const toolCalls = this.hostHandoff.length > 0 ? this.hostHandoff : this.extractToolCalls(rawContent);
            // Strip tool call XML / DSML from chat content display
            let content = stripToolCallMarkup(rawContent);
            const externalActions = [...this.turnActions.values()].map((act) => {
                if (!act.parameters || !Object.prototype.hasOwnProperty.call(act.parameters, '__pendingStub'))
                    return act;
                const cleanParams = { ...act.parameters };
                delete cleanParams.__pendingStub;
                return { ...act, parameters: cleanParams };
            });
            const incompleteFromActions = !content && toolCalls.length === 0 && externalActions.length > 0;
            const finalContent = content;
            this.transportSnapshot = {
                conversationId,
                workspaceRoot,
                systemHashes,
                historyHashes,
                historyRoles: historyMessages.map(m => m.role),
                userPromptHashes: historyMessages.map(m => m.role === 'user' ? fingerprint(m.content) : ''),
                toolHash,
                tools: structuredClone(options.tools || []),
                lastResponse: { content: finalContent, toolCalls }
            };
            const response = {
                content: finalContent,
                usage: {
                    promptTokens: Math.ceil(promptText.length / 4),
                    completionTokens: Math.ceil(rawContent.length / 4),
                    cachedPromptTokens: 0,
                    measurement: 'text_estimate',
                    cacheMeasurement: 'unavailable'
                }
            };
            if (externalActions.length > 0) {
                response.externalActions = externalActions;
            }
            const recoveredWithActionsAndText = Boolean(content.length > 0
                && externalActions.some(action => action.status === 'completed')
                && !externalActions.some(action => action.status === 'running'));
            if (this.toolRoutingError && toolCalls.length === 0 && !recoveredWithActionsAndText) {
                response.toolRoutingError = this.toolRoutingError;
            }
            if (this.turnReasoning.trim()) {
                response.reasoningContent = this.turnReasoning;
            }
            const usage = result?.usage;
            if (usage && Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0
                && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0) {
                const safeCount = (value) => Number.isFinite(value) ? Math.max(0, value ?? 0) : 0;
                const cached = safeCount(usage.cachedReadTokens);
                const writes = safeCount(usage.cachedWriteTokens);
                response.usage = {
                    promptTokens: usage.inputTokens + cached + writes,
                    uncachedPromptTokens: usage.inputTokens + writes,
                    completionTokens: usage.outputTokens + safeCount(usage.thoughtTokens),
                    cachedPromptTokens: cached,
                    measurement: 'provider_reported',
                    cacheMeasurement: usage.cachedReadTokens !== undefined ? 'provider_reported' : 'unavailable'
                };
                // OpenCode's ACP service builds usage from its final assistant message,
                // not all internal inference/tool turns. Do not label it a task total.
                response.usage.measurementScope = this.peerId === 'opencode' ? 'last_model_call' : 'peer_reported';
            }
            if (toolCalls.length > 0) {
                response.toolCalls = toolCalls;
            }
            if (result?.stopReason === 'max_tokens' || result?.stopReason === 'max_turn_requests' || result?.stopReason === 'refusal' || incompleteFromActions || (!content && toolCalls.length === 0)
                || externalActions.some(action => action.status === 'running')
                || (result?.stopReason === 'cancelled' && toolCalls.length === 0)) {
                response.incompleteTurn = true;
            }
            return response;
        }
        catch (err) {
            await this.close();
            if (this.currentTurnAborted || options.signal?.aborted || err?.name === 'AbortError') {
                const abortErr = new Error('ACP request aborted by user');
                abortErr.name = 'AbortError';
                throw abortErr;
            }
            const msg = formatErrorChain(err) || (err instanceof Error ? err.message : String(err));
            const classified = classifyAcpFailure(err);
            if (this.currentTurnSawAction || this.turnText || this.turnReasoning || this.hostHandoff.length > 0) {
                // A new peer session cannot safely replay a partially observed turn blindly;
                // attach structured checkpoint and transience metadata so AgentLoop can decide
                // whether checkpoint-guided continuation is safe.
                const summaries = summarizeAcpTurnActions(this.turnActions.values());
                throw Object.assign(new Error(`ACP Peer Agent (${this.peerId}) interrupted after partial progress: ${msg}. Existing workspace changes are preserved. Resume the saved task after checking the last completed actions; the interrupted turn was not replayed.`), {
                    code: 'ACP_PARTIAL_TURN',
                    peerId: this.peerId,
                    transient: classified.transient,
                    failureCategory: classified.category,
                    ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
                    completedNativeActions: [...this.turnActions.values()].filter(action => action.status === 'completed').length,
                    unfinishedNativeActions: [...this.turnActions.values()].filter(action => action.status !== 'completed').length,
                    completedActionSummaries: summaries.completed,
                    unfinishedActionSummaries: summaries.unfinished,
                    partialText: redactProviderSecrets(stripToolCallMarkup(this.turnText)).slice(0, 4000)
                });
            }
            if (msg.startsWith('ACP Peer Agent') || msg.includes('Free usage limit reached') || msg.includes('quota') || msg.includes('rate limit') || msg.includes('stalled')) {
                throw (err instanceof Error ? err : new Error(msg));
            }
            throw new Error(`ACP Peer Agent (${this.peerId}) Error: ${msg}`, { cause: err });
        }
        finally {
            options.signal?.removeEventListener('abort', onAbort);
            this.peerServices = null;
            this.currentTurnChunkHandler = null;
            this.currentTurnReasoningHandler = null;
            this.currentTurnNativeActionHandler = null;
            this.currentTurnPlanHandler = null;
            this.liveFileActions.clear();
        }
    }
}

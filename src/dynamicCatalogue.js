// Sovereign Dynamic Model Architecture & Live Discovery
//
// WHY THIS EXISTS:
// AI providers release and update models continuously. Hardcoded static
// catalogues freeze models at build time. This module gives Causyne a dual-layer
// model architecture:
//   1. Curated baseline: Instant offline availability with zero latency and verified pricing/capability tiers.
//   2. Dynamic discovery: Live discovery via provider APIs (Ollama, OpenAI, Gemini, Anthropic, DeepSeek, etc.)
//      with resilient local caching in ~/.causyne/models_cache.json.
//
// ZERO-MALWARE: Pure TypeScript/ESM. Strictly respects timeouts, no secret leakage, no unprompted background calls.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { causyneHome } from './utils/paths.js';
import { MODEL_CATALOGUE, PEER_MODEL_CATALOGUE, DEFAULT_MODEL_BY_PROVIDER } from './modelCatalogue.js';
import { validateProviderEndpointUrl, readBoundedResponseText } from './providers/byokHttp.js';
import { ollamaOriginUrl } from './providers/ollama.js';
import { BASELINE_ANTIGRAVITY_MODELS, ANTIGRAVITY_MODELS, ANTIGRAVITY_MODEL_IDS, ANTIGRAVITY_LABEL_BY_ID, registerAntigravityModel, replaceAntigravityModels, parseAgyModelsOutput, isAntigravityOnboarded, resolveAgyBinary } from './providers/antigravity.js';
import { isBinaryOnPath, BUILTIN_PEER_PRESETS, probePresetAuth, resolvePresetExecution, testPeerHandshake } from './acp/agentCatalog.js';
import { getPeerProfile } from './acp/peerProfiles.js';
const execFileAsync = promisify(execFile);
const BYOK_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour for cloud API model lists
const PEER_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes for fluctuating local/ACP peer tiers
const REQUEST_TIMEOUT_MS = 3500; // Fast timeout to never block user interaction
export function cacheFilePath() {
    return path.join(causyneHome(), 'models_cache.json');
}
export function normalizeProviderKey(provider) {
    const p = (provider || '').toLowerCase().trim();
    if (p === 'dashscope' || p === 'dashscope-byok' || p === 'alibaba')
        return 'dashscope-byok';
    if (p === 'ollama')
        return 'ollama';
    if (p === 'openai')
        return 'openai';
    if (p === 'anthropic' || p === 'claude')
        return 'anthropic';
    if (p === 'gemini' || p === 'google' || p === 'gemini-free')
        return 'gemini';
    if (p === 'deepseek')
        return 'deepseek';
    if (p === 'xai' || p === 'grok')
        return 'xai';
    if (p === 'moonshot' || p === 'kimi')
        return 'moonshot';
    if (p === 'muse' || p === 'meta')
        return 'muse';
    if (p === 'openrouter' || p === 'openrouter-free' || p === 'openrouter/free')
        return 'openrouter';
    if (p === 'groq' || p === 'groq-free')
        return 'groq';
    if (p === 'cerebras' || p === 'cerebras-free')
        return 'cerebras';
    if (p === 'mistral' || p === 'mistral-free' || p === 'codestral')
        return 'mistral';
    if (p === 'openai-compatible' || p === 'custom')
        return 'openai-compatible';
    if (p === 'antigravity' || p === 'agy')
        return 'antigravity';
    if (p === 'acp')
        return 'acp';
    if (p.startsWith('acp/')) {
        const peer = p.slice(4).split('/')[0];
        return peer ? `acp/${peer}` : 'acp';
    }
    return p;
}
/**
 * The peer id behind an `acp/<peer>` provider key, or null.
 *
 * Peer agents are providers in exactly the same sense as an HTTP API: the user
 * already owns the credential (their CLI login), and the models available are
 * whatever that account can reach. The provider key carries the peer so the
 * catalogue, the cache and the picker cannot disagree about which one is meant.
 */
export function peerIdFromProviderKey(provider) {
    const p = (provider || '').toLowerCase().trim();
    if (!p.startsWith('acp/'))
        return null;
    const peer = p.slice(4).split('/')[0];
    return peer || null;
}
/** Get the static curated baseline models for a provider id (offline fallback). */
export function getCuratedModels(provider) {
    const norm = normalizeProviderKey(provider);
    if (norm === 'antigravity')
        return Object.keys(BASELINE_ANTIGRAVITY_MODELS);
    if (norm === 'openrouter')
        return ['openrouter/free'];
    if (norm === 'pi')
        return [...(MODEL_CATALOGUE['Pi (Local Peer)'] || ['default'])];
    const peer = peerIdFromProviderKey(norm);
    if (peer)
        return [...(PEER_MODEL_CATALOGUE[peer] ?? [])];
    if (norm === 'acp')
        return [...(MODEL_CATALOGUE['ACP (Peer Agents)'] ?? [])];
    const mapping = {
        'deepseek': 'DeepSeek',
        'qwen': 'Qwen',
        'dashscope-byok': 'Alibaba (DashScope)',
        'dashscope': 'Alibaba (DashScope)',
        'anthropic': 'Anthropic',
        'openai': 'OpenAI',
        'gemini': 'Gemini',
        'muse': 'Meta (Muse)',
        'ollama': 'Ollama (Local)',
        'moonshot': 'Moonshot (Kimi)',
        'xai': 'xAI (Grok)',
        'groq': 'Groq (Free Tier)',
        'cerebras': 'Cerebras (Free Tier)',
        'mistral': 'Mistral (Free Tier)'
    };
    const key = mapping[norm];
    if (key && MODEL_CATALOGUE[key]) {
        return [...MODEL_CATALOGUE[key]];
    }
    return [];
}
function isLocalOrAcpProvider(norm) {
    return norm === 'antigravity' || norm === 'pi' || norm === 'acp' || peerIdFromProviderKey(norm) !== null;
}
function statSignature(filePath) {
    try {
        if (!fs.existsSync(filePath))
            return 'missing';
        const stat = fs.statSync(filePath);
        return `${Math.floor(stat.mtimeMs)}:${stat.size}`;
    }
    catch {
        return 'err';
    }
}
/**
 * Compute a fast, non-secret fingerprint of a provider's local auth/account/config state.
 * When a user switches accounts, upgrades tiers (e.g. Starter -> Pro -> Ultra), or edits
 * their CLI settings, the fingerprint changes and invalidates stale cached models immediately.
 */
export function computeProviderAuthFingerprint(provider, config = {}) {
    const norm = normalizeProviderKey(provider);
    const home = process.env.HOME || process.env.USERPROFILE || '';
    const parts = [norm];
    if (norm === 'antigravity') {
        parts.push(statSignature(path.join(home, '.gemini', 'oauth_creds.json')), statSignature(path.join(home, '.gemini', 'google_accounts.json')), statSignature(path.join(home, '.gemini', 'antigravity-cli', 'settings.json')), statSignature(path.join(home, '.gemini', 'antigravity-cli', 'cache', 'onboarding.json')));
    }
    else if (norm === 'pi') {
        parts.push(statSignature(path.join(home, '.pi', 'agent', 'models.json')), statSignature(path.join(home, '.pi', 'agent', 'auth.json')), statSignature(path.join(home, '.pi', 'agent', 'settings.json')), statSignature(path.join(home, '.config', 'pi', 'config.json')));
    }
    else if (peerIdFromProviderKey(norm)) {
        const peer = peerIdFromProviderKey(norm);
        const peerFiles = {
            opencode: [
                path.join(home, '.config', 'opencode', 'opencode.json'),
                path.join(home, '.config', 'opencode', 'config.json'),
                path.join(home, '.local', 'share', 'opencode', 'auth.json'),
                path.join(home, '.opencode', 'config.json')
            ],
            claude: [
                path.join(home, '.claude', 'settings.json'),
                path.join(home, '.claude.json'),
                path.join(home, '.config', 'claude', 'config.json')
            ],
            codex: [
                path.join(home, '.codex', 'auth.json'),
                path.join(home, '.codex', 'config.toml'),
                path.join(home, '.codex', 'config.json')
            ],
            gemini: [
                path.join(home, '.gemini', 'oauth_creds.json'),
                path.join(home, '.gemini', 'google_accounts.json'),
                path.join(home, '.gemini', 'settings.json')
            ],
            cursor: [
                path.join(home, '.cursor', 'cli-config.json'),
                path.join(home, '.config', 'cursor', 'auth.json')
            ],
            qwen: [
                path.join(home, '.qwen', 'oauth_creds.json'),
                path.join(home, '.qwen', 'settings.json')
            ],
            copilot: [
                path.join(home, '.config', 'github-copilot', 'hosts.json'),
                path.join(home, '.config', 'github-copilot', 'apps.json')
            ],
            kimi: [
                path.join(home, '.kimi', 'config.toml'),
                path.join(home, '.kimi', 'config.json')
            ],
            goose: [
                path.join(home, '.config', 'goose', 'config.yaml'),
                path.join(home, '.config', 'goose', 'profiles.yaml')
            ],
            hermes: [
                path.join(home, '.hermes', 'config.yaml'),
                path.join(home, '.hermes', 'config.json')
            ]
        };
        for (const file of peerFiles[peer] || []) {
            parts.push(statSignature(file));
        }
        if (peer === 'claude') {
            parts.push(process.env.ANTHROPIC_MODEL || '', process.env.CLAUDE_MODEL || '', String(Boolean(process.env.ANTHROPIC_API_KEY)));
        }
        else if (peer === 'codex') {
            parts.push(process.env.OPENAI_MODEL || '', String(Boolean(process.env.OPENAI_API_KEY)));
        }
        else if (peer === 'gemini') {
            parts.push(process.env.GEMINI_MODEL || '', String(Boolean(process.env.GEMINI_API_KEY)));
        }
    }
    else {
        const key = config.apiKey || (config.providerKeys && config.providerKeys[norm]) || '';
        const keyDigest = key
            ? crypto.scryptSync(key, 'causyne-catalog-cache-salt', 16).toString('hex').slice(0, 12)
            : 'nokey';
        parts.push(keyDigest, config.baseUrl || '');
    }
    return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}
/**
 * Categorize available providers into BYOK and ACP peer agents,
 * checking configured state for BYOK and installation status for ACP agents.
 */
export function getAvailableProvidersOverview(config = {}) {
    const currentProvider = config.provider || '';
    const currentModel = config.model || '';
    const byokDefs = [
        {
            id: 'anthropic',
            label: 'Anthropic',
            envVar: 'ANTHROPIC_API_KEY',
            defaultModel: DEFAULT_MODEL_BY_PROVIDER['anthropic'] || 'claude-3-7-sonnet',
            models: MODEL_CATALOGUE['Anthropic'] ? [...MODEL_CATALOGUE['Anthropic']] : []
        },
        {
            id: 'openai',
            label: 'OpenAI',
            envVar: 'OPENAI_API_KEY',
            defaultModel: DEFAULT_MODEL_BY_PROVIDER['openai'] || 'gpt-4o',
            models: MODEL_CATALOGUE['OpenAI'] ? [...MODEL_CATALOGUE['OpenAI']] : []
        },
        {
            id: 'gemini',
            label: 'Google Gemini',
            envVar: 'GEMINI_API_KEY',
            defaultModel: DEFAULT_MODEL_BY_PROVIDER['gemini'] || 'gemini-2.5-pro',
            models: MODEL_CATALOGUE['Gemini'] ? [...MODEL_CATALOGUE['Gemini']] : []
        },
        {
            id: 'deepseek',
            label: 'DeepSeek',
            envVar: 'DEEPSEEK_API_KEY',
            defaultModel: DEFAULT_MODEL_BY_PROVIDER['deepseek'] || 'deepseek-chat',
            models: MODEL_CATALOGUE['DeepSeek'] ? [...MODEL_CATALOGUE['DeepSeek']] : []
        },
        {
            id: 'qwen',
            label: 'Qwen / DashScope',
            envVar: 'DASHSCOPE_API_KEY',
            defaultModel: DEFAULT_MODEL_BY_PROVIDER['qwen'] || 'qwen2.5-coder-32b-instruct',
            models: MODEL_CATALOGUE['Qwen'] ? [...MODEL_CATALOGUE['Qwen']] : []
        },
        {
            id: 'ollama',
            label: 'Ollama (Local Server)',
            defaultModel: DEFAULT_MODEL_BY_PROVIDER['ollama'] || 'llama3.3',
            models: MODEL_CATALOGUE['Ollama (Local)'] ? [...MODEL_CATALOGUE['Ollama (Local)']] : []
        },
        {
            id: 'openrouter',
            label: 'OpenRouter (Free Models)',
            envVar: 'OPENROUTER_API_KEY',
            defaultModel: DEFAULT_MODEL_BY_PROVIDER['openrouter'] || 'openrouter/free',
            models: MODEL_CATALOGUE['OpenRouter (Free)'] ? [...MODEL_CATALOGUE['OpenRouter (Free)']] : ['openrouter/free']
        },
        {
            id: 'groq',
            label: 'Groq (Free Tier)',
            envVar: 'GROQ_API_KEY',
            defaultModel: DEFAULT_MODEL_BY_PROVIDER['groq'] || 'openai/gpt-oss-120b',
            models: MODEL_CATALOGUE['Groq (Free Tier)'] ? [...MODEL_CATALOGUE['Groq (Free Tier)']] : []
        },
        {
            id: 'cerebras',
            label: 'Cerebras (Free Tier)',
            envVar: 'CEREBRAS_API_KEY',
            defaultModel: DEFAULT_MODEL_BY_PROVIDER['cerebras'] || 'qwen-3-32b',
            models: MODEL_CATALOGUE['Cerebras (Free Tier)'] ? [...MODEL_CATALOGUE['Cerebras (Free Tier)']] : []
        },
        {
            id: 'mistral',
            label: 'Mistral (Free Tier)',
            envVar: 'MISTRAL_API_KEY',
            defaultModel: DEFAULT_MODEL_BY_PROVIDER['mistral'] || 'devstral-small-latest',
            models: MODEL_CATALOGUE['Mistral (Free Tier)'] ? [...MODEL_CATALOGUE['Mistral (Free Tier)']] : []
        },
        {
            id: 'xai',
            label: 'xAI (Grok)',
            envVar: 'XAI_API_KEY',
            defaultModel: DEFAULT_MODEL_BY_PROVIDER['xai'] || 'grok-3',
            models: MODEL_CATALOGUE['xAI (Grok)'] ? [...MODEL_CATALOGUE['xAI (Grok)']] : []
        },
        {
            id: 'moonshot',
            label: 'Moonshot (Kimi)',
            envVar: 'MOONSHOT_API_KEY',
            defaultModel: DEFAULT_MODEL_BY_PROVIDER['moonshot'] || 'kimi-k3',
            models: MODEL_CATALOGUE['Moonshot (Kimi)'] ? [...MODEL_CATALOGUE['Moonshot (Kimi)']] : []
        }
    ];
    const byok = byokDefs.map((def) => {
        const isCurrent = currentProvider === def.id || (def.id === 'qwen' && currentProvider === 'dashscope-byok');
        const hasStoredKey = Boolean(isCurrent && config.apiKey)
            || Boolean(config.providerKeys && (config.providerKeys[def.id] || (def.id === 'qwen' && config.providerKeys['dashscope-byok'])))
            || Boolean(def.envVar && process.env[def.envVar]);
        const isConfigured = def.id === 'ollama' || hasStoredKey;
        const cachedByok = getCachedModels(def.id, config);
        const models = cachedByok && cachedByok.length > 0 ? [...cachedByok] : def.models;
        return {
            id: def.id,
            label: def.label,
            isConfigured,
            isCurrent,
            models,
            defaultModel: models[0] || def.defaultModel,
            envVar: def.envVar
        };
    });
    const acpPeers = [];
    // Antigravity (special native local provider)
    const hasAgy = Boolean(resolveAgyBinary());
    const cachedAgyModels = getCachedModels('antigravity', config);
    const agyModels = cachedAgyModels && cachedAgyModels.length > 0
        ? replaceAntigravityModels(cachedAgyModels)
        : [...ANTIGRAVITY_MODELS];
    acpPeers.push({
        id: 'antigravity',
        providerKey: 'antigravity',
        label: 'Google Antigravity (AGY)',
        installed: hasAgy,
        status: hasAgy ? 'ready' : 'not_installed',
        isCurrent: currentProvider === 'antigravity',
        command: 'agy acp',
        models: agyModels,
        setupInstruction: 'Install Antigravity IDE or agy CLI to enable Google AGY models.'
    });
    const hasPi = isBinaryOnPath('pi');
    const cachedPiModels = getCachedModels('pi', config);
    const configPiModels = detectPeerConfigModels('pi');
    const piModels = (cachedPiModels && cachedPiModels.length > 0)
        ? [...cachedPiModels]
        : (configPiModels.length > 0 ? configPiModels : ['default']);
    acpPeers.push({
        id: 'pi', providerKey: 'pi', label: 'Pi coding agent',
        installed: hasPi, status: hasPi ? 'ready' : 'not_installed',
        isCurrent: currentProvider === 'pi', command: 'pi --mode rpc --no-session',
        models: piModels,
        setupInstruction: 'Install Pi CLI and configure its model login before selecting it in Causyne.'
    });
    // Standard ACP presets
    const presetOrder = ['opencode', 'claude', 'codex', 'gemini', 'cursor', 'hermes', 'qwen', 'copilot', 'kimi', 'goose'];
    for (const presetId of presetOrder) {
        const preset = BUILTIN_PEER_PRESETS[presetId];
        if (!preset)
            continue;
        let installed = false;
        if (preset.id === 'cursor') {
            installed = isBinaryOnPath('cursor-agent') || isBinaryOnPath('cursor');
        }
        else {
            installed = isBinaryOnPath(preset.binaryName);
        }
        const providerKey = `acp/${preset.id}`;
        const isCurrent = currentProvider === providerKey;
        const cachedPeerModels = getCachedModels(providerKey, config) || getCachedModels(preset.id, config);
        const localConfigModels = detectPeerConfigModels(preset.id);
        let models = [];
        if (cachedPeerModels && cachedPeerModels.length > 0) {
            models = [...cachedPeerModels];
        }
        else if (preset.id === 'claude') {
            models = detectClaudeModels();
        }
        else if (localConfigModels.length > 0) {
            models = [...new Set([...localConfigModels, ...(PEER_MODEL_CATALOGUE[preset.id] || [])])];
        }
        else if (PEER_MODEL_CATALOGUE[preset.id]) {
            models = [...(PEER_MODEL_CATALOGUE[preset.id] || [])];
        }
        else if (DEFAULT_MODEL_BY_PROVIDER[providerKey]) {
            models = [DEFAULT_MODEL_BY_PROVIDER[providerKey]];
        }
        else {
            models = [preset.id];
        }
        // A saved preference is not evidence that the active peer still offers it.
        // Only retain it as a fallback when no fresh peer model list is cached.
        if (isCurrent && currentModel && !cachedPeerModels && !models.includes(currentModel)) {
            models = [currentModel, ...models];
        }
        const resolvedExec = resolvePresetExecution(preset);
        acpPeers.push({
            id: preset.id,
            providerKey,
            label: preset.label,
            installed,
            status: installed ? 'ready' : 'not_installed',
            isCurrent,
            command: [resolvedExec.command, ...resolvedExec.args].filter(Boolean).join(' '),
            models,
            setupInstruction: preset.setupInstruction || `Install ${preset.label} CLI on your system.`
        });
    }
    return {
        activeProvider: currentProvider,
        activeModel: currentModel,
        byok,
        acp: acpPeers
    };
}
const MODEL_LIST_TIMEOUT_MS = 8000;
const ACP_DISCOVERY_TIMEOUT_MS = 10_000;
const ANSI_ESCAPE = /\u001b\[[0-9;]*[A-Za-z]/g;
const PEER_MODEL_COMMANDS = {
    opencode: { command: 'opencode', args: ['models'] },
    cursor: { command: 'cursor-agent', args: ['models'] }
};
async function runModelList(command, args) {
    try {
        const { stdout } = await execFileAsync(command, args, {
            timeout: MODEL_LIST_TIMEOUT_MS,
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
            env: { ...process.env, CI: '1', BROWSER: 'false', NO_BROWSER: '1' }
        });
        return stdout.replace(ANSI_ESCAPE, '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    }
    catch {
        return [];
    }
}
export function parseModelIds(lines) {
    const models = [];
    for (const rawLine of lines) {
        const line = rawLine.replace(ANSI_ESCAPE, '').trim();
        if (!line)
            continue;
        if (/^(fetching|loading|no models|error|warning|usage|available|use\s|see\s|run\s|help|models|provider\s+model|id\s+name|default|configured|login|please|note:|tip:|info:)/i.test(line)) {
            continue;
        }
        if (line.endsWith('…') || line.endsWith('...') || line.endsWith(':'))
            continue;
        if (/^(\/|~|\.|--|http:\/\/|https:\/\/)/i.test(line))
            continue;
        const match = line.match(/^([a-z0-9][a-z0-9_.:/-]*)/i);
        if (match && match[1]) {
            const candidate = match[1].replace(/[.,;:]+$/, '');
            if (!candidate || candidate.length < 2)
                continue;
            if (/^(node_modules|provider|model|context|thinking|images|none|null|undefined)$/i.test(candidate))
                continue;
            if (/\.(md|json|js|ts|yaml|yml|toml|txt|html)$/i.test(candidate))
                continue;
            models.push(candidate);
        }
    }
    return [...new Set(models)];
}
export function parseOpenCodeVerboseModels(stdout) {
    const models = [];
    const variantsByModel = {};
    if (!stdout || typeof stdout !== 'string')
        return { models, variantsByModel };
    const lines = stdout.replace(ANSI_ESCAPE, '').split(/\r?\n/);
    let currentModel = null;
    let jsonLines = [];
    let inJson = false;
    let depth = 0;
    const flushJson = () => {
        if (!currentModel || jsonLines.length === 0) {
            inJson = false;
            depth = 0;
            jsonLines = [];
            currentModel = null;
            return;
        }
        try {
            const parsed = JSON.parse(jsonLines.join('\n'));
            const rawVariants = parsed?.variants;
            const keys = rawVariants && typeof rawVariants === 'object' && !Array.isArray(rawVariants)
                ? Object.keys(rawVariants)
                    .map((k) => k.trim())
                    .filter((k) => k.length > 0 && k.length <= 64 && k.toLowerCase() !== 'default')
                : [];
            variantsByModel[currentModel] = keys;
        }
        catch {
            // Malformed metadata block: keep discovered model ID without recording fake variants
        }
        inJson = false;
        depth = 0;
        jsonLines = [];
        currentModel = null;
    };
    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!inJson) {
            if (!trimmed)
                continue;
            if (trimmed.startsWith('{') && currentModel) {
                inJson = true;
                depth = 0;
                jsonLines = [rawLine];
            }
            else if (/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9_.:/-]+$/i.test(trimmed)) {
                currentModel = trimmed;
                if (!models.includes(trimmed))
                    models.push(trimmed);
                continue;
            }
            else {
                continue;
            }
        }
        else {
            jsonLines.push(rawLine);
        }
        if (inJson) {
            let inStr = false;
            let escaped = false;
            for (let i = 0; i < rawLine.length; i++) {
                const ch = rawLine[i];
                if (inStr) {
                    if (escaped) {
                        escaped = false;
                    }
                    else if (ch === '\\') {
                        escaped = true;
                    }
                    else if (ch === '"') {
                        inStr = false;
                    }
                    continue;
                }
                if (ch === '"')
                    inStr = true;
                else if (ch === '{')
                    depth++;
                else if (ch === '}')
                    depth--;
            }
            if (depth <= 0) {
                flushJson();
            }
        }
    }
    return { models, variantsByModel };
}
export function parsePiModelsOutput(stdout) {
    const models = [];
    if (!stdout || typeof stdout !== 'string')
        return models;
    const lines = stdout.replace(ANSI_ESCAPE, '').split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line)
            continue;
        if (/^(no models|warning|error|use\s+\/login|see:|provider\s+model)/i.test(line))
            continue;
        if (/^(\/|~|\.|http:\/\/|https:\/\/)/i.test(line))
            continue;
        const cols = line.split(/\s{2,}/).map(c => c.trim()).filter(Boolean);
        if (cols.length >= 2) {
            const provider = cols[0];
            const model = cols[1];
            if (provider.toLowerCase() === 'provider' && model.toLowerCase() === 'model')
                continue;
            if (/^[a-z0-9_.-]+$/i.test(provider) && /^[a-z0-9_.:/-]+$/i.test(model)) {
                models.push(model.includes('/') ? model : `${provider}/${model}`);
            }
        }
    }
    return [...new Set(models)];
}
/**
 * Inspect local CLI configuration files (JSON/TOML/YAML) and environment variables
 * to discover user-configured models for a peer agent with zero process overhead.
 */
export function detectPeerConfigModels(peerId) {
    const peer = (peerId || '').toLowerCase().trim();
    const models = [];
    const home = process.env.HOME || process.env.USERPROFILE || '';
    const addModel = (val) => {
        if (typeof val === 'string' && val.trim()) {
            const clean = val.trim();
            if (!models.includes(clean))
                models.push(clean);
        }
    };
    try {
        if (peer === 'claude') {
            if (home) {
                for (const rel of [['.claude', 'settings.json'], ['.claude.json'], ['.config', 'claude', 'settings.json']]) {
                    const file = path.join(home, ...rel);
                    if (fs.existsSync(file)) {
                        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
                        addModel(parsed?.model);
                        addModel(parsed?.defaultModel);
                        if (Array.isArray(parsed?.availableModels)) {
                            for (const m of parsed.availableModels)
                                addModel(m);
                        }
                    }
                }
            }
            addModel(process.env.ANTHROPIC_MODEL || process.env.CLAUDE_MODEL);
        }
        else if (peer === 'codex') {
            addModel(process.env.OPENAI_MODEL);
            if (home) {
                const tomlFile = path.join(home, '.codex', 'config.toml');
                if (fs.existsSync(tomlFile)) {
                    const content = fs.readFileSync(tomlFile, 'utf8');
                    for (const match of content.matchAll(/^\s*model\s*=\s*["']([^"']+)["']/gm)) {
                        addModel(match[1]);
                    }
                }
                const jsonFile = path.join(home, '.codex', 'config.json');
                if (fs.existsSync(jsonFile)) {
                    const parsed = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
                    addModel(parsed?.model);
                }
            }
        }
        else if (peer === 'gemini') {
            addModel(process.env.GEMINI_MODEL);
            if (home) {
                const settingsFile = path.join(home, '.gemini', 'settings.json');
                if (fs.existsSync(settingsFile)) {
                    const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
                    addModel(parsed?.model);
                    addModel(parsed?.selectedModel);
                    if (Array.isArray(parsed?.availableModels)) {
                        for (const m of parsed.availableModels)
                            addModel(m);
                    }
                }
            }
        }
        else if (peer === 'opencode') {
            if (home) {
                for (const file of [
                    path.join(home, '.config', 'opencode', 'opencode.json'),
                    path.join(home, '.config', 'opencode', 'config.json'),
                    path.join(home, '.opencode', 'config.json')
                ]) {
                    if (fs.existsSync(file)) {
                        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
                        addModel(parsed?.model);
                        addModel(parsed?.small_model);
                        if (parsed?.provider && typeof parsed.provider === 'object') {
                            for (const [provId, provCfg] of Object.entries(parsed.provider)) {
                                if (provCfg && typeof provCfg === 'object' && 'models' in provCfg) {
                                    const modelsObj = provCfg.models;
                                    if (modelsObj && typeof modelsObj === 'object') {
                                        for (const modelKey of Object.keys(modelsObj)) {
                                            addModel(modelKey.includes('/') ? modelKey : `${provId}/${modelKey}`);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        else if (peer === 'qwen') {
            if (home) {
                const settingsFile = path.join(home, '.qwen', 'settings.json');
                if (fs.existsSync(settingsFile)) {
                    const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
                    addModel(parsed?.model);
                    if (Array.isArray(parsed?.availableModels)) {
                        for (const m of parsed.availableModels)
                            addModel(m);
                    }
                }
            }
        }
        else if (peer === 'kimi') {
            if (home) {
                const tomlFile = path.join(home, '.kimi', 'config.toml');
                if (fs.existsSync(tomlFile)) {
                    const content = fs.readFileSync(tomlFile, 'utf8');
                    for (const match of content.matchAll(/^\s*(?:default_)?model\s*=\s*["']([^"']+)["']/gm)) {
                        addModel(match[1]);
                    }
                }
            }
        }
        else if (peer === 'goose') {
            if (home) {
                const yamlFile = path.join(home, '.config', 'goose', 'config.yaml');
                if (fs.existsSync(yamlFile)) {
                    const content = fs.readFileSync(yamlFile, 'utf8');
                    for (const match of content.matchAll(/^\s*(?:GOOSE_MODEL|model)\s*:\s*["']?([a-zA-Z0-9_.:/-]+)["']?/gm)) {
                        addModel(match[1]);
                    }
                }
            }
        }
        else if (peer === 'hermes') {
            if (home) {
                const yamlFile = path.join(home, '.hermes', 'config.yaml');
                if (fs.existsSync(yamlFile)) {
                    const content = fs.readFileSync(yamlFile, 'utf8');
                    for (const match of content.matchAll(/^\s*(?:default_)?model\s*:\s*["']?([a-zA-Z0-9_.:/-]+)["']?/gm)) {
                        addModel(match[1]);
                    }
                }
            }
        }
        else if (peer === 'pi') {
            if (home) {
                const settingsFile = path.join(home, '.pi', 'agent', 'settings.json');
                if (fs.existsSync(settingsFile)) {
                    const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
                    const defaultProvider = typeof parsed?.defaultProvider === 'string' ? parsed.defaultProvider.trim() : '';
                    const defaultModel = typeof parsed?.defaultModel === 'string' ? parsed.defaultModel.trim() : '';
                    if (defaultProvider && defaultModel) {
                        addModel(`${defaultProvider}/${defaultModel}`);
                    }
                    else {
                        addModel(defaultModel || parsed?.model);
                    }
                }
                const modelsFile = path.join(home, '.pi', 'agent', 'models.json');
                if (fs.existsSync(modelsFile)) {
                    const parsed = JSON.parse(fs.readFileSync(modelsFile, 'utf8'));
                    if (parsed?.providers && typeof parsed.providers === 'object') {
                        for (const [provId, provData] of Object.entries(parsed.providers)) {
                            if (provData && typeof provData === 'object' && Array.isArray(provData.models)) {
                                for (const m of provData.models) {
                                    if (typeof m === 'string')
                                        addModel(`${provId}/${m}`);
                                    else if (m && typeof m.id === 'string')
                                        addModel(`${provId}/${m.id}`);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    catch {
        // Ignore malformed user config files
    }
    return models;
}
function detectClaudeModels() {
    const models = detectPeerConfigModels('claude');
    const curated = PEER_MODEL_CATALOGUE['claude'] ?? ['sonnet', 'opus', 'haiku'];
    for (const m of curated) {
        if (!models.includes(m))
            models.push(m);
    }
    return [...new Set(models)];
}
/**
 * Probe an ACP peer via zero-token `initialize` + `session/new` handshake to
 * discover the exact live models advertised for the user's current account/tier.
 */
export async function discoverPeerModelsViaAcp(peerId, timeoutMs = ACP_DISCOVERY_TIMEOUT_MS) {
    const peer = (peerId || '').toLowerCase().trim();
    const profile = getPeerProfile(peer);
    const preset = BUILTIN_PEER_PRESETS[peer];
    if (!profile && !preset)
        return [];
    if (preset) {
        const hasDirectBinary = isBinaryOnPath(preset.binaryName);
        if (!hasDirectBinary)
            return [];
        const auth = await probePresetAuth(preset);
        if (!auth.authenticated)
            return [];
    }
    const resolvedExec = preset ? resolvePresetExecution(preset) : null;
    const command = profile?.command || resolvedExec?.command || peer;
    const args = profile?.args || resolvedExec?.args || ['acp'];
    if (!isBinaryOnPath(command))
        return [];
    try {
        const handshake = await testPeerHandshake({
            command,
            args,
            cwd: process.cwd(),
            timeoutMs
        });
        if (handshake.ready && Array.isArray(handshake.availableModels) && handshake.availableModels.length > 0) {
            return [...new Set(handshake.availableModels)];
        }
    }
    catch {
        // Silent fallback if ACP handshake fails or times out
    }
    return [];
}
/** Discover live models from Pi CLI (`pi --list-models` + local config). */
export async function discoverPiModels() {
    const configModels = detectPeerConfigModels('pi');
    if (isBinaryOnPath('pi')) {
        try {
            const { stdout } = await execFileAsync('pi', ['--list-models'], {
                timeout: MODEL_LIST_TIMEOUT_MS,
                maxBuffer: 4 * 1024 * 1024,
                windowsHide: true,
                env: { ...process.env, CI: '1', BROWSER: 'false', NO_BROWSER: '1' }
            });
            const parsed = parsePiModelsOutput(stdout);
            if (parsed.length > 0) {
                return [...new Set([...parsed, ...configModels])];
            }
        }
        catch {
            // Fall back to config or default
        }
    }
    return configModels.length > 0 ? configModels : ['default'];
}
/**
 * Ask a peer CLI which models its account can reach. Zero tokens: this runs the
 * peer's own listing command or zero-token ACP session handshake, never a prompt.
 */
export async function discoverPeerModels(peerId, options = {}) {
    const peer = (peerId || '').toLowerCase().trim();
    if (!peer)
        return [];
    if (peer === 'pi') {
        return discoverPiModels();
    }
    const configModels = detectPeerConfigModels(peer);
    // 1. Fast CLI `models` subcommand (e.g. `opencode models --verbose`, `cursor-agent models`)
    if (peer === 'opencode' && isBinaryOnPath('opencode')) {
        try {
            const { stdout } = await execFileAsync('opencode', ['models', '--verbose'], {
                timeout: MODEL_LIST_TIMEOUT_MS,
                maxBuffer: 8 * 1024 * 1024,
                windowsHide: true,
                env: { ...process.env, CI: '1', BROWSER: 'false', NO_BROWSER: '1' }
            });
            const parsed = parseOpenCodeVerboseModels(stdout);
            if (parsed.models.length > 0) {
                const merged = [...new Set([...parsed.models, ...configModels])];
                if (!process.env.NODE_TEST_CONTEXT && Object.keys(parsed.variantsByModel).length > 0) {
                    saveCachedModels('acp/opencode', merged, {
                        variantsByModel: parsed.variantsByModel,
                        replaceVariants: true
                    });
                }
                return merged;
            }
        }
        catch {
            // Fall through to standard `opencode models`
        }
    }
    const listing = PEER_MODEL_COMMANDS[peer];
    if (listing && isBinaryOnPath(listing.command)) {
        const discovered = parseModelIds(await runModelList(listing.command, listing.args));
        if (discovered.length > 0) {
            return [...new Set([...discovered, ...configModels])];
        }
    }
    // 2. Zero-token ACP session/new discovery (`configOptions` / `models`)
    const allowHandshake = options.allowAcpHandshake ?? !process.env.NODE_TEST_CONTEXT;
    if (allowHandshake) {
        const acpModels = await discoverPeerModelsViaAcp(peer);
        if (acpModels.length > 0) {
            return [...new Set([...acpModels, ...configModels])];
        }
    }
    // 3. Local config + curated fallback
    if (peer === 'claude') {
        return detectClaudeModels();
    }
    if (configModels.length > 0) {
        return [...new Set([...configModels, ...(PEER_MODEL_CATALOGUE[peer] || [])])];
    }
    return PEER_MODEL_CATALOGUE[peer] ? [...PEER_MODEL_CATALOGUE[peer]] : [];
}
/** Ask Antigravity for its live model list and return the readable labels. */
export async function discoverAntigravityModels(options = {}) {
    const customCommand = options.command;
    const shouldSpawn = Boolean(customCommand)
        || Boolean(options.forceSpawn)
        || (!process.env.NODE_TEST_CONTEXT && isAntigravityOnboarded());
    if (shouldSpawn) {
        try {
            const bin = customCommand || resolveAgyBinary();
            const { stdout } = await execFileAsync(bin, ['models'], {
                timeout: MODEL_LIST_TIMEOUT_MS,
                maxBuffer: 4 * 1024 * 1024,
                windowsHide: true,
                env: { ...process.env, CI: '1', BROWSER: 'false', NO_BROWSER: '1' }
            });
            const parsed = parseAgyModelsOutput(stdout, { replaceActiveList: true });
            if (parsed.length > 0) {
                const modelIdMap = {};
                const labels = [];
                for (const item of parsed) {
                    const label = item.label || item.id;
                    modelIdMap[label] = item.id;
                    if (!labels.includes(label))
                        labels.push(label);
                }
                saveCachedModels('antigravity', labels, { modelIdMap });
                return labels;
            }
        }
        catch {
            // Fall back to current registered or baseline models
        }
    }
    return [...ANTIGRAVITY_MODELS];
}
/** Read cache safely from ~/.causyne/models_cache.json */
export function readModelCache() {
    try {
        const file = cacheFilePath();
        if (!fs.existsSync(file))
            return null;
        const content = fs.readFileSync(file, 'utf8');
        const parsed = JSON.parse(content);
        if (parsed && parsed.version === 1 && typeof parsed.providers === 'object') {
            return parsed;
        }
    }
    catch {
        // Graceful fallback on corrupt or inaccessible cache
    }
    return null;
}
/** Save cache safely to ~/.causyne/models_cache.json */
export function writeModelCache(cache) {
    try {
        const dir = causyneHome();
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        const file = cacheFilePath();
        fs.writeFileSync(file, JSON.stringify(cache, null, 2), { mode: 0o600 });
    }
    catch {
        // Cache failures must never crash the CLI
    }
}
/** Get cached models for a provider if not expired and account fingerprint still matches */
export function getCachedModels(provider, config = {}) {
    const cache = readModelCache();
    if (!cache)
        return null;
    const norm = normalizeProviderKey(provider);
    const entry = cache.providers[norm];
    if (!entry || !Array.isArray(entry.models) || entry.models.length === 0)
        return null;
    const ttl = isLocalOrAcpProvider(norm) ? PEER_CACHE_TTL_MS : BYOK_CACHE_TTL_MS;
    if (Date.now() - entry.timestamp > ttl)
        return null;
    if (entry.fingerprint) {
        const currentFingerprint = computeProviderAuthFingerprint(norm, config);
        if (entry.fingerprint !== currentFingerprint) {
            return null;
        }
    }
    if (norm === 'antigravity' && entry.modelIdMap && typeof entry.modelIdMap === 'object') {
        for (const [label, slug] of Object.entries(entry.modelIdMap)) {
            if (typeof slug === 'string' && slug.trim()) {
                registerAntigravityModel(slug.trim(), label);
            }
        }
    }
    return entry.models;
}
/** Save models for a provider into the local cache along with its current account fingerprint */
export function saveCachedModels(provider, models, options = {}) {
    const norm = normalizeProviderKey(provider);
    const cache = readModelCache() || {
        version: 1,
        updatedAt: new Date().toISOString(),
        providers: {}
    };
    const existing = cache.providers[norm];
    const entry = {
        timestamp: Date.now(),
        models: [...new Set(models)],
        fingerprint: computeProviderAuthFingerprint(norm, options.config)
    };
    if (options.modelIdMap && Object.keys(options.modelIdMap).length > 0) {
        entry.modelIdMap = { ...options.modelIdMap };
    }
    else if (norm === 'antigravity') {
        const map = {};
        for (const label of entry.models) {
            if (ANTIGRAVITY_MODEL_IDS[label]) {
                map[label] = ANTIGRAVITY_MODEL_IDS[label];
            }
        }
        if (Object.keys(map).length > 0)
            entry.modelIdMap = map;
    }
    if (options.currentModel) {
        entry.currentModel = options.currentModel;
    }
    if (options.variantsByModel && Object.keys(options.variantsByModel).length > 0) {
        const base = options.replaceVariants ? {} : { ...(existing?.variantsByModel || {}) };
        for (const [k, v] of Object.entries(options.variantsByModel)) {
            if (k && Array.isArray(v)) {
                base[k] = [...new Set(v.map((item) => String(item).trim()).filter(Boolean))];
            }
        }
        entry.variantsByModel = base;
    }
    else if (existing?.variantsByModel && Object.keys(existing.variantsByModel).length > 0) {
        entry.variantsByModel = { ...existing.variantsByModel };
    }
    cache.providers[norm] = entry;
    cache.updatedAt = new Date().toISOString();
    writeModelCache(cache);
}
const peerVariantProbeCooldown = new Map();
function lookupModelVariantsInMap(variantsByModel, model, peerId) {
    if (!variantsByModel || typeof variantsByModel !== 'object')
        return null;
    const clean = model.trim();
    if (!clean)
        return null;
    if (Object.hasOwn(variantsByModel, clean) && Array.isArray(variantsByModel[clean])) {
        return [...variantsByModel[clean]];
    }
    const lower = clean.toLowerCase();
    const prefixed = peerId && !clean.includes('/') ? `${peerId}/${clean}` : '';
    const prefixedLower = prefixed.toLowerCase();
    const suffixLower = `/${lower}`;
    for (const [key, val] of Object.entries(variantsByModel)) {
        if (!Array.isArray(val))
            continue;
        const keyLower = key.toLowerCase();
        if (keyLower === lower || (prefixedLower && keyLower === prefixedLower) || keyLower.endsWith(suffixLower)) {
            return [...val];
        }
    }
    return null;
}
/**
 * Retrieve the real provider-published variant list for a peer model (e.g. OpenCode).
 * Returns:
 * - `string[]` (possibly empty `[]`) when the peer's catalogue authoritatively specifies variants for this model.
 * - `null` when no authoritative peer metadata exists for this provider/model.
 */
export function getModelVariantsForPeer(provider, model, config = {}) {
    const norm = normalizeProviderKey(provider);
    const peer = peerIdFromProviderKey(norm);
    if (!peer)
        return null;
    const cache = readModelCache();
    const entry = cache?.providers?.[norm];
    const ttl = PEER_CACHE_TTL_MS;
    const fresh = Boolean(entry && (Date.now() - entry.timestamp <= ttl));
    const fingerprintMatches = !entry?.fingerprint || entry.fingerprint === computeProviderAuthFingerprint(norm, config);
    if (entry?.variantsByModel && fresh && fingerprintMatches) {
        const hit = lookupModelVariantsInMap(entry.variantsByModel, model, peer);
        if (hit !== null)
            return hit;
    }
    // On-demand bounded probe for OpenCode verbose metadata when cache lacks variantsByModel
    if (peer === 'opencode' && !process.env.NODE_TEST_CONTEXT && isBinaryOnPath('opencode')) {
        const lastFail = peerVariantProbeCooldown.get(norm) || 0;
        if (Date.now() - lastFail > 60_000) {
            try {
                const stdout = execFileSync('opencode', ['models', '--verbose'], {
                    encoding: 'utf8',
                    timeout: 4500,
                    maxBuffer: 8 * 1024 * 1024,
                    windowsHide: true,
                    stdio: ['ignore', 'pipe', 'ignore'],
                    env: { ...process.env, CI: '1', BROWSER: 'false', NO_BROWSER: '1' }
                });
                const parsed = parseOpenCodeVerboseModels(stdout);
                if (parsed.models.length > 0 && Object.keys(parsed.variantsByModel).length > 0) {
                    saveCachedModels(norm, parsed.models, {
                        config,
                        variantsByModel: parsed.variantsByModel,
                        replaceVariants: true
                    });
                    const hit = lookupModelVariantsInMap(parsed.variantsByModel, model, peer);
                    if (hit !== null)
                        return hit;
                }
            }
            catch {
                peerVariantProbeCooldown.set(norm, Date.now());
            }
        }
    }
    // Fallback to stale cached metadata if present rather than fabricating variants
    if (entry?.variantsByModel) {
        return lookupModelVariantsInMap(entry.variantsByModel, model, peer);
    }
    return null;
}
/**
 * Return the full live Antigravity model pool (cached live `agy models` + hydrated
 * runtime registry + baseline fallback) so sibling variant detection always sees
 * account-specific models such as Gemini 4 Neon (XHigh) and Gemini 4 Carbon (High).
 */
export function getLiveAntigravityModels(config = {}) {
    const cached = getCachedModels('antigravity', config);
    if (cached && cached.length > 0) {
        return replaceAntigravityModels(cached);
    }
    const rawEntry = readModelCache()?.providers?.antigravity;
    if (rawEntry && Array.isArray(rawEntry.models) && rawEntry.models.length > 0) {
        if (rawEntry.modelIdMap && typeof rawEntry.modelIdMap === 'object') {
            for (const [label, slug] of Object.entries(rawEntry.modelIdMap)) {
                if (typeof slug === 'string' && slug.trim()) {
                    registerAntigravityModel(slug.trim(), label);
                }
            }
        }
        return [...new Set([...rawEntry.models, ...ANTIGRAVITY_MODELS])];
    }
    return ANTIGRAVITY_MODELS.length > 0
        ? [...ANTIGRAVITY_MODELS]
        : Object.keys(BASELINE_ANTIGRAVITY_MODELS);
}
/** Live query provider API or CLI/ACP peer to discover available models */
export async function fetchLiveModels(provider, config = {}) {
    const norm = normalizeProviderKey(provider);
    const { apiKey, baseUrl } = config;
    if (norm === 'antigravity')
        return discoverAntigravityModels();
    if (norm === 'pi')
        return discoverPiModels();
    const peer = peerIdFromProviderKey(norm);
    if (peer)
        return discoverPeerModels(peer);
    const MAX_DISCOVERY_BYTES = 4 * 1024 * 1024;
    const fetchDiscoveryJson = async (rawUrl, headers = {}, hasApiKey = false) => {
        const safeUrl = validateProviderEndpointUrl(rawUrl, {
            hasApiKey,
            providerLabel: norm
        });
        const res = await fetch(safeUrl, {
            headers,
            redirect: 'error',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        if (!res.ok)
            return null;
        if (!res.body && typeof res.text !== 'function' && typeof res.json === 'function') {
            return (await res.json());
        }
        const text = await readBoundedResponseText(res, MAX_DISCOVERY_BYTES, { truncate: false, label: norm });
        return JSON.parse(text);
    };
    try {
        if (norm === 'ollama') {
            const host = ollamaOriginUrl(baseUrl || 'http://127.0.0.1:11434');
            const [tagsData, psData] = await Promise.all([
                fetchDiscoveryJson(`${host}/api/tags`, {}, false).catch(() => null),
                fetchDiscoveryJson(`${host}/api/ps`, {}, false).catch(() => null)
            ]);
            const normalizeOllamaName = (raw) => (raw || '').trim().replace(/:latest$/, '');
            const warmModels = Array.isArray(psData?.models)
                ? psData.models.map((m) => normalizeOllamaName(m.name)).filter(Boolean)
                : [];
            const taggedModels = Array.isArray(tagsData?.models)
                ? tagsData.models.map((m) => normalizeOllamaName(m.name)).filter(Boolean)
                : [];
            const merged = [...new Set([...warmModels, ...taggedModels])];
            if (merged.length > 0) {
                return merged;
            }
        }
        if (norm === 'openai') {
            if (!apiKey)
                return [];
            const host = (baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
            const data = await fetchDiscoveryJson(`${host}/models`, { Authorization: `Bearer ${apiKey}` }, true);
            if (Array.isArray(data?.data)) {
                return data.data
                    .map((m) => m.id || '')
                    .filter((id) => /^(gpt|o1|o3|chatgpt)/i.test(id))
                    .sort();
            }
        }
        if (norm === 'gemini') {
            if (!apiKey)
                return [];
            // Send API key in x-goog-api-key header rather than query string (CWE-598).
            const data = await fetchDiscoveryJson('https://generativelanguage.googleapis.com/v1beta/models', { 'x-goog-api-key': apiKey }, true);
            if (Array.isArray(data?.models)) {
                return data.models
                    .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
                    .map((m) => (m.name || '').replace(/^models\//, ''))
                    .filter(Boolean)
                    .sort();
            }
        }
        if (norm === 'anthropic') {
            if (!apiKey)
                return [];
            const data = await fetchDiscoveryJson('https://api.anthropic.com/v1/models', {
                'x-api-key': apiKey,
                'anthropic-version': '2023-06-01'
            }, true);
            if (Array.isArray(data?.data)) {
                return data.data
                    .map((m) => m.id || '')
                    .filter(Boolean)
                    .sort();
            }
        }
        if (norm === 'deepseek') {
            if (!apiKey)
                return [];
            const data = await fetchDiscoveryJson('https://api.deepseek.com/models', { Authorization: `Bearer ${apiKey}` }, true);
            if (Array.isArray(data?.data)) {
                return data.data.map((m) => m.id || '').filter(Boolean).sort();
            }
        }
        if (norm === 'xai') {
            if (!apiKey)
                return [];
            const host = (baseUrl || 'https://api.x.ai/v1').replace(/\/+$/, '');
            const data = await fetchDiscoveryJson(`${host}/models`, { Authorization: `Bearer ${apiKey}` }, true);
            if (Array.isArray(data?.data)) {
                return data.data.map((m) => m.id || '').filter((id) => /^(grok)/i.test(id)).sort();
            }
        }
        if (norm === 'moonshot') {
            if (!apiKey)
                return [];
            const host = (baseUrl || 'https://api.moonshot.cn/v1').replace(/\/+$/, '');
            const data = await fetchDiscoveryJson(`${host}/models`, { Authorization: `Bearer ${apiKey}` }, true);
            if (Array.isArray(data?.data)) {
                return data.data.map((m) => m.id || '').filter((id) => /^(kimi|moonshot)/i.test(id)).sort();
            }
        }
        if (norm === 'dashscope-byok' || norm === 'qwen') {
            if (!apiKey)
                return [];
            const host = (baseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, '');
            const data = await fetchDiscoveryJson(`${host}/models`, { Authorization: `Bearer ${apiKey}` }, true);
            if (Array.isArray(data?.data)) {
                return data.data.map((m) => m.id || '').filter((id) => /^(qwen)/i.test(id)).sort();
            }
        }
        if (norm === 'openrouter') {
            // OpenRouter automatically routes free inference server-side via openrouter/free.
            // Auto-detection of transient individual :free endpoints is disabled specifically
            // for OpenRouter to prevent routing failures and privacy mismatches, while
            // keeping ACP and local peer dynamic auto-detection fully active.
            return ['openrouter/free'];
        }
        if (norm === 'groq') {
            if (!apiKey)
                return [];
            const data = await fetchDiscoveryJson('https://api.groq.com/openai/v1/models', { Authorization: `Bearer ${apiKey}` }, true);
            if (Array.isArray(data?.data)) {
                return data.data.map((m) => m.id || '').filter(Boolean).sort();
            }
        }
        if (norm === 'cerebras') {
            if (!apiKey)
                return [];
            const data = await fetchDiscoveryJson('https://api.cerebras.ai/v1/models', { Authorization: `Bearer ${apiKey}` }, true);
            if (Array.isArray(data?.data)) {
                return data.data.map((m) => m.id || '').filter(Boolean).sort();
            }
        }
        if (norm === 'mistral') {
            if (!apiKey)
                return [];
            const data = await fetchDiscoveryJson('https://api.mistral.ai/v1/models', { Authorization: `Bearer ${apiKey}` }, true);
            if (Array.isArray(data?.data)) {
                return data.data.map((m) => m.id || '').filter(Boolean).sort();
            }
        }
        if (norm === 'openai-compatible') {
            if (!baseUrl)
                return [];
            const host = baseUrl.replace(/\/+$/, '');
            const headers = {};
            if (apiKey)
                headers['Authorization'] = `Bearer ${apiKey}`;
            const data = await fetchDiscoveryJson(`${host}/models`, headers, Boolean(apiKey));
            if (Array.isArray(data?.data)) {
                return data.data.map((m) => m.id || '').filter(Boolean).sort();
            }
        }
    }
    catch {
        // Network errors or timeouts silently fall back
    }
    return [];
}
function resolveEffectiveApiKey(norm, config = {}) {
    if (config.apiKey)
        return config.apiKey;
    const pKeys = config.providerKeys;
    if (pKeys) {
        if (pKeys[norm])
            return pKeys[norm];
        if (norm === 'qwen' && pKeys['dashscope-byok'])
            return pKeys['dashscope-byok'];
        if (norm === 'dashscope-byok' && pKeys['qwen'])
            return pKeys['qwen'];
    }
    const envMap = {
        anthropic: 'ANTHROPIC_API_KEY',
        openai: 'OPENAI_API_KEY',
        gemini: 'GEMINI_API_KEY',
        deepseek: 'DEEPSEEK_API_KEY',
        qwen: 'DASHSCOPE_API_KEY',
        'dashscope-byok': 'DASHSCOPE_API_KEY',
        xai: 'XAI_API_KEY',
        moonshot: 'MOONSHOT_API_KEY',
        groq: 'GROQ_API_KEY',
        cerebras: 'CEREBRAS_API_KEY',
        mistral: 'MISTRAL_API_KEY'
    };
    const envVar = envMap[norm];
    if (envVar && process.env[envVar]) {
        return process.env[envVar];
    }
    return '';
}
/**
 * Resolve available models using dual-layer architecture:
 * 1. Checks live query if forceRefresh is true.
 * 2. Checks local cache if available and fresh.
 * 3. Falls back to static curated catalogue when unconfigured or offline.
 */
export async function resolveAvailableModels(provider, config = {}, forceRefresh = false) {
    const norm = normalizeProviderKey(provider);
    if (norm === 'openrouter') {
        return { models: ['openrouter/free'], source: 'catalogue' };
    }
    const curated = getCuratedModels(norm);
    const localAgent = isLocalOrAcpProvider(norm);
    const effectiveKey = resolveEffectiveApiKey(norm, config);
    const queryConfig = {};
    if (config.baseUrl)
        queryConfig.baseUrl = config.baseUrl;
    if (config.providerKeys)
        queryConfig.providerKeys = config.providerKeys;
    const keyToUse = effectiveKey || config.apiKey;
    if (keyToUse)
        queryConfig.apiKey = keyToUse;
    if (forceRefresh) {
        const live = await fetchLiveModels(norm, queryConfig);
        if (live.length > 0) {
            const models = [...new Set(live)];
            saveCachedModels(norm, models, { config: queryConfig });
            return { models, source: 'live' };
        }
    }
    const cached = getCachedModels(norm, queryConfig);
    if (cached && cached.length > 0) {
        const models = [...new Set(cached)];
        return { models, source: 'cache' };
    }
    // Attempt lazy background discovery if credentials exist. Peer agents and
    // Antigravity are credentialed by their own CLI login, so they qualify even
    // with no apiKey in Causyne's vault.
    if (effectiveKey || norm === 'ollama' || localAgent) {
        const live = await fetchLiveModels(norm, queryConfig);
        if (live.length > 0) {
            const models = [...new Set(live)];
            saveCachedModels(norm, models, { config: queryConfig });
            return { models, source: 'live' };
        }
    }
    return { models: curated, source: 'catalogue' };
}
/**
 * Asynchronously refresh installed ACP/local peers and configured BYOK providers
 * whose cache is missing, expired, or invalidated by an account/tier change,
 * then return the updated ProviderOverview.
 */
export async function resolveAvailableProvidersOverview(config = {}, options = {}) {
    const initial = getAvailableProvidersOverview(config);
    const forceRefresh = Boolean(options.forceRefresh);
    const tasks = [];
    for (const peer of initial.acp) {
        if (!peer.installed)
            continue;
        const cached = getCachedModels(peer.providerKey, config);
        if (forceRefresh || !cached || cached.length === 0) {
            tasks.push(resolveAvailableModels(peer.providerKey, config, forceRefresh).catch(() => null));
        }
    }
    for (const byok of initial.byok) {
        if (!byok.isConfigured)
            continue;
        const cached = getCachedModels(byok.id, config);
        if (forceRefresh || (!cached && byok.id === String(config.provider || '').toLowerCase())) {
            const apiKey = (config.provider === byok.id && config.apiKey)
                || (config.providerKeys && config.providerKeys[byok.id])
                || (byok.envVar && process.env[byok.envVar])
                || '';
            if (apiKey || byok.id === 'ollama') {
                tasks.push(resolveAvailableModels(byok.id, { ...config, apiKey }, forceRefresh).catch(() => null));
            }
        }
    }
    if (tasks.length > 0) {
        await Promise.allSettled(tasks);
    }
    return getAvailableProvidersOverview(config);
}
/**
 * Select the most appropriate default model for a peer/provider given its live
 * or cached advertised model list. Prefers the canonical default if still present
 * on the user's account, otherwise falls back to the first live advertised model.
 */
export function pickDefaultPeerModel(providerKey, advertisedModels = []) {
    const norm = normalizeProviderKey(providerKey);
    const staticDefault = DEFAULT_MODEL_BY_PROVIDER[norm];
    if (Array.isArray(advertisedModels) && advertisedModels.length > 0) {
        if (staticDefault && advertisedModels.includes(staticDefault)) {
            return staticDefault;
        }
        return advertisedModels[0];
    }
    const peer = peerIdFromProviderKey(norm);
    return staticDefault || peer || norm;
}

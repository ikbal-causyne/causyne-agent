import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalModelId } from './modelIds.js';
import { DEFAULT_MODEL_BY_PROVIDER } from './modelCatalogue.js';
import { causyneHome } from './utils/paths.js';
import { listLocalOllamaDiskModels, pickPreferredLocalOllamaModel } from './zeroCostRouting.js';
import { autonomyModeToPreset, normalizePermissionPreset } from './permissionPresets.js';
import { ensureVaultDir, atomicWriteSecretFileSync, encryptVaultSecret, decryptVaultSecret, isEncryptedVaultSecret } from './configVault.js';
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const FORBIDDEN_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PROVIDER_KEY_ALIASES = {
    openrouter: ['openrouter', 'openrouter-free'],
    'openrouter-free': ['openrouter', 'openrouter-free'],
    groq: ['groq', 'groq-free'],
    'groq-free': ['groq', 'groq-free'],
    cerebras: ['cerebras', 'cerebras-free'],
    'cerebras-free': ['cerebras', 'cerebras-free'],
    mistral: ['mistral', 'mistral-free', 'codestral'],
    'mistral-free': ['mistral', 'mistral-free', 'codestral'],
    codestral: ['mistral', 'mistral-free', 'codestral'],
    gemini: ['gemini', 'gemini-free'],
    'gemini-free': ['gemini', 'gemini-free'],
    dashscope: ['dashscope-byok', 'dashscope', 'qwen'],
    'dashscope-byok': ['dashscope-byok', 'dashscope', 'qwen'],
    qwen: ['qwen', 'dashscope-byok', 'dashscope'],
    xai: ['xai', 'grok'],
    grok: ['xai', 'grok'],
    moonshot: ['moonshot', 'kimi'],
    kimi: ['moonshot', 'kimi'],
    muse: ['muse', 'meta'],
    meta: ['muse', 'meta'],
    bedrock: ['bedrock', 'aws-bedrock'],
    'aws-bedrock': ['bedrock', 'aws-bedrock'],
    vertex: ['vertex', 'vertex-ai', 'google-vertex'],
    'vertex-ai': ['vertex', 'vertex-ai', 'google-vertex'],
    azure: ['azure', 'azure-openai', 'azure-foundry'],
    'azure-openai': ['azure', 'azure-openai', 'azure-foundry'],
    'azure-foundry': ['azure', 'azure-openai', 'azure-foundry']
};
export function resolveProviderApiKey(config, targetProvider) {
    if (!config || typeof config !== 'object')
        return '';
    const target = String(targetProvider || '').trim().toLowerCase();
    if (!target || FORBIDDEN_CONFIG_KEYS.has(target))
        return '';
    const savedProvider = typeof config.provider === 'string' ? config.provider.trim().toLowerCase() : '';
    const aliases = Object.hasOwn(PROVIDER_KEY_ALIASES, target) ? PROVIDER_KEY_ALIASES[target] : [target];
    const providerKeys = config.providerKeys && typeof config.providerKeys === 'object' && !Array.isArray(config.providerKeys)
        ? config.providerKeys
        : null;
    if (providerKeys) {
        for (const candidate of aliases) {
            if (!FORBIDDEN_CONFIG_KEYS.has(candidate) && Object.hasOwn(providerKeys, candidate)) {
                const val = providerKeys[candidate];
                if (typeof val === 'string' && val.trim())
                    return val.trim();
            }
        }
    }
    if (savedProvider && aliases.includes(savedProvider) && typeof config.apiKey === 'string' && config.apiKey.trim()) {
        return config.apiKey.trim();
    }
    return '';
}
export function applyProviderOverrides(config, providerOverride, modelOverride) {
    const prevProvider = typeof config.provider === 'string' ? config.provider.trim().toLowerCase() : '';
    const prevModel = typeof config.model === 'string' ? config.model.trim() : '';
    const nextProvider = typeof providerOverride === 'string' ? providerOverride.trim() : '';
    const nextModel = typeof modelOverride === 'string' ? modelOverride.trim() : '';
    let changed = false;
    if (nextProvider) {
        const nextNorm = nextProvider.toLowerCase();
        const prevAliases = prevProvider
            ? (Object.hasOwn(PROVIDER_KEY_ALIASES, prevProvider) ? PROVIDER_KEY_ALIASES[prevProvider] : [prevProvider])
            : [];
        const sameFamily = Boolean(prevProvider && (prevProvider === nextNorm || prevAliases.includes(nextNorm)));
        if (prevProvider !== nextNorm)
            changed = true;
        config.apiKey = resolveProviderApiKey(config, nextProvider);
        config.provider = nextProvider;
        if (!sameFamily && !nextModel) {
            config.model = '';
        }
    }
    if (nextModel) {
        if (prevModel !== nextModel)
            changed = true;
        config.model = nextModel;
    }
    if (changed) {
        delete config.reasoningEffort;
        delete config.reasoningBudgetTokens;
    }
    return config;
}
function configDir() {
    return causyneHome();
}
function configFile() {
    return path.join(causyneHome(), 'config.json');
}
function keyFile() {
    return path.join(causyneHome(), '.vault_key');
}
function ensureConfigDir() {
    ensureVaultDir(configDir());
}
function encryptString(text) {
    return encryptVaultSecret(text, keyFile());
}
function decryptString(encryptedText) {
    return decryptVaultSecret(encryptedText, keyFile());
}
function decryptMcpServerSecrets(mcpServers) {
    let needsResave = false;
    let hadDecryptFailure = false;
    if (!mcpServers || typeof mcpServers !== 'object') {
        return { needsResave, hadDecryptFailure };
    }
    const entries = Array.isArray(mcpServers)
        ? mcpServers
        : Object.entries(mcpServers)
            .filter(([k]) => !FORBIDDEN_CONFIG_KEYS.has(k))
            .map(([, v]) => v);
    for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry))
            continue;
        const server = entry;
        for (const field of ['headers', 'env']) {
            const map = server[field];
            if (!map || typeof map !== 'object' || Array.isArray(map))
                continue;
            const record = map;
            for (const [k, v] of Object.entries(record)) {
                if (FORBIDDEN_CONFIG_KEYS.has(k)) {
                    delete record[k];
                    continue;
                }
                if (typeof v === 'string' && v) {
                    if (!isEncryptedVaultSecret(v)) {
                        needsResave = true;
                    }
                    else {
                        const decrypted = decryptString(v);
                        if (!decrypted)
                            hadDecryptFailure = true;
                        record[k] = decrypted;
                    }
                }
            }
        }
    }
    return { needsResave, hadDecryptFailure };
}
function encryptMcpServerSecrets(mcpServers) {
    if (!mcpServers || typeof mcpServers !== 'object')
        return;
    const entries = Array.isArray(mcpServers)
        ? mcpServers
        : Object.entries(mcpServers)
            .filter(([k]) => !FORBIDDEN_CONFIG_KEYS.has(k))
            .map(([, v]) => v);
    for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry))
            continue;
        const server = entry;
        for (const field of ['headers', 'env']) {
            const map = server[field];
            if (!map || typeof map !== 'object' || Array.isArray(map))
                continue;
            const record = map;
            for (const [k, v] of Object.entries(record)) {
                if (FORBIDDEN_CONFIG_KEYS.has(k)) {
                    delete record[k];
                    continue;
                }
                if (typeof v === 'string' && v) {
                    record[k] = encryptString(v);
                }
            }
        }
    }
}
export function loadConfig() {
    ensureConfigDir();
    const file = configFile();
    const hadExistingFile = fs.existsSync(file);
    if (hadExistingFile) {
        try {
            const stat = fs.lstatSync(file);
            if (stat.isSymbolicLink() || !stat.isFile()) {
                throw new Error('Refusing to load symlink or non-regular config.json');
            }
            if (stat.size > MAX_CONFIG_BYTES) {
                throw new Error(`config.json exceeds maximum size (${MAX_CONFIG_BYTES} bytes)`);
            }
            const rawText = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
            const parsedRaw = JSON.parse(rawText);
            if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
                throw new Error('config.json must contain a JSON object');
            }
            const parsed = parsedRaw;
            let needsEncryptedResave = false;
            let hadDecryptFailure = false;
            if (typeof parsed.apiKey === 'string' && parsed.apiKey) {
                if (!isEncryptedVaultSecret(parsed.apiKey)) {
                    needsEncryptedResave = true;
                }
                else {
                    const decrypted = decryptString(parsed.apiKey);
                    if (!decrypted)
                        hadDecryptFailure = true;
                    parsed.apiKey = decrypted;
                }
            }
            if (parsed.providerKeys && typeof parsed.providerKeys === 'object' && !Array.isArray(parsed.providerKeys)) {
                for (const [provider, keyVal] of Object.entries(parsed.providerKeys)) {
                    if (FORBIDDEN_CONFIG_KEYS.has(provider)) {
                        delete parsed.providerKeys[provider];
                        continue;
                    }
                    if (typeof keyVal === 'string' && keyVal) {
                        if (!isEncryptedVaultSecret(keyVal)) {
                            needsEncryptedResave = true;
                        }
                        else {
                            const decrypted = decryptString(keyVal);
                            if (!decrypted)
                                hadDecryptFailure = true;
                            parsed.providerKeys[provider] = decrypted;
                        }
                    }
                }
            }
            const mcpSecretScan = decryptMcpServerSecrets(parsed.mcpServers);
            if (mcpSecretScan.needsResave)
                needsEncryptedResave = true;
            if (mcpSecretScan.hadDecryptFailure)
                hadDecryptFailure = true;
            if (needsEncryptedResave && !hadDecryptFailure) {
                saveConfig(parsed);
            }
            if (typeof parsed.apiKey === 'string' && parsed.apiKey && typeof parsed.provider === 'string' && parsed.provider && !FORBIDDEN_CONFIG_KEYS.has(parsed.provider)) {
                if (!parsed.providerKeys || typeof parsed.providerKeys !== 'object' || Array.isArray(parsed.providerKeys)) {
                    parsed.providerKeys = {};
                }
                if (!parsed.providerKeys[parsed.provider]) {
                    parsed.providerKeys[parsed.provider] = parsed.apiKey;
                }
            }
            if (typeof parsed.model === 'string' && parsed.model.trim()) {
                const canonicalModel = canonicalModelId(parsed.model);
                if (canonicalModel !== parsed.model) {
                    parsed.model = canonicalModel;
                    if (!hadDecryptFailure)
                        saveConfig(parsed);
                }
            }
            if ((parsed.provider === 'dashscope' || parsed.provider === 'dashscope-byok') && !parsed.apiKey && !hadDecryptFailure) {
                const envDetected = detectEnvironmentProvider();
                if (envDetected && envDetected.apiKey) {
                    parsed.provider = envDetected.provider;
                    parsed.model = envDetected.model;
                    parsed.apiKey = envDetected.apiKey;
                }
                else if (envDetected) {
                    parsed.provider = envDetected.provider;
                    parsed.model = envDetected.model;
                    saveConfig(parsed);
                }
                else {
                    parsed.provider = '';
                    parsed.model = '';
                    saveConfig(parsed);
                }
            }
            if (!normalizePermissionPreset(parsed.permissionPreset) && parsed.autonomyMode) {
                parsed.permissionPreset = autonomyModeToPreset(parsed.autonomyMode);
            }
            return parsed;
        }
        catch (e) {
            console.error('Error reading config.json:', e);
        }
    }
    const envDetected = detectEnvironmentProvider();
    const defaultConfig = {
        provider: envDetected ? envDetected.provider : '',
        model: envDetected ? envDetected.model : '',
        apiKey: envDetected ? envDetected.apiKey : '',
        permissionPreset: 'workspace-write',
        autonomyMode: 'B',
        tokenBudget: {
            enabled: false,
            maxTokensPerTask: 500000,
            maxTokensPerDay: 2000000,
            maxCostUsd: 5.00,
            warningThreshold: 0.8,
            hardStop: true
        }
    };
    if (!hadExistingFile && (!envDetected || !envDetected.apiKey)) {
        saveConfig(defaultConfig);
    }
    return defaultConfig;
}
function readEnvSecret(value) {
    return typeof value === 'string' ? value.trim() : '';
}
export function detectEnvironmentProvider() {
    const env = process.env;
    const geminiKey = readEnvSecret(env.GEMINI_API_KEY) || readEnvSecret(env.GOOGLE_API_KEY);
    if (geminiKey) {
        return {
            provider: 'gemini',
            apiKey: geminiKey,
            model: DEFAULT_MODEL_BY_PROVIDER.gemini || ''
        };
    }
    const anthropicKey = readEnvSecret(env.ANTHROPIC_API_KEY);
    if (anthropicKey) {
        return {
            provider: 'anthropic',
            apiKey: anthropicKey,
            model: DEFAULT_MODEL_BY_PROVIDER.anthropic || ''
        };
    }
    const openaiKey = readEnvSecret(env.OPENAI_API_KEY);
    if (openaiKey) {
        return {
            provider: 'openai',
            apiKey: openaiKey,
            model: DEFAULT_MODEL_BY_PROVIDER.openai || ''
        };
    }
    const deepseekKey = readEnvSecret(env.DEEPSEEK_API_KEY);
    if (deepseekKey) {
        return {
            provider: 'deepseek',
            apiKey: deepseekKey,
            model: DEFAULT_MODEL_BY_PROVIDER.deepseek || ''
        };
    }
    const xaiKey = readEnvSecret(env.XAI_API_KEY) || readEnvSecret(env.GROK_API_KEY);
    if (xaiKey) {
        return {
            provider: 'xai',
            apiKey: xaiKey,
            model: DEFAULT_MODEL_BY_PROVIDER.xai || ''
        };
    }
    const moonshotKey = readEnvSecret(env.MOONSHOT_API_KEY);
    if (moonshotKey) {
        return {
            provider: 'moonshot',
            apiKey: moonshotKey,
            model: DEFAULT_MODEL_BY_PROVIDER.moonshot || ''
        };
    }
    const dashscopeKey = readEnvSecret(env.DASHSCOPE_API_KEY) || readEnvSecret(env.QWEN_API_KEY);
    if (dashscopeKey) {
        return {
            provider: 'dashscope-byok',
            apiKey: dashscopeKey,
            model: DEFAULT_MODEL_BY_PROVIDER['dashscope-byok'] || ''
        };
    }
    const openrouterKey = readEnvSecret(env.OPENROUTER_API_KEY);
    if (openrouterKey) {
        return {
            provider: 'openrouter-free',
            apiKey: openrouterKey,
            model: DEFAULT_MODEL_BY_PROVIDER['openrouter-free'] || 'openrouter/free'
        };
    }
    const groqKey = readEnvSecret(env.GROQ_API_KEY);
    if (groqKey) {
        return {
            provider: 'groq',
            apiKey: groqKey,
            model: DEFAULT_MODEL_BY_PROVIDER.groq || 'openai/gpt-oss-120b'
        };
    }
    const cerebrasKey = readEnvSecret(env.CEREBRAS_API_KEY);
    if (cerebrasKey) {
        return {
            provider: 'cerebras',
            apiKey: cerebrasKey,
            model: DEFAULT_MODEL_BY_PROVIDER.cerebras || 'qwen-3-32b'
        };
    }
    const mistralKey = readEnvSecret(env.MISTRAL_API_KEY);
    if (mistralKey) {
        return {
            provider: 'mistral',
            apiKey: mistralKey,
            model: DEFAULT_MODEL_BY_PROVIDER.mistral || 'devstral-small-latest'
        };
    }
    return detectLocalAgentProvider();
}
function checkBinarySync(binaryName) {
    if (typeof binaryName !== 'string' || !binaryName.trim() || /[\r\n\0]/.test(binaryName)) {
        return false;
    }
    const trimmed = binaryName.trim();
    if (path.isAbsolute(trimmed)) {
        try {
            if (!fs.statSync(trimmed).isFile())
                return false;
            if (process.platform !== 'win32')
                fs.accessSync(trimmed, fs.constants.X_OK);
            return true;
        }
        catch {
            return false;
        }
    }
    if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
        return false;
    }
    const envPath = process.env.PATH || process.env.Path || '';
    const delimiter = process.platform === 'win32' ? ';' : ':';
    const home = os.homedir();
    const fallbackDirs = [
        ...(home && path.isAbsolute(home) ? [
            path.join(home, '.local', 'bin'),
            path.join(home, '.antigravity', 'antigravity', 'bin'),
            path.join(home, '.gemini', 'antigravity-ide', 'bin'),
            path.join(home, '.opencode', 'bin')
        ] : []),
        '/Applications/Antigravity.app/Contents/Resources/app/bin',
        '/Applications/Antigravity IDE.app/Contents/Resources/app/bin'
    ];
    const dirs = [...envPath.split(delimiter), ...fallbackDirs];
    const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
    for (const rawDir of dirs) {
        const dir = rawDir.trim();
        if (!dir || !path.isAbsolute(dir))
            continue;
        for (const ext of extensions) {
            const full = path.join(dir, `${trimmed}${ext}`);
            try {
                if (fs.statSync(full).isFile()) {
                    if (process.platform !== 'win32')
                        fs.accessSync(full, fs.constants.X_OK);
                    return true;
                }
            }
            catch {
                // ignore inaccessible or non-executable entry
            }
        }
    }
    return false;
}
export function detectLocalAgentProvider() {
    if (checkBinarySync('agy') || checkBinarySync('antigravity')) {
        return {
            provider: 'antigravity',
            model: DEFAULT_MODEL_BY_PROVIDER.antigravity || 'Gemini 3.8 Flash (Low)',
            apiKey: ''
        };
    }
    if (checkBinarySync('opencode')) {
        return {
            provider: 'acp/opencode',
            model: DEFAULT_MODEL_BY_PROVIDER['acp/opencode'] || '',
            apiKey: ''
        };
    }
    if (checkBinarySync('claude')) {
        return {
            provider: 'acp/claude',
            model: DEFAULT_MODEL_BY_PROVIDER['acp/claude'] || '',
            apiKey: ''
        };
    }
    if (checkBinarySync('codex')) {
        return {
            provider: 'acp/codex',
            model: DEFAULT_MODEL_BY_PROVIDER['acp/codex'] || '',
            apiKey: ''
        };
    }
    if (checkBinarySync('ollama')) {
        const installedOllamaModel = pickPreferredLocalOllamaModel(listLocalOllamaDiskModels());
        return {
            provider: 'ollama',
            model: installedOllamaModel || DEFAULT_MODEL_BY_PROVIDER.ollama || 'llama3.3',
            apiKey: ''
        };
    }
    return null;
}
export function saveConfig(config) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error('saveConfig requires a plain configuration object');
    }
    ensureConfigDir();
    const configToSave = JSON.parse(JSON.stringify(config));
    if (typeof configToSave.apiKey === 'string' && configToSave.apiKey) {
        configToSave.apiKey = encryptString(configToSave.apiKey);
    }
    if (configToSave.providerKeys && typeof configToSave.providerKeys === 'object' && !Array.isArray(configToSave.providerKeys)) {
        for (const [provider, keyVal] of Object.entries(configToSave.providerKeys)) {
            if (FORBIDDEN_CONFIG_KEYS.has(provider)) {
                delete configToSave.providerKeys[provider];
                continue;
            }
            if (typeof keyVal === 'string' && keyVal) {
                configToSave.providerKeys[provider] = encryptString(keyVal);
            }
        }
    }
    encryptMcpServerSecrets(configToSave.mcpServers);
    const file = configFile();
    atomicWriteSecretFileSync(file, JSON.stringify(configToSave, null, 2));
}

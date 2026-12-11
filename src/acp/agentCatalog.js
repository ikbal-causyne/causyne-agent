/**
 * Causyne Agent — ACP Agent Catalog & Zero-Token Discovery
 *
 * Provides built-in profiles, auth probing, and zero-token discovery for
 * common external coding agents that support the Agent Client Protocol (ACP),
 * such as Claude Code, Codex, OpenCode, Gemini CLI, Hermes, Cursor CLI,
 * Qwen, Copilot, Kimi, and Goose.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AcpClient } from './client.js';
import { redactProviderSecrets } from '../providers/byokHttp.js';
const execFileAsync = promisify(execFile);
export const BUILTIN_PEER_PRESETS = {
    antigravity: {
        id: 'antigravity',
        label: 'Google Antigravity (AGY)',
        description: 'Google Antigravity agent CLI with Gemini and Claude frontier models',
        command: 'agy',
        args: ['acp'],
        binaryName: 'agy',
        authType: 'none',
        authenticate: false,
        setupInstruction: 'Install Antigravity IDE or CLI to enable Google AGY models',
        timeoutSeconds: 900
    },
    opencode: {
        id: 'opencode',
        label: 'OpenCode',
        description: 'OpenCode AI coding agent with support for free and local models',
        command: 'opencode',
        args: ['acp'],
        binaryName: 'opencode',
        fallbackCommand: 'npx',
        fallbackArgs: ['-y', 'opencode-ai', 'acp'],
        authType: 'none',
        authenticate: false,
        setupInstruction: 'Run "opencode auth login" or configure a model in ~/.config/opencode',
        timeoutSeconds: 900
    },
    claude: {
        id: 'claude',
        label: 'Claude Code',
        description: 'Anthropic Claude Code CLI via official ACP bridge adapter',
        command: 'claude-agent-acp',
        args: [],
        binaryName: 'claude',
        fallbackCommand: 'npx',
        fallbackArgs: ['-y', '@agentclientprotocol/claude-agent-acp'],
        authType: 'subscription',
        authProbe: {
            type: 'json',
            command: 'claude',
            args: ['auth', 'status', '--json'],
            jsonField: 'loggedIn'
        },
        setupInstruction: 'Run "claude auth login" to authenticate with your Anthropic subscription or set ANTHROPIC_API_KEY',
        timeoutSeconds: 900
    },
    codex: {
        id: 'codex',
        label: 'Codex CLI',
        description: 'OpenAI Codex CLI coding agent via ACP adapter',
        command: 'codex-acp',
        args: [],
        binaryName: 'codex',
        fallbackCommand: 'npx',
        fallbackArgs: ['-y', '@agentclientprotocol/codex-acp'],
        authType: 'subscription',
        authenticate: false,
        authProbe: {
            type: 'output_match',
            command: 'codex',
            args: ['login', 'status'],
            positiveMatch: 'logged in',
            negativeMatch: 'not logged in'
        },
        setupInstruction: 'Run "codex login" or set OPENAI_API_KEY in your environment',
        timeoutSeconds: 900
    },
    gemini: {
        id: 'gemini',
        label: 'Gemini CLI',
        description: 'Google Gemini CLI agent with free tier model support',
        command: 'gemini',
        args: ['--acp'],
        binaryName: 'gemini',
        fallbackCommand: 'npx',
        fallbackArgs: ['-y', '@google/gemini-cli', '--acp'],
        authType: 'oauth',
        authProbe: {
            type: 'file_exists',
            filePath: os.homedir() ? path.join(os.homedir(), '.gemini', 'oauth_creds.json') : ''
        },
        setupInstruction: 'Run "gemini auth" or set GEMINI_API_KEY in your environment',
        timeoutSeconds: 900
    },
    hermes: {
        id: 'hermes',
        label: 'Hermes Agent',
        description: 'Nous Research Hermes autonomous AI agent',
        command: 'hermes',
        args: ['acp'],
        binaryName: 'hermes',
        authType: 'api_key',
        setupInstruction: 'Run "hermes acp --setup" to configure provider credentials',
        timeoutSeconds: 900
    },
    cursor: {
        id: 'cursor',
        label: 'Cursor CLI',
        description: 'Cursor CLI coding agent over ACP',
        command: 'cursor-agent',
        args: ['acp'],
        binaryName: 'cursor-agent',
        authType: 'subscription',
        setupInstruction: 'Run "cursor-agent login" to sign in to your Cursor account',
        timeoutSeconds: 900
    },
    qwen: {
        id: 'qwen',
        label: 'Qwen Code',
        description: 'Alibaba Qwen Code AI assistant over ACP',
        command: 'qwen',
        args: ['--acp'],
        binaryName: 'qwen',
        authType: 'api_key',
        setupInstruction: 'Set DASHSCOPE_API_KEY or run "qwen login"',
        timeoutSeconds: 900
    },
    copilot: {
        id: 'copilot',
        label: 'GitHub Copilot CLI',
        description: 'GitHub Copilot CLI agent over ACP',
        command: 'copilot',
        args: ['--acp', '--stdio'],
        binaryName: 'copilot',
        authType: 'subscription',
        setupInstruction: 'Run "copilot auth" to link your GitHub Copilot subscription',
        timeoutSeconds: 900
    },
    kimi: {
        id: 'kimi',
        label: 'Kimi CLI',
        description: 'Moonshot AI Kimi coding assistant via ACP',
        command: 'kimi',
        args: ['acp'],
        binaryName: 'kimi',
        authType: 'api_key',
        setupInstruction: 'Set MOONSHOT_API_KEY in your environment',
        timeoutSeconds: 900
    },
    goose: {
        id: 'goose',
        label: 'Goose CLI',
        description: 'Block Goose extensible AI coding agent',
        command: 'goose',
        args: ['acp'],
        binaryName: 'goose',
        authType: 'api_key',
        setupInstruction: 'Run "goose configure" to set up providers',
        timeoutSeconds: 900
    }
};
/**
 * Check if a command or binary exists in PATH.
 */
export function isBinaryOnPath(binaryName) {
    if (typeof binaryName !== 'string' || !binaryName.trim() || /[\r\n\0]/.test(binaryName)) {
        return false;
    }
    const trimmed = binaryName.trim();
    if (path.isAbsolute(trimmed)) {
        try {
            const stat = fs.statSync(trimmed);
            if (!stat.isFile())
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
                // Skip inaccessible or non-executable path segments
            }
        }
    }
    return false;
}
export function resolvePresetExecution(preset) {
    if (isBinaryOnPath(preset.command)) {
        return { command: preset.command, args: [...preset.args] };
    }
    if (preset.fallbackCommand && isBinaryOnPath(preset.fallbackCommand)) {
        return { command: preset.fallbackCommand, args: [...(preset.fallbackArgs || [])] };
    }
    return { command: preset.command, args: [...preset.args] };
}
/**
 * Probe authorization state without spending model tokens.
 */
export async function probePresetAuth(preset) {
    if (preset.id === 'claude' && Boolean(process.env.ANTHROPIC_API_KEY?.trim())) {
        return { authenticated: true, reason: 'ANTHROPIC_API_KEY detected in environment' };
    }
    if (preset.id === 'codex' && Boolean(process.env.OPENAI_API_KEY?.trim())) {
        return { authenticated: true, reason: 'OPENAI_API_KEY detected in environment' };
    }
    if (preset.id === 'gemini' && Boolean(process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim())) {
        return { authenticated: true, reason: 'GEMINI_API_KEY detected in environment' };
    }
    if (!preset.authProbe) {
        return { authenticated: true };
    }
    const probe = preset.authProbe;
    if (probe.type === 'file_exists') {
        if (!probe.filePath || !path.isAbsolute(probe.filePath)) {
            return { authenticated: false, reason: 'Credentials file path unavailable' };
        }
        let exists = false;
        try {
            const stat = fs.lstatSync(probe.filePath);
            exists = !stat.isSymbolicLink() && stat.isFile();
        }
        catch {
            exists = false;
        }
        return {
            authenticated: exists,
            reason: exists ? 'OAuth credentials file detected' : `Credentials file not found at ${probe.filePath}`
        };
    }
    if (probe.type === 'json' && probe.command) {
        if (!isBinaryOnPath(probe.command)) {
            return { authenticated: false, reason: `${probe.command} CLI not found on PATH` };
        }
        try {
            // CLIs such as `claude auth status --json` exit with code 1 when loggedIn=false
            // while still printing valid JSON on stdout. Inspect stdout before treating exit!=0 as a probe crash.
            const result = await execFileAsync(probe.command, probe.args || [], {
                timeout: 8000,
                windowsHide: true,
                maxBuffer: 2 * 1024 * 1024
            }).catch((e) => e);
            const rawOut = String(result?.stdout || '').trim();
            const firstBrace = rawOut.indexOf('{');
            const lastBrace = rawOut.lastIndexOf('}');
            const jsonSlice = firstBrace >= 0 && lastBrace > firstBrace ? rawOut.slice(firstBrace, lastBrace + 1) : rawOut;
            const parsed = JSON.parse(jsonSlice);
            if (probe.jsonField && typeof parsed === 'object' && parsed !== null) {
                const val = parsed[probe.jsonField];
                const isAuth = Boolean(val);
                return {
                    authenticated: isAuth,
                    reason: isAuth ? 'Valid CLI login session active' : 'CLI reports not logged in'
                };
            }
            return { authenticated: true, reason: 'CLI auth responded' };
        }
        catch {
            return { authenticated: false, reason: `Failed to probe ${probe.command} auth status` };
        }
    }
    if (probe.type === 'output_match' && probe.command) {
        if (!isBinaryOnPath(probe.command)) {
            return { authenticated: false, reason: `${probe.command} CLI not found on PATH` };
        }
        try {
            const result = await execFileAsync(probe.command, probe.args || [], { timeout: 8000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }).catch((e) => e);
            const combined = `${result?.stdout || ''}\n${result?.stderr || ''}`.toLowerCase();
            if (probe.negativeMatch && combined.includes(probe.negativeMatch.toLowerCase())) {
                return { authenticated: false, reason: 'CLI reported not logged in' };
            }
            if (probe.positiveMatch && combined.includes(probe.positiveMatch.toLowerCase())) {
                return { authenticated: true, reason: 'CLI login detected' };
            }
            return { authenticated: false, reason: 'No active login detected' };
        }
        catch {
            return { authenticated: false, reason: `Failed to probe ${probe.command} auth` };
        }
    }
    return { authenticated: true };
}
/**
 * Execute a zero-token ACP handshake (initialize + session/new) with strict timeout.
 * Never sends session/prompt, ensuring $0 token consumption.
 */
export async function testPeerHandshake(options) {
    const cwd = options.cwd || process.cwd();
    const rawTimeout = options.timeoutMs;
    const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.max(1_000, Math.min(120_000, Math.round(rawTimeout)))
        : 12_000;
    const handshakeEnv = {
        ...process.env,
        ...(options.env && typeof options.env === 'object' ? options.env : {}),
        CI: '1',
        BROWSER: 'false',
        NO_BROWSER: '1'
    };
    delete handshakeEnv.CAUSYNE_VAULT_KEY;
    delete handshakeEnv.CAUSYNE_DEV_SECRET;
    delete handshakeEnv.CAUSYNE_DEV_TOKEN;
    const clientOptions = {
        command: options.command,
        cwd,
        env: handshakeEnv,
        promptTimeoutMs: timeoutMs
    };
    if (options.args) {
        clientOptions.args = options.args;
    }
    const client = new AcpClient(clientOptions);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error(`ACP handshake timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    try {
        const init = await client.start(controller.signal);
        const agentInfo = init.agentInfo ? { name: init.agentInfo.name, version: init.agentInfo.version } : undefined;
        const authMethods = Array.isArray(init.authMethods)
            ? init.authMethods.map((m) => (typeof m === 'object' && m !== null && 'id' in m ? String(m.id) : String(m)))
            : [];
        // Attempt session/new under the same bounded deadline to ensure full readiness and extract live models
        try {
            const sessionId = await client.newSession(cwd, [], controller.signal);
            const sessionModels = client.getSessionModels(sessionId);
            return {
                ready: true,
                ...(agentInfo ? { agentInfo } : {}),
                authMethods,
                ...(sessionModels.availableModels.length > 0 ? { availableModels: sessionModels.availableModels } : {}),
                ...(sessionModels.currentModelId ? { currentModelId: sessionModels.currentModelId } : {})
            };
        }
        catch (sessionErr) {
            const rawMsg = timedOut
                ? `ACP session/new timed out after ${timeoutMs}ms`
                : (sessionErr instanceof Error ? sessionErr.message : String(sessionErr));
            const msg = redactProviderSecrets(rawMsg);
            return {
                ready: false,
                ...(agentInfo ? { agentInfo } : {}),
                authMethods,
                error: `Session creation failed: ${msg}`
            };
        }
    }
    catch (initErr) {
        const rawMsg = timedOut
            ? `ACP initialization timed out after ${timeoutMs}ms`
            : (initErr instanceof Error ? initErr.message : String(initErr));
        const msg = redactProviderSecrets(rawMsg);
        return { ready: false, error: msg };
    }
    finally {
        clearTimeout(timer);
        await client.close().catch(() => { });
    }
}
export function isAuthRequiredHandshakeFailure(handshake) {
    if (handshake.ready)
        return false;
    const err = String(handshake.error || '');
    if (!err)
        return false;
    if (/timed out|timeout|spawn|enoent|unsupported protocol version|malformed agent capabilities|unknown provider/i.test(err)) {
        return false;
    }
    return /(?:auth(?:entication)?\s*(?:required|failed|needed|error)|unauthorized|unauthenticated|not\s+logged\s+in|login\s+required|sign\s+in|api[_ ]?key.*(?:missing|invalid|required|not\s+set)|missing.*api[_ ]?key|credential|token.*(?:missing|invalid|expired)|-32000)/i.test(err);
}
/**
 * Detect all built-in ACP presets available on this machine and report their readiness.
 */
export async function detectAllPeers(cwd = process.cwd()) {
    const presets = Object.values(BUILTIN_PEER_PRESETS);
    const probeOne = async (preset) => {
        const hasDirectBinary = preset.id === 'cursor'
            ? (isBinaryOnPath('cursor-agent') || isBinaryOnPath('cursor'))
            : isBinaryOnPath(preset.binaryName);
        const hasRunner = preset.command !== 'npx' && isBinaryOnPath(preset.command);
        if (!hasDirectBinary && !hasRunner) {
            return {
                id: preset.id,
                label: preset.label,
                status: 'not_installed',
                command: preset.command,
                args: preset.args,
                details: `Binary "${preset.binaryName}" not found on PATH.`,
                ...(preset.setupInstruction ? { setupInstruction: preset.setupInstruction } : {})
            };
        }
        // Determine actual command to execute (prefers direct binary on PATH before npx fallback)
        const resolvedExec = resolvePresetExecution(preset);
        const activeCommand = resolvedExec.command;
        const activeArgs = resolvedExec.args;
        // Run auth probe
        const auth = await probePresetAuth(preset);
        if (!auth.authenticated) {
            return {
                id: preset.id,
                label: preset.label,
                status: 'needs_auth',
                command: activeCommand,
                args: activeArgs,
                details: auth.reason || 'Authentication required.',
                ...(preset.setupInstruction ? { setupInstruction: preset.setupInstruction } : {})
            };
        }
        // Run zero-token ACP handshake across all peers (including native `agy acp`)
        const handshake = await testPeerHandshake({
            command: activeCommand,
            args: activeArgs,
            cwd,
            timeoutMs: 15_000
        });
        if (handshake.ready) {
            return {
                id: preset.id,
                label: preset.label,
                status: 'ready',
                command: activeCommand,
                args: activeArgs,
                ...(handshake.agentInfo ? { agentInfo: handshake.agentInfo } : {}),
                ...(handshake.authMethods ? { authMethods: handshake.authMethods } : {}),
                ...(handshake.availableModels ? { availableModels: handshake.availableModels } : {}),
                ...(handshake.currentModelId ? { currentModelId: handshake.currentModelId } : {}),
                details: 'Operational and ready for delegation.'
            };
        }
        if (isAuthRequiredHandshakeFailure(handshake)) {
            return {
                id: preset.id,
                label: preset.label,
                status: 'needs_auth',
                command: activeCommand,
                args: activeArgs,
                ...(handshake.agentInfo ? { agentInfo: handshake.agentInfo } : {}),
                ...(handshake.authMethods ? { authMethods: handshake.authMethods } : {}),
                details: handshake.error || 'Authentication required.',
                ...(preset.setupInstruction ? { setupInstruction: preset.setupInstruction } : {})
            };
        }
        return {
            id: preset.id,
            label: preset.label,
            status: hasDirectBinary ? 'error' : 'not_installed',
            command: activeCommand,
            args: activeArgs,
            details: handshake.error || 'ACP handshake did not complete.',
            ...(preset.setupInstruction ? { setupInstruction: preset.setupInstruction } : {})
        };
    };
    // Run peer detections concurrently with bounded parallelism (4 lanes) while preserving preset order
    const results = new Array(presets.length);
    let cursor = 0;
    const concurrency = Math.min(4, Math.max(1, presets.length));
    await Promise.all(Array.from({ length: concurrency }, async () => {
        while (cursor < presets.length) {
            const idx = cursor++;
            results[idx] = await probeOne(presets[idx]);
        }
    }));
    return results;
}
/**
 * Convert a preset to a runnable PeerProfile.
 */
export function getPresetProfile(id) {
    if (typeof id !== 'string')
        return null;
    const key = id.trim().toLowerCase();
    if (!key || !Object.hasOwn(BUILTIN_PEER_PRESETS, key))
        return null;
    const preset = BUILTIN_PEER_PRESETS[key];
    if (!preset)
        return null;
    const resolvedExec = resolvePresetExecution(preset);
    return {
        id: preset.id,
        label: preset.label,
        command: resolvedExec.command,
        args: resolvedExec.args,
        cwd: null,
        policy: 'workspace',
        timeoutSeconds: preset.timeoutSeconds || 900,
        env: {}
    };
}

/**
 * Causyne Agent — System Command Execution (sysRun & sysRunBg)
 *
 * Provides robust subprocess execution with:
 * 1. Semantic exit code normalization (POSIX grep, diff, test, which, cmp exit codes
 *    treated as valid non-error queries rather than fatal crashes).
 * 2. In-memory execution deduplication cache for read-only / diagnostic commands
 *    to prevent infinite retry thrashing.
 * 3. ANSI color/control sequence stripping for clean tool output.
 * 4. Ring-buffered output truncation (50KB cap) to protect LLM context windows.
 */
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLaunchOnlyPrompt, isServerLaunchCommand } from '../launchIntent.js';
import { redactTextSecrets } from '../providers/byokHttp.js';
import { sanitizeSubprocessEnv } from './subprocessEnv.js';
import { resolveOsSandboxMode, wrapCommandWithOsSandbox } from './osSandbox.js';
import { detectShellMismatchHint } from './shellMismatchHint.js';
import { spillToolResult } from '../outputStore.js';
/**
 * Strips ANSI escape sequences and terminal control codes from string output.
 */
export function stripAnsi(str) {
    // Strip OSC sequences terminated by BEL (\x07) or ST (\x1b\\), then CSI/2-byte escape sequences.
    const withoutOsc = str.replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, '');
    const pattern = [
        '[\\u001B\\u009B][[\\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]+)*|[a-zA-Z\\d]+(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]*)*)?\\u0007)',
        '(?:(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]))'
    ].join('|');
    return withoutOsc.replace(new RegExp(pattern, 'g'), '');
}
export function resolvePortableShell(command) {
    const isWin = os.platform() === 'win32';
    if (isWin) {
        const comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
        return { shell: comspec, shellArgs: ['/d', '/s', '/c', `"${command}"`], isWin: true };
    }
    const posixShell = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
    return { shell: posixShell, shellArgs: ['-c', command], isWin: false };
}
/**
 * Strips ANSI escape sequences, normalizes carriage returns, redacts leaked secrets,
 * and filters transient progress meters (curl, wget) so agent history never glitches or leaks keys.
 */
export function cleanSubprocessOutput(str) {
    const preSplit = str.replace(/\x1b\[(?:[12]K|\d*G)/g, '\n');
    const normalized = stripAnsi(preSplit)
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/(https?:\/\/[^\s"'<>]+?\.[a-z]{2,10})([A-Z][a-z]{2,15}:\s)/g, '$1\n$2');
    const filtered = normalized
        .split('\n')
        .filter(line => !/^\s*(?:%\s+Total\b|Dload\s+Upload\b|\d+\s+\d+(?:\.[0-9kKmM]+)?\s+\d+\s+.*--:--:--)/i.test(line))
        .join('\n');
    return redactTextSecrets(filtered, [], { sanitizeTerminal: false });
}
/**
 * Commands whose exit code 1 indicates a normal query result (e.g. no matches found,
 * differences found, or condition evaluated to false) rather than a system error.
 */
export const SEARCH_COMMAND_PATTERN = /(^|\s|\||&&|;)(grep|egrep|fgrep|rg|diff|test|which|where|cmp|pidof|pgrep)(\s|$)/;
/**
 * Resolves an enriched environment for subprocess execution with full toolchain
 * awareness. Automatically discovers Android SDK, Homebrew, local user binaries,
 * and language runtimes so ADB, emulator, and build tools function out-of-the-box.
 */
export function getEnhancedEnv(baseEnv) {
    const env = sanitizeSubprocessEnv(baseEnv || process.env);
    // 1. Discover ANDROID_HOME / ANDROID_SDK_ROOT across standard platform locations
    if (!env.ANDROID_HOME && !env.ANDROID_SDK_ROOT) {
        const candidateDirs = [
            path.join(os.homedir(), 'Library', 'Android', 'sdk'), // macOS
            path.join(os.homedir(), 'Android', 'Sdk'), // Linux
            '/usr/lib/android-sdk', // Linux package
            ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk')] : []) // Windows
        ];
        for (const dir of candidateDirs) {
            if (dir && fs.existsSync(dir)) {
                env.ANDROID_HOME = dir;
                env.ANDROID_SDK_ROOT = dir;
                break;
            }
        }
    }
    else if (!env.ANDROID_HOME && env.ANDROID_SDK_ROOT) {
        env.ANDROID_HOME = env.ANDROID_SDK_ROOT;
    }
    else if (env.ANDROID_HOME && !env.ANDROID_SDK_ROOT) {
        env.ANDROID_SDK_ROOT = env.ANDROID_HOME;
    }
    // 2. Build enriched PATH including dev tools, package managers, and Android toolchains
    // Find case-insensitive PATH key (on Windows it is often 'Path')
    const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'PATH';
    const currentPath = env[pathKey] || process.env[pathKey] || process.env.PATH || process.env.Path || '';
    const pathParts = currentPath.split(path.delimiter).filter(Boolean);
    const addIfMissing = (dir, checkExists = true) => {
        if (dir && (!checkExists || fs.existsSync(dir)) && !pathParts.includes(dir)) {
            pathParts.unshift(dir);
        }
    };
    // Node runtime directory
    if (process.execPath) {
        addIfMissing(path.dirname(process.execPath));
    }
    // Windows system binaries (guarantee cmd.exe and powershell resolve)
    if (process.platform === 'win32') {
        const sysRoot = env.SystemRoot || env.SYSTEMROOT || process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
        addIfMissing(path.join(sysRoot, 'System32'));
        addIfMissing(sysRoot);
    }
    // Local user binaries (where Google's official android CLI lives)
    addIfMissing(path.join(os.homedir(), '.local', 'bin'), false);
    // Package managers and developer toolchains
    addIfMissing('/opt/homebrew/bin');
    addIfMissing('/opt/homebrew/sbin');
    addIfMissing('/usr/local/bin');
    addIfMissing(path.join(os.homedir(), '.cargo', 'bin'));
    // Android SDK binaries
    const androidHome = env.ANDROID_HOME;
    if (androidHome) {
        addIfMissing(path.join(androidHome, 'platform-tools'), false);
        addIfMissing(path.join(androidHome, 'cmdline-tools', 'latest', 'bin'), false);
        addIfMissing(path.join(androidHome, 'emulator'), false);
        addIfMissing(path.join(androidHome, 'tools', 'bin'), false);
        addIfMissing(path.join(androidHome, 'tools'), false);
        const buildToolsDir = path.join(androidHome, 'build-tools');
        if (fs.existsSync(buildToolsDir)) {
            try {
                const versions = fs.readdirSync(buildToolsDir).filter(v => !v.startsWith('.')).sort();
                const latest = versions.at(-1);
                if (latest) {
                    addIfMissing(path.join(buildToolsDir, latest));
                }
            }
            catch { }
        }
    }
    // 3. Discover JAVA_HOME across Homebrew, macOS JVMs, Linux, and Windows
    if (!env.JAVA_HOME) {
        const javaCandidates = [
            '/opt/homebrew/opt/openjdk@17',
            '/opt/homebrew/opt/openjdk@21',
            '/opt/homebrew/opt/openjdk',
            '/usr/local/opt/openjdk@17',
            '/usr/local/opt/openjdk@21',
            '/usr/local/opt/openjdk',
            '/usr/lib/jvm/java-17-openjdk-amd64',
            '/usr/lib/jvm/java-17-openjdk',
            '/usr/lib/jvm/java-21-openjdk-amd64',
            '/usr/lib/jvm/default-java',
            'C:\\Program Files\\Java\\jdk-17',
            'C:\\Program Files\\Java\\jdk-21'
        ];
        const macJvmRoot = '/Library/Java/JavaVirtualMachines';
        if (fs.existsSync(macJvmRoot)) {
            try {
                const jvms = fs.readdirSync(macJvmRoot).filter(d => !d.startsWith('.')).sort().reverse();
                for (const jvm of jvms) {
                    javaCandidates.unshift(path.join(macJvmRoot, jvm, 'Contents', 'Home'));
                }
            }
            catch { }
        }
        for (const jDir of javaCandidates) {
            if (jDir && fs.existsSync(jDir)) {
                env.JAVA_HOME = jDir;
                break;
            }
        }
    }
    if (env.JAVA_HOME) {
        addIfMissing(path.join(env.JAVA_HOME, 'bin'), false);
    }
    const enrichedPath = pathParts.join(path.delimiter);
    env[pathKey] = enrichedPath;
    if (process.platform === 'win32') {
        env.PATH = enrichedPath;
        env.Path = enrichedPath;
    }
    else {
        env.PATH = enrichedPath;
    }
    // 4. Non-interactive defaults so git/pagers/installers never hang waiting on a TTY
    if (env.CI === undefined)
        env.CI = 'true';
    if (env.GIT_TERMINAL_PROMPT === undefined)
        env.GIT_TERMINAL_PROMPT = '0';
    if (env.GCM_INTERACTIVE === undefined)
        env.GCM_INTERACTIVE = 'never';
    if (env.DEBIAN_FRONTEND === undefined)
        env.DEBIAN_FRONTEND = 'noninteractive';
    if (env.PAGER === undefined)
        env.PAGER = 'cat';
    if (env.GIT_PAGER === undefined)
        env.GIT_PAGER = 'cat';
    if (env.NO_COLOR === undefined)
        env.NO_COLOR = '1';
    return env;
}
/**
 * Determines whether the terminal command in a pipeline, compound statement,
 * or shell wrapper is a search/inspection tool whose exit code 1 represents
 * zero matches rather than a failure.
 */
export function isFinalCommandSearch(rawCommand) {
    if (rawCommand.includes('||'))
        return false;
    const statements = rawCommand.split(/&&|;/);
    let lastStmt = statements.at(-1)?.trim() || '';
    const subshellMatch = lastStmt.match(/(?:(?:adb\s+(?:-s\s+\S+\s+)?shell|ssh\s+\S+|sh\s+-c|bash\s+-c)\s+["'])(.+?)(?:["']\s*[\)]*\s*$)/);
    if (subshellMatch && subshellMatch[1]) {
        lastStmt = subshellMatch[1].trim();
    }
    const pipeParts = lastStmt.split('|');
    const rawFinalCmd = pipeParts.at(-1)?.trim().replace(/["'\)\s]+$/, '') || '';
    const finalCmd = rawFinalCmd.replace(/^(?:adb\s+(?:-s\s+\S+\s+)?shell|ssh\s+\S+)\s+/i, '');
    return /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:(?:\/(?:usr\/)?bin\/)?(?:grep|egrep|fgrep|rg|diff|test|which|where|cmp|pidof|pgrep))(?:\s|$)/.test(finalCmd);
}
/**
 * Commands that are strictly read-only and idempotent.
 * Repeated identical executions within a short TTL window return cached output.
 */
// Git inspection commands can invoke configured helpers or write --output
// files. Execute them normally instead of memoizing a name-based assumption.
export const IDEMPOTENT_COMMAND_PATTERN = /^(?!.*[;&|<>`$\r\n])(?:(?:python[0-9.]*|node|bun|npm|pnpm)\s+(?:-v|-V|--version)|pwd|(?:ls|dir|cat|type|head|tail|grep|which|where|echo)(?:\s+[^;&|<>`$\r\n]+)?)$/;
/**
 * Detect long-running dev servers and web application listeners that must not block foreground loops.
 */
export function isPersistentServerCommand(cmd) {
    if (!cmd || typeof cmd !== 'string')
        return false;
    const trimmed = cmd.trim();
    // A chained launch/check command must run through its actual final exit.
    // Returning at a readiness-looking line would skip later checks or failures.
    if (/[;&|<>`$\r\n]/.test(trimmed) || /^(?:cat|head|tail|grep|lsof|ps|kill|pkill|pgrep|curl|wget|echo|test)\b/i.test(trimmed)) {
        return false;
    }
    if (/(?:^|\s)(?:python[0-9.]*|node|deno|bun)\s/i.test(trimmed)
        && /\b(?:server|app)\.(?:py|js|ts|mjs|cjs)\b/i.test(trimmed)) {
        return true;
    }
    const patterns = [
        /(?:^|[;&|\s])python[0-9.]*\s+-m\s+http\.server\b/i,
        /(?:^|[;&|\s])(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve)\b/i,
        /(?:^|[;&|\s])(?:npx\s+)?(?:serve|vite|live-server|http-server)\b/i,
        /(?:^|[;&|\s])(?:flask\s+run|uvicorn|gunicorn)\b/i,
        /(?:^|[;&|\s])(?:\.\/start\.sh|bash\s+start\.sh|sh\s+start\.sh)\b/i
    ];
    return patterns.some(pattern => pattern.test(trimmed));
}
export const SERVER_READY_PATTERN = /(?:https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):[0-9]+|serving\s+http\s+on|server\s+(?:running|started)|ready\s+in\s+[0-9]+|terra_server_running)/i;
const COMMAND_CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 64;
const commandCache = new Map();
function setCachedResult(key, entry) {
    if (commandCache.size >= MAX_CACHE_ENTRIES && !commandCache.has(key)) {
        const oldest = commandCache.keys().next().value;
        if (oldest !== undefined)
            commandCache.delete(oldest);
    }
    commandCache.set(key, entry);
}
export function clearSysRunCache() {
    commandCache.clear();
}
function resolveSysCwd(rawCwd, context) {
    const expand = (p) => {
        const trimmed = p.trim();
        if (trimmed === '~')
            return os.homedir();
        if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
            return path.join(os.homedir(), trimmed.slice(2));
        }
        return trimmed;
    };
    const fallbackBase = context?.parentLoop?.workspaceRoot?.trim()
        ? path.resolve(expand(context.parentLoop.workspaceRoot))
        : process.cwd();
    if (!rawCwd || !rawCwd.trim())
        return fallbackBase;
    const expanded = expand(rawCwd);
    return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(fallbackBase, expanded);
}
export const sysRun = {
    schema: {
        name: 'sysRun',
        description: 'Execute a shell command. Environment is automatically enriched with PATH for Android SDK (adb, emulator), Java (JAVA_HOME), and local developer tools (no manual export needed). CRITICAL CONSTRAINTS: 1. NEVER use interactive flags (like git rebase -i). 2. Always use non-interactive flags (--yes, -y). 3. If running git commit, always run git status, git diff, and git log first.',
        parameters: {
            type: 'object',
            properties: {
                command: { type: 'string', description: 'The shell command to run' },
                cwd: { type: 'string', description: 'Working directory' },
                timeout: { type: 'number', description: 'Execution timeout in milliseconds or seconds (e.g. 60 or 60000, default 60000ms). Values <= 600 are interpreted as seconds.' }
            },
            required: ['command']
        }
    },
    async execute(args, context = {}) {
        const rawCommand = (args?.command || '').trim();
        const cwd = resolveSysCwd(args?.cwd, context);
        let timeoutMs = 60000;
        const rawTimeout = args?.timeout;
        if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0) {
            timeoutMs = rawTimeout <= 600 ? Math.round(rawTimeout * 1000) : Math.round(rawTimeout);
        }
        else if (typeof rawTimeout === 'string') {
            const match = rawTimeout.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/i);
            if (match && match[1]) {
                const val = parseFloat(match[1]);
                const unit = (match[2] || '').toLowerCase();
                if (unit === 'ms')
                    timeoutMs = Math.round(val);
                else if (unit === 'm')
                    timeoutMs = Math.round(val * 60 * 1000);
                else if (unit === 's')
                    timeoutMs = Math.round(val * 1000);
                else
                    timeoutMs = val <= 600 ? Math.round(val * 1000) : Math.round(val);
            }
        }
        if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) {
            timeoutMs = 1000;
        }
        else if (timeoutMs > 2_147_483_647) {
            timeoutMs = 2_147_483_647;
        }
        const signal = context.signal;
        // A foreground server waits forever for requests. Keep launch-only turns
        // responsive and make it explicit that starting is not a readiness check.
        const taskPrompt = context.parentLoop?.currentTaskPrompt || context.parentLoop?.userPrompt || '';
        if (isLaunchOnlyPrompt(taskPrompt) && !/[;&|<>`$\r\n]/.test(rawCommand) && isServerLaunchCommand(rawCommand)) {
            const started = await sysRunBg.execute({ command: rawCommand, cwd, label: 'local-server' });
            return started.success
                ? { success: true, output: `Started server process ${started.pid} in background. Readiness and browser opening have not been verified.`, exitCode: null, running: true, ...(started.pid !== undefined ? { pid: started.pid } : {}), note: 'Check the server URL before reporting it accessible.' }
                : { success: false, output: '', error: started.error || 'Unable to start server process.', exitCode: 1 };
        }
        // Fast-path: Return cached output for identical read-only idempotent commands
        const isIdempotent = IDEMPOTENT_COMMAND_PATTERN.test(rawCommand);
        if (!isIdempotent)
            commandCache.clear();
        const cacheKey = `${cwd}:::${rawCommand}`;
        if (!context.skipCache && isIdempotent && commandCache.has(cacheKey)) {
            const cached = commandCache.get(cacheKey);
            if (Date.now() - cached.timestamp < COMMAND_CACHE_TTL_MS) {
                return {
                    success: cached.success,
                    output: cached.output,
                    exitCode: cached.exitCode,
                    cached: true,
                    note: cached.note || 'Returned cached output from recent identical execution.'
                };
            }
            commandCache.delete(cacheKey);
        }
        let executedCommand = rawCommand;
        if (os.platform() !== 'win32' && /(?:^|\s)&\s*$/.test(rawCommand) && !/[><]/.test(rawCommand)) {
            executedCommand = rawCommand.replace(/\s*&\s*$/, ' >/dev/null 2>&1 &');
        }
        return new Promise((resolve) => {
            if (signal?.aborted) {
                resolve({
                    success: false,
                    output: '',
                    error: 'Process killed by user.',
                    exitCode: 1
                });
                return;
            }
            const { shell, shellArgs, isWin } = resolvePortableShell(executedCommand);
            const detachedGroup = !isWin;
            let child;
            try {
                const resolvedMode = resolveOsSandboxMode(process.env, context.parentLoop?.config?.osSandbox);
                const explicitSandbox = context.osSandbox;
                const wrapOptions = typeof explicitSandbox === 'string'
                    ? {
                        mode: explicitSandbox,
                        strict: resolvedMode.strict,
                        allowNetwork: resolvedMode.allowNetwork,
                        cwd,
                        workspaceRoots: context.parentLoop?.sandbox?.workspacePaths ?? [cwd]
                    }
                    : {
                        mode: explicitSandbox?.mode ?? resolvedMode.mode,
                        strict: explicitSandbox?.strict ?? resolvedMode.strict,
                        allowNetwork: explicitSandbox?.allowNetwork ?? resolvedMode.allowNetwork,
                        cwd,
                        workspaceRoots: explicitSandbox?.workspaceRoots ?? context.parentLoop?.sandbox?.workspacePaths ?? [cwd],
                        ...(explicitSandbox?.allowDevCaches !== undefined ? { allowDevCaches: explicitSandbox.allowDevCaches } : {}),
                        ...(explicitSandbox?.includeTempDirs !== undefined ? { includeTempDirs: explicitSandbox.includeTempDirs } : {}),
                        ...(explicitSandbox?.extraDenyReadPaths ? { extraDenyReadPaths: explicitSandbox.extraDenyReadPaths } : {}),
                        ...(explicitSandbox?.homeDir ? { homeDir: explicitSandbox.homeDir } : {}),
                        ...(explicitSandbox?.tmpDir ? { tmpDir: explicitSandbox.tmpDir } : {})
                    };
                const wrapped = wrapCommandWithOsSandbox(shell, shellArgs, wrapOptions);
                child = spawn(wrapped.command, wrapped.args, {
                    cwd,
                    env: getEnhancedEnv(),
                    stdio: ['ignore', 'pipe', 'pipe'],
                    detached: detachedGroup,
                    windowsHide: true,
                    ...(isWin && !wrapped.sandboxed ? { windowsVerbatimArguments: true } : {})
                });
            }
            catch (err) {
                const errorMsg = err instanceof Error ? err.message : String(err);
                resolve({
                    success: false,
                    output: '',
                    error: errorMsg,
                    exitCode: 1
                });
                return;
            }
            const killChildTree = (force) => {
                const pid = child.pid;
                if (pid) {
                    if (isWin) {
                        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => { });
                    }
                    else {
                        const sig = force ? 'SIGKILL' : 'SIGTERM';
                        if (detachedGroup) {
                            try {
                                process.kill(-pid, sig);
                            }
                            catch { /* fallback below */ }
                        }
                        try {
                            child.kill(sig);
                        }
                        catch { /* ignore */ }
                    }
                }
                else {
                    try {
                        child.kill(force ? 'SIGKILL' : 'SIGTERM');
                    }
                    catch { /* ignore */ }
                }
                if (force) {
                    try {
                        child.stdout?.destroy();
                    }
                    catch { /* ignore */ }
                    try {
                        child.stderr?.destroy();
                    }
                    catch { /* ignore */ }
                    try {
                        child.unref();
                    }
                    catch { /* ignore */ }
                }
            };
            // Preserve head (first 12KB) + tail (last 38KB) in-memory AND retain up to 4MB
            // raw log for full disk spill when truncated so middle compiler/test lines are never lost.
            const MAX_LENGTH = 50_000;
            const HEAD_KEEP = 12_000;
            const TAIL_KEEP = MAX_LENGTH - HEAD_KEEP;
            const MAX_FULL_CAPTURE = 4 * 1024 * 1024;
            const STDERR_TAIL_KEEP = 8_000;
            let outputBuffer = '';
            let headPrefix = '';
            let stderrTail = '';
            let truncatedOutput = false;
            const fullChunks = [];
            let fullCaptureBytes = 0;
            let fullCaptureOverflow = false;
            let isDetached = false;
            const spillFullOutputIfTruncated = () => {
                if (!truncatedOutput || fullChunks.length === 0)
                    return undefined;
                const fullRaw = cleanSubprocessOutput(fullChunks.join(''))
                    + (fullCaptureOverflow ? '\n...[CAPTURE CAP REACHED AT 4MB]...\n' : '');
                const spilled = spillToolResult(fullRaw, {
                    taskId: 'sysRun',
                    step: Date.now() % 100000,
                    tool: 'sysRun'
                });
                return spilled?.path;
            };
            const formatOutputBuffer = (spillPath) => (truncatedOutput
                ? `${headPrefix}\n...[OUTPUT TRUNCATED — MIDDLE OMITTED${spillPath ? `; full untruncated log saved at ${spillPath}` : ''}]...\n${outputBuffer}`
                : outputBuffer);
            const detachChild = () => {
                // Drain stdout/stderr and unref sockets instead of destroying pipes, so the
                // detached server does not crash with SIGPIPE on its next log write.
                child.stdout?.removeAllListeners('data');
                child.stderr?.removeAllListeners('data');
                child.stdout?.on('data', () => { });
                child.stderr?.on('data', () => { });
                child.stdout?.unref?.();
                child.stderr?.unref?.();
                try {
                    child.stdin?.end();
                }
                catch { /* ignore */ }
                child.stdin?.unref?.();
                child.unref();
            };
            const checkServerDetach = () => {
                if (isDetached)
                    return;
                if (isPersistentServerCommand(rawCommand)) {
                    if (SERVER_READY_PATTERN.test(outputBuffer)) {
                        isDetached = true;
                        if (timeoutId)
                            clearTimeout(timeoutId);
                        if (serverGraceTimer)
                            clearTimeout(serverGraceTimer);
                        detachChild();
                        resolve({
                            success: true,
                            output: cleanSubprocessOutput(formatOutputBuffer()),
                            exitCode: null, running: true, ...(child.pid ? { pid: child.pid } : {}),
                            note: 'The server reported startup. This process is still running; an independent readiness check is required.'
                        });
                    }
                }
            };
            let lastStream = null;
            const appendToBuffer = (stream, data) => {
                const chunk = data.toString();
                if (!chunk)
                    return;
                if (lastStream !== null &&
                    lastStream !== stream &&
                    outputBuffer.length > 0 &&
                    !outputBuffer.endsWith('\n') &&
                    !outputBuffer.endsWith('\r') &&
                    !chunk.startsWith('\n') &&
                    !chunk.startsWith('\r')) {
                    outputBuffer += '\n';
                }
                lastStream = stream;
                if (stream === 'stderr') {
                    stderrTail += chunk;
                    if (stderrTail.length > STDERR_TAIL_KEEP) {
                        stderrTail = stderrTail.slice(stderrTail.length - STDERR_TAIL_KEEP);
                    }
                }
                if (!fullCaptureOverflow) {
                    if (fullCaptureBytes + chunk.length <= MAX_FULL_CAPTURE) {
                        fullChunks.push(chunk);
                        fullCaptureBytes += chunk.length;
                    }
                    else {
                        const remaining = MAX_FULL_CAPTURE - fullCaptureBytes;
                        if (remaining > 0)
                            fullChunks.push(chunk.slice(0, remaining));
                        fullCaptureBytes = MAX_FULL_CAPTURE;
                        fullCaptureOverflow = true;
                    }
                }
                outputBuffer += chunk;
                if (!truncatedOutput && outputBuffer.length > MAX_LENGTH) {
                    headPrefix = outputBuffer.slice(0, HEAD_KEEP);
                    outputBuffer = outputBuffer.slice(outputBuffer.length - TAIL_KEEP);
                    truncatedOutput = true;
                }
                else if (truncatedOutput && outputBuffer.length > TAIL_KEEP) {
                    outputBuffer = outputBuffer.slice(outputBuffer.length - TAIL_KEEP);
                }
                checkServerDetach();
            };
            child.stdout?.on('data', (d) => appendToBuffer('stdout', d));
            child.stderr?.on('data', (d) => appendToBuffer('stderr', d));
            let serverGraceTimer;
            if (isPersistentServerCommand(rawCommand)) {
                serverGraceTimer = setTimeout(() => {
                    if (!isDetached && child.exitCode === null) {
                        isDetached = true;
                        if (timeoutId)
                            clearTimeout(timeoutId);
                        detachChild();
                        resolve({
                            success: true,
                            output: cleanSubprocessOutput(formatOutputBuffer()) || 'Server process started and running in background.',
                            exitCode: null, running: true, ...(child.pid ? { pid: child.pid } : {}),
                            note: 'The process is still running. No final exit status or readiness check is available.'
                        });
                    }
                }, 2500);
            }
            let settled = false;
            const onAbort = () => {
                if (isDetached || settled)
                    return;
                killChildTree(true);
                finish({
                    success: false,
                    output: cleanSubprocessOutput(formatOutputBuffer()),
                    error: 'Process killed by user.',
                    exitCode: 1
                });
            };
            if (signal) {
                signal.addEventListener('abort', onAbort, { once: true });
            }
            const finish = (result) => {
                if (settled)
                    return;
                settled = true;
                if (signal)
                    signal.removeEventListener('abort', onAbort);
                if (timeoutId)
                    clearTimeout(timeoutId);
                if (killGraceTimer)
                    clearTimeout(killGraceTimer);
                if (serverGraceTimer)
                    clearTimeout(serverGraceTimer);
                resolve(result);
            };
            let timeoutId;
            let killGraceTimer;
            if (timeoutMs > 0) {
                timeoutId = setTimeout(() => {
                    if (isDetached || settled)
                        return;
                    killChildTree(false);
                    const graceMs = Math.min(350, Math.max(80, Math.floor(timeoutMs * 0.2)));
                    killGraceTimer = setTimeout(() => {
                        if (isDetached || settled)
                            return;
                        killChildTree(true);
                        const spillPath = spillFullOutputIfTruncated();
                        const cleanStderr = stderrTail ? cleanSubprocessOutput(stderrTail).trim() : '';
                        finish({
                            success: false,
                            output: cleanSubprocessOutput(formatOutputBuffer(spillPath)),
                            ...(cleanStderr ? { stderr: cleanStderr } : {}),
                            ...(spillPath ? { spillPath } : {}),
                            error: `Process timed out after ${timeoutMs}ms`,
                            exitCode: 124
                        });
                    }, graceMs);
                }, timeoutMs);
            }
            child.on('error', (err) => {
                if (isDetached || settled)
                    return;
                const spillPath = spillFullOutputIfTruncated();
                const cleanStderr = stderrTail ? cleanSubprocessOutput(stderrTail).trim() : '';
                finish({
                    success: false,
                    output: cleanSubprocessOutput(formatOutputBuffer(spillPath)),
                    ...(cleanStderr ? { stderr: cleanStderr } : {}),
                    ...(spillPath ? { spillPath } : {}),
                    error: err.message,
                    exitCode: 1
                });
            });
            child.on('close', (code) => {
                if (isDetached || settled)
                    return;
                if (killGraceTimer)
                    clearTimeout(killGraceTimer);
                const spillPath = spillFullOutputIfTruncated();
                const cleanOutput = cleanSubprocessOutput(formatOutputBuffer(spillPath));
                const cleanStderr = stderrTail ? cleanSubprocessOutput(stderrTail).trim() : '';
                const exitCode = typeof code === 'number' ? code : 1;
                if (exitCode === 0) {
                    const res = {
                        success: true,
                        output: cleanOutput,
                        ...(cleanStderr ? { stderr: cleanStderr } : {}),
                        ...(spillPath ? { spillPath } : {}),
                        exitCode: 0
                    };
                    if (isIdempotent && !spillPath) {
                        setCachedResult(cacheKey, {
                            output: cleanOutput,
                            exitCode: 0,
                            success: true,
                            timestamp: Date.now()
                        });
                    }
                    finish(res);
                }
                else if (exitCode === 1 && isFinalCommandSearch(rawCommand)) {
                    // Semantic Exit Code Normalization: Search tool found 0 matching lines.
                    const res = {
                        success: true,
                        output: cleanOutput || '(no matches found)',
                        ...(cleanStderr ? { stderr: cleanStderr } : {}),
                        ...(spillPath ? { spillPath } : {}),
                        exitCode: 1,
                        note: 'Command executed successfully with 0 search matches.'
                    };
                    if (isIdempotent && !spillPath) {
                        setCachedResult(cacheKey, {
                            output: res.output,
                            exitCode: 1,
                            success: true,
                            note: res.note,
                            timestamp: Date.now()
                        });
                    }
                    finish(res);
                }
                else {
                    let errorMsg = `Command exited with code ${exitCode}`;
                    if (cleanOutput.includes('more than one device/emulator')) {
                        errorMsg = 'adb failed: multiple devices/emulators connected. Pass `-s <serial>` (e.g. `adb -s emulator-5554 ...`) or set `export ANDROID_SERIAL=<serial>`.';
                    }
                    else {
                        const dialectHint = detectShellMismatchHint({
                            platform: os.platform(),
                            shell,
                            command: rawCommand,
                            output: cleanOutput,
                            exitCode
                        });
                        if (dialectHint) {
                            errorMsg = `${errorMsg}\n${dialectHint}`;
                        }
                    }
                    if (signal && signal.aborted) {
                        finish({
                            success: false,
                            output: cleanOutput,
                            ...(cleanStderr ? { stderr: cleanStderr } : {}),
                            ...(spillPath ? { spillPath } : {}),
                            error: 'Process killed by user.',
                            exitCode: 1
                        });
                    }
                    else {
                        finish({
                            success: false,
                            output: cleanOutput,
                            ...(cleanStderr ? { stderr: cleanStderr } : {}),
                            ...(spillPath ? { spillPath } : {}),
                            error: errorMsg,
                            exitCode
                        });
                    }
                }
            });
        });
    }
};
export const sysRunBg = {
    schema: {
        name: 'sysRunBg',
        description: 'Start a long-running process in background (dev servers, watchers)',
        parameters: {
            type: 'object',
            properties: {
                command: { type: 'string' },
                cwd: { type: 'string' },
                label: { type: 'string' },
                maxDuration: { type: 'number' }
            },
            required: ['command', 'label']
        }
    },
    async execute(args, context = {}) {
        try {
            const cwd = resolveSysCwd(args?.cwd, context);
            const { shell, shellArgs, isWin } = resolvePortableShell(args.command);
            const resolvedMode = resolveOsSandboxMode(process.env, context.parentLoop?.config?.osSandbox);
            const wrapped = wrapCommandWithOsSandbox(shell, shellArgs, {
                mode: resolvedMode.mode,
                strict: resolvedMode.strict,
                allowNetwork: resolvedMode.allowNetwork,
                cwd,
                workspaceRoots: context.parentLoop?.sandbox?.workspacePaths ?? [cwd]
            });
            return await new Promise(resolve => {
                const child = spawn(wrapped.command, wrapped.args, {
                    cwd,
                    detached: true,
                    stdio: 'ignore',
                    windowsHide: true,
                    env: getEnhancedEnv(),
                    ...(isWin && !wrapped.sandboxed ? { windowsVerbatimArguments: true } : {})
                });
                child.once('error', error => resolve({ success: false, error: error.message }));
                child.once('spawn', () => {
                    const pid = child.pid;
                    if (typeof args.maxDuration === 'number' && Number.isFinite(args.maxDuration) && args.maxDuration > 0 && pid) {
                        const durationMs = Math.max(500, Math.min(24 * 60 * 60 * 1000, args.maxDuration <= 86_400 ? Math.round(args.maxDuration * 1000) : Math.round(args.maxDuration)));
                        const expiryTimer = setTimeout(() => {
                            if (child.exitCode !== null || child.signalCode !== null)
                                return;
                            if (isWin) {
                                execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => { });
                            }
                            else {
                                try {
                                    process.kill(-pid, 'SIGTERM');
                                }
                                catch {
                                    try {
                                        child.kill('SIGTERM');
                                    }
                                    catch { /* ignore */ }
                                }
                            }
                        }, durationMs);
                        expiryTimer.unref?.();
                    }
                    child.unref();
                    resolve({ success: true, output: `Background process launched [${args.label}]; readiness not verified.`, pid });
                });
            });
        }
        catch (e) {
            const errorMsg = e instanceof Error ? e.message : String(e);
            return { success: false, error: errorMsg };
        }
    }
};

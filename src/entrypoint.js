import fs from 'node:fs';
import { program } from 'commander';
import { runTask, chatMode, execCommand, interactiveConfig } from './cliMode.js';
import { runHeadlessTask, composeHeadlessPrompt, readBoundedStdin, parseOutputFormat, parsePermissionMode, parseMaxTurns, parseMaxTokens, parseMaxBudgetUsd, parseTimeoutMs, parseVariantOption } from './headlessCli.js';
import { runDeviceLoginCommand, runLicenseCommand } from './licensing/entitlements.js';
import { runSelfUpdate, checkForUpdate, diagnoseInstallation, formatDoctorReport, refreshUpdateStateInBackground } from './autoUpdate.js';
import { printContextReport, printUsageReport, printCheckpoints, printUndo, buildStatusText, printReport } from './reporting.js';
import { runCommand } from './commands.js';
import { resolveInvocation } from './tui/invocation.js';
import { safeDisplay } from './tui/text.js';
import { resolveUserPath } from './utils/paths.js';
import { getPackageVersion } from './version.js';
import { formatRedactedProviderErrorReport, redactProviderSecrets } from './providers/byokHttp.js';
import { loadConfig } from './config.js';
import { formatByokProbeReport, runZeroSpendByokProbe } from './verification/byokSmokeProbe.js';
import { writeSupportBundle } from './diagnostics/supportBundle.js';
import { auditLog } from './auditLog.js';
export function requestedWorkingDirectory(argv = []) {
    const tokens = Array.isArray(argv) ? argv.slice(2) : [];
    for (let index = 0; index < tokens.length; index++) {
        const token = String(tokens[index]);
        if (token === '--')
            break;
        if (token === '-C' || token === '--cwd')
            return String(tokens[index + 1] ?? '');
        if (token.startsWith('--cwd='))
            return token.slice('--cwd='.length);
        if (token.startsWith('-C') && token.length > 2)
            return token.slice(2);
    }
    return null;
}
function applyRequestedWorkingDirectory(argv) {
    const requested = requestedWorkingDirectory(argv);
    if (requested === null)
        return;
    if (!requested || requested.includes('\0'))
        throw new Error('The --cwd option requires a valid directory.');
    const resolved = resolveUserPath(requested);
    let stat;
    try {
        stat = fs.statSync(resolved);
    }
    catch {
        throw new Error(`The --cwd directory does not exist: ${requested}`);
    }
    if (!stat.isDirectory()) {
        throw new Error(`The --cwd target is not a directory: ${requested}`);
    }
    process.chdir(resolved);
}
applyRequestedWorkingDirectory(process.argv);
try {
    const bootCfg = loadConfig();
    auditLog.setContext({
        workspace: process.cwd(),
        ...(typeof bootCfg.provider === 'string' && bootCfg.provider ? { provider: bootCfg.provider } : {})
    });
}
catch {
    // never fail boot on audit context init
}
function announceDevEmulator(requested) {
    if (requested)
        console.log('Developer emulator mode is retired. Configure local budgets explicitly.');
}
async function confirmDestructive(question) {
    if (!process.stdin.isTTY || !process.stdout.isTTY)
        return false;
    const readline = (await import('node:readline')).default;
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const safeQuestion = safeDisplay(String(question ?? ''));
    try {
        const answer = await new Promise((resolve) => {
            let settled = false;
            const done = (value) => {
                if (settled)
                    return;
                settled = true;
                resolve(value);
            };
            rl.once('close', () => done(null));
            rl.question(`${safeQuestion} [y/N] `, (input) => done(input));
        });
        return answer !== null && /^y(es)?$/i.test(String(answer).trim());
    }
    finally {
        rl.close();
    }
}
const pkgVersion = getPackageVersion();
program
    .name('causyne')
    .description('Causyne — Local desktop AI harness (alias: causyne-agent)')
    .option('-C, --cwd <directory>', 'Use this directory as the workspace')
    .option('-p, --print [prompt]', 'Run a single non-interactive prompt and print the response')
    .option('--output-format <format>', 'Output format for headless runs: text, json, stream-json')
    .option('-m, --model <name>', 'Override model for this run without modifying saved config')
    .option('--provider <name>', 'Override provider for this run without modifying saved config')
    .option('--variant <level>', 'Override reasoning variant/effort for this run (e.g. off, low, medium, high, xhigh, max, ultra)')
    .option('--max-turns <count>', 'Maximum agent turns/steps for this run')
    .option('--max-tokens <count>', 'Maximum token budget for this headless run')
    .option('--max-budget-usd <usd>', 'Maximum USD spend ceiling for this headless run')
    .option('--timeout <seconds>', 'Wall-clock timeout in seconds for headless execution')
    .option('--resume', 'Reuse active workspace session instead of an isolated ephemeral session')
    .option('--session <id>', 'Resume a specific session ID for headless runs')
    .option('--json-schema <schema>', 'Require and validate JSON response matching inline JSON or file path')
    .option('--permission-mode <preset>', 'Permission preset override for this run (read-only, workspace-write, or full-access)')
    .option('-v', 'output the version number')
    .version(pkgVersion, '-V, --version')
    .action(async (options) => {
    if (options.v) {
        console.log(pkgVersion);
        process.exit(0);
    }
    if (options.print === undefined && !options.outputFormat) {
        if (program.args.length > 0) {
            console.error('Invalid command: %s\nSee --help for a list of available commands.', program.args.join(' '));
            process.exit(1);
        }
        const hasInteractiveOverride = Boolean(options.model || options.provider || options.variant || options.permissionMode || options.resume);
        if (hasInteractiveOverride && process.stdout.isTTY) {
            try {
                parsePermissionMode(options.permissionMode);
                parseVariantOption(options.variant);
                await chatMode({
                    home: true,
                    provider: options.provider,
                    model: options.model,
                    variant: options.variant,
                    permissionMode: options.permissionMode
                });
                return;
            }
            catch (err) {
                console.error(redactProviderSecrets(err instanceof Error ? err.message : String(err)));
                process.exit(2);
            }
        }
        program.outputHelp();
        process.exit(0);
    }
    try {
        parseOutputFormat(options.outputFormat);
        parsePermissionMode(options.permissionMode);
        parseVariantOption(options.variant);
        parseMaxTurns(options.maxTurns);
        parseMaxTokens(options.maxTokens);
        parseMaxBudgetUsd(options.maxBudgetUsd);
        parseTimeoutMs(options.timeout);
        const stdinText = await readBoundedStdin(process.stdin);
        const trailing = program.args.length > 0 && typeof options.print === 'boolean'
            ? program.args.join(' ')
            : options.print;
        const prompt = composeHeadlessPrompt(trailing, stdinText);
        await runHeadlessTask(prompt, {
            outputFormat: options.outputFormat || 'text',
            model: options.model,
            provider: options.provider,
            variant: options.variant,
            maxTurns: options.maxTurns,
            maxTokens: options.maxTokens,
            maxBudgetUsd: options.maxBudgetUsd,
            timeoutSeconds: options.timeout,
            resumeSession: options.resume === true,
            sessionId: options.session,
            jsonSchema: options.jsonSchema,
            permissionMode: options.permissionMode
        });
    }
    catch (err) {
        console.error(redactProviderSecrets(err instanceof Error ? err.message : String(err)));
        process.exit(2);
    }
});
program
    .command('update')
    .description('Check for, install, pin, or roll back Causyne Agent releases')
    .option('--check', 'Check for a newer release without installing')
    .option('--version <semver>', 'Install a specific pinned Causyne Agent version')
    .option('--rollback', 'Roll back to the previously installed Causyne Agent version')
    .option('--registry <url>', 'Use a custom enterprise npm registry mirror')
    .action(async (options) => {
    if (options?.check) {
        try {
            const status = await checkForUpdate({ timeoutMs: 15_000 });
            if (status.available) {
                console.log(`Update available: Causyne Agent ${status.current} → ${status.latest}. Run \`causyne update\` to install.`);
            }
            else {
                console.log(`Causyne Agent ${status.current} is up to date.`);
            }
        }
        catch (err) {
            console.error(`Update check failed: ${err instanceof Error ? err.message : String(err)}`);
            process.exitCode = 1;
        }
        return;
    }
    const result = await runSelfUpdate(true, {
        force: true,
        ...(options?.version ? { version: options.version } : {}),
        ...(options?.rollback ? { rollback: true } : {}),
        ...(options?.registry ? { registryUrl: options.registry } : {})
    });
    if (result.reason === 'failed') {
        process.exitCode = 1;
    }
});
program
    .command('doctor')
    .description('Inspect the installation, redacted HTTP errors (--report), export support bundle (--bundle), or run $0 live probe (--probe)')
    .option('--report', 'Print a secret-redacted provider HTTP error report')
    .option('--bundle [path]', 'Export a secret-redacted enterprise support bundle JSON file')
    .option('--probe', 'Run a zero-spend ($0) live wire probe across local Ollama and configured free-tier keys')
    .action(async (options) => {
    if (options.bundle) {
        const targetPath = typeof options.bundle === 'string' ? options.bundle : undefined;
        const { path: writtenPath } = writeSupportBundle(targetPath, { workspaceRoot: process.cwd() });
        console.log(`Redacted support bundle written to: ${safeDisplay(writtenPath)}`);
        return;
    }
    if (options.report) {
        const cfg = loadConfig();
        printReport(formatRedactedProviderErrorReport({
            provider: cfg.provider,
            model: cfg.model,
            causyneVersion: pkgVersion
        }), { title: 'Provider Report' });
        return;
    }
    if (options.probe) {
        const report = await runZeroSpendByokProbe();
        printReport(formatByokProbeReport(report), { title: 'Zero-Spend BYOK Probe' });
        process.exit(report.failedCount > 0 ? 1 : 0);
    }
    const status = await diagnoseInstallation();
    printReport(formatDoctorReport(status), { title: 'Doctor' });
});
program
    .command('web [action]')
    .aliases(['gui', 'studio'])
    .description('Start, inspect, or stop the local Skybridge Web Studio GUI (127.0.0.1 only, window-bound)')
    .option('-p, --port <number>', 'Loopback port (0 = ephemeral)', '0')
    .option('-d, --dir <directory>', 'Workspace folder locked to this Skybridge session')
    .option('--no-open', 'Do not automatically open the Web Studio URL in your browser')
    .option('--foreground', 'Run attached to this terminal (stops on Ctrl+C)')
    .option('--window-bound', 'Internal standalone GUI lifecycle (stops automatically when browser window closes)')
    .option('--startup-grace <ms>', 'Window-bound startup wait before auto-exit if no tab connects')
    .option('--close-grace <ms>', 'Window-bound grace window after last tab closes before full shutdown')
    .option('--json', 'Emit startup details as a single JSON line for scripts/IDEs')
    .action(async (action, options) => {
    const mode = String(action || 'start').trim().toLowerCase();
    const { clearPersistedGuiSession, getCurrentGuiPackageRoot, getGuiServerStatus, launchGuiServer, stopGuiServer, writePersistedGuiSession } = await import('./web/guiLauncher.js');
    if (mode === 'status') {
        const status = getGuiServerStatus();
        if (options.json) {
            process.stdout.write(`${JSON.stringify(status)}\n`);
            return;
        }
        if (!status.running) {
            console.log('Causyne Web Studio GUI is not running. Run "causyne web" to launch.');
        }
        else {
            console.log('Causyne Web Studio GUI is running (127.0.0.1 loopback only):');
            console.log(`  Open URL  : ${status.url}`);
            console.log(`  Workspace : ${safeDisplay(status.workspaceRoot || '')}`);
            if (status.pid)
                console.log(`  PID       : ${status.pid}`);
            console.log('  Control   : causyne web stop (also stops automatically when GUI window closes)');
        }
        return;
    }
    if (mode === 'stop' || mode === 'close' || mode === 'off') {
        const stopped = await stopGuiServer();
        if (options.json) {
            process.stdout.write(`${JSON.stringify({ ok: true, stopped })}\n`);
        }
        else {
            console.log(stopped ? 'Causyne Web Studio GUI stopped.' : 'Causyne Web Studio GUI is not running.');
        }
        return;
    }
    const parsedPort = Number.parseInt(String(options.port ?? '0'), 10);
    const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 0;
    const workspaceRoot = options.dir ? resolveUserPath(String(options.dir)) : process.cwd();
    void refreshUpdateStateInBackground();
    const startupGraceMs = options.startupGrace ? Number.parseInt(String(options.startupGrace), 10) : undefined;
    const closeGraceMs = options.closeGrace ? Number.parseInt(String(options.closeGrace), 10) : undefined;
    // Default interactive `causyne web` launches a detached window-bound GUI process so closing
    // the terminal never interrupts the GUI, while closing the GUI browser tab stops everything cleanly.
    const shouldSpawnDetached = !options.foreground && !options.windowBound && !options.json;
    if (shouldSpawnDetached) {
        const res = await launchGuiServer({
            workspaceRoot,
            port,
            openBrowser: options.open !== false && process.stdout.isTTY,
            ...(Number.isFinite(startupGraceMs) ? { startupGraceMs } : {}),
            ...(Number.isFinite(closeGraceMs) ? { closeGraceMs } : {})
        });
        console.log('');
        console.log(res.reused
            ? 'Causyne Web Studio GUI is already running (127.0.0.1 loopback only)'
            : 'Causyne Web Studio GUI started (127.0.0.1 loopback only · 256-bit session nonce)');
        console.log(`  Workspace : ${safeDisplay(res.handle.workspaceRoot)}`);
        console.log(`  Open URL  : ${res.handle.url}${res.copiedToClipboard ? '  (copied to clipboard)' : ''}`);
        if (res.openedBrowser)
            console.log('  Browser   : Opened in your default browser');
        else if (res.browserHint)
            console.log(`  Remote    : ${safeDisplay(res.browserHint)}`);
        console.log('  Security  : Host/Origin locked · 256-bit nonce · OS sandbox & approvals active');
        console.log('  Lifecycle : Independent of this terminal; stops automatically when GUI window closes (or run "causyne web stop")');
        console.log('');
        return;
    }
    const { startSkybridgeServer } = await import('./web/skybridgeServer.js');
    const { openBrowserUrl } = await import('./utils/browserOpen.js');
    const isWindowBound = Boolean(options.windowBound);
    let shuttingDown = false;
    let handleRef = null;
    const exitCleanly = async () => {
        if (shuttingDown)
            return;
        shuttingDown = true;
        clearPersistedGuiSession(process.pid);
        const hardExit = setTimeout(() => process.exit(0), 3000);
        hardExit.unref?.();
        try {
            await handleRef?.close();
        }
        catch {
            // ignore close errors during shutdown
        }
        process.exit(0);
    };
    const handle = await startSkybridgeServer({
        workspaceRoot,
        port,
        windowBound: isWindowBound,
        ...(Number.isFinite(startupGraceMs) ? { startupGraceMs } : {}),
        ...(Number.isFinite(closeGraceMs) ? { closeGraceMs } : {}),
        onAutoShutdown: () => { void exitCleanly(); }
    });
    handleRef = handle;
    if (isWindowBound) {
        writePersistedGuiSession({
            pid: process.pid,
            port: handle.port,
            origin: handle.origin,
            url: handle.url,
            token: handle.token,
            workspaceRoot: handle.workspaceRoot,
            previewBaseUrl: handle.previewBaseUrl,
            version: getPackageVersion(),
            packageRoot: getCurrentGuiPackageRoot(),
            startedAt: Date.now()
        });
    }
    const shouldOpen = options.open !== false && !options.json && process.stdout.isTTY;
    const openRes = shouldOpen ? await openBrowserUrl(handle.url) : { opened: false };
    if (options.json) {
        process.stdout.write(`${JSON.stringify({
            pid: process.pid,
            url: handle.url,
            origin: handle.origin,
            port: handle.port,
            token: handle.token,
            previewBaseUrl: handle.previewBaseUrl,
            workspaceRoot: handle.workspaceRoot,
            version: getPackageVersion(),
            packageRoot: getCurrentGuiPackageRoot(),
            windowBound: isWindowBound
        })}\n`);
    }
    else {
        console.log('');
        console.log('Causyne Local Skybridge running (foreground, 127.0.0.1 only)');
        console.log(`  Workspace : ${safeDisplay(handle.workspaceRoot)}`);
        console.log(`  Open URL  : ${handle.url}`);
        if (openRes.opened)
            console.log('  Browser   : Opened in your default browser');
        else if (openRes.hint)
            console.log(`  Remote    : ${safeDisplay(openRes.hint)}`);
        console.log('  Security  : Host/Origin locked · 256-bit nonce · OS sandbox & approvals active');
        console.log('  Stop      : Press Ctrl+C (exits cleanly, no background daemon)');
        console.log('');
    }
    process.once('SIGINT', () => { void exitCleanly(); });
    process.once('SIGTERM', () => { void exitCleanly(); });
});
program
    .command('game [action]')
    .description('Launch, inspect, or install Causyne Game (official separate AI Game Studio in your browser)')
    .option('-p, --port <number>', 'Loopback port (0 = auto)', '0')
    .option('-d, --dir <directory>', 'Explicit path to a local causyne-game checkout')
    .option('--no-open', 'Do not automatically open Causyne Game in your browser')
    .option('-y, --yes', 'Confirm manifest-verified download when running "causyne game install"')
    .option('--manifest <url>', 'Override Causyne Game release manifest URL or local file path')
    .option('--json', 'Emit status or startup details as a single JSON line')
    .action(async (action, options) => {
    const mode = String(action || 'start').trim().toLowerCase();
    const { getGameStudioStatus, launchGameStudio, stopGameStudio } = await import('./game/gameLauncher.js');
    const { defaultGameManifestUrl, installGameStudio, locateGameStudio } = await import('./game/gameProvisioner.js');
    if (mode === 'status') {
        const located = locateGameStudio(options.dir ? resolveUserPath(String(options.dir)) : undefined);
        const running = getGameStudioStatus();
        const payload = {
            installed: Boolean(located),
            ...(located ? { dir: located.dir, source: located.source, version: located.version, hasStudioBuild: located.hasStudioBuild, hasNodeModules: located.hasNodeModules } : {}),
            manifestUrl: defaultGameManifestUrl(),
            running
        };
        if (options.json) {
            process.stdout.write(`${JSON.stringify(payload)}\n`);
            return;
        }
        console.log('');
        console.log('Causyne Game Status');
        if (located) {
            console.log(`  Installed : yes (${located.source}${located.version ? ` · v${located.version}` : ''})`);
            console.log(`  Location  : ${safeDisplay(located.dir)}`);
            console.log(`  Ready     : ${located.hasNodeModules && located.hasStudioBuild ? 'ready' : 'needs build/deps'}`);
        }
        else {
            console.log('  Installed : no (run "causyne game install --yes" or set CAUSYNE_GAME_DIR)');
        }
        console.log(`  Manifest  : ${defaultGameManifestUrl()}`);
        console.log(`  Server    : ${running.running ? `running at ${running.url}` : 'not running in this process'}`);
        console.log('');
        return;
    }
    if (mode === 'install') {
        const result = await installGameStudio({
            confirm: Boolean(options.yes),
            manifestUrl: options.manifest ? String(options.manifest) : undefined
        });
        if (options.json) {
            process.stdout.write(`${JSON.stringify(result)}\n`);
            if (!result.success && !result.requiresConsent)
                process.exitCode = 1;
            return;
        }
        if (result.requiresConsent) {
            console.log('');
            console.log(`Causyne Game v${result.version ?? 'latest'} is available from ${result.manifestUrl}.`);
            if (result.license)
                console.log(`  License : ${result.license}`);
            if (result.size)
                console.log(`  Size    : ${(result.size / (1024 * 1024)).toFixed(1)} MB (SHA-256 verified)`);
            console.log('Re-run with --yes to download and install into ~/.causyne/game/.');
            console.log('');
            return;
        }
        if (!result.success) {
            console.error(`Causyne Game install failed: ${result.error || 'unknown error'}`);
            process.exitCode = 1;
            return;
        }
        console.log(result.alreadyInstalled
            ? `Causyne Game v${result.version ?? ''} is already installed at ${safeDisplay(result.path || '')}.`
            : `Installed Causyne Game v${result.version ?? ''} to ${safeDisplay(result.path || '')}.`);
        return;
    }
    if (mode !== 'start' && mode !== 'open') {
        console.error(`Unknown game action "${safeDisplay(mode)}". Expected: start, status, or install.`);
        process.exitCode = 1;
        return;
    }
    const parsedPort = Number.parseInt(String(options.port ?? '0'), 10);
    const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 0;
    const explicitDir = options.dir ? resolveUserPath(String(options.dir)) : undefined;
    const shouldOpen = options.open !== false && !options.json && process.stdout.isTTY;
    let launched;
    try {
        launched = await launchGameStudio({
            dir: explicitDir,
            port,
            openBrowser: shouldOpen
        });
    }
    catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (options.json) {
            process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
        }
        else {
            console.error(`Causyne Game failed to start: ${msg}`);
        }
        process.exitCode = 1;
        return;
    }
    if (options.json) {
        process.stdout.write(`${JSON.stringify({
            ok: true,
            url: launched.url,
            origin: launched.origin,
            port: launched.port,
            dir: launched.dir,
            source: launched.source,
            version: launched.version
        })}\n`);
    }
    else {
        console.log('');
        console.log('Causyne Game Studio running (127.0.0.1 loopback only)');
        console.log(`  Open URL  : ${launched.url}`);
        console.log(`  Source    : ${launched.source}${launched.version ? ` (v${launched.version})` : ''} · ${safeDisplay(launched.dir)}`);
        console.log('  Primary   : Causyne Agent (ACP + workspace MCP)');
        if (launched.openedBrowser)
            console.log('  Browser   : Opened in your default browser');
        else if (launched.browserHint)
            console.log(`  Remote    : ${safeDisplay(launched.browserHint)}`);
        console.log('  Stop      : Press Ctrl+C (exits cleanly, no background daemon)');
        console.log('');
    }
    const shutdown = async () => {
        await stopGameStudio();
        process.exit(0);
    };
    process.once('SIGINT', () => { void shutdown(); });
    process.once('SIGTERM', () => { void shutdown(); });
});
program
    .command('status')
    .description('Show local provider, workspace and runtime status')
    .action(() => printReport(buildStatusText(), { title: 'Status' }));
program
    .command('config')
    .alias('setup')
    .description('Guided provider, endpoint, model and autonomy setup')
    .option('-p, --provider <name>', 'Set LLM provider (openai, anthropic, gemini, muse, ollama, dashscope, deepseek)')
    .option('-k, --apikey <key>', 'Set API key')
    .option('-m, --model <name>', 'Set model name')
    .action(async (options) => {
    await interactiveConfig(options);
});
program
    .command('run [task]')
    .description('Run a single task directly from the CLI (supports piped stdin and --output-format)')
    .option('--dev-emulator', 'Retired compatibility flag; grants no additional permissions')
    .option('--output-format <format>', 'Output format: text, json, stream-json')
    .option('-m, --model <name>', 'Override model for this run without modifying saved config')
    .option('--provider <name>', 'Override provider for this run without modifying saved config')
    .option('--variant <level>', 'Override reasoning variant/effort for this run without modifying saved config')
    .option('--max-turns <count>', 'Maximum agent turns/steps for this run')
    .option('--max-tokens <count>', 'Maximum token budget for this headless run')
    .option('--max-budget-usd <usd>', 'Maximum USD spend ceiling for this headless run')
    .option('--timeout <seconds>', 'Wall-clock timeout in seconds for headless execution')
    .option('--resume', 'Reuse active workspace session instead of an isolated ephemeral session')
    .option('--session <id>', 'Resume a specific session ID for this run')
    .option('--json-schema <schema>', 'Require and validate JSON response matching inline JSON or file path')
    .option('--permission-mode <preset>', 'Permission preset override for this run (read-only, workspace-write, or full-access)')
    .action(async (task, options) => {
    announceDevEmulator(options.devEmulator);
    try {
        if (options.outputFormat)
            parseOutputFormat(options.outputFormat);
        parsePermissionMode(options.permissionMode);
        parseVariantOption(options.variant);
        parseMaxTurns(options.maxTurns);
        parseMaxTokens(options.maxTokens);
        parseMaxBudgetUsd(options.maxBudgetUsd);
        parseTimeoutMs(options.timeout);
        const stdinText = await readBoundedStdin(process.stdin);
        const prompt = composeHeadlessPrompt(task, stdinText);
        if (!prompt) {
            console.error('No task provided. Pass a task argument or pipe input on stdin.');
            process.exit(2);
        }
        if (options.outputFormat || task === '-' || !task || options.jsonSchema || options.timeout || options.maxBudgetUsd || options.maxTokens || options.session) {
            await runHeadlessTask(prompt, {
                outputFormat: options.outputFormat || 'text',
                model: options.model,
                provider: options.provider,
                variant: options.variant,
                maxTurns: options.maxTurns,
                maxTokens: options.maxTokens,
                maxBudgetUsd: options.maxBudgetUsd,
                timeoutSeconds: options.timeout,
                resumeSession: options.resume === true,
                sessionId: options.session,
                jsonSchema: options.jsonSchema,
                permissionMode: options.permissionMode
            });
        }
        else {
            await runTask(prompt, options);
        }
    }
    catch (err) {
        console.error(redactProviderSecrets(err instanceof Error ? err.message : String(err)));
        process.exit(2);
    }
});
program
    .command('chat')
    .description('Start interactive chat mode with the agent')
    .option('--dev-emulator', 'Retired compatibility flag; grants no additional permissions')
    .option('-m, --model <name>', 'Override model for this chat session without modifying saved config')
    .option('--provider <name>', 'Override provider for this chat session without modifying saved config')
    .option('--variant <level>', 'Override reasoning variant/effort for this chat session without modifying saved config')
    .option('--permission-mode <preset>', 'Permission preset override for this chat session (read-only, workspace-write, or full-access)')
    .action(async (options) => {
    announceDevEmulator(options.devEmulator);
    try {
        parsePermissionMode(options.permissionMode);
        parseVariantOption(options.variant);
        await chatMode({
            provider: options.provider,
            model: options.model,
            variant: options.variant,
            permissionMode: options.permissionMode
        });
    }
    catch (err) {
        console.error(redactProviderSecrets(err instanceof Error ? err.message : String(err)));
        process.exit(2);
    }
});
program
    .command('login')
    .description('Sign in passwordlessly using a one-time device approval code')
    .option('--label <name>', 'Optional device label shown in linked devices')
    .action(async (options) => {
    await runDeviceLoginCommand(typeof options.label === 'string' ? options.label : undefined);
});
program
    .command('activate <keyOrInvite...>')
    .description('Activate a Causyne license key (CSYN-...) or team seat invite (CSYN-INV-...)')
    .action(async (parts) => {
    await runLicenseCommand('activate', parts.join(' '));
});
program
    .command('license [action] [plan]')
    .description('Manage Causyne software licensing, plans, devices, and team seat invites')
    .action(async (action = 'status', plan = '') => {
    await runLicenseCommand(action, plan);
});
program
    .command('context')
    .description('Show what fills the context window (tool schemas, window pool, spilled output)')
    .action(async () => {
    printContextReport();
});
program
    .command('usage')
    .description('Show BYOK token usage and estimated cost (today and lifetime)')
    .action(async () => {
    await printUsageReport();
});
program
    .command('checkpoints')
    .description('List recent undo checkpoints (files + conversation snapshots)')
    .option('-n, --limit <count>', 'How many task groups to show', '15')
    .action(async (options) => {
    const parsed = parseInt(String(options.limit ?? '15'), 10);
    const limit = Number.isFinite(parsed) && parsed > 0 ? Math.min(200, parsed) : 15;
    printCheckpoints(limit);
});
program
    .command('undo [taskId]')
    .description("Roll back the last task's file changes and rewind the conversation")
    .option('--step', 'Undo only the single most recent file change')
    .option('--full', 'Also roll back files changed by terminal commands (reverts your own manual edits too)')
    .option('--dry-run', 'Show what would change without writing anything')
    .option('-y, --yes', 'Do not ask for confirmation')
    .action(async (taskId, options) => {
    const opts = { step: options.step, dryRun: options.dryRun, full: options.full };
    if (!options.dryRun && !options.yes) {
        const { buildUndoText } = await import('./reporting.js');
        const preview = buildUndoText(taskId, { ...opts, dryRun: true });
        printReport(preview.text, { title: 'Undo preview' });
        if (!(await confirmDestructive('Apply this rollback?'))) {
            console.log('Cancelled. Nothing was written.');
            process.exit(0);
        }
    }
    const ok = printUndo(taskId, { ...opts, dryRun: options.dryRun === true ? true : false });
    process.exit(ok ? 0 : 1);
});
program
    .command('mcp [action] [args...]')
    .description('Manage MCP servers (list, add, remove, grant, revoke) or run governed MCP stdio server (serve [--read-only])')
    .allowUnknownOption()
    .action(async (action, args) => {
    if (String(action || '').trim().toLowerCase() === 'serve') {
        const flagList = Array.isArray(args) ? args : [];
        const readOnly = flagList.includes('--read-only');
        const { runCausyneMcpServer } = await import('./mcp/mcpServer.js');
        await runCausyneMcpServer({ workspaceRoot: process.cwd(), readOnly });
        return;
    }
    const argv = action ? [action, ...(args || [])] : [];
    const result = await runCommand('mcp', argv, { surface: 'terminal' });
    console.log('\n' + result.output + '\n');
    process.exit(result.ok ? 0 : 1);
});
program
    .command('peers [action] [args...]')
    .description('Manage external ACP peer agents: detect, list, test, add, remove')
    .allowUnknownOption()
    .action(async (action, args) => {
    const argv = action ? [action, ...(args || [])] : [];
    const result = await runCommand('peers', argv, { surface: 'terminal' });
    console.log('\n' + result.output + '\n');
    process.exit(result.ok ? 0 : 1);
});
program
    .command('policy [action]')
    .description('Inspect or validate enterprise policy rules (causyne.policy.json): status (default), validate')
    .action(async (action) => {
    const argv = action ? [action] : [];
    const result = await runCommand('policy', argv, { surface: 'terminal' });
    console.log('\n' + (result.output || '') + '\n');
    process.exit(result.ok ? 0 : 1);
});
program
    .command('audit [action]')
    .description('Inspect, verify, prune, or export local security audit logs: recent (default), verify, prune, export')
    .option('-f, --format <format>', 'Export format: jsonl, csv, or ocsf', 'jsonl')
    .option('-n, --limit <count>', 'Maximum audit entries to include')
    .option('--days <count>', 'Include logs from the last N calendar days')
    .option('--event <name>', 'Filter entries by exact event name')
    .option('--tool <name>', 'Filter entries by exact tool name')
    .option('-o, --output <file>', 'Write exported audit log to a file inside the workspace')
    .action(async (action, options) => {
    const argv = [];
    if (action)
        argv.push(action);
    if (options.format)
        argv.push('--format', String(options.format));
    if (options.limit !== undefined)
        argv.push('--limit', String(options.limit));
    if (options.days !== undefined)
        argv.push('--days', String(options.days));
    if (options.event)
        argv.push('--event', String(options.event));
    if (options.tool)
        argv.push('--tool', String(options.tool));
    if (options.output)
        argv.push('--output', String(options.output));
    const result = await runCommand('audit', argv, { surface: 'terminal' });
    if (result.ok && result.raw) {
        process.stdout.write(result.output || '');
    }
    else {
        console.log('\n' + (result.output || '') + '\n');
    }
    process.exit(result.ok ? 0 : 1);
});
program
    .command('lsp [action] [args...]')
    .description('Language Server Protocol code intelligence: status (default), diagnostics, symbols, hover, definition')
    .action(async (action, args) => {
    const argv = action ? [action, ...(args || [])] : [];
    const result = await runCommand('lsp', argv, { surface: 'terminal' });
    console.log('\n' + (result.output || '') + '\n');
    process.exit(result.ok ? 0 : 1);
});
program
    .command('worktree [action] [args...]')
    .description('Manage isolated git worktrees: list (default), create, diff, merge, remove, prune')
    .allowUnknownOption()
    .action(async (action, args) => {
    const argv = action ? [action, ...(args || [])] : [];
    const result = await runCommand('worktree', argv, { surface: 'terminal' });
    console.log('\n' + (result.output || '') + '\n');
    process.exit(result.ok ? 0 : 1);
});
program
    .command('diff [file]')
    .description('Review structured working-tree or staged unified diffs')
    .option('--staged', 'Show staged index changes')
    .option('--stat', 'Show file-level diff stats only')
    .option('--ref <gitRef>', 'Compare working tree against a git ref')
    .action(async (file, options) => {
    const argv = [];
    if (file)
        argv.push(file);
    if (options.staged)
        argv.push('--staged');
    if (options.stat)
        argv.push('--stat');
    if (options.ref)
        argv.push('--ref', String(options.ref));
    const result = await runCommand('diff', argv, { surface: 'terminal' });
    console.log('\n' + (result.output || '') + '\n');
    process.exit(result.ok ? 0 : 1);
});
program
    .command('pr [action] [arg]')
    .description('Pull Request & CI helper: status (default), draft [baseBranch], logs [runId], comment --body <text>')
    .option('--body <text>', 'Comment body text for `causyne pr comment`')
    .action(async (action, arg, options) => {
    if (String(action || '').trim().toLowerCase() === 'comment') {
        const { postPrComment } = await import('./prWorkflow.js');
        const bodyText = typeof options?.body === 'string' && options.body.trim() ? options.body : (arg || '');
        const res = postPrComment(process.cwd(), bodyText);
        console.log(res.output);
        process.exit(res.ok ? 0 : 1);
    }
    const argv = [];
    if (action)
        argv.push(action);
    if (arg)
        argv.push(arg);
    const result = await runCommand('pr', argv, { surface: 'terminal' });
    console.log('\n' + (result.output || '') + '\n');
    process.exit(result.ok ? 0 : 1);
});
program
    .command('rules')
    .description('Show hierarchical project instructions loaded from CAUSYNE.md, AGENTS.md, CLAUDE.md, and .causyne/rules/')
    .action(async () => {
    const result = await runCommand('rules', [], { surface: 'terminal' });
    console.log('\n' + (result.output || '') + '\n');
    process.exit(result.ok ? 0 : 1);
});
program
    .command('map [focusFiles...]')
    .description('Render a PageRank-ranked repository symbol and dependency architecture map')
    .option('--chars <count>', 'Maximum output length in characters', '6000')
    .action(async (focusFiles, options) => {
    const argv = ['--chars', String(options.chars ?? '6000'), ...(focusFiles || [])];
    const result = await runCommand('map', argv, { surface: 'terminal' });
    console.log('\n' + (result.output || '') + '\n');
    process.exit(result.ok ? 0 : 1);
});
program
    .command('eval')
    .description('Run the reproducible Causyne coding & governance benchmark suite (or --live against a real model)')
    .option('--json', 'Emit machine-readable JSON scorecard')
    .option('--live', 'Run live-model solver tasks against the configured or specified provider/model')
    .option('--provider <name>', 'Provider override for --live evaluation')
    .option('--model <name>', 'Model override for --live evaluation')
    .action(async (options) => {
    if (options.live) {
        const { runCodingEvalSuite, createLiveEvalSolver, formatEvalScorecard } = await import('./benchmarks/codingEval.js');
        const solver = createLiveEvalSolver({
            provider: typeof options.provider === 'string' ? options.provider : undefined,
            model: typeof options.model === 'string' ? options.model : undefined
        });
        const scorecard = await runCodingEvalSuite({ solver });
        if (options.json) {
            process.stdout.write(`${JSON.stringify(scorecard, null, 2)}\n`);
        }
        else {
            console.log('\n' + formatEvalScorecard(scorecard) + '\n');
        }
        process.exit(scorecard.passedTasks === scorecard.totalTasks ? 0 : 1);
    }
    const argv = options.json ? ['--json'] : [];
    const result = await runCommand('eval', argv, { surface: 'terminal' });
    if (result.ok && result.raw) {
        process.stdout.write((result.output || '') + '\n');
    }
    else {
        console.log('\n' + (result.output || '') + '\n');
    }
    process.exit(result.ok ? 0 : 1);
});
program
    .command('continuum [action] [args...]')
    .alias('resume')
    .description('Cross-agent session extraction & resumption (Antigravity, OpenCode, Codex, Claude Code)')
    .allowUnknownOption()
    .action(async (action, args) => {
    const argv = action ? [action, ...(args || [])] : [];
    const result = await runCommand('continuum', argv, { surface: 'terminal' });
    console.log('\n' + (result.output || '') + '\n');
    process.exit(result.ok ? 0 : 1);
});
program
    .command('exec <command>')
    .description('Quick execute a command using the agent terminal')
    .action(async (command) => {
    await execCommand(command);
});
program
    .command('acp')
    .description('Start Causyne as an Agent Client Protocol (ACP) server over stdio')
    .action(async () => {
    const { AcpServer } = await import('./acp/server.js');
    const server = new AcpServer({
        input: process.stdin,
        output: process.stdout,
        agentVersion: getPackageVersion()
    });
    server.start();
});
program
    .command('remote [action] [arg]', { hidden: true })
    .description('Zero-knowledge remote access for paired Causyne mobile clients (currently disabled on hold)')
    .option('-d, --workspace <dir>', 'Workspace root directory', process.cwd())
    .option('--relay-url <url>', 'Blind relay WebSocket URL (default: wss://relay.causyne.com)')
    .option('--no-relay', 'Disable blind relay and listen on local LAN/Tailscale only')
    .option('--lan-host <host>', 'LAN/Tailscale bind address (default: 0.0.0.0)')
    .option('--lan-port <port>', 'LAN WebSocket port (default: ephemeral)')
    .option('--role <role>', 'Paired device role (default: operator): owner, operator, or viewer')
    .option('--ttl <seconds>', 'Pairing QR token lifetime in seconds (default: 300)')
    .option('--all', 'Revoke all paired devices (used with revoke)')
    .option('--json', 'Emit JSON output for status and devices')
    .action(async (action, arg, options) => {
    const { REMOTE_COMPANION_ENABLED, REMOTE_HOLD_NOTICE, runRemoteCliCommand } = await import('./remote/remoteCli.js');
    if (!REMOTE_COMPANION_ENABLED) {
        console.log(REMOTE_HOLD_NOTICE);
        process.exit(1);
    }
    const parsedPort = options.lanPort !== undefined ? Number(options.lanPort) : undefined;
    const parsedTtl = options.ttl !== undefined ? Number(options.ttl) : undefined;
    const result = await runRemoteCliCommand(action, arg, {
        workspace: options.workspace ? resolveUserPath(String(options.workspace)) : undefined,
        relayUrl: typeof options.relayUrl === 'string' ? options.relayUrl : undefined,
        noRelay: options.relay === false,
        lanHost: typeof options.lanHost === 'string' ? options.lanHost : undefined,
        lanPort: Number.isInteger(parsedPort) ? parsedPort : undefined,
        role: typeof options.role === 'string' ? options.role : undefined,
        ttlSeconds: Number.isFinite(parsedTtl) ? parsedTtl : undefined,
        all: Boolean(options.all),
        json: Boolean(options.json),
        version: getPackageVersion()
    });
    console.log(result.output);
    process.exit(result.ok ? 0 : 1);
});
program
    .command('browser-mcp')
    .description('Start Causyne Shared Browser MCP server over stdio for ACP peers')
    .option('-d, --workspace <dir>', 'Workspace root directory', process.cwd())
    .action(async (options) => {
    const { startBrowserMcpStdioServer } = await import('./web/skybridgeBrowserMcp.js');
    const workspaceRoot = resolveUserPath(String(options.workspace || process.cwd()));
    await startBrowserMcpStdioServer({
        workspaceRoot,
        version: getPackageVersion()
    });
});
program.on('command:*', function () {
    console.error('Invalid command: %s\nSee --help for a list of available commands.', program.args.join(' '));
    process.exit(1);
});
const invocation = resolveInvocation(process.argv);
if (invocation.isBareRoot) {
    if (!process.stdout.isTTY) {
        program.outputHelp();
        process.exit(0);
    }
    announceDevEmulator(invocation.rootOptions.includes('--dev-emulator'));
    chatMode({ home: true }).catch((e) => {
        const detail = e instanceof Error && e.stack ? e.stack : String(e);
        console.error(redactProviderSecrets(detail));
        process.exit(1);
    });
}
else {
    await program.parseAsync(process.argv);
}

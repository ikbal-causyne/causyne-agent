// Sovereign Slash-Command Registry — one table for the local terminal.
//
// WHY ONE TABLE
// Commands are declared once and rendered by the terminal chat and completion
// UI, so help, parsing and execution cannot drift apart.
//
// WHAT A COMMAND IS
// A thin, synchronous-ish surface over capability that already exists in the
// local harness. /clear is memoryManager.clearHistory(), /stop is the abort controller,
// /undo is src/checkpoints.js. Nothing here reimplements behaviour; it exposes it.
//
// ZERO-MALWARE: pure JS over existing modules. No shell, no dependency, no eval.
import { COMPILED_SKILLS } from './compiledSkills.js';
import { readCompiledSkill, listCompiledSkills, invalidateUserSkills, userSkillProblems } from './skillsManager.js';
import { userSkillsRoot, parseSkillId, writeUserSkill, deleteUserSkill, skillTemplate } from './userSkills.js';
import { buildContextText, buildUsageText, buildCheckpointsText, buildUndoText, buildStatusText } from './reporting.js';
import { loadConfig, saveConfig } from './config.js';
import { getDefaultPermissionPreset, getPermissionPresetDescriptor, normalizePermissionPreset, setDefaultPermissionPreset } from './permissionPresets.js';
import { resolveAvailableModels, getCuratedModels, getLiveAntigravityModels, getModelVariantsForPeer, getAvailableProvidersOverview, resolveAvailableProvidersOverview, pickDefaultPeerModel } from './dynamicCatalogue.js';
import { DEFAULT_MODEL_BY_PROVIDER, PEER_MODEL_CATALOGUE } from './modelCatalogue.js';
import { isAcpProvider } from './providers/acp.js';
import { formatRedactedProviderErrorReport, getRecentProviderDiagnostics } from './providers/byokHttp.js';
import { formatByokProbeReport, runZeroSpendByokProbe } from './verification/byokSmokeProbe.js';
import { listSessions, getActiveSessionId, renameSession, getSession } from './sessionStore.js';
import { serverStatus, grantServer, revokeServer, addServer, removeServer, connectServer, disconnectServer, refreshServer } from './mcp/mcpRegistry.js';
import { analyzeFiles, formatFindings } from './slopDetector.js';
import * as designPalettesMod from './designPalettes.js';
const { suggestMovements, formatMovementBrief, DESIGN_MOVEMENTS } = designPalettesMod;
import { loadPeerProfiles, addPeerProfile, removePeerProfile, listAllPeers, getPeerProfile } from './acp/peerProfiles.js';
import { detectAllPeers, testPeerHandshake, BUILTIN_PEER_PRESETS } from './acp/agentCatalog.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runCopyCommand, runPasteCommand } from './tui/chatboxClipboard.js';
import { loadLocalImageAttachment, formatByteSize } from './tui/clipboardImage.js';
import { getPackageVersion } from './version.js';
import { checkForUpdate, readUpdateNotice, runSelfUpdate } from './autoUpdate.js';
import { listGroups } from './checkpoints.js';
import * as pluginManagerMod from './plugins/pluginManager.js';
const listPlugins = pluginManagerMod.listPlugins;
import { getOpenRouterStatus, startLoopbackAuth, saveOpenRouterKey, disconnectOpenRouter, setOpenRouterDataCollection, buildAuthorizationUrl, generatePkceCodes } from './auth/openrouterAuth.js';
import { isPhysicalPathAllowed, realpathNative } from './agent/workspaceBoundary.js';
import { isBlockedWorkspaceRoot } from './sandboxPolicy.js';
import { isCredentialPath } from './sandbox.js';
import { atomicWriteSecretFileSync } from './configVault.js';
import { redactProviderSecrets, redactTextSecrets } from './providers/byokHttp.js';
import { safeDisplay } from './tui/text.js';
import { formatEnterprisePolicyReport, loadEnterprisePolicy } from './enterprisePolicy.js';
import { auditLog, formatAuditExport } from './auditLog.js';
import { probeOsSandbox, resolveOsSandboxMode } from './tools/osSandbox.js';
import { probeOsKeychain, resolveKeychainMode } from './osKeychain.js';
import { detectZeroCostProviders } from './zeroCostRouting.js';
import { assertSafeWorkspaceOutput, atomicWriteFileSafe } from './tools/toolPathSafety.js';
import { sanitizeSubprocessEnv } from './tools/subprocessEnv.js';
import { formatLspStatusReport, lspCodeIntel } from './tools/lspCodeIntel.js';
import { createWorktree, inspectWorktreeDiff, listWorktrees, mergeWorktree, pruneManagedWorktrees, removeWorktree } from './worktreeManager.js';
import { collectWorkingTreeDiff, renderDiffReview } from './diffReview.js';
import { fetchFailedCiLogs, formatPrStatusReport, inspectPrStatus, preparePrDraft } from './prWorkflow.js';
import { formatEvalScorecard, runCodingEvalSuite } from './benchmarks/codingEval.js';
import { formatProjectRulesReport } from './projectInstructions.js';
import { deleteCausyneMemories, readPersonalizationOverview, saveMemoryPreferences, savePersonalizationInstructions } from './personalization.js';
import { buildRepoMap } from './codebase/repoMap.js';
import { backgroundTaskManager } from './backgroundTasks.js';
import { resolveModelVariants, matchVariantOption, normalizeVariantToken } from './modelVariants.js';
import { launchGuiServer, getGuiServerStatus, stopGuiServer } from './web/guiLauncher.js';
import { launchGameStudio, getGameStudioStatus, stopGameStudio } from './game/gameLauncher.js';
import { defaultGameManifestUrl, installGameStudio, locateGameStudio } from './game/gameProvisioner.js';
export const SCOPES = ['local'];
function ok(output, extra = {}) {
    return { ok: true, output, ...extra };
}
function fail(output) {
    return { ok: false, output };
}
function errMsg(err) {
    return err instanceof Error ? err.message : String(err);
}
function runGitCommand(args, cwd) {
    const env = {
        ...sanitizeSubprocessEnv(process.env),
        GIT_TERMINAL_PROMPT: '0'
    };
    delete env.GIT_EXTERNAL_DIFF;
    delete env.GIT_PAGER;
    delete env.GIT_EDITOR;
    delete env.GIT_SSH_COMMAND;
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env
    });
}
async function resetStandingApprovals(context) {
    const { revokeAllAlways } = await import('./approvalGrants.js');
    revokeAllAlways();
    if (context.loop && typeof context.loop.resetApprovalScope === 'function') {
        context.loop.resetApprovalScope();
    }
}
function resolveActiveVariantSpec(config, ctx = {}) {
    const provider = String(config.provider || '').trim();
    const model = String(config.model || '').trim();
    const liveAcpVariant = typeof ctx.loop?.llm?.getLiveVariantOption === 'function'
        ? ctx.loop.llm.getLiveVariantOption()
        : null;
    let ollamaSupportsThinking = null;
    if (provider.toLowerCase() === 'ollama' && ctx.loop?.llm) {
        const metaCache = ctx.loop.llm._modelMetaCache;
        const cachedMeta = metaCache?.get(model);
        if (cachedMeta && typeof cachedMeta.supportsThinking === 'boolean') {
            ollamaSupportsThinking = cachedMeta.supportsThinking;
        }
    }
    const providerLower = provider.toLowerCase();
    const liveAgyModels = (providerLower.includes('antigravity') || providerLower === 'agy')
        ? getLiveAntigravityModels(config)
        : undefined;
    const peerModelVariants = isAcpProvider(provider)
        ? getModelVariantsForPeer(provider, model, config)
        : undefined;
    return resolveModelVariants({
        provider,
        model,
        currentVariant: typeof config.reasoningEffort === 'string' ? config.reasoningEffort : null,
        liveAcpVariant,
        peerModelVariants,
        ollamaSupportsThinking,
        availableAgyModels: liveAgyModels && liveAgyModels.length > 0 ? liveAgyModels : undefined
    });
}
function formatVariantStatusReport(spec) {
    const sourceLabels = {
        acp_live: 'ACP peer live configOptions',
        peer_catalogue: 'ACP peer published catalogue',
        agy_models: 'Antigravity live sibling models',
        ollama_live: 'Ollama local capabilities',
        model_family: 'Model capability registry',
        none: 'Not tunable'
    };
    const lines = [
        `Provider        : ${safeDisplay(spec.provider || 'none')}`,
        `Model           : ${safeDisplay(spec.model || 'none')}`,
        `Detection       : ${sourceLabels[spec.source]}`,
        `Active Variant  : ${safeDisplay(spec.currentVariant || (spec.defaultVariant ? `auto (${spec.defaultVariant})` : 'default'))}`
    ];
    if (spec.supported && spec.options.length > 0) {
        lines.push('');
        lines.push('Supported Variants:');
        for (const opt of spec.options) {
            const isActive = Boolean(spec.currentVariant && opt.id.toLowerCase() === spec.currentVariant.toLowerCase());
            const marker = isActive ? '●' : '○';
            lines.push(`  ${marker} ${safeDisplay(opt.id).padEnd(10)} ${safeDisplay(opt.label)} — ${safeDisplay(opt.description)}`);
        }
        lines.push('');
        lines.push('Usage: /variant <level> | /variant auto');
        if (spec.note)
            lines.push(`Note: ${safeDisplay(spec.note)}`);
    }
    else {
        lines.push('');
        lines.push(`Info: ${safeDisplay(spec.note)}`);
    }
    return lines.join('\n');
}
async function applySelectedVariant(rawChoice, spec, config, ctx = {}) {
    const norm = normalizeVariantToken(rawChoice);
    if (norm === 'auto') {
        delete config.reasoningEffort;
        delete config.reasoningBudgetTokens;
        saveConfig(config);
        const liveAcp = typeof ctx.loop?.llm?.getLiveVariantOption === 'function'
            ? ctx.loop.llm.getLiveVariantOption()
            : null;
        if (liveAcp
            && Array.isArray(liveAcp.options)
            && liveAcp.options.some((opt) => String(opt?.value || '').toLowerCase() === 'default')
            && typeof ctx.loop?.llm?.applyVariant === 'function') {
            await ctx.loop.llm.applyVariant('default', liveAcp.configOptionId || spec.acpConfigId);
        }
        if (ctx.loop) {
            ctx.loop.config = loadConfig();
            if (typeof ctx.loop.updateTierLimits === 'function') {
                ctx.loop.updateTierLimits();
            }
        }
        if (ctx.prompt) {
            if (typeof ctx.prompt.updateModel === 'function') {
                ctx.prompt.updateModel(config.provider || spec.provider, config.model || spec.model, '');
            }
            else {
                ctx.prompt.renderer?.status?.setSession?.({ variant: '' });
                ctx.prompt.surface?.setSessionInfo?.({ variant: '' });
                ctx.prompt.scheduleDraw?.();
            }
        }
        return ok(`Reasoning variant reset to model default${spec.defaultVariant ? ` (${safeDisplay(spec.defaultVariant)})` : ''} for ${safeDisplay(spec.provider)} / ${safeDisplay(spec.model)}.`, { effect: 'inline' });
    }
    if (!spec.supported || spec.options.length === 0) {
        return fail(`${safeDisplay(spec.provider || 'Active provider')} / ${safeDisplay(spec.model || 'active model')} does not expose tunable reasoning variants.\n${safeDisplay(spec.note)}`);
    }
    const matched = matchVariantOption(spec, rawChoice);
    if (!matched) {
        const allowed = spec.options.map((o) => o.id).join(', ');
        return fail(`Variant "${safeDisplay(rawChoice)}" is not supported by ${safeDisplay(spec.model || spec.provider)}.\nSupported variants: ${allowed}, auto`);
    }
    const modelChanged = Boolean(matched.targetModelId && matched.targetModelId !== config.model);
    if (matched.targetModelId) {
        config.model = matched.targetModelId;
    }
    if (spec.source === 'agy_models') {
        delete config.reasoningEffort;
        delete config.reasoningBudgetTokens;
    }
    else {
        config.reasoningEffort = matched.id;
    }
    saveConfig(config);
    const displayedVariant = spec.source === 'agy_models' ? '' : matched.id;
    let liveSynced = false;
    if (typeof ctx.loop?.llm?.applyVariant === 'function' && !modelChanged) {
        liveSynced = Boolean(await ctx.loop.llm.applyVariant(matched.id, matched.acpConfigId));
        if (ctx.loop) {
            ctx.loop.config = loadConfig();
        }
    }
    else if (ctx.loop) {
        ctx.loop.config = loadConfig();
        if (typeof ctx.loop.updateTierLimits === 'function') {
            ctx.loop.updateTierLimits();
        }
    }
    if (ctx.prompt) {
        if (typeof ctx.prompt.updateModel === 'function') {
            ctx.prompt.updateModel(config.provider || spec.provider, config.model || spec.model, displayedVariant);
        }
        else if (ctx.prompt.renderer?.status) {
            ctx.prompt.renderer.status.setSession({
                provider: config.provider || spec.provider,
                model: config.model || spec.model,
                variant: displayedVariant
            });
            ctx.prompt.surface?.setSessionInfo?.({
                provider: config.provider || spec.provider,
                model: config.model || spec.model,
                variant: displayedVariant
            });
            if (typeof ctx.prompt.scheduleDraw === 'function')
                ctx.prompt.scheduleDraw();
        }
    }
    const syncNote = liveSynced
        ? ' (applied live to active ACP session)'
        : (modelChanged ? ` (switched model to ${safeDisplay(config.model)})` : '');
    return ok(`Variant set to ${safeDisplay(matched.label)} (${safeDisplay(matched.id)}) for ${safeDisplay(spec.provider)} / ${safeDisplay(config.model || spec.model)}${syncNote}.`, { effect: 'inline' });
}
// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------
export const COMMANDS = [
    {
        name: 'setup', aliases: ['config', 'connect'], scope: 'local', usage: '/setup',
        description: 'Configure provider, endpoint, model and autonomy',
        run: async (_argv, ctx) => {
            if (!ctx.prompt)
                return ok('Run causyne setup in an interactive terminal.');
            const { configureInPrompt } = await import('./tui/home.js');
            const result = await configureInPrompt(ctx.prompt, { loadConfig, saveConfig });
            if (result) {
                const fresh = loadConfig();
                if (ctx.loop) {
                    ctx.loop.config = fresh;
                    if (typeof ctx.loop.updateTierLimits === 'function') {
                        ctx.loop.updateTierLimits();
                    }
                }
                const nextVariant = typeof fresh.reasoningEffort === 'string' ? fresh.reasoningEffort : '';
                if (typeof ctx.prompt.updateModel === 'function') {
                    ctx.prompt.updateModel(fresh.provider || result.provider, fresh.model || result.model, nextVariant);
                }
                else {
                    ctx.prompt.renderer?.status?.setSession?.({
                        provider: fresh.provider || result.provider,
                        model: fresh.model || result.model,
                        variant: nextVariant
                    });
                    ctx.prompt.surface?.setSessionInfo?.({
                        provider: fresh.provider || result.provider,
                        model: fresh.model || result.model,
                        variant: nextVariant,
                        autonomyMode: fresh.autonomyMode
                    });
                    ctx.prompt.scheduleDraw?.();
                }
            }
            return ok(result ? `Saved ${result.provider} / ${result.model}. Connection has not been tested.` : 'Cancelled. Nothing was changed.');
        }
    },
    {
        name: 'help',
        aliases: ['?', 'commands'],
        scope: 'local',
        usage: '/help [command]',
        description: 'List the available commands',
        dialogTitle: 'Commands',
        complete: () => {
            return listCommands('terminal').map((c) => ({
                value: c.name,
                label: c.name,
                description: c.description
            }));
        },
        run: (argv, ctx) => {
            const [wanted] = argv;
            if (wanted) {
                const command = resolveCommand(wanted);
                if (!command)
                    return fail(`No command named "${safeDisplay(wanted)}". Try /help.`);
                const aliases = command.aliases?.length ? `\n  aliases : ${command.aliases.map(a => '/' + a).join(', ')}` : '';
                return ok(`${command.usage}\n  ${command.description}${aliases}`);
            }
            const visible = listCommands(ctx.surface);
            const width = visible.reduce((max, c) => Math.max(max, c.usage.length), 0);
            const lines = ['Commands', ''];
            for (const command of visible) {
                lines.push(`  ${command.usage.padEnd(width)}  ${command.description}`);
            }
            lines.push('');
            lines.push('Anything not starting with / is sent to the agent as a task.');
            return ok(lines.join('\n'));
        }
    },
    {
        name: 'cd',
        aliases: ['cwd', 'workspace'],
        scope: 'local',
        usage: '/cd [directory]',
        description: 'View or change active working directory and project focus',
        complete: () => {
            try {
                const entries = fs.readdirSync(process.cwd(), { withFileTypes: true });
                return entries
                    .filter(e => e.isDirectory() && !e.name.startsWith('.'))
                    .map(e => ({
                    value: e.name.includes(' ') ? `"${e.name}"` : e.name,
                    label: e.name + '/',
                    description: 'directory'
                }));
            }
            catch (e) {
                return [];
            }
        },
        run: async (argv, ctx) => {
            const activeDir = typeof ctx.workspaceRoot === 'string' && ctx.workspaceRoot
                ? ctx.workspaceRoot
                : (typeof ctx.cwd === 'string' && ctx.cwd ? ctx.cwd : process.cwd());
            const target = argv.join(' ').trim().replace(/^["']|["']$/g, '');
            if (!target) {
                return ok(`Current working directory: ${safeDisplay(activeDir)}`);
            }
            if (ctx.allowChdir === false) {
                return fail('Changing the server working directory via /cd is disabled in Web Studio and remote sessions. Switch workspaces from the workspace selector instead.');
            }
            if (target.includes('\0')) {
                return fail('Invalid directory path.');
            }
            const expanded = target === '~'
                ? os.homedir()
                : (target.startsWith('~/') || target.startsWith('~\\') ? path.join(os.homedir(), target.slice(2)) : target);
            const resolved = path.resolve(activeDir, expanded);
            let stat;
            try {
                stat = fs.statSync(resolved);
            }
            catch {
                return fail(`Directory not found: ${safeDisplay(resolved)}`);
            }
            if (!stat.isDirectory()) {
                return fail(`Not a directory: ${safeDisplay(resolved)}`);
            }
            // Do not mutate the existing AgentLoop: its workspaceRoot, Sandbox,
            // MemoryManager and loaded session belong to the previous workspace.
            // The chat controller rebuilds the loop after this explicit command.
            let canonicalRoot;
            try {
                canonicalRoot = realpathNative(resolved);
                if (isBlockedWorkspaceRoot(canonicalRoot)) {
                    return fail(`Refusing to switch workspace into blocked system directory: ${safeDisplay(canonicalRoot)}`);
                }
                process.chdir(canonicalRoot);
            }
            catch (err) {
                return fail(`Cannot switch to ${safeDisplay(resolved)}: ${errMsg(err)}`);
            }
            if (ctx.prompt && typeof ctx.prompt.setWorkingRoot === 'function') {
                ctx.prompt.setWorkingRoot(canonicalRoot);
            }
            return ok(`Working directory changed to: ${canonicalRoot}`, {
                effect: 'workspace-changed', workspaceRoot: canonicalRoot
            });
        }
    },
    {
        name: 'skill',
        scope: 'local',
        usage: '/skill new <domain>/<name> | /skill edit <domain>/<name> | /skill rm <domain>/<name> | /skill mine',
        description: 'Create, edit or remove your own skills',
        // Only the ACTIONS. This used to append the user's skill ids too, but a
        // skill id is the second argument (`/skill rm team/x`) and completion only
        // reaches the first — so accepting one produced `/skill team/x` and an
        // "Unknown action" error. Offering something in a position where it cannot
        // work is worse than offering nothing.
        complete: () => {
            const mine = listCompiledSkills().filter((skill) => skill.source === 'user');
            return [
                { value: 'new', label: 'new', description: 'scaffold a new skill you own' },
                { value: 'mine', label: 'mine', description: `list your own skills (${mine.length})` },
                { value: 'edit', label: 'edit', description: 'show where one of your skills lives' },
                { value: 'rm', label: 'rm', description: 'remove one of your skills' }
            ];
        },
        run: (argv) => {
            const [action, target, ...rest] = argv;
            const mine = () => listCompiledSkills().filter((skill) => skill.source === 'user');
            if (rest.length > 0) {
                return fail(`/skill takes at most one target. Ignored: ${JSON.stringify(rest.join(' '))}\n`
                    + 'A skill name is one word: lowercase letters, digits and hyphens.');
            }
            if (action === 'clear' || action === 'off' || action === 'reset') {
                return { ok: true, effect: 'clear-skill', output: 'Active skill cleared.' };
            }
            if (!action || (action === 'new' && !target) || action === 'create') {
                return { ok: true, effect: 'create-skill' };
            }
            if (action === 'mine' || action === 'list') {
                const own = mine();
                const problems = userSkillProblems();
                const lines = [`Your own skills (${own.length})`, ''];
                if (own.length === 0) {
                    lines.push(`  none yet — ${userSkillsRoot()}`);
                    lines.push('');
                    lines.push('  /skill new <domain>/<name>   scaffold one');
                    lines.push('  or ask Causyne to write one for you: "make me a skill for our release process"');
                }
                else {
                    for (const skill of own)
                        lines.push(`  ${skill.domain}/${skill.id} — ${skill.description}`);
                    lines.push('');
                    lines.push(`  stored in ${userSkillsRoot()}`);
                    lines.push('  yours shadow a compiled skill of the same id, so you can correct any of them');
                }
                if (problems.length > 0) {
                    lines.push('');
                    lines.push('Problems:');
                    for (const problem of problems)
                        lines.push(`  ${problem}`);
                }
                return ok(lines.join('\n'));
            }
            if (action === 'new') {
                const parsed = parseSkillId(target);
                if (parsed.error)
                    return fail(parsed.error);
                const domain = parsed.domain || '';
                const skillName = parsed.name || '';
                const written = writeUserSkill({
                    domain,
                    name: skillName,
                    content: skillTemplate(domain, skillName)
                });
                if (!written.ok)
                    return fail(written.error || 'Could not create skill.');
                invalidateUserSkills();
                return ok([
                    `Created ${parsed.domain}/${parsed.name}`,
                    '',
                    `  ${written.path}`,
                    '',
                    'Open it and fill in the workflow. Every step ends with a "Done when:" line you can',
                    'actually check, and the file closes with a Verification section — that is what makes',
                    'a skill a procedure rather than a note. The description decides when the agent reaches',
                    'for it, so write it as "what this does. Use when …".'
                ].join('\n'));
            }
            if (action === 'edit') {
                const parsed = parseSkillId(target);
                if (parsed.error)
                    return fail(parsed.error);
                const found = mine().find((s) => s.domain === parsed.domain && s.id === parsed.name);
                if (!found) {
                    return fail(`${target} is not one of your skills. /skill mine lists them, `
                        + `/skill new ${target} creates it.`);
                }
                return ok(`${target}\n\n  ${path.join(userSkillsRoot(), parsed.domain || '', parsed.name || '', 'SKILL.md')}`);
            }
            if (action === 'rm') {
                const parsed = parseSkillId(target);
                if (parsed.error)
                    return fail(parsed.error);
                const removed = deleteUserSkill(parsed.domain || '', parsed.name || '');
                if (!removed.ok)
                    return fail(removed.error || 'Could not remove skill.');
                invalidateUserSkills();
                return ok(`Removed ${target}`);
            }
            return fail(`Unknown action "${action}". Use new, edit, rm or mine.`);
        }
    },
    {
        name: 'skills',
        scope: 'local',
        usage: '/skills [domain | domain/skill [instruction] | domain/skill --show]',
        description: 'Run a skill on your task, browse the library, or read one with --show',
        /**
         * Argument suggestions, offered as the user types `/skills <prefix>`.
         *
         * The command owns its argument vocabulary and the prompt ranks and filters
         * candidates using the shared fuzzy scorer, so `/skills doc` reaches
         * `devops/docker-multi-stage-builds` by a basename-prefix match rather than
         * requiring the domain to be typed first.
         *
         * Domains are offered alongside skills because `/skills devops` is a valid
         * argument in its own right.
         */
        complete: () => {
            const skills = listCompiledSkills();
            const domains = [...new Set(skills.map((skill) => skill.domain))]
                .map((domain) => ({
                value: domain,
                label: domain,
                description: `${skills.filter((s) => s.domain === domain).length} skills`
            }));
            const base = [
                { value: 'clear', label: 'clear', description: 'clear the currently active skill' },
                ...domains
            ];
            return base.concat(skills.map((skill) => ({
                value: `${skill.domain}/${skill.id}`,
                // Rank against the skill id as well as the full path, so typing the
                // skill name alone finds it without knowing which domain it lives in.
                match: `${skill.domain}/${skill.id}`,
                label: `${skill.domain}/${skill.id}`,
                description: skill.description
            })));
        },
        run: (argv) => {
            const [target] = argv;
            if (target === 'clear' || target === 'off' || target === 'reset') {
                return { ok: true, effect: 'clear-skill', output: 'Active skill cleared.' };
            }
            if (!target) {
                const catalogue = listCompiledSkills();
                if (catalogue.length === 0)
                    return ok('No skills are compiled into this build.');
                // An interactive terminal browses; everything else reads. The picker is
                // fuzzy-searchable and truncates to its own pane, so a 100-skill library
                // stays usable and cannot overflow the terminal — the failure the flat
                // listing had at five skills, let alone a hundred.
                const summary = ['Compiled skills', ''];
                const byDomain = new Map();
                for (const skill of catalogue) {
                    if (!byDomain.has(skill.domain))
                        byDomain.set(skill.domain, []);
                    byDomain.get(skill.domain).push(skill);
                }
                for (const [domain, skills] of byDomain) {
                    summary.push(`  ${domain} (${skills.length})`);
                    for (const skill of skills) {
                        summary.push(`    ${domain}/${skill.id} — ${skill.description || skill.name || ''}`);
                    }
                }
                summary.push('');
                summary.push(`${catalogue.length} skills across ${byDomain.size} domains.`);
                summary.push('Read one with /skills <domain>/<skill>.');
                const pickerItems = [
                    {
                        domain: 'custom',
                        id: 'create',
                        name: '+ Create new skill...',
                        description: 'Author a new custom procedure with interactive wizard',
                        isCreateAction: true
                    },
                    ...catalogue
                ];
                return { ok: true, output: summary.join('\n'), effect: 'pick-skill', items: pickerItems };
            }
            if (target.includes('/')) {
                const separator = target.indexOf('/');
                const domain = target.slice(0, separator);
                const id = target.slice(separator + 1);
                const content = readCompiledSkill(domain, id);
                if (typeof content === 'string' && content.startsWith('Error:'))
                    return fail(content);
                // Everything after the skill id is the TASK.
                //
                // `/skills` used to take argv[0] and discard the rest, so
                // `/skills data/notebook-to-production please produksi ini` silently
                // threw away "please produksi ini" and printed the document instead.
                const instruction = argv.slice(1).join(' ').trim();
                // `--show` reads it as a document. Anything else RUNS it.
                if (instruction === '--show' || instruction === '-s') {
                    return ok(stripFrontmatter(content));
                }
                return {
                    ok: true,
                    effect: 'invoke-skill',
                    skill: { id: `${domain}/${id}`, content },
                    instruction,
                    output: `${domain}/${id}`
                };
            }
            if (/[\r\n\0]/.test(target)) {
                return fail('Invalid skill domain.');
            }
            const skills = Object.hasOwn(COMPILED_SKILLS, target) ? COMPILED_SKILLS[target] : undefined;
            if (!skills) {
                return fail(`No skill domain "${safeDisplay(target)}". Available: ${Object.keys(COMPILED_SKILLS).join(', ')}`);
            }
            const names = Object.keys(skills);
            if (names.length === 0)
                return ok(`Domain "${target}" has no compiled skills.`);
            const listing = [`${target} skills (${names.length})`, '',
                ...names.map(id => `  ${target}/${id} — ${skills[id]?.description || ''}`)].join('\n');
            // Trailing text after a DOMAIN means the user tried to invoke something.
            // A domain is not a skill, so it cannot be run — but silently listing and
            // discarding what they typed is the same failure the skill branch had.
            const extra = argv.slice(1).join(' ').trim();
            if (extra && extra !== '--show' && extra !== '-s') {
                return fail(`"${target}" is a domain, not a skill — there is nothing to run.\n`
                    + `Pick one of its skills and try again, for example:\n`
                    + `  /skills ${target}/${names[0]} ${extra}\n\n${listing}`);
            }
            return ok(listing);
        }
    },
    {
        name: 'undo',
        scope: 'local',
        usage: '/undo [taskId] [--step] [--full] [--apply]',
        description: "Preview rolling back the last task's file changes (--apply to write)",
        dialogTitle: 'Undo',
        complete: () => {
            try {
                const groups = listGroups(10);
                return [
                    { value: '--apply', label: '--apply', description: 'apply rollback directly to workspace' },
                    { value: '--step', label: '--step', description: 'roll back just the single last file change' },
                    { value: '--full', label: '--full', description: 'roll back entire workspace tree drift' },
                    ...groups.map((g) => ({
                        value: g.taskId,
                        label: g.taskId,
                        description: g.prompt ? `${g.prompt.slice(0, 36)} (${g.fileEntries.length} files)` : `${g.fileEntries.length} files`
                    }))
                ];
            }
            catch (e) {
                return [
                    { value: '--apply', label: '--apply', description: 'apply rollback directly' },
                    { value: '--step', label: '--step', description: 'roll back just the single last file change' }
                ];
            }
        },
        run: (argv, ctx = {}) => {
            const allowedFlags = new Set(['--apply', '--step', '--full']);
            const flags = new Set(argv.filter(a => a.startsWith('--')));
            for (const flag of flags) {
                if (!allowedFlags.has(flag)) {
                    return fail(`Unknown /undo flag "${safeDisplay(flag)}". Allowed flags: --apply, --step, --full.`);
                }
            }
            const taskId = argv.find(a => !a.startsWith('--'));
            if (taskId && /[\r\n\0]/.test(taskId)) {
                return fail('Invalid checkpoint task ID.');
            }
            // PREVIEW by default. Typing /undo used to restore files immediately —
            // no preview, no confirmation, and none of the running-task guard the
            // structured rollback flow has. A chat box is not a place where one word
            // should be able to overwrite a day's work, so the destructive form has
            // to be asked for by name.
            const apply = flags.has('--apply');
            const workspaceRoot = ctx.loop?.workspaceRoot || process.cwd();
            const { ok: succeeded, text } = buildUndoText(taskId, {
                step: flags.has('--step'),
                full: flags.has('--full'),
                dryRun: !apply,
                workspaceRoot
            });
            if (!succeeded)
                return fail(text);
            if (apply) {
                if (ctx.loop?.memoryManager && typeof ctx.loop.memoryManager.loadHistory === 'function') {
                    const rewoundMessages = ctx.loop.memoryManager.loadHistory();
                    ctx.loop.messages = rewoundMessages;
                    const renderer = ctx.prompt?.renderer || ctx.loop?.connection?.renderer;
                    if (renderer && typeof renderer.renderSessionHistory === 'function') {
                        renderer.renderSessionHistory(rewoundMessages, {
                            id: ctx.loop.memoryManager.sessionId,
                            title: ctx.loop.memoryManager.sessionTitle || 'Session',
                            messagesCount: rewoundMessages.length
                        });
                    }
                    if (ctx.prompt?.surface?.viewport && typeof ctx.prompt.surface.viewport.toBottom === 'function') {
                        ctx.prompt.surface.viewport.toBottom();
                    }
                }
                return ok(text, { effect: 'inline' });
            }
            return ok(`${text}\n\nNothing was written. Run the same command with --apply to restore these files.`);
        }
    },
    {
        name: 'print',
        scope: 'local',
        usage: '/print',
        description: 'Flush this session into the terminal scrollback and start the stage clean',
        run: (argv, ctx) => {
            // The Stage keeps the transcript in memory and paints a window of it, so
            // until you exit, nothing is in your terminal's own scrollback to grep,
            // copy or pipe. This is the way out without ending the session — and it
            // prints BEFORE clearing, because ctrl+L in a terminal leaves your history
            // behind and so must this.
            const surface = ctx && ctx.prompt && ctx.prompt.surface;
            if (!surface) {
                return ok('Nothing to flush: this session already prints straight into your terminal.');
            }
            const rows = surface.flushAndClear();
            return ok(`Printed ${rows} row${rows === 1 ? '' : 's'} into your terminal scrollback.`);
        }
    },
    {
        name: 'checkpoints',
        aliases: ['ck'],
        scope: 'local',
        usage: '/checkpoints [count]',
        description: 'List recent undo checkpoints',
        dialogTitle: 'Checkpoints',
        run: (argv) => {
            const parsed = parseInt(argv[0] || '', 10);
            const count = Number.isFinite(parsed) ? Math.max(1, Math.min(200, parsed)) : 15;
            return ok(buildCheckpointsText(count));
        }
    },
    {
        name: 'context',
        aliases: ['ctx'],
        scope: 'local',
        usage: '/context',
        description: 'Show what fills the context window',
        dialogTitle: 'Context',
        run: () => ok(buildContextText())
    },
    {
        name: 'usage',
        aliases: ['cost'],
        scope: 'local',
        usage: '/usage',
        description: 'Show token usage and estimated cost',
        dialogTitle: 'Usage',
        run: async (argv, ctx = {}) => {
            if (ctx.prompt && typeof ctx.prompt.toggleUsageCard === 'function') {
                await ctx.prompt.toggleUsageCard(ctx.loop);
                return ok('', { effect: 'silent' });
            }
            return ok(await buildUsageText());
        }
    },
    {
        name: 'diff',
        aliases: ['changes', 'git-diff'],
        scope: 'local',
        usage: '/diff [file] [--staged|staged] [--stat|stat] [--ref <git-ref>]',
        description: 'Inspect structured working-tree or staged unified diffs for the active workspace',
        dialogTitle: 'Diff Review',
        complete: () => [
            { value: '--staged', label: '--staged', description: 'show staged changes only (--cached)' },
            { value: '--stat', label: '--stat', description: 'show changed file summary statistics' }
        ],
        run: (argv, ctx = {}) => {
            const ws = ctx.loop?.workspaceRoot || process.cwd();
            let staged = false;
            let statOnly = false;
            let ref;
            let filePath;
            for (let i = 0; i < argv.length; i++) {
                const tok = argv[i] ?? '';
                const lower = tok.toLowerCase();
                if (lower === 'staged' || lower === '--staged' || lower === '--cached')
                    staged = true;
                else if (lower === 'stat' || lower === '--stat')
                    statOnly = true;
                else if (lower === '--ref')
                    ref = argv[++i];
                else if (lower.startsWith('--ref='))
                    ref = tok.slice('--ref='.length);
                else if (tok && !tok.startsWith('-') && !filePath)
                    filePath = tok;
            }
            try {
                const report = collectWorkingTreeDiff(ws, { staged, ref, filePath });
                return ok(renderDiffReview(report, { statOnly }));
            }
            catch (err) {
                return fail(`Could not inspect git diff: ${safeDisplay(errMsg(err))}`);
            }
        }
    },
    {
        name: 'plans',
        scope: 'local',
        usage: '/plans [import <json-file> | forget]',
        description: 'Inspect, pre-warm, or clear reusable task plans',
        dialogTitle: 'Plan cache',
        complete: () => [
            { value: 'import', label: 'import', description: 'import seed plans from a JSON file' },
            { value: 'forget', label: 'forget', description: 'clear all cached plans' }
        ],
        run: async (args = []) => {
            const cache = await import('./planCache.js');
            const verb = String(args[0] || '').toLowerCase();
            if (verb === 'forget') {
                const removed = cache.forgetPlans();
                return ok(`Forgot ${removed} cached plan${removed === 1 ? '' : 's'}.`);
            }
            if (verb === 'import') {
                const requested = args.slice(1).join(' ').trim();
                if (!requested)
                    return fail('Usage: /plans import <json-file>');
                if (requested.includes('\0'))
                    return fail('Invalid plan file path.');
                const expanded = requested === '~'
                    ? os.homedir()
                    : (requested.startsWith('~/') || requested.startsWith('~\\') ? path.join(os.homedir(), requested.slice(2)) : requested);
                const file = path.resolve(expanded);
                try {
                    const stat = fs.lstatSync(file);
                    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 1024 * 1024) {
                        return fail('Plan seed must be one regular JSON file (not a symlink) no larger than 1 MB.');
                    }
                    const outcome = cache.prewarmPlans(JSON.parse(fs.readFileSync(file, 'utf8')));
                    const detail = outcome.errors.length > 0 ? `\n${outcome.errors.join('\n')}` : '';
                    return outcome.accepted > 0
                        ? ok(`Imported ${outcome.accepted} plan${outcome.accepted === 1 ? '' : 's'}; rejected ${outcome.rejected}.${detail}`)
                        : fail(`No plans were imported.${detail}`);
                }
                catch (error) {
                    return fail(`Could not import plan seeds: ${errMsg(error)}`);
                }
            }
            const stats = cache.planStats();
            return ok([
                `${stats.count} cached plan${stats.count === 1 ? '' : 's'}`,
                `Hits: ${stats.hits}/${stats.lookups} (${(stats.hitRate * 100).toFixed(1)}%) — exact ${stats.exactHits}, fuzzy ${stats.fuzzyHits}`,
                `Average lookup: ${stats.averageLookupMs.toFixed(3)} ms; max ${stats.maxLookupMs.toFixed(3)} ms`,
                stats.disabled
                    ? `Lookup cooling down until ${new Date(stats.disabledUntil).toISOString()} after persistent misses.`
                    : 'Lookup active.',
                '',
                'Pre-warm with /plans import <json-file>. Clear with /plans forget.'
            ].join('\n'));
        }
    },
    {
        name: 'plugins',
        scope: 'local',
        usage: '/plugins [list | enable <name> | disable <name>]',
        description: 'Inspect or change trust for local plugins',
        dialogTitle: 'Plugins',
        complete: () => {
            try {
                const rows = listPlugins();
                return [
                    { value: 'list', label: 'list', description: 'list local plugins and trust status' },
                    ...rows.map((p) => ({
                        value: `enable ${p.name}`,
                        label: `enable ${p.name}`,
                        description: `enable plugin ${p.name}`
                    })),
                    ...rows.map((p) => ({
                        value: `disable ${p.name}`,
                        label: `disable ${p.name}`,
                        description: `disable plugin ${p.name}`
                    }))
                ];
            }
            catch (e) {
                return [
                    { value: 'list', label: 'list', description: 'list local plugins' },
                    { value: 'enable', label: 'enable', description: 'enable a local plugin' },
                    { value: 'disable', label: 'disable', description: 'disable a local plugin' }
                ];
            }
        },
        run: async (args = []) => {
            const manager = await import('./plugins/pluginManager.js');
            const verb = String(args[0] || '').toLowerCase();
            const name = String(args[1] || '');
            if (verb === 'enable') {
                if (!name)
                    return fail('Usage: /plugins enable <name>');
                const result = manager.enablePlugin(name);
                return result.ok
                    ? ok(`Enabled ${name} at manifest digest ${result.digest}. Changes will revoke trust automatically.`)
                    : fail(`Could not enable ${name}: ${result.error}`);
            }
            if (verb === 'disable') {
                if (!name)
                    return fail('Usage: /plugins disable <name>');
                const result = manager.disablePlugin(name);
                return result.ok ? ok(`Disabled ${name}.`) : fail(`Could not disable ${name}: ${result.error}`);
            }
            const rows = manager.listPlugins();
            if (rows.length === 0)
                return ok(`No local plugins. Plugin root: ${manager.PLUGIN_ROOT}`);
            return ok(rows.map((plugin) => {
                const state = plugin.invalid ? 'invalid' : plugin.modified ? 'modified; trust revoked' : plugin.enabled ? 'enabled' : 'disabled';
                const capabilities = Array.isArray(plugin.capabilities) && plugin.capabilities.length > 0
                    ? plugin.capabilities.join(', ')
                    : 'none';
                return `  ${plugin.name} ${plugin.version || ''} — ${state}; capabilities: ${capabilities}`;
            }).join('\n') + `\n\nPlugin root: ${manager.PLUGIN_ROOT}`);
        }
    },
    {
        name: 'new',
        aliases: ['new-session'],
        scope: 'local',
        usage: '/new',
        description: 'Start a new clean chat session in this workspace',
        dialogTitle: 'New Session',
        run: async (_args = [], context = {}) => {
            const store = await import('./sessionStore.js');
            const memory = context.loop && context.loop.memoryManager;
            const workspace = context.loop?.workspaceRoot || context.prompt?.root || process.cwd();
            const next = memory ? memory.startNewSession('Untitled') : store.createSession(workspace, 'Untitled', true);
            await resetStandingApprovals(context);
            if (context.loop) {
                context.loop.messages = [];
                context.loop.taskId = `cli_chat_${Date.now()}`;
                if (context.loop.tokenTracker && typeof context.loop.tokenTracker.reset === 'function') {
                    context.loop.tokenTracker.reset();
                }
            }
            const renderer = context.prompt?.renderer || context.loop?.connection?.renderer;
            if (renderer && typeof renderer.renderSessionHistory === 'function') {
                renderer.renderSessionHistory([], { id: next.id, title: next.title, messagesCount: 0 });
            }
            if (context.prompt?.surface?.viewport && typeof context.prompt.surface.viewport.toBottom === 'function') {
                context.prompt.surface.viewport.toBottom();
            }
            if (context.prompt?.editor?.clear) {
                context.prompt.editor.clear();
                if (typeof context.prompt.scheduleDraw === 'function')
                    context.prompt.scheduleDraw();
            }
            return ok(`Started new session: "${next.title}" (${next.id}).`, { effect: 'inline' });
        }
    },
    {
        name: 'sessions',
        aliases: ['session'],
        scope: 'local',
        usage: '/sessions [new | switch <id> | delete <id>]',
        description: 'List chat sessions, or switch to one',
        dialogTitle: 'Sessions',
        complete: () => {
            try {
                const rows = listSessions().slice(0, 15);
                return [
                    { value: 'new', label: 'new', description: 'start a fresh conversation in this workspace' },
                    ...rows.map((r) => ({
                        value: `switch ${r.id}`,
                        label: `switch ${r.id}`,
                        description: `${r.title} (${r.messageCount} msgs)`
                    }))
                ];
            }
            catch (e) {
                return [{ value: 'new', label: 'new', description: 'start a fresh conversation' }];
            }
        },
        run: async (args = [], context = {}) => {
            const store = await import('./sessionStore.js');
            const verb = String(args[0] || '').toLowerCase();
            const memory = context.loop && context.loop.memoryManager;
            const workspace = context.loop?.workspaceRoot || context.prompt?.root || process.cwd();
            // If interactive TUI prompt is available and no sub-arguments are given, open interactive picker modal
            if ((!args || args.length === 0 || (args.length === 1 && args[0] === '')) && context.prompt) {
                const { runInteractiveSessionPicker } = await import('./tui/sessionPicker.js');
                const message = await runInteractiveSessionPicker(context.prompt, {
                    loop: context.loop,
                    workspace
                });
                return ok(message, { effect: 'silent' });
            }
            if (verb === 'new') {
                const next = memory ? memory.startNewSession('Untitled') : store.createSession(workspace, 'Untitled', true);
                await resetStandingApprovals(context);
                if (context.loop) {
                    context.loop.messages = [];
                    context.loop.taskId = `cli_chat_${Date.now()}`;
                    if (context.loop.tokenTracker && typeof context.loop.tokenTracker.reset === 'function') {
                        context.loop.tokenTracker.reset();
                    }
                }
                if (context.prompt?.editor?.clear) {
                    context.prompt.editor.clear();
                    if (typeof context.prompt.scheduleDraw === 'function')
                        context.prompt.scheduleDraw();
                }
                return ok(`Started new session: "${next.title}" (${next.id}).`, { effect: 'inline' });
            }
            if (verb === 'switch' && args[1]) {
                const next = memory ? memory.useSession(args[1]) : store.switchSession(args[1]);
                if (!next)
                    return fail(`No session "${args[1]}".`);
                await resetStandingApprovals(context);
                const historyMessages = memory ? memory.loadHistory() : next.messages.filter((m) => m.role !== 'system');
                if (context.loop) {
                    context.loop.messages = historyMessages;
                    context.loop.taskId = `cli_chat_${Date.now()}`;
                    if (context.loop.tokenTracker && typeof context.loop.tokenTracker.reset === 'function') {
                        context.loop.tokenTracker.reset();
                    }
                }
                const renderer = context.prompt?.renderer || context.loop?.connection?.renderer;
                if (renderer && typeof renderer.renderSessionHistory === 'function') {
                    renderer.renderSessionHistory(historyMessages, {
                        id: next.id,
                        title: next.title,
                        messagesCount: next.messages.length
                    });
                }
                if (context.prompt?.surface?.viewport && typeof context.prompt.surface.viewport.toBottom === 'function') {
                    context.prompt.surface.viewport.toBottom();
                }
                if (context.prompt?.editor?.clear) {
                    context.prompt.editor.clear();
                    if (typeof context.prompt.scheduleDraw === 'function')
                        context.prompt.scheduleDraw();
                }
                return ok(`Switched to "${next.title}" (${next.messages.length} messages, ${next.id}).`, { effect: 'inline' });
            }
            if (verb === 'fork') {
                const sourceId = args[1] || (memory ? memory.sessionId : store.getActiveSessionId());
                if (!sourceId)
                    return fail('No session specified to fork.');
                const forked = memory && memory.sessionId === sourceId
                    ? memory.forkSession()
                    : store.forkSession(sourceId, { makeActive: true });
                if (!forked)
                    return fail(`Could not fork session "${sourceId}".`);
                // CRITICAL TRUST INVARIANT (Claude Code Architecture, p. 24):
                // Permissions and allowlists NEVER carry across forks.
                const { revokeAllAlways } = await import('./approvalGrants.js');
                revokeAllAlways();
                if (context.loop && typeof context.loop.resetApprovalScope === 'function') {
                    context.loop.resetApprovalScope();
                }
                const historyMessages = memory ? memory.loadHistory() : forked.messages.filter((m) => m.role !== 'system');
                if (context.loop) {
                    context.loop.messages = historyMessages;
                    context.loop.taskId = `cli_chat_${Date.now()}`;
                    if (context.loop.tokenTracker && typeof context.loop.tokenTracker.reset === 'function') {
                        context.loop.tokenTracker.reset();
                    }
                }
                const renderer = context.prompt?.renderer || context.loop?.connection?.renderer;
                if (renderer && typeof renderer.renderSessionHistory === 'function') {
                    renderer.renderSessionHistory(historyMessages, {
                        id: forked.id,
                        title: forked.title,
                        messagesCount: forked.messages.length
                    });
                }
                if (context.prompt?.surface?.viewport && typeof context.prompt.surface.viewport.toBottom === 'function') {
                    context.prompt.surface.viewport.toBottom();
                }
                if (context.prompt?.editor?.clear) {
                    context.prompt.editor.clear();
                    if (typeof context.prompt.scheduleDraw === 'function')
                        context.prompt.scheduleDraw();
                }
                return ok(`Forked session into "${forked.title}" (${forked.messages.length} messages, ${forked.id}).\nPermissions and standing approvals were reset; any gated actions will request authorization anew.`, { effect: 'inline' });
            }
            if (verb === 'delete' && args[1]) {
                return store.deleteSession(args[1]) ? ok(`Deleted session "${args[1]}".`) : fail(`No session "${args[1]}".`);
            }
            const rows = store.listSessions();
            if (rows.length === 0) {
                return ok('No sessions yet. This conversation becomes one as soon as you send something.');
            }
            const active = memory?.sessionId || store.getActiveSessionId();
            const { formatSessionsTextReport } = await import('./tui/sessionPicker.js');
            return ok(formatSessionsTextReport(rows, active, workspace), { effect: 'pick-session', items: rows, active });
        }
    },
    {
        name: 'fork',
        aliases: ['branch', 'fork-session'],
        scope: 'local',
        usage: '/fork [sessionId]',
        description: 'Fork the conversation into a new session without copying permissions',
        dialogTitle: 'Fork Session',
        complete: () => {
            try {
                const rows = listSessions().slice(0, 15);
                return rows.map((r) => ({
                    value: r.id,
                    label: r.id,
                    description: `${r.title} (${r.messageCount} msgs)`
                }));
            }
            catch (e) {
                return [];
            }
        },
        run: async (args = [], context = {}) => {
            const store = await import('./sessionStore.js');
            const { revokeAllAlways } = await import('./approvalGrants.js');
            const memory = context.loop && context.loop.memoryManager;
            const sourceId = args[0] || (memory ? memory.sessionId : store.getActiveSessionId());
            if (!sourceId) {
                return fail('No active or specified session to fork.');
            }
            const sourceSession = store.getSession(sourceId);
            if (!sourceSession) {
                return fail(`Session "${sourceId}" not found.`);
            }
            const forked = memory && memory.sessionId === sourceId
                ? memory.forkSession()
                : store.forkSession(sourceId, { makeActive: true });
            if (!forked) {
                return fail(`Could not fork session "${sourceId}".`);
            }
            // CRITICAL SECURITY INVARIANT (Claude Code Architecture, p. 24):
            // Permissions and allowlists MUST NOT be copied across the fork.
            revokeAllAlways();
            if (context.loop && typeof context.loop.resetApprovalScope === 'function') {
                context.loop.resetApprovalScope();
            }
            if (memory) {
                memory.session = forked;
            }
            const historyMessages = memory ? memory.loadHistory() : forked.messages.filter((m) => m.role !== 'system');
            if (context.loop) {
                context.loop.messages = historyMessages;
                context.loop.taskId = `cli_chat_${Date.now()}`;
                if (context.loop.tokenTracker && typeof context.loop.tokenTracker.reset === 'function') {
                    context.loop.tokenTracker.reset();
                }
            }
            const renderer = context.prompt?.renderer || context.loop?.connection?.renderer;
            if (renderer && typeof renderer.renderSessionHistory === 'function') {
                renderer.renderSessionHistory(historyMessages, {
                    id: forked.id,
                    title: forked.title,
                    messagesCount: forked.messages.length
                });
            }
            if (context.prompt?.surface?.viewport && typeof context.prompt.surface.viewport.toBottom === 'function') {
                context.prompt.surface.viewport.toBottom();
            }
            if (context.prompt?.editor?.clear) {
                context.prompt.editor.clear();
                if (typeof context.prompt.scheduleDraw === 'function')
                    context.prompt.scheduleDraw();
            }
            return ok(`Forked session "${sourceSession.title}" into "${forked.title}" (${forked.id}) with ${forked.messages.length} messages.\nPermissions and allowlists reset: tools will request approval anew.`, { effect: 'inline' });
        }
    },
    {
        name: 'continuum',
        aliases: ['resume'],
        scope: 'local',
        usage: '/continuum [list | read <id> | adopt <id>]',
        description: 'Cross-agent session extraction and resumption (Antigravity, OpenCode, Codex, Claude Code)',
        dialogTitle: 'Continuum',
        complete: () => [
            { value: 'list', label: 'list', description: 'scan and list cross-agent sessions' },
            { value: 'adopt', label: 'adopt', description: 'adopt and resume a peer agent session' },
            { value: 'read', label: 'read', description: 'preview transcript of a peer session' }
        ],
        run: async (args = [], context = {}) => {
            const { ContinuumScanner, adoptContinuumSession, runInteractiveContinuum, openContinuumPreview } = await import('./continuum/index.js');
            const verb = String(args[0] || '').toLowerCase();
            const targetId = args[1];
            // If interactive modal prompt is available and no subverb is passed
            if (!verb && context.prompt && typeof context.prompt.openLayer === 'function') {
                const resultText = await runInteractiveContinuum(context.prompt, {
                    loop: context.loop
                });
                return ok(resultText, { effect: 'silent' });
            }
            const scanner = context.scanner || new ContinuumScanner();
            if (verb === 'read' && targetId) {
                if (context.prompt && typeof context.prompt.openLayer === 'function') {
                    const opened = await openContinuumPreview(targetId, context.prompt, scanner);
                    if (opened)
                        return ok(`Displaying preview for ${targetId}.`);
                }
                const detail = await scanner.fetchSession(targetId);
                if (!detail)
                    return fail(`No peer session found with ID "${targetId}".`);
                const transcriptText = (Array.isArray(detail.messages) ? detail.messages : [])
                    .map((m) => `[${safeDisplay(String(m?.role || 'unknown').toUpperCase())}] ${safeDisplay(typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? ''))}`)
                    .join('\n\n');
                return ok(`=== ${safeDisplay(detail.title)} (${safeDisplay(detail.sourceLabel)}) ===\nWorkspace: ${safeDisplay(detail.workspacePath)}\n\n${transcriptText}`);
            }
            if (verb === 'adopt' && targetId) {
                const adoptRes = await adoptContinuumSession(targetId, {
                    scanner,
                    currentLoopMessages: context.loop?.messages
                });
                if (!adoptRes.ok)
                    return fail(adoptRes.error || `Failed to adopt session "${targetId}".`);
                await resetStandingApprovals(context);
                if (context.loop?.memoryManager) {
                    context.loop.memoryManager.useSession(adoptRes.sessionId);
                    if (typeof context.loop.memoryManager.loadHistory === 'function') {
                        context.loop.messages = context.loop.memoryManager.loadHistory();
                    }
                }
                return ok(`Successfully adopted session "${adoptRes.title}" from ${adoptRes.sourcePlatform.toUpperCase()} (${adoptRes.messageCount} messages compacted).\nActive Causyne session: ${adoptRes.sessionId}.`);
            }
            // Default or 'list':
            const sessions = await scanner.scanAllSessions({ limit: 40 });
            if (sessions.length === 0) {
                return ok('No peer agent sessions discovered across Antigravity, OpenCode, Codex, or Claude Code.');
            }
            const lines = sessions.map((s) => {
                const ts = typeof s.updatedAt === 'number' && Number.isFinite(s.updatedAt) ? s.updatedAt : Date.now();
                const when = new Date(ts).toISOString().slice(0, 16).replace('T', ' ');
                const ws = s.workspacePath ? safeDisplay(path.basename(s.workspacePath)) : '(default)';
                return `  [${safeDisplay(s.sourceLabel).padEnd(12)}] ${safeDisplay(s.id).padEnd(38)} ${when}  ${String(s.messageCount ?? 0).padStart(3)} msgs  ${ws}\n      ${safeDisplay(s.title)}`;
            });
            return ok(`Discovered ${sessions.length} cross-agent sessions:\n`
                + lines.join('\n')
                + '\n\nUsage:\n  /continuum                  — open interactive picker\n  /continuum adopt <id>       — adopt & resume session\n  /continuum read <id>        — preview full transcript');
        }
    },
    {
        name: 'cortex',
        aliases: ['memory', 'memories'],
        scope: 'local',
        usage: '/cortex [status | list | search <query> | on | off | tool-assisted on|off | forget <id|--workspace|all>]',
        description: 'Inspect, search, toggle, or clear Causyne & Cortex persistent memory',
        dialogTitle: 'Cortex Memory',
        complete: () => [
            { value: 'status', label: 'status', description: 'show memory controls, counts, and Cortex engine status' },
            { value: 'list', label: 'list', description: 'list recent memories stored for this workspace' },
            { value: 'search', label: 'search', description: 'semantic search across stored memories' },
            { value: 'on', label: 'on', description: 'enable Causyne memories for this project (add "global" for all)' },
            { value: 'off', label: 'off', description: 'disable Causyne memories for this project (add "global" for all)' },
            { value: 'tool-assisted on', label: 'tool-assisted on', description: 'allow memories from MCP/web tool-assisted chats' },
            { value: 'tool-assisted off', label: 'tool-assisted off', description: 'block memories from MCP/web tool-assisted chats' },
            { value: 'forget --workspace', label: 'forget --workspace', description: 'clear memories for the current workspace' },
            { value: 'forget all', label: 'forget all', description: 'clear all stored Causyne memories on this device' }
        ],
        run: async (argv, ctx = {}) => {
            const sub = String(argv[0] || 'status').trim().toLowerCase();
            const workspace = ctx.loop?.workspaceRoot || process.cwd();
            const invalidateLoop = () => {
                if (ctx.loop && 'staticContext' in ctx.loop) {
                    ctx.loop.staticContext = null;
                }
            };
            if (sub === 'on' || sub === 'enable' || sub === 'off' || sub === 'disable') {
                const enabled = sub === 'on' || sub === 'enable';
                const explicitScope = String(argv[1] || '').trim().toLowerCase();
                const scopeArg = explicitScope === 'global'
                    ? 'global'
                    : explicitScope === 'project'
                        ? 'project'
                        : (ctx.loop?.workspaceRoot ? 'project' : 'global');
                const policy = saveMemoryPreferences(workspace, scopeArg, { enabled });
                if (scopeArg === 'global') {
                    const config = loadConfig();
                    const prev = config.cortex && typeof config.cortex === 'object' ? config.cortex : {};
                    config.cortex = { ...prev, enabled };
                    saveConfig(config);
                }
                if (ctx.loop) {
                    ctx.loop.config = loadConfig();
                }
                invalidateLoop();
                return ok(`Causyne & Cortex memory (${scopeArg}) is now ${policy.enabled ? 'ENABLED' : 'DISABLED'}.`, { effect: 'inline' });
            }
            if (sub === 'tool-assisted' || sub === 'tool-memory') {
                const toggle = String(argv[1] || '').trim().toLowerCase();
                const scopeArg = String(argv[2] || 'project').trim().toLowerCase() === 'global' ? 'global' : 'project';
                if (toggle !== 'on' && toggle !== 'off') {
                    return fail('Usage: /memory tool-assisted on|off [project|global]');
                }
                const policy = saveMemoryPreferences(workspace, scopeArg, { allowToolAssisted: toggle === 'on' });
                invalidateLoop();
                return ok(`Tool-assisted chat memories (${scopeArg}) are now ${policy.allowToolAssisted ? 'ALLOWED' : 'BLOCKED'}.`, { effect: 'inline' });
            }
            if (sub === 'forget' && (String(argv[1] || '').trim().toLowerCase() === 'all' || String(argv[1] || '').trim().toLowerCase() === 'project')) {
                const delScope = String(argv[1] || '').trim().toLowerCase() === 'all' ? 'all' : 'project';
                const deleted = deleteCausyneMemories(workspace, delScope);
                invalidateLoop();
                return ok(`Deleted Causyne memories (${delScope}): ${deleted.factsRemoved} facts, ${deleted.observationsRemoved} observations, ${deleted.summariesRemoved} summaries removed.`);
            }
            const config = loadConfig();
            const enabled = config.cortex?.enabled !== false;
            let cortexDb;
            try {
                const mod = await import('./cortex/vectorDb.js');
                cortexDb = mod.cortexDb;
            }
            catch (e) {
                return fail(`Cortex memory backend could not be loaded: ${safeDisplay(errMsg(e))}`);
            }
            if (sub === 'status') {
                try {
                    const stats = await cortexDb.stats();
                    const byKindText = Array.isArray(stats.byKind) && stats.byKind.length > 0
                        ? stats.byKind.map((k) => `${safeDisplay(String(k.kind || 'general'))}: ${k.c}`).join(', ')
                        : 'none';
                    const newest = stats.newest
                        ? new Date(stats.newest).toISOString().slice(0, 16).replace('T', ' ')
                        : 'never';
                    return ok([
                        `Cortex Status   : ${enabled ? 'Enabled' : 'Disabled'}`,
                        `Engine          : ${safeDisplay(String(stats.engineType || 'native'))}`,
                        `Neural Vectors  : ${stats.isNeural ? 'Active' : 'Lexical fallback'}`,
                        `Stored Memories : ${stats.total} (${stats.distinct} distinct across ${stats.workspaces} workspace${stats.workspaces === 1 ? '' : 's'})`,
                        `Extended Store  : ${stats.episodicCount ?? 0} episodic, ${stats.factsCount ?? 0} durable facts`,
                        `Breakdown       : ${byKindText}`,
                        `Last Updated    : ${newest}`,
                        '',
                        'Commands: /cortex list | /cortex search <query> | /cortex on | /cortex off | /cortex forget <id|--workspace>'
                    ].join('\n'));
                }
                catch (e) {
                    return ok([
                        `Cortex Status   : ${enabled ? 'Enabled' : 'Disabled'}`,
                        `Store           : Not initialized (${safeDisplay(errMsg(e))})`
                    ].join('\n'));
                }
            }
            if (sub === 'list' || sub === 'ls') {
                const rows = await cortexDb.inventory({ workspace });
                if (!Array.isArray(rows) || rows.length === 0) {
                    return ok(`No Cortex memories stored for ${safeDisplay(path.basename(workspace) || workspace)}.`);
                }
                const preview = rows.slice(0, 20).map((r) => {
                    const snippet = safeDisplay(String(r.text || '').replace(/\s+/g, ' ').trim()).slice(0, 110);
                    return `  [${safeDisplay(String(r.kind || 'general')).padEnd(9)}] ${safeDisplay(String(r.id))} (hits:${r.hits ?? 0})\n      ${snippet}`;
                });
                return ok(`Cortex memories for ${safeDisplay(path.basename(workspace) || workspace)} (${rows.length}):\n\n${preview.join('\n')}`);
            }
            if (sub === 'search' || sub === 'find') {
                const query = argv.slice(1).join(' ').trim();
                if (!query)
                    return fail('Usage: /cortex search <query>');
                const hits = await cortexDb.search(query, 8, { workspace });
                if (!Array.isArray(hits) || hits.length === 0) {
                    return ok(`No Cortex memories matched "${safeDisplay(query)}".`);
                }
                const lines = hits.map((h, idx) => {
                    const pct = Number.isFinite(h.score) ? `${Math.round(h.score * 100)}%` : 'n/a';
                    const snippet = safeDisplay(String(h.text || '').replace(/\s+/g, ' ').trim()).slice(0, 140);
                    return `  ${idx + 1}. [${safeDisplay(String(h.kind || 'general'))} · ${pct}] ${safeDisplay(String(h.id))}\n     ${snippet}`;
                });
                return ok(`Cortex matches for "${safeDisplay(query)}":\n\n${lines.join('\n')}`);
            }
            if (sub === 'forget' || sub === 'delete' || sub === 'clear') {
                const target = String(argv[1] || '').trim();
                if (!target) {
                    return fail('Usage: /cortex forget <memoryId> | /cortex forget --workspace');
                }
                if (target === '--workspace') {
                    const removed = await cortexDb.forget({ workspace });
                    return ok(`Removed ${removed} Cortex memor${removed === 1 ? 'y' : 'ies'} for workspace ${safeDisplay(path.basename(workspace) || workspace)}.`, { effect: 'inline' });
                }
                const removed = await cortexDb.forget({ id: target });
                return removed > 0
                    ? ok(`Forgot Cortex memory "${safeDisplay(target)}".`, { effect: 'inline' })
                    : fail(`No Cortex memory found with ID "${safeDisplay(target)}".`);
            }
            return fail(`Unknown /cortex subcommand "${safeDisplay(sub)}". Try /cortex status, list, search <query>, on, off, or forget <id|--workspace>.`);
        }
    },
    {
        name: 'approvals',
        scope: 'local',
        usage: '/approvals [clear]',
        description: 'List tools granted "Allow always", or revoke them',
        dialogTitle: 'Approvals',
        complete: () => [
            { value: 'clear', label: 'clear', description: 'revoke all standing "Allow always" grants' }
        ],
        // A standing grant with no way to see or revoke it is a trap, not a
        // convenience. This is the way out, and the confirm dialog that grants one
        // names this command so the user is told about it at the moment it matters.
        run: async (args = []) => {
            const { listAlwaysAllowed, revokeAllAlways } = await import('./approvalGrants.js');
            if (String(args[0] || '').toLowerCase() === 'clear') {
                const count = revokeAllAlways();
                return ok(count === 0
                    ? 'No standing approvals to revoke.'
                    : `Revoked ${count} standing approval${count === 1 ? '' : 's'}. Causyne will ask again.`);
            }
            const granted = listAlwaysAllowed();
            if (granted.length === 0) {
                return ok('No standing approvals. Every gated action still asks.');
            }
            return ok('Running without asking, until Causyne restarts:\n'
                + granted.map((tool) => `  - ${tool}`).join('\n')
                + '\n\nRevoke with /approvals clear.');
        }
    },
    {
        name: 'thinking',
        aliases: ['thought', 'thoughts'],
        scope: 'local',
        usage: '/thinking [toggle|expand|collapse]',
        description: 'Toggle or fold thinking process chunks in the conversation transcript',
        complete: () => [
            { value: 'toggle', label: 'toggle', description: 'toggle collapsed state of thinking blocks' },
            { value: 'expand', label: 'expand', description: 'expand all thinking blocks' },
            { value: 'collapse', label: 'collapse', description: 'collapse all thinking blocks' }
        ],
        run: (argv, ctx) => {
            const surface = ctx?.prompt?.surface;
            const transcript = surface?.transcript;
            const reasoningFrames = Array.isArray(transcript?.frames)
                ? transcript.frames.filter((f) => f.kind === 'reasoning' || f.meta?.reasoning === true)
                : [];
            const sub = (argv[0] || 'toggle').toLowerCase();
            if (sub !== 'toggle' && sub !== 'expand' && sub !== 'collapse') {
                return fail('Usage: /thinking [toggle|expand|collapse]');
            }
            let newCollapsed;
            if (sub === 'expand') {
                newCollapsed = false;
            }
            else if (sub === 'collapse') {
                newCollapsed = true;
            }
            else {
                const last = reasoningFrames[reasoningFrames.length - 1];
                newCollapsed = !Boolean(last?.meta?.collapsed);
            }
            for (const frame of reasoningFrames) {
                if (frame.meta) {
                    frame.meta.collapsed = newCollapsed;
                    frame.rows = null;
                    frame.renderedWidth = -1;
                }
            }
            if (transcript) {
                transcript.cache = null;
                transcript.revision++;
                transcript.changed?.();
            }
            const msg = reasoningFrames.length === 0
                ? 'No thinking process frames found in the current conversation.'
                : `${newCollapsed ? 'Collapsed' : 'Expanded'} ${reasoningFrames.length} thinking frame${reasoningFrames.length === 1 ? '' : 's'}.`;
            if (ctx.prompt) {
                ctx.prompt.notice = msg;
                if (ctx.prompt.scheduleDraw)
                    ctx.prompt.scheduleDraw();
                return ok(msg, { effect: 'silent' });
            }
            return ok(msg);
        }
    },
    {
        name: 'clear',
        aliases: ['reset'],
        scope: 'local',
        usage: '/clear',
        description: 'Clear the conversation and start from a fresh context',
        run: (argv, ctx) => {
            const loop = ctx.loop;
            if (loop) {
                loop.messages = [];
                loop.unlockedPacks = new Set();
                loop.unlockedTools = new Set();
                loop.unlockOrder = [];
                loop.staticContext = null;
                loop.isInitialized = false;
                if (typeof loop.rearmAbortController === 'function')
                    loop.rearmAbortController();
                if (loop.memoryManager)
                    loop.memoryManager.clearHistory();
                if (loop.tokenTracker && typeof loop.tokenTracker.reset === 'function') {
                    loop.tokenTracker.reset();
                }
                if (ctx.prompt && Array.isArray(ctx.prompt.pendingAttachments)) {
                    ctx.prompt.pendingAttachments = [];
                }
                const renderer = ctx.prompt?.renderer || loop.connection?.renderer;
                if (renderer && typeof renderer.clearTranscript === 'function') {
                    renderer.clearTranscript();
                }
                if (ctx.prompt?.surface?.viewport && typeof ctx.prompt.surface.viewport.toBottom === 'function') {
                    ctx.prompt.surface.viewport.toBottom();
                }
                if (ctx.prompt?.scheduleDraw)
                    ctx.prompt.scheduleDraw();
                return ok('Conversation cleared. The next task starts from a clean context.');
            }
            return fail('No active session to clear.');
        }
    },
    {
        name: 'compact',
        aliases: ['compress', 'summarize'],
        scope: 'local',
        usage: '/compact [--preview] [--keep <turns>] [focus instructions]',
        description: 'Condense earlier conversation turns into a structured state checkpoint to reclaim tokens',
        dialogTitle: 'Context Compaction',
        complete: () => [
            { value: '--preview', label: '--preview', description: 'estimate token savings without modifying history' },
            { value: '--keep 6', label: '--keep 6', description: 'preserve 6 recent turns after compaction' }
        ],
        run: async (argv, ctx) => {
            const { runCompactSlashCommand } = await import('./core/contextCompactor.js');
            const res = await runCompactSlashCommand(argv, ctx);
            return res.ok ? ok(res.output) : fail(res.output);
        }
    },
    {
        name: 'copy',
        aliases: ['cp', 'clip'],
        scope: 'local',
        usage: '/copy [input | last | <text>]',
        description: 'Copy chatbox input, last assistant response, or text to system clipboard',
        complete: () => [
            { value: 'last', label: 'last', description: 'copy last assistant response to clipboard' },
            { value: 'input', label: 'input', description: 'copy current chatbox input to clipboard' }
        ],
        run: (argv, ctx) => {
            const res = runCopyCommand(argv, ctx);
            return res.ok
                ? ok(res.output, { effect: ctx.prompt ? 'silent' : undefined })
                : fail(res.output);
        }
    },
    {
        name: 'paste',
        aliases: ['pasteclip'],
        scope: 'local',
        usage: '/paste [text]',
        description: 'Paste clipboard content or text into the chatbox input',
        run: (argv, ctx) => {
            const res = runPasteCommand(argv, ctx);
            return res.ok
                ? ok(res.output, { effect: ctx.prompt ? 'silent' : undefined })
                : fail(res.output);
        }
    },
    {
        name: 'image',
        aliases: ['attach', 'screenshot'],
        scope: 'local',
        usage: '/image [path]',
        description: 'Attach a screenshot from clipboard or a local image file to the chat prompt',
        run: (argv, ctx) => {
            if (!ctx.prompt) {
                return fail('The /image command is only available in interactive chat mode.');
            }
            if (argv.length === 0) {
                const res = runPasteCommand([], ctx);
                return res.ok ? ok(res.output, { effect: 'silent' }) : fail(res.output);
            }
            let rawPath = argv.join(' ').trim();
            if ((rawPath.startsWith('"') && rawPath.endsWith('"') && rawPath.length >= 2) ||
                (rawPath.startsWith("'") && rawPath.endsWith("'") && rawPath.length >= 2)) {
                rawPath = rawPath.slice(1, -1).trim();
            }
            if (!rawPath || rawPath.includes('\0')) {
                return fail('Invalid image path.');
            }
            const img = loadLocalImageAttachment(rawPath);
            if (!img) {
                return fail(`Could not load image at "${safeDisplay(rawPath)}". Ensure file exists and is a valid image (PNG, JPEG, WebP, GIF).`);
            }
            if (!Array.isArray(ctx.prompt.pendingAttachments)) {
                ctx.prompt.pendingAttachments = [];
            }
            ctx.prompt.pendingAttachments.push(img);
            const cleanImgName = safeDisplay(img.name);
            ctx.prompt.editor?.insert?.(`[Image: ${cleanImgName}] `);
            ctx.prompt.notice = `attached image ${cleanImgName} (${formatByteSize(img.size)})`;
            ctx.prompt.scheduleDraw?.();
            return ok(`Attached image ${cleanImgName} (${formatByteSize(img.size)}) to chat prompt.`, { effect: 'silent' });
        }
    },
    {
        name: 'stop',
        aliases: ['abort'],
        scope: 'local',
        usage: '/stop',
        description: 'Stop the task that is currently running',
        run: (argv, ctx) => {
            const loop = ctx.loop;
            if (loop && typeof loop.abort === 'function') {
                loop.abort();
                if (ctx.prompt)
                    ctx.prompt.notice = 'stop requested';
                return ok('Stop requested.', { effect: ctx.prompt ? 'silent' : undefined });
            }
            return fail('Nothing is running.');
        }
    },
    {
        name: 'model',
        aliases: ['models'],
        scope: 'local',
        usage: '/model [list | refresh | provider/model | model]',
        description: 'Show, list or change the model in use',
        dialogTitle: 'Model',
        complete: () => {
            const config = loadConfig();
            const currentProvider = config.provider || '';
            const overview = getAvailableProvidersOverview(config);
            const items = [
                { value: 'list', label: 'list', description: 'overview of all BYOK and ACP models' },
                { value: 'refresh', label: 'refresh', description: 'poll provider API for live models' }
            ];
            // 1. Models for the active provider
            const curated = getCuratedModels(currentProvider);
            for (const m of curated) {
                items.push({ value: m, label: m, description: `[active] ${currentProvider}` });
            }
            // 2. ACP Peer Agents (with live auto-detected status)
            for (const peer of overview.acp) {
                const statusTag = peer.installed ? '(ready)' : '(not installed)';
                items.push({
                    value: peer.providerKey,
                    label: peer.providerKey,
                    description: `[ACP: ${peer.label}] ${statusTag}`
                });
                if (peer.installed && Array.isArray(peer.models)) {
                    for (const m of peer.models.slice(0, 3)) {
                        if (peer.isCurrent && curated.includes(m))
                            continue;
                        const targetVal = m.includes('/') ? m : `${peer.providerKey}/${m}`;
                        items.push({
                            value: targetVal,
                            label: targetVal,
                            description: `[ACP: ${peer.label}]`
                        });
                    }
                }
            }
            // 3. BYOK Providers (Cloud & Local)
            for (const p of overview.byok) {
                const configTag = p.isConfigured ? '(configured)' : '(needs key)';
                items.push({
                    value: p.id,
                    label: p.id,
                    description: `[BYOK: ${p.label}] ${configTag}`
                });
                if (p.isConfigured && Array.isArray(p.models)) {
                    for (const m of p.models.slice(0, 2)) {
                        if (p.isCurrent && curated.includes(m))
                            continue;
                        items.push({
                            value: `${p.id}/${m}`,
                            label: `${p.id}/${m}`,
                            description: `[BYOK: ${p.label}]`
                        });
                    }
                }
            }
            return items;
        },
        run: async (argv, ctx = {}) => {
            const config = loadConfig();
            const overview = getAvailableProvidersOverview(config);
            if (argv.length === 0) {
                if (ctx.prompt) {
                    const { runInteractiveModelPicker } = await import('./tui/modelPicker.js');
                    const output = await runInteractiveModelPicker(ctx.prompt, { loadConfig, saveConfig }, { loop: ctx.loop });
                    if (ctx.loop) {
                        ctx.loop.config = loadConfig();
                        if (typeof ctx.loop.updateTierLimits === 'function') {
                            ctx.loop.updateTierLimits();
                        }
                    }
                    return ok(output, { effect: 'silent' });
                }
                const lines = [
                    `Active Provider : ${config.provider || 'no provider configured'}`,
                    `Active Model    : ${config.model || 'none'}`,
                    '',
                    '────────────────────────────────────────────────────────────',
                    'BYOK PROVIDERS (Cloud & Local API)',
                    '────────────────────────────────────────────────────────────'
                ];
                for (const p of overview.byok) {
                    const status = p.isConfigured ? (p.isCurrent ? '● Configured (Active)' : '○ Configured') : '─ Not configured (run /setup)';
                    lines.push(`  • ${p.label.padEnd(26)} [${status}]`);
                }
                lines.push('');
                lines.push('────────────────────────────────────────────────────────────');
                lines.push('ACP PEER AGENTS (Local Coding Agents & CLI Engines)');
                lines.push('────────────────────────────────────────────────────────────');
                for (const peer of overview.acp) {
                    const icon = peer.installed ? '✓' : '✕';
                    const status = peer.installed ? (peer.isCurrent ? 'READY (Active)' : 'READY') : 'NOT INSTALLED';
                    lines.push(`  ${icon} ${peer.label.padEnd(24)} — ${status}`);
                }
                lines.push('');
                lines.push('Use /model list to see all models in each category.');
                lines.push('Use /model <name> or /model acp/<peer> to switch model.');
                lines.push('Use /setup to configure credentials and endpoints.');
                return ok(lines.join('\n'));
            }
            const first = (argv[0] || '').toLowerCase();
            if (first === 'list' || first === 'ls') {
                const targetProvider = argv[1];
                // Specific provider requested (e.g. /model list gemini)
                if (targetProvider && targetProvider !== 'all') {
                    const result = await resolveAvailableModels(targetProvider, config);
                    const active = config.model;
                    const lines = [
                        `Available models for ${targetProvider} (source: ${result.source}):`,
                        ''
                    ];
                    for (const m of result.models) {
                        const isCurrent = m === active && config.provider === targetProvider;
                        lines.push(`  ${isCurrent ? '• ' : '  '}${m}${isCurrent ? '  (active)' : ''}`);
                    }
                    if (result.models.length === 0) {
                        lines.push('  (this peer CLI publishes no model list; enter one with /model <name>)');
                    }
                    lines.push('');
                    lines.push('Use /model <name> to select, or /model refresh to poll the provider API.');
                    return ok(lines.join('\n'));
                }
                // Comprehensive categorized listing
                const lines = [
                    '============================================================',
                    'BYOK PROVIDERS (Cloud APIs & Local Endpoints)',
                    '============================================================'
                ];
                for (const p of overview.byok) {
                    const badge = p.isConfigured ? (p.isCurrent ? '● ACTIVE' : '○ CONFIGURED') : 'NEEDS KEY';
                    lines.push(`  • ${p.label} [${badge}]`);
                    const modelSample = p.models.slice(0, 5).join(', ');
                    lines.push(`    Models: ${modelSample}${p.models.length > 5 ? `, ... (${p.models.length} total)` : ''}`);
                    lines.push(`    Switch: /model ${p.id}/${p.defaultModel}`);
                    lines.push('');
                }
                lines.push('============================================================');
                lines.push('ACP PEER AGENTS (Local Agents & CLI Engines)');
                lines.push('============================================================');
                for (const peer of overview.acp) {
                    const icon = peer.installed ? '✓' : '✕';
                    const status = peer.installed ? (peer.isCurrent ? 'READY (Active)' : 'READY') : 'NOT INSTALLED';
                    lines.push(`  ${icon} ${peer.label} — ${status}`);
                    lines.push(`     Command: ${peer.command}`);
                    if (peer.installed) {
                        lines.push(`     Models:  ${peer.models.join(', ')}`);
                        lines.push(`     Switch:  /model ${peer.providerKey}`);
                    }
                    else {
                        lines.push(`     Setup:   ${peer.setupInstruction}`);
                    }
                    lines.push('');
                }
                lines.push('------------------------------------------------------------');
                lines.push('Use /model <name> or /model acp/<peer> to select.');
                lines.push('Use /setup to configure credentials or endpoints.');
                return ok(lines.join('\n'));
            }
            if (first === 'refresh') {
                const targetRefresh = argv[1];
                if (targetRefresh && targetRefresh.toLowerCase() === 'all') {
                    const refreshed = await resolveAvailableProvidersOverview(config, { forceRefresh: true });
                    const readyCount = refreshed.acp.filter(p => p.installed).length + refreshed.byok.filter(p => p.isConfigured).length;
                    return ok(`Refreshed live models across ${readyCount} installed/configured providers. Run /model list to view.`);
                }
                const providerToRefresh = targetRefresh || config.provider;
                if (!providerToRefresh)
                    return fail('No provider configured. Run /setup first.');
                const result = await resolveAvailableModels(providerToRefresh, config, true);
                return ok(`Refreshed ${providerToRefresh} models (${result.models.length} available, source: ${result.source}). Run /model list to view.`);
            }
            if (first === 'test') {
                const targetProvider = argv[1] || config.provider;
                const targetModel = argv[2] || (targetProvider === config.provider ? config.model : undefined);
                if (!targetProvider)
                    return fail('No provider specified or configured. Run /setup first.');
                const testConfig = { ...config, provider: targetProvider };
                if (targetModel) {
                    testConfig.model = targetModel;
                }
                else if (targetProvider !== config.provider) {
                    delete testConfig.model;
                }
                if (config.providerKeys && Object.hasOwn(config.providerKeys, targetProvider) && config.providerKeys[targetProvider]) {
                    testConfig.apiKey = config.providerKeys[targetProvider];
                }
                try {
                    const { createProvider } = await import('./providers/factory.js');
                    const providerInstance = createProvider(testConfig);
                    const t0 = performance.now();
                    const response = await providerInstance.chat([
                        { role: 'user', content: 'Respond with exactly: OK' }
                    ], { maxTokens: 16 });
                    const latencyMs = Math.round(performance.now() - t0);
                    const outputLines = [
                        `✓ API Call Test Succeeded: "${targetProvider}" / "${providerInstance.model || targetModel || 'default'}"`,
                        '',
                        `  • Round-trip Latency : ${latencyMs} ms`,
                        `  • Response Content   : ${JSON.stringify(response.content || '').slice(0, 80)}`,
                        `  • Tokens Used        : ${response.usage ? `${response.usage.promptTokens} in / ${response.usage.completionTokens} out` : 'unreported'}`,
                        '',
                        'Wire format, credentials, and model endpoint are verified and accurate.'
                    ];
                    return ok(outputLines.join('\n'));
                }
                catch (err) {
                    return fail(`✕ API Call Test Failed for "${targetProvider}" / "${targetModel || config.model || 'default'}":\n\n`
                        + `  Error: ${safeDisplay(redactProviderSecrets(errMsg(err)))}\n\n`
                        + `Checks:\n`
                        + `  - Verify the API key in /setup.\n`
                        + `  - Check if the model is active with "/model list ${targetProvider}".\n`
                        + `  - Ensure the provider endpoint or account has sufficient quota.`);
                }
            }
            const rawRequested = argv.join(' ').trim().replace(/^\/model\s+/i, '');
            if (!rawRequested || /[\r\n\0]/.test(rawRequested)) {
                return fail('Invalid provider or model identifier.');
            }
            // Helper to cleanly activate a provider + model, persist config, update live loop & prompt
            const activateModel = (nextProvider, nextModel, feedbackMessage) => {
                if (/[\r\n\0]/.test(nextProvider) || /[\r\n\0]/.test(nextModel)) {
                    return fail('Invalid provider or model identifier.');
                }
                const isProviderChange = nextProvider !== config.provider;
                if (isProviderChange) {
                    if (nextProvider === 'antigravity' || nextProvider === 'pi' || nextProvider.startsWith('acp/')) {
                        config.apiKey = '';
                        delete config.baseUrl;
                    }
                    else {
                        config.apiKey = (config.providerKeys && Object.hasOwn(config.providerKeys, nextProvider) && config.providerKeys[nextProvider]) || '';
                        delete config.baseUrl;
                    }
                }
                config.provider = nextProvider;
                config.model = nextModel;
                if (config.reasoningEffort) {
                    const nextSpec = resolveActiveVariantSpec(config);
                    if (nextSpec.source === 'agy_models' || !nextSpec.supported || !matchVariantOption(nextSpec, String(config.reasoningEffort))) {
                        delete config.reasoningEffort;
                        delete config.reasoningBudgetTokens;
                    }
                }
                saveConfig(config);
                if (ctx.loop) {
                    ctx.loop.config = loadConfig();
                    if (typeof ctx.loop.updateTierLimits === 'function') {
                        ctx.loop.updateTierLimits();
                    }
                }
                if (ctx.prompt) {
                    const activeVariant = typeof config.reasoningEffort === 'string' ? config.reasoningEffort : '';
                    if (typeof ctx.prompt.updateModel === 'function') {
                        ctx.prompt.updateModel(config.provider, config.model, activeVariant);
                    }
                    else if (ctx.prompt.renderer?.status) {
                        ctx.prompt.renderer.status.setSession({ provider: config.provider, model: config.model, variant: activeVariant });
                        ctx.prompt.surface?.setSessionInfo?.({ provider: config.provider, model: config.model, variant: activeVariant });
                        if (typeof ctx.prompt.scheduleDraw === 'function')
                            ctx.prompt.scheduleDraw();
                    }
                }
                return ok(feedbackMessage || `Now using ${config.provider} / ${config.model}.`, { effect: 'inline' });
            };
            // 1. Antigravity provider (e.g. antigravity or antigravity/Gemini 3.8 Flash (High))
            if (rawRequested.toLowerCase() === 'antigravity' || rawRequested.toLowerCase().startsWith('antigravity/')) {
                const agyPeer = overview.acp.find(p => p.id === 'antigravity');
                if (agyPeer && !agyPeer.installed) {
                    return fail(`Notice: Antigravity CLI (agy) is not installed on this machine.\nSetup: ${agyPeer.setupInstruction}\n\nModel was not changed.`);
                }
                const agyModel = rawRequested.includes('/')
                    ? rawRequested.slice(rawRequested.indexOf('/') + 1).trim()
                    : pickDefaultPeerModel('antigravity', agyPeer?.models);
                return activateModel('antigravity', agyModel, `Now using Google Antigravity / ${agyModel}.`);
            }
            // 2. acp/<peer> or acp/<peer>/<model>
            const acpTarget = rawRequested.match(/^acp\/([a-z0-9_-]+)(?:\/(.+))?$/i);
            if (acpTarget) {
                const peer = (acpTarget[1] || '').toLowerCase();
                const nextProvider = `acp/${peer}`;
                const peerInfo = overview.acp.find(p => p.id === peer);
                if (peerInfo && !peerInfo.installed) {
                    return fail(`Notice: "${peerInfo.label}" CLI is not installed on this machine.\nBinary "${peerInfo.id}" was not found on PATH.\nSetup: ${peerInfo.setupInstruction}\n\nModel was not changed.`);
                }
                const peerModel = acpTarget[2]
                    ? acpTarget[2].trim()
                    : pickDefaultPeerModel(nextProvider, peerInfo?.models);
                return activateModel(nextProvider, peerModel, `Now using ${nextProvider} / ${peerModel}.`);
            }
            // 2b. OpenRouter `:free` models (e.g. qwen/qwen3-coder:free, deepseek/deepseek-r1:free)
            // Must be recognized BEFORE ACP peer and BYOK vendor-prefix matching so `qwen/...:free`
            // never triggers a missing Qwen Code CLI error or switches to Qwen BYOK.
            if (rawRequested.toLowerCase().endsWith(':free') && rawRequested.includes('/')) {
                const targetProv = (config.provider === 'openrouter' || config.provider === 'openrouter-free')
                    ? config.provider
                    : 'openrouter';
                return activateModel(targetProv, rawRequested, `Now using ${targetProv} / ${rawRequested}.`);
            }
            // 3. Known ACP peer directly (e.g. opencode, opencode/deepseek-v4.1-flash-free, claude)
            const slashIndex = rawRequested.indexOf('/');
            const prefix = (slashIndex > 0 ? rawRequested.slice(0, slashIndex) : rawRequested).toLowerCase();
            const acpPeer = overview.acp.find(p => p.id === prefix || p.providerKey === prefix);
            if (acpPeer && acpPeer.id !== 'antigravity') {
                const nextProvider = acpPeer.providerKey;
                if (!acpPeer.installed) {
                    return fail(`Notice: "${acpPeer.label}" CLI is not installed on this machine.\nBinary "${acpPeer.id}" was not found on PATH.\nSetup: ${acpPeer.setupInstruction}\n\nModel was not changed.`);
                }
                let peerModel;
                if (slashIndex > 0) {
                    const rest = rawRequested.slice(slashIndex + 1).trim();
                    if ((Array.isArray(acpPeer.models) && acpPeer.models.includes(rawRequested)) ||
                        (PEER_MODEL_CATALOGUE[acpPeer.id]?.includes(rawRequested)) ||
                        (acpPeer.id === 'opencode' && rawRequested.startsWith('opencode/'))) {
                        peerModel = rawRequested;
                    }
                    else {
                        peerModel = rest;
                    }
                }
                else {
                    peerModel = pickDefaultPeerModel(nextProvider, acpPeer.models);
                }
                return activateModel(nextProvider, peerModel, `Now using ${nextProvider} / ${peerModel}.`);
            }
            // 4. Known BYOK provider prefix (e.g. gemini/gemini-2.5-flash, anthropic/claude-3-7-sonnet)
            const byokProvider = overview.byok.find(p => p.id === prefix || (p.id === 'qwen' && prefix === 'dashscope-byok'));
            if (byokProvider) {
                const nextProvider = byokProvider.id;
                const byokModel = slashIndex > 0 ? rawRequested.slice(slashIndex + 1).trim() : (DEFAULT_MODEL_BY_PROVIDER[nextProvider] || byokProvider.defaultModel);
                return activateModel(nextProvider, byokModel, `Now using ${nextProvider} / ${byokModel}.`);
            }
            // 5. Look up by model name across BYOK and ACP catalogues
            for (const p of overview.byok) {
                if (p.models && p.models.some(m => m.toLowerCase() === rawRequested.toLowerCase())) {
                    const exactModel = p.models.find(m => m.toLowerCase() === rawRequested.toLowerCase()) || rawRequested;
                    return activateModel(p.id, exactModel, `Now using ${p.id} / ${exactModel}.`);
                }
            }
            for (const peer of overview.acp) {
                if (peer.models && peer.models.some(m => m.toLowerCase() === rawRequested.toLowerCase())) {
                    const exactModel = peer.models.find(m => m.toLowerCase() === rawRequested.toLowerCase()) || rawRequested;
                    return activateModel(peer.providerKey, exactModel, `Now using ${peer.providerKey} / ${exactModel}.`);
                }
            }
            // 6. If currently in ACP or on a provider whose models contain slashes (e.g. OpenRouter, Ollama, Groq, OpenAI-compatible)
            if (isAcpProvider(config.provider)) {
                return activateModel(config.provider, rawRequested, `Now using ${config.provider} / ${rawRequested}.`);
            }
            const SLASHED_MODEL_PROVIDERS = new Set([
                'openrouter', 'openrouter-free', 'openai-compatible', 'ollama', 'groq', 'cerebras', 'together', 'fireworks'
            ]);
            if (slashIndex > 0 && config.provider && SLASHED_MODEL_PROVIDERS.has(config.provider.toLowerCase())) {
                return activateModel(config.provider, rawRequested, `Now using ${config.provider} / ${rawRequested}.`);
            }
            // 7. Bare model name on the active provider (never fabricate an unknown provider from an arbitrary slash)
            if (slashIndex > 0 && config.provider) {
                return activateModel(config.provider, rawRequested, `Now using ${config.provider} / ${rawRequested}.`);
            }
            if (slashIndex > 0) {
                const prov = rawRequested.slice(0, slashIndex).trim();
                const mod = rawRequested.slice(slashIndex + 1).trim();
                return activateModel(prov, mod, `Now using ${prov} / ${mod}.`);
            }
            else {
                return activateModel(config.provider || 'antigravity', rawRequested, `Now using ${config.provider || 'antigravity'} / ${rawRequested}.`);
            }
        }
    },
    {
        name: 'variant',
        aliases: ['effort', 'reasoning'],
        scope: 'local',
        usage: '/variant [level | auto | list]',
        description: 'Detect and set reasoning variant/effort for the active model or ACP peer',
        dialogTitle: 'Model Variant',
        complete: () => {
            const config = loadConfig();
            const spec = resolveActiveVariantSpec(config);
            const items = spec.options.map((opt) => ({
                value: opt.id,
                label: opt.id,
                description: `${opt.label} — ${opt.description}`
            }));
            items.push({
                value: 'auto',
                label: 'auto',
                description: spec.defaultVariant
                    ? `reset to model default (${spec.defaultVariant})`
                    : 'reset to model default reasoning behavior'
            });
            items.push({
                value: 'list',
                label: 'list',
                description: 'inspect detected reasoning capabilities for the active model'
            });
            return items;
        },
        run: async (argv, ctx = {}) => {
            const config = loadConfig();
            const spec = resolveActiveVariantSpec(config, ctx);
            if (argv.length === 0) {
                if (ctx.prompt && typeof ctx.prompt.openLayer === 'function' && spec.supported && spec.options.length > 0) {
                    const { SelectLayer } = await import('./tui/dialogs.js');
                    const pickerItems = [
                        ...spec.options.map((opt) => {
                            const isActive = Boolean(spec.currentVariant && opt.id.toLowerCase() === spec.currentVariant.toLowerCase());
                            return {
                                id: opt.id,
                                value: opt.id,
                                label: `${isActive ? '● ' : '  '}${opt.label} (${opt.id})`,
                                description: opt.description,
                                category: `${spec.model || spec.provider} — ${spec.source === 'acp_live' ? 'ACP Live' : (spec.source === 'peer_catalogue' ? 'Peer Catalogue' : (spec.source === 'agy_models' ? 'Antigravity' : (spec.source === 'ollama_live' ? 'Ollama Local' : 'Detected')))}`
                            };
                        }),
                        {
                            id: 'auto',
                            value: 'auto',
                            label: `${!spec.currentVariant ? '● ' : '  '}Auto (model default)`,
                            description: spec.defaultVariant
                                ? `Use provider default (${spec.defaultVariant})`
                                : 'Clear explicit reasoning override',
                            category: 'Reset'
                        }
                    ];
                    const chosen = await new Promise((resolve) => {
                        const layer = new SelectLayer({
                            title: `Variant · ${safeDisplay(spec.model || spec.provider || 'Active Model')}`,
                            items: pickerItems,
                            showFilter: pickerItems.length > 6,
                            placeholder: 'Filter reasoning variants...',
                            onPick: (item) => {
                                resolve(item ? String(item.value || item.id || '') : null);
                            }
                        });
                        ctx.prompt.openLayer(layer);
                    });
                    if (!chosen) {
                        return ok('Variant unchanged.', { effect: 'silent' });
                    }
                    return applySelectedVariant(chosen, spec, config, ctx);
                }
                return ok(formatVariantStatusReport(spec));
            }
            const rawArg = argv.join(' ').trim();
            const firstLower = String(argv[0] || '').trim().toLowerCase();
            if (firstLower === 'list' || firstLower === 'status' || firstLower === 'show') {
                return ok(formatVariantStatusReport(spec));
            }
            if (/[\r\n\0]/.test(rawArg)) {
                return fail('Invalid variant value.');
            }
            return applySelectedVariant(rawArg, spec, config, ctx);
        }
    },
    {
        name: 'gui',
        aliases: ['web', 'studio'],
        scope: 'local',
        usage: '/gui [open | status | stop | --port <n> | --no-open]',
        description: 'Launch, inspect, or stop the local Causyne Web Studio GUI in your browser',
        complete: () => [
            { value: 'open', label: 'open', description: 'start and open Causyne Web Studio in your browser' },
            { value: 'status', label: 'status', description: 'show active Web Studio URL, port, and workspace' },
            { value: 'stop', label: 'stop', description: 'shut down the local Web Studio server' },
            { value: '--no-open', label: '--no-open', description: 'start Web Studio without automatically opening a browser tab' }
        ],
        run: async (argv, ctx = {}) => {
            const tokens = argv.map((t) => String(t || '').trim()).filter(Boolean);
            const first = (tokens[0] || 'open').toLowerCase();
            if (first === 'status') {
                const status = getGuiServerStatus();
                if (!status.running) {
                    return ok('Causyne Web Studio GUI is not running. Run /gui to launch it for this workspace.', { effect: 'inline' });
                }
                return ok([
                    'Causyne Web Studio GUI: Running (127.0.0.1 loopback only)',
                    `  URL       : ${status.url}`,
                    `  Workspace : ${safeDisplay(status.workspaceRoot || '')}`,
                    ...(status.pid ? [`  PID       : ${status.pid}`] : []),
                    '  Stop      : /gui stop (stays open after CLI exits; stops when GUI window closes)'
                ].join('\n'), { effect: 'inline' });
            }
            if (first === 'stop' || first === 'close' || first === 'off') {
                const stopped = await stopGuiServer();
                if (ctx.prompt) {
                    ctx.prompt.notice = stopped ? 'Web Studio GUI stopped' : 'Web Studio GUI was not running';
                    ctx.prompt.scheduleDraw?.();
                }
                return ok(stopped ? 'Stopped local Causyne Web Studio GUI server.' : 'Causyne Web Studio GUI is not currently running.', { effect: 'inline' });
            }
            let port = 0;
            let noOpen = false;
            for (let i = 0; i < tokens.length; i++) {
                const tok = tokens[i];
                const lower = tok.toLowerCase();
                if (lower === 'open' || lower === 'start')
                    continue;
                if (lower === '--no-open' || lower === '--no-browser') {
                    noOpen = true;
                    continue;
                }
                if (lower === '--port' && i + 1 < tokens.length) {
                    const parsed = Number.parseInt(tokens[++i], 10);
                    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
                        return fail(`Invalid port "${safeDisplay(tokens[i])}". Expected 0-65535.`);
                    }
                    port = parsed;
                    continue;
                }
                if (lower.startsWith('--port=')) {
                    const rawPort = tok.slice('--port='.length);
                    const parsed = Number.parseInt(rawPort, 10);
                    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
                        return fail(`Invalid port "${safeDisplay(rawPort)}". Expected 0-65535.`);
                    }
                    port = parsed;
                    continue;
                }
                return fail(`Unknown /gui option "${safeDisplay(tok)}". Usage: /gui [open | status | stop | --port <n> | --no-open]`);
            }
            const workspaceRoot = ctx.loop?.workspaceRoot || process.cwd();
            const { handle, reused, openedBrowser, browserHint, copiedToClipboard } = await launchGuiServer({
                workspaceRoot,
                port,
                openBrowser: !noOpen
            });
            if (ctx.prompt) {
                ctx.prompt.notice = `Web Studio live at ${handle.origin}`;
                ctx.prompt.scheduleDraw?.();
            }
            const outLines = [
                reused
                    ? 'Causyne Web Studio GUI is already running (127.0.0.1 loopback only):'
                    : 'Causyne Web Studio GUI started (127.0.0.1 loopback only · 256-bit session nonce):',
                `  Open URL  : ${handle.url}${copiedToClipboard ? '  (copied to clipboard)' : ''}`,
                `  Workspace : ${safeDisplay(handle.workspaceRoot)}`,
                `  Browser   : ${openedBrowser ? 'Opened in your default browser' : 'Open the URL above in your browser'}`
            ];
            if (browserHint) {
                outLines.push(`  Remote    : ${safeDisplay(browserHint)}`);
            }
            outLines.push('  Control   : /gui status | /gui stop (stays open after CLI exits; stops when GUI window closes)');
            return ok(outLines.join('\n'), { effect: 'inline' });
        }
    },
    {
        name: 'game',
        aliases: ['gamestudio', 'causyne-game'],
        scope: 'local',
        usage: '/game [open | status | stop | install [--yes] | --port <n> | --no-open]',
        description: 'Launch, inspect, stop, or install Causyne Game (official separate AI Game Studio)',
        complete: () => [
            { value: 'open', label: 'open', description: 'launch and open Causyne Game Studio in your browser' },
            { value: 'status', label: 'status', description: 'show Causyne Game installation and running server status' },
            { value: 'stop', label: 'stop', description: 'shut down the local Causyne Game server' },
            { value: 'install', label: 'install', description: 'check or download Causyne Game from the release manifest' },
            { value: '--no-open', label: '--no-open', description: 'start Causyne Game without automatically opening a browser tab' }
        ],
        run: async (argv, ctx = {}) => {
            const tokens = argv.map((t) => String(t || '').trim()).filter(Boolean);
            const first = (tokens[0] || 'open').toLowerCase();
            if (first === 'status') {
                const located = locateGameStudio();
                const status = getGameStudioStatus();
                const lines = ['Causyne Game Studio'];
                if (located) {
                    lines.push(`  Installed : yes (${located.source}${located.version ? ` · v${located.version}` : ''})`);
                    lines.push(`  Location  : ${safeDisplay(located.dir)}`);
                    lines.push(`  Build     : ${located.hasNodeModules && located.hasStudioBuild ? 'ready' : 'incomplete (run npm ci && npm run build:studio)'}`);
                }
                else {
                    lines.push('  Installed : no (run /game install --yes or set CAUSYNE_GAME_DIR)');
                }
                lines.push(`  Manifest  : ${defaultGameManifestUrl()}`);
                if (status.running) {
                    lines.push(`  Server    : running at ${status.url} (127.0.0.1 loopback only)`);
                    lines.push('  Control   : /game stop (also stops automatically on CLI exit)');
                }
                else {
                    lines.push('  Server    : not running (run /game to launch)');
                }
                return ok(lines.join('\n'), { effect: 'inline' });
            }
            if (first === 'stop' || first === 'close' || first === 'off') {
                const stopped = await stopGameStudio();
                if (ctx.prompt) {
                    ctx.prompt.notice = stopped ? 'Causyne Game stopped' : 'Causyne Game was not running';
                    ctx.prompt.scheduleDraw?.();
                }
                return ok(stopped ? 'Stopped local Causyne Game Studio server.' : 'Causyne Game Studio is not currently running.', { effect: 'inline' });
            }
            if (first === 'install') {
                const confirm = tokens.some((tok) => tok === '--yes' || tok === '-y' || tok === '--confirm');
                let manifestUrl;
                for (let i = 1; i < tokens.length; i++) {
                    const tok = tokens[i];
                    if (tok === '--manifest' && i + 1 < tokens.length) {
                        manifestUrl = tokens[++i];
                    }
                    else if (tok.startsWith('--manifest=')) {
                        manifestUrl = tok.slice('--manifest='.length);
                    }
                }
                const res = await installGameStudio({ confirm, manifestUrl });
                if (res.requiresConsent) {
                    const lines = [
                        `Causyne Game v${res.version ?? 'latest'} is ready to install from ${safeDisplay(res.manifestUrl)}.`
                    ];
                    if (res.license)
                        lines.push(`  License : ${safeDisplay(res.license)}`);
                    if (res.size)
                        lines.push(`  Size    : ${(res.size / (1024 * 1024)).toFixed(1)} MB (SHA-256 verified)`);
                    lines.push('  Confirm : run /game install --yes to download and install into ~/.causyne/game/');
                    return ok(lines.join('\n'), { effect: 'inline' });
                }
                if (!res.success) {
                    return fail(`Causyne Game install failed: ${safeDisplay(res.error || 'unknown error')}`);
                }
                return ok(res.alreadyInstalled
                    ? `Causyne Game v${res.version ?? ''} is already installed at ${safeDisplay(res.path || '')}. Run /game to launch.`
                    : `Installed Causyne Game v${res.version ?? ''} to ${safeDisplay(res.path || '')}. Run /game to launch.`, { effect: 'inline' });
            }
            let port = 0;
            let noOpen = false;
            for (let i = 0; i < tokens.length; i++) {
                const tok = tokens[i];
                const lower = tok.toLowerCase();
                if (lower === 'open' || lower === 'start')
                    continue;
                if (lower === '--no-open' || lower === '--no-browser') {
                    noOpen = true;
                    continue;
                }
                if (lower === '--port' && i + 1 < tokens.length) {
                    const parsed = Number.parseInt(tokens[++i], 10);
                    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
                        return fail(`Invalid port "${safeDisplay(tokens[i])}". Expected 0-65535.`);
                    }
                    port = parsed;
                    continue;
                }
                if (lower.startsWith('--port=')) {
                    const rawPort = tok.slice('--port='.length);
                    const parsed = Number.parseInt(rawPort, 10);
                    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
                        return fail(`Invalid port "${safeDisplay(rawPort)}". Expected 0-65535.`);
                    }
                    port = parsed;
                    continue;
                }
                return fail(`Unknown /game option "${safeDisplay(tok)}". Usage: /game [open | status | stop | install [--yes] | --port <n> | --no-open]`);
            }
            let launched;
            try {
                launched = await launchGameStudio({
                    port,
                    openBrowser: !noOpen
                });
            }
            catch (error) {
                return fail(error instanceof Error ? error.message : String(error));
            }
            if (ctx.prompt) {
                ctx.prompt.notice = `Causyne Game live at ${launched.origin}`;
                ctx.prompt.scheduleDraw?.();
            }
            const outLines = [
                launched.reused
                    ? 'Causyne Game Studio is already running (127.0.0.1 loopback only):'
                    : 'Causyne Game Studio started (127.0.0.1 loopback only · primary agent: Causyne Agent):',
                `  Open URL  : ${launched.url}${launched.copiedToClipboard ? '  (copied to clipboard)' : ''}`,
                `  Source    : ${launched.source}${launched.version ? ` (v${launched.version})` : ''} · ${safeDisplay(launched.dir)}`,
                `  Browser   : ${launched.openedBrowser ? 'Opened in your default browser' : 'Open the URL above in your browser'}`
            ];
            if (launched.browserHint) {
                outLines.push(`  Remote    : ${safeDisplay(launched.browserHint)}`);
            }
            outLines.push('  Control   : /game status | /game stop (auto-stops when CLI exits)');
            return ok(outLines.join('\n'), { effect: 'inline' });
        }
    },
    {
        name: 'openrouter',
        aliases: ['free'],
        scope: 'local',
        usage: '/openrouter [status | connect | disconnect | privacy <deny|allow>]',
        description: 'Connect OpenRouter account for free cloud AI models (openrouter/free)',
        dialogTitle: 'OpenRouter Free',
        complete: () => [
            { value: 'status', label: 'status', description: 'view connection and data collection status' },
            { value: 'connect', label: 'connect', description: 'connect your OpenRouter account via OAuth PKCE' },
            { value: 'privacy deny', label: 'privacy deny', description: 'strict privacy (default): restrict provider data collection' },
            { value: 'privacy allow', label: 'privacy allow', description: 'permit routing to training-eligible providers' },
            { value: 'disconnect', label: 'disconnect', description: 'disconnect OpenRouter account' }
        ],
        run: async (argv, ctx = {}) => {
            const sub = (argv[0] || 'status').toLowerCase();
            if (sub === 'status') {
                const status = getOpenRouterStatus();
                const lines = [
                    'OpenRouter Free Models — Connection Status',
                    '',
                    `  • Connected        : ${status.connected ? 'YES' : 'NO'}`,
                    `  • Active Provider  : ${status.active ? 'YES (OpenRouter is active)' : 'NO (using ' + (loadConfig().provider || 'none') + ')'}`,
                    `  • Default Model    : ${status.model}`,
                    `  • Privacy Policy   : provider.data_collection = "${status.dataCollection}"`,
                    `  • Stored Key       : ${status.maskedKey || 'none'} (${status.keySource || 'unconfigured'})`,
                    '',
                    status.connected
                        ? 'OpenRouter Free is ready. Run "/model openrouter/free" to select it.'
                        : 'To connect your account, run "/openrouter connect".'
                ];
                return ok(lines.join('\n'));
            }
            if (sub === 'disconnect') {
                const updatedConfig = disconnectOpenRouter();
                if (ctx.loop) {
                    ctx.loop.config = updatedConfig;
                    if (typeof ctx.loop.updateTierLimits === 'function') {
                        ctx.loop.updateTierLimits();
                    }
                }
                if (ctx.prompt) {
                    if (typeof ctx.prompt.updateModel === 'function') {
                        ctx.prompt.updateModel(updatedConfig.provider || 'antigravity', updatedConfig.model || 'Gemini 3.8 Flash (Low)');
                    }
                    else if (ctx.prompt.renderer?.status) {
                        ctx.prompt.renderer.status.setSession({
                            provider: updatedConfig.provider || 'antigravity',
                            model: updatedConfig.model || 'Gemini 3.8 Flash (Low)'
                        });
                        if (typeof ctx.prompt.scheduleDraw === 'function')
                            ctx.prompt.scheduleDraw();
                    }
                }
                return ok(`OpenRouter account disconnected and API key removed from local vault.\n` +
                    `Active model reverted to ${updatedConfig.provider || 'antigravity'} / ${updatedConfig.model || 'Gemini 3.8 Flash (Low)'}.`);
            }
            if (sub === 'privacy' || sub === 'data-collection' || sub === 'allow' || sub === 'deny') {
                const val = (sub === 'allow' || sub === 'deny') ? sub : (argv[1] || '').toLowerCase();
                if (val !== 'deny' && val !== 'allow') {
                    return fail('Usage: /openrouter privacy <deny | allow>');
                }
                setOpenRouterDataCollection(val);
                if (ctx.loop?.config) {
                    ctx.loop.config.openrouterDataCollection = val;
                }
                const disclosure = val === 'allow'
                    ? '\nNotice: Setting data_collection to "allow" means training-eligible providers are eligible for routing. It does not by itself establish user consent to model training or guarantee training occurs.'
                    : '\nNotice: Strict privacy active. Provider data collection for model training is strictly denied.';
                return ok(`OpenRouter data_collection policy set to "${val}".${disclosure}`);
            }
            if (sub === 'connect') {
                const candidateKey = argv[1];
                if (candidateKey && candidateKey.trim()) {
                    const trimmedKey = candidateKey.trim();
                    if (/[\s\r\n\0]/.test(trimmedKey) || trimmedKey.length < 8) {
                        return fail('Invalid OpenRouter API key format.');
                    }
                    saveOpenRouterKey(trimmedKey, { setAsActive: true });
                    return ok('Saved OpenRouter API key and switched active model to openrouter/free.');
                }
                const isSsh = Boolean(process.env.SSH_CLIENT || process.env.SSH_TTY || process.env.SSH_CONNECTION);
                if (isSsh) {
                    const pkce = generatePkceCodes();
                    const authUrl = buildAuthorizationUrl('urn:ietf:wg:oauth:2.0:oob', pkce.codeChallenge, pkce.state);
                    const lines = [
                        'SSH / Headless environment detected.',
                        'Please open the following authorization URL in your browser:',
                        '',
                        `  ${authUrl}`,
                        '',
                        'After authorizing, configure your key using:',
                        '  /openrouter connect <your-api-key>'
                    ];
                    return ok(lines.join('\n'));
                }
                try {
                    const resultPromise = startLoopbackAuth({
                        timeoutMs: 120_000,
                        openBrowser: true
                    });
                    if (ctx.prompt && typeof ctx.prompt.scheduleDraw === 'function') {
                        ctx.prompt.scheduleDraw();
                    }
                    const { apiKey } = await resultPromise;
                    saveOpenRouterKey(apiKey, { setAsActive: true });
                    if (ctx.loop) {
                        ctx.loop.config = loadConfig();
                    }
                    if (ctx.prompt) {
                        if (typeof ctx.prompt.updateModel === 'function') {
                            ctx.prompt.updateModel('openrouter', 'openrouter/free');
                        }
                    }
                    return ok('Successfully authenticated with OpenRouter! Now using openrouter/free.');
                }
                catch (err) {
                    return fail(`OpenRouter connection error: ${safeDisplay(redactProviderSecrets(errMsg(err)))}\nFallback: run "/openrouter connect <api-key>" with an API key from https://openrouter.ai/keys`);
                }
            }
            return fail('Usage: /openrouter [status | connect | disconnect | privacy <deny|allow>]');
        }
    },
    {
        name: 'mcp',
        scope: 'local',
        usage: '/mcp [list | add <name> <cmd…> | add <name> --url <url> | remove|grant|revoke|connect|disconnect|test|refresh <name>]',
        description: 'Manage and diagnose MCP server connections',
        dialogTitle: 'MCP servers',
        complete: () => {
            try {
                const servers = serverStatus();
                const base = [
                    { value: 'list', label: 'list', description: 'list configured MCP servers' },
                    { value: 'add', label: 'add', description: 'add a new stdio or SSE/HTTP MCP server' }
                ];
                for (const s of servers) {
                    base.push({ value: `test ${s.name}`, label: `test ${s.name}`, description: `test ${s.name} connection` });
                    base.push({ value: `grant ${s.name}`, label: `grant ${s.name}`, description: `grant consent to ${s.name}` });
                    base.push({ value: `revoke ${s.name}`, label: `revoke ${s.name}`, description: `revoke consent from ${s.name}` });
                    base.push({ value: `remove ${s.name}`, label: `remove ${s.name}`, description: `remove ${s.name}` });
                    base.push({ value: `refresh ${s.name}`, label: `refresh ${s.name}`, description: `refresh tools for ${s.name}` });
                    base.push({ value: `disconnect ${s.name}`, label: `disconnect ${s.name}`, description: `disconnect ${s.name}` });
                }
                return base;
            }
            catch (e) {
                return [{ value: 'add', label: 'add', description: 'add an MCP server' }];
            }
        },
        run: async (argv) => {
            const [action, serverName, ...rest] = argv;
            if (action === 'add') {
                if (!serverName) {
                    return fail('Usage: mcp add <name> <command> [args…]\n   or: mcp add <name> --url <https://…>');
                }
                if (rest.length === 0)
                    return fail(`Give "${serverName}" a command to run, or --url for an HTTP server.`);
                let definition;
                if (rest[0] === '--url') {
                    if (!rest[1])
                        return fail('--url needs a URL.');
                    definition = { name: serverName, url: rest[1] };
                }
                else {
                    definition = { name: serverName, command: rest[0] || '', args: rest.slice(1) };
                }
                const result = addServer(definition);
                if (!result.ok)
                    return fail(`Could not add "${serverName}": ${result.error}`);
                // Registering is not consenting — say so, because a stdio server is a
                // process Causyne will spawn on this machine.
                return ok(`Added "${serverName}".\n\n`
                    + `It is NOT enabled yet. A stdio MCP server is a program Causyne runs on\n`
                    + `this computer, so enabling it is a separate, deliberate step:\n`
                    + `  mcp grant ${serverName}`);
            }
            if (action === 'remove') {
                if (!serverName)
                    return fail('Usage: /mcp remove <server>');
                const result = removeServer(serverName);
                if (!result.ok)
                    return fail(result.error || 'Could not remove server.');
                return ok(`Removed "${serverName}" and dropped its consent.`);
            }
            if (action === 'grant' || action === 'revoke') {
                if (!serverName)
                    return fail(`Usage: /mcp ${action} <server>`);
                const known = serverStatus().some(s => s.name === serverName);
                if (!known)
                    return fail(`No MCP server named "${serverName}" is configured.`);
                if (action === 'grant') {
                    const granted = grantServer(serverName);
                    if (!granted.ok)
                        return fail(granted.error || 'Could not grant server.');
                    return ok(`Granted "${serverName}". Its tools enter the catalogue on the next task.`);
                }
                revokeServer(serverName);
                return ok(`Revoked "${serverName}". Its tools are no longer callable.`);
            }
            if (action && ['connect', 'test', 'refresh', 'disconnect'].includes(action)) {
                if (!serverName)
                    return fail(`Usage: /mcp ${action} <server>`);
                const known = serverStatus().some(server => server.name === serverName);
                if (!known)
                    return fail(`No MCP server named "${serverName}" is configured.`);
                if (action === 'disconnect') {
                    await disconnectServer(serverName);
                    return ok(`Disconnected "${serverName}". Its grant remains in place.`);
                }
                if (action === 'refresh') {
                    const tools = await refreshServer(serverName);
                    return ok(`Refreshed "${safeDisplay(serverName)}": ${tools.length} tool(s) available${tools.length ? ` — ${tools.map(tool => safeDisplay(tool.name)).join(', ')}` : ''}.`);
                }
                const client = await connectServer(serverName);
                return ok(`${action === 'test' ? 'MCP test passed' : 'Connected'}: "${safeDisplay(serverName)}"\n`
                    + `Transport: ${safeDisplay(client.status.transport || 'unknown')}\n`
                    + `Server: ${client.serverInfo ? `${safeDisplay(client.serverInfo.name)} ${safeDisplay(client.serverInfo.version)}` : 'identity not provided'}\n`
                    + `Tools: ${client.tools.length}${client.tools.length ? ` — ${client.tools.map(tool => safeDisplay(tool.name)).join(', ')}` : ''}`);
            }
            if (action && action !== 'list') {
                return fail(`Unknown mcp action "${action}". Try: list, add, remove, grant, revoke, connect, disconnect, test, refresh.`);
            }
            const servers = serverStatus();
            if (servers.length === 0) {
                return ok('No MCP servers are configured.\n\nAdd one with:\n  mcp add <name> <command> [args…]\n  mcp add <name> --url <https://…>\n\n(prefix with / in chat, or `causyne-agent mcp …` in a terminal)', { effect: 'pick-mcp' });
            }
            const lines = ['MCP servers', ''];
            for (const server of servers) {
                lines.push(`  ${safeDisplay(server.name)}  [${safeDisplay(server.transport)}]  ${server.granted ? 'granted' : 'NOT granted'}  ${safeDisplay(server.status)}`);
                lines.push(`    ${safeDisplay(server.target)}`);
                if (server.tools.length > 0)
                    lines.push(`    tools: ${server.tools.map((t) => safeDisplay(t)).join(', ')}`);
                if (server.error)
                    lines.push(`    error: ${safeDisplay(redactProviderSecrets(String(server.error)))}`);
            }
            lines.push('');
            lines.push('  mcp grant <name> to enable, mcp test <name> to diagnose, mcp remove <name> to delete.');
            return ok(lines.join('\n'), { effect: 'pick-mcp' });
        }
    },
    {
        name: 'peers',
        scope: 'local',
        usage: '/peers [list | detect | test <id> | add <id> <command…> | remove <id>]',
        description: 'Manage, discover, and test external ACP peer agents (Claude Code, OpenCode, Codex, Gemini, Hermes, etc.)',
        dialogTitle: 'ACP peer agents',
        complete: () => {
            try {
                const peers = listAllPeers();
                return [
                    { value: 'list', label: 'list', description: 'list configured and preset ACP peer agents' },
                    { value: 'detect', label: 'detect', description: 'scan system for installed ACP agents' },
                    ...peers.map((p) => ({
                        value: `test ${p.id}`,
                        label: `test ${p.id}`,
                        description: `test zero-token handshake with ${p.label}`
                    })),
                    ...peers.map((p) => ({
                        value: `remove ${p.id}`,
                        label: `remove ${p.id}`,
                        description: `remove peer profile for ${p.label}`
                    }))
                ];
            }
            catch (e) {
                return [{ value: 'detect', label: 'detect', description: 'scan system for installed ACP agents' }];
            }
        },
        run: async (argv) => {
            const [action, peerId, ...rest] = argv;
            if (action === 'detect') {
                const detected = await detectAllPeers();
                const lines = ['Discovered ACP Peer Agents', ''];
                for (const item of detected) {
                    const statusIcon = item.status === 'ready' ? '✓' : (item.status === 'needs_auth' ? '△ ' : '✕');
                    lines.push(`  ${statusIcon} ${safeDisplay(item.id)} (${safeDisplay(item.label)}) — ${safeDisplay(item.status.toUpperCase())}`);
                    lines.push(`     Command: ${safeDisplay(item.command)} ${item.args.map(a => safeDisplay(a)).join(' ')}`);
                    if (item.details)
                        lines.push(`     Details: ${safeDisplay(redactProviderSecrets(item.details))}`);
                    if (item.setupInstruction)
                        lines.push(`     Setup: ${safeDisplay(item.setupInstruction)}`);
                }
                lines.push('');
                lines.push('Use /peers test <id> to test zero-token handshake against a specific peer.');
                lines.push('Any ready peer can be your model provider: /model acp/<id>');
                return ok(lines.join('\n'));
            }
            if (action === 'test') {
                if (!peerId)
                    return fail('Usage: /peers test <id>');
                if (peerId === 'antigravity') {
                    const { resolveAgyBinary } = await import('./providers/antigravity.js');
                    const bin = resolveAgyBinary();
                    if (!path.isAbsolute(bin) || !fs.existsSync(bin)) {
                        return fail('✕ Agent Peer Test Failed: "antigravity"\n\n'
                            + 'Error: Antigravity CLI binary (agy) was not found on PATH or standard install locations.');
                    }
                    return ok(`✓ Agent Peer Test Passed: "antigravity"\n\n`
                        + `Agent: Google Antigravity (AGY)\n`
                        + `Command: ${safeDisplay(bin)} --output-format json\n`
                        + `Policy: local-cli\n`
                        + `Frontier Models: Gemini 4 Argon, Gemini 3.8 Flash, Claude Sonnet 5.5\n\n`
                        + `Ready to serve as primary AI provider or peer delegation.`);
                }
                const profile = getPeerProfile(peerId);
                if (!profile)
                    return fail(`No peer agent found for "${peerId}". Try /peers detect to see available agents.`);
                const handshake = await testPeerHandshake({
                    command: profile.command,
                    args: profile.args,
                    cwd: profile.cwd || process.cwd(),
                    ...(profile.env ? { env: profile.env } : {}),
                    timeoutMs: 15000
                });
                if (handshake.ready) {
                    const name = handshake.agentInfo
                        ? `${safeDisplay(handshake.agentInfo.name)} ${safeDisplay(handshake.agentInfo.version)}`
                        : safeDisplay(profile.label);
                    return ok(`✓ ACP Peer Test Passed: "${safeDisplay(peerId)}"\n\n`
                        + `Agent: ${name}\n`
                        + `Command: ${safeDisplay(profile.command)} ${profile.args.map(a => safeDisplay(a)).join(' ')}\n`
                        + `Policy: ${safeDisplay(profile.policy)}\n`
                        + `Auth Methods: ${handshake.authMethods?.map(m => safeDisplay(m)).join(', ') || 'none'}\n\n`
                        + `Ready to receive delegated tasks via peer_agent_delegate.`);
                }
                else {
                    return fail(`✕ ACP Peer Test Failed: "${safeDisplay(peerId)}"\n\n`
                        + `Error: ${safeDisplay(redactProviderSecrets(handshake.error || 'Handshake failed'))}\n`
                        + `Command: ${safeDisplay(profile.command)} ${safeDisplay(profile.args.join(' '))}`);
                }
            }
            if (action === 'add') {
                if (!peerId)
                    return fail('Usage: /peers add <id> <command> [args…]');
                const normalizedPeerId = peerId.trim().toLowerCase();
                if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(normalizedPeerId)) {
                    return fail('Invalid peer id. Use 1-64 lowercase letters, digits, dots, hyphens, or underscores.');
                }
                if (rest.length === 0)
                    return fail(`Give "${normalizedPeerId}" a command to run (e.g. opencode acp).`);
                const cmd = rest[0] || '';
                const peerArgs = rest.slice(1);
                if (!cmd.trim() || /[\r\n\0]/.test(cmd) || peerArgs.some(a => /[\r\n\0]/.test(a))) {
                    return fail('Peer command and arguments must not contain control characters or NUL bytes.');
                }
                const newProfile = {
                    id: normalizedPeerId,
                    label: safeDisplay(peerId),
                    command: cmd,
                    args: peerArgs,
                    cwd: null,
                    policy: 'workspace',
                    timeoutSeconds: 180,
                    env: {}
                };
                const res = addPeerProfile(newProfile);
                if (!res.ok)
                    return fail(`Could not save peer: ${res.error}`);
                return ok(`Added peer "${peerId}" [policy: workspace]. Edit ~/.causyne/peers.json to customize policy, timeout, or environment.`);
            }
            if (action === 'remove') {
                if (!peerId)
                    return fail('Usage: /peers remove <id>');
                const res = removePeerProfile(peerId);
                if (!res.ok)
                    return fail(res.error || `Could not remove peer "${peerId}".`);
                return ok(`Removed peer profile "${peerId}".`);
            }
            if (action && action !== 'list') {
                return fail(`Unknown peers action "${action}". Try: list, detect, test, add, remove.`);
            }
            // Default: list all configured and discovered peers
            const peers = listAllPeers();
            const lines = ['Configured & Preset ACP Peer Agents', ''];
            for (const peer of peers) {
                lines.push(`  • ${safeDisplay(peer.id)} (${safeDisplay(peer.label)}) [policy: ${safeDisplay(peer.policy)}, timeout: ${peer.timeoutSeconds}s]`);
                lines.push(`    Command: ${safeDisplay(peer.command)} ${peer.args.map(a => safeDisplay(a)).join(' ')}`);
            }
            lines.push('');
            lines.push('Commands:');
            lines.push('  /peers detect     Scan local system for installed ACP agents');
            lines.push('  /peers test <id>  Verify zero-token connection to an agent');
            lines.push('  /peers add <id>   Add or override a peer command');
            return ok(lines.join('\n'));
        }
    },
    {
        name: 'slop',
        scope: 'local',
        usage: '/slop <file… | directory> [--movements]',
        description: 'Score HTML/CSS against the anti-AI-slop rules (Vision §7)',
        dialogTitle: 'Slop audit',
        complete: () => [
            { value: '--movements', label: '--movements', description: 'show recommended design movements' }
        ],
        run: (argv) => {
            const wantsMovements = argv.includes('--movements');
            const targets = argv.filter(a => !a.startsWith('--'));
            if (wantsMovements && targets.length === 0) {
                return ok('Design movements to commit to:\n\n' + formatMovementBrief(DESIGN_MOVEMENTS));
            }
            const scanTargets = targets.length > 0 ? targets : ['.'];
            const MAX_SLOP_FILE_BYTES = 2 * 1024 * 1024;
            const MAX_SLOP_FILES = 200;
            const files = [];
            const collect = (target) => {
                if (typeof target !== 'string' || !target || target.includes('\0'))
                    return 'invalid target path';
                const expanded = target === '~'
                    ? os.homedir()
                    : (target.startsWith('~/') || target.startsWith('~\\') ? path.join(os.homedir(), target.slice(2)) : target);
                const resolved = path.resolve(expanded);
                let stats;
                try {
                    stats = fs.lstatSync(resolved);
                }
                catch {
                    return `not found: ${safeDisplay(target)}`;
                }
                if (stats.isSymbolicLink())
                    return `refused symlink: ${safeDisplay(target)}`;
                if (stats.isDirectory()) {
                    const stack = [resolved];
                    while (stack.length > 0 && files.length < MAX_SLOP_FILES) {
                        const dir = stack.pop();
                        let entries;
                        try {
                            entries = fs.readdirSync(dir, { withFileTypes: true });
                        }
                        catch {
                            continue;
                        }
                        for (const entry of entries) {
                            if (files.length >= MAX_SLOP_FILES)
                                break;
                            if (entry.isSymbolicLink())
                                continue;
                            if (entry.name === 'node_modules' || entry.name.startsWith('.'))
                                continue;
                            const full = path.join(dir, entry.name);
                            if (entry.isDirectory()) {
                                stack.push(full);
                            }
                            else if (entry.isFile()) {
                                try {
                                    const fStat = fs.lstatSync(full);
                                    if (!fStat.isSymbolicLink() && fStat.isFile() && fStat.size <= MAX_SLOP_FILE_BYTES) {
                                        files.push({ path: full, content: fs.readFileSync(full, 'utf8') });
                                    }
                                }
                                catch { /* ignore unreadable file */ }
                            }
                        }
                    }
                    return null;
                }
                if (!stats.isFile() || stats.size > MAX_SLOP_FILE_BYTES) {
                    return `skipped non-regular or oversized file: ${safeDisplay(target)}`;
                }
                if (files.length >= MAX_SLOP_FILES)
                    return null;
                try {
                    files.push({ path: resolved, content: fs.readFileSync(resolved, 'utf8') });
                }
                catch {
                    return `could not read: ${safeDisplay(target)}`;
                }
                return null;
            };
            const problems = scanTargets.map(collect).filter(Boolean);
            if (files.length === 0) {
                return ok(problems.length > 0 ? problems.join('\n') : 'No HTML/CSS/component files found — nothing to score. Try: /slop <path> or /slop --movements.');
            }
            const result = analyzeFiles(files);
            if (result.scanned.length === 0) {
                return ok('No HTML/CSS/component files among the targets — nothing to score.');
            }
            if (result.findings.length === 0) {
                return ok(`Scanned ${result.scanned.length} file(s). Score 0 — clean. No slop signatures found.`);
            }
            const brief = result.verdict === 'slop' ? formatMovementBrief(suggestMovements([], 3)) : '';
            return ok(`Scanned ${result.scanned.length} file(s).\n\n` + formatFindings(result, brief));
        }
    },
    {
        name: 'status',
        scope: 'local',
        usage: '/status',
        description: 'Show the current provider, autonomy mode and workspace scope',
        dialogTitle: 'Status',
        // One builder, shared with `causyne status`, so status output cannot drift.
        run: (argv, ctx = {}) => {
            if (ctx.prompt && typeof ctx.prompt.toggleStatusCard === 'function') {
                ctx.prompt.toggleStatusCard(ctx.loop);
                return ok('', { effect: 'silent' });
            }
            return ok(buildStatusText({ loop: ctx.loop || null }));
        }
    },
    {
        name: 'observer',
        scope: 'local',
        usage: '/observer [status|toggle|mode <deterministic|advisory>|endpoint <url|none>|model <name>|strictness <relaxed|standard|strict>|test|audit|reset]',
        description: 'Inspect or configure the Cold Observer',
        dialogTitle: 'Cold Observer',
        complete: () => [
            { value: 'status', label: 'status', description: 'view Cold Observer status and audits' },
            { value: 'toggle', label: 'toggle', description: 'toggle Cold Observer on/off' },
            { value: 'mode deterministic', label: 'mode deterministic', description: 'fast deterministic rules' },
            { value: 'mode advisory', label: 'mode advisory', description: 'neural advisory verification' },
            { value: 'strictness standard', label: 'strictness standard', description: 'standard safety strictness' },
            { value: 'strictness strict', label: 'strictness strict', description: 'maximum safety strictness' },
            { value: 'test', label: 'test', description: 'test advisory endpoint' },
            { value: 'audit', label: 'audit', description: 'show recent audit history' },
            { value: 'reset', label: 'reset', description: 'restore default settings' }
        ],
        run: async (argv, ctx = {}) => {
            const { coldObserver } = await import('./observer/coldObserver.js');
            // If interactive prompt is active and no sub-arguments or 'status' is given, open the interactive setup menu
            if ((!argv || argv.length === 0 || argv[0] === '' || argv[0] === 'status') && ctx.prompt) {
                const { runInteractiveObserverPicker } = await import('./tui/observerPicker.js');
                const message = await runInteractiveObserverPicker(ctx.prompt);
                return ok(message, { effect: 'silent' });
            }
            const sub = (argv[0] || 'status').toLowerCase();
            if (sub === 'toggle') {
                const current = coldObserver.getConfig();
                coldObserver.updateConfig({ enabled: !current.enabled });
                return ok(`Cold Observer is now ${!current.enabled ? 'ENABLED' : 'DISABLED'}.`);
            }
            if (sub === 'mode') {
                const targetMode = String(argv[1] || '').toLowerCase();
                if (!['deterministic', 'advisory', 'local', 'hybrid'].includes(targetMode)) {
                    return fail('Invalid mode. Choose: deterministic or advisory.');
                }
                coldObserver.updateConfig({ mode: targetMode });
                return ok(`Cold Observer mode set to "${coldObserver.getConfig().mode}".`);
            }
            if (sub === 'endpoint') {
                const target = String(argv[1] || '').trim();
                try {
                    coldObserver.updateConfig({ endpoint: target === 'none' ? '' : target });
                }
                catch (error) {
                    return fail(error instanceof Error ? error.message : 'Invalid endpoint.');
                }
                const endpoint = coldObserver.getConfig().endpoint;
                return ok(endpoint ? `Advisory endpoint set to ${endpoint}.` : 'Advisory endpoint cleared.');
            }
            if (sub === 'model') {
                const target = String(argv[1] || '').trim();
                coldObserver.updateConfig({ model: target === 'none' ? '' : target });
                const model = coldObserver.getConfig().model;
                return ok(model ? `Advisory model set to ${model}.` : 'Advisory model cleared.');
            }
            if (sub === 'strictness') {
                const target = String(argv[1] || '').toLowerCase();
                if (!['relaxed', 'standard', 'strict', 'moderate', 'paranoid'].includes(target)) {
                    return fail('Invalid strictness. Choose: relaxed, standard, or strict.');
                }
                coldObserver.updateConfig({ strictness: target });
                return ok(`Cold Observer strictness set to "${coldObserver.getConfig().strictness}".`);
            }
            if (sub === 'test') {
                const health = await coldObserver.healthCheck();
                if (!health.endpoint) {
                    return ok('No advisory endpoint configured. The deterministic observer needs no endpoint and remains active.');
                }
                return ok([
                    `Endpoint: ${health.endpoint}`,
                    `Model:    ${health.model || '(unset)'}`,
                    `Healthy:  ${health.healthy ? 'yes' : 'no'} (${health.latencyMs}ms)`,
                    `Detail:   ${health.detail}`
                ].join('\n'));
            }
            if (sub === 'reset') {
                coldObserver.updateConfig({
                    enabled: true,
                    mode: 'deterministic',
                    endpoint: '',
                    model: '',
                    timeoutMs: 800,
                    strictness: 'standard'
                });
                return ok('Cold Observer configuration reset to defaults.');
            }
            if (sub === 'audit') {
                const audits = coldObserver.getAuditHistory();
                if (audits.length === 0) {
                    return ok('No Cold Observer audit records yet.');
                }
                const lines = audits.slice(-10).map((a) => {
                    const time = new Date(a.timestamp).toLocaleTimeString();
                    const tag = a.type === 'mutation' ? `[mutation ${a.tool || ''}]` : '[verification]';
                    const score = typeof a.riskScore === 'number' ? `(risk ${(a.riskScore * 100).toFixed(0)}%)` : '';
                    const veto = a.veto ? 'VETO' : 'pass';
                    return `${time} ${tag} ${veto} ${score} ${a.details}`;
                });
                return ok(`Recent Cold Observer audits (last 10):\n\n${lines.join('\n')}`);
            }
            const cfg = coldObserver.getConfig();
            const audits = coldObserver.getAuditHistory();
            const vetoes = audits.filter((a) => a.veto).length;
            return ok([
                'Cold Observer',
                '──────────────────────────────────────────────',
                `Status:       ${cfg.enabled ? 'Active (mutations and completion claims)' : 'Disabled'}`,
                `Mode:         ${cfg.mode.toUpperCase()}`,
                `Strictness:   ${cfg.strictness}`,
                `Advisory:     ${cfg.endpoint ? `${cfg.model || '(model unset)'} at ${cfg.endpoint}` : 'not configured (deterministic only)'}`,
                `Audit events: ${audits.length} recorded (${vetoes} vetoes enforced)`,
                '',
                'Subcommands:',
                '  /observer toggle                            Enable or disable protection',
                '  /observer mode <deterministic|advisory>     Choose the review mode',
                '  /observer endpoint <url|none>               Set a loopback advisory endpoint',
                '  /observer model <name>                      Set the advisory model name',
                '  /observer strictness <relaxed|standard|strict>',
                '  /observer test                              Probe the advisory endpoint',
                '  /observer audit                             Inspect recent audits',
                '  /observer reset                             Restore defaults'
            ].join('\n'));
        }
    },
    {
        name: 'acp',
        scope: 'local',
        usage: '/acp [status|peers]',
        description: 'Agent Client Protocol (ACP) server and peer delegation status',
        dialogTitle: 'Agent Client Protocol',
        complete: () => [
            { value: 'status', label: 'status', description: 'view ACP protocol server status' },
            { value: 'peers', label: 'peers', description: 'view ACP peer delegation configuration' }
        ],
        run: async (argv) => {
            const sub = (argv[0] || 'status').toLowerCase();
            if (sub === 'peer' || sub === 'peers') {
                const { loadPeerProfiles, peerProfilesPath } = await import('./acp/peerProfiles.js');
                const profiles = loadPeerProfiles();
                return ok([
                    'Peer delegation (ACP)',
                    '──────────────────────────────────────────────',
                    `Profiles file: ${peerProfilesPath()}`,
                    `Configured:    ${profiles.length === 0 ? 'none' : profiles.map((p) => `${p.id} (${p.policy})`).join(', ')}`,
                    '',
                    'The model selects a profile id and writes a prompt. Executable, arguments,',
                    'working directory, and environment always come from the profile file.'
                ].join('\n'));
            }
            return ok([
                'Agent Client Protocol (ACP) - Causyne Agent',
                '──────────────────────────────────────────────',
                'Version:        ACP v1 (JSON-RPC 2.0 over stdio)',
                'Server command: causyne acp',
                'Wire:           newline-delimited JSON-RPC',
                'Sessions:       session/new, session/prompt, session/cancel, session/update',
                'Optional:       session/list, session/close, session/set_mode',
                'Workspace:      one workspace per server process',
                '',
                'Run "causyne acp" to connect this agent to any ACP client.'
            ].join('\n'));
        }
    },
    {
        name: 'init',
        aliases: ['initialize'],
        scope: 'local',
        usage: '/init',
        description: 'Inspect active workspace architecture and generate or update AGENTS.md instructions',
        dialogTitle: 'Workspace Init',
        run: async (argv, ctx = {}) => {
            const ws = ctx.loop?.workspaceRoot || process.cwd();
            let files = [];
            try {
                if (fs.existsSync(ws))
                    files = fs.readdirSync(ws);
            }
            catch {
                files = [];
            }
            const hasPkg = files.includes('package.json');
            const hasCargo = files.includes('Cargo.toml');
            const hasPy = files.includes('pyproject.toml') || files.includes('requirements.txt');
            const hasGo = files.includes('go.mod');
            const hasAgents = files.includes('AGENTS.md');
            const detected = [];
            if (hasPkg)
                detected.push('Node.js / JavaScript / TypeScript');
            if (hasCargo)
                detected.push('Rust / Cargo');
            if (hasPy)
                detected.push('Python');
            if (hasGo)
                detected.push('Go');
            if (detected.length === 0)
                detected.push('Generic workspace');
            const summary = [
                `Workspace Initializer: ${ws}`,
                `Ecosystem: ${detected.join(', ')}`,
                `AGENTS.md: ${hasAgents ? 'Present (ready for refresh)' : 'Not found (needs creation)'}`,
                '',
                'To have Causyne Agent inspect and establish conventions for this project,',
                'run this turn or press Enter to prompt the agent:'
            ].join('\n');
            if (ctx.prompt) {
                ctx.prompt.editor.setText('Analyze this project architecture, testing setup, and style conventions, then create or update AGENTS.md for this workspace.');
                ctx.prompt.scheduleDraw();
                return ok(summary, { effect: 'inline' });
            }
            return ok(summary);
        }
    },
    {
        name: 'review',
        aliases: ['code-review', 'pr-review'],
        scope: 'local',
        usage: '/review [target]',
        description: 'Run an immediate code review on working tree changes or a file',
        dialogTitle: 'Code Review',
        run: async (argv, ctx = {}) => {
            const ws = ctx.loop?.workspaceRoot || process.cwd();
            const target = argv.join(' ').trim();
            let promptText = '';
            if (target) {
                promptText = `Please review ${target} for security vulnerabilities, logic correctness, performance, and best practices.`;
            }
            else {
                try {
                    const status = runGitCommand(['status', '--short'], ws).trim();
                    if (!status) {
                        return ok('Working tree is clean. To review a specific file, run: /review <path>');
                    }
                    promptText = `Please review current uncommitted workspace changes (git diff) for correctness, edge cases, regression risk, and code quality.`;
                }
                catch {
                    promptText = `Please review the files in this workspace for code quality, architectural consistency, and potential bugs.`;
                }
            }
            if (ctx.prompt) {
                ctx.prompt.editor.setText(promptText);
                ctx.prompt.scheduleDraw();
                return ok(`Ready to review: "${promptText}"`, { effect: 'inline' });
            }
            return ok(`Code review target: ${promptText}`);
        }
    },
    {
        name: 'retry',
        aliases: ['again', 'redo'],
        scope: 'local',
        usage: '/retry',
        description: 'Re-send the last user prompt in this session',
        run: async (argv, ctx = {}) => {
            const messages = ctx.loop?.messages || [];
            const lastUser = [...messages].reverse().find(m => m.role === 'user' && typeof m.content === 'string');
            if (!lastUser || !lastUser.content) {
                return fail('No previous user prompt found in this session to retry.');
            }
            const promptText = lastUser.content;
            if (ctx.prompt) {
                ctx.prompt.editor.setText(promptText);
                ctx.prompt.scheduleDraw();
                return ok(`Re-loaded last prompt: "${promptText.slice(0, 80)}"`, { effect: 'inline' });
            }
            return ok(`Last prompt: ${promptText}`);
        }
    },
    {
        name: 'title',
        aliases: ['rename'],
        scope: 'local',
        usage: '/title [new title]',
        description: 'View or rename the active chat session title',
        dialogTitle: 'Session Title',
        run: async (argv, ctx = {}) => {
            const activeId = getActiveSessionId();
            if (!activeId)
                return fail('No active session.');
            const session = getSession(activeId);
            const currentTitle = session ? session.title : 'Untitled';
            const rawTitle = argv.join(' ').trim();
            if (!rawTitle) {
                return ok(`Active session ID: ${safeDisplay(activeId)}\nCurrent title: "${safeDisplay(currentTitle)}"\n\nTo rename, run: /title <new name>`);
            }
            const newTitle = safeDisplay(rawTitle).replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
            if (!newTitle) {
                return fail('Session title cannot be empty.');
            }
            const renamed = renameSession(activeId, newTitle);
            if (!renamed)
                return fail(`Could not rename session "${activeId}".`);
            if (ctx.loop?.memoryManager?.session) {
                ctx.loop.memoryManager.session.title = newTitle;
            }
            if (ctx.prompt?.renderer?.status) {
                ctx.prompt.renderer.status.setSession({ title: newTitle });
            }
            if (ctx.prompt?.surface?.stage) {
                ctx.prompt.scheduleDraw();
            }
            return ok(`Session renamed to: "${newTitle}"`, { effect: 'inline' });
        }
    },
    {
        name: 'mode',
        aliases: ['autonomy', 'permissions', 'permission'],
        scope: 'local',
        usage: '/mode [read-only | workspace-write | full-access]',
        description: 'View or switch permission preset (Read Only, Workspace Write, Full access)',
        dialogTitle: 'Permission Preset',
        complete: () => [
            { value: 'read-only', label: 'Read Only', description: 'Inspect files and search without modifying workspace files' },
            { value: 'workspace-write', label: 'Workspace Write', description: 'Edit files inside workspace with approval for risky actions' },
            { value: 'full-access', label: 'Full access', description: 'Direct workspace edits and commands within safety guardrails' }
        ],
        run: async (argv, ctx = {}) => {
            const config = loadConfig();
            const rawTarget = (argv[0] || '').trim();
            if (!rawTarget) {
                if (ctx.prompt) {
                    const { openModeControl } = await import('./tui/composerControls.js');
                    if (ctx.loop) {
                        openModeControl(ctx.prompt, ctx.loop);
                        return ok('Opened permission preset selector.', { effect: 'silent' });
                    }
                }
                const curPreset = getDefaultPermissionPreset();
                const curDesc = getPermissionPresetDescriptor(curPreset);
                return ok(`Current permission preset: ${curDesc.label} (${curPreset})\n`
                    + `Presets:\n`
                    + `  read-only        Read Only — inspect and search without workspace writes\n`
                    + `  workspace-write  Workspace Write — edits scoped to workspace with approval gates\n`
                    + `  full-access      Full access — direct execution within safety guardrails`);
            }
            const preset = normalizePermissionPreset(rawTarget);
            if (!preset) {
                return fail(`Invalid permission preset "${rawTarget}". Choose read-only, workspace-write, or full-access.`);
            }
            const desc = getPermissionPresetDescriptor(preset);
            setDefaultPermissionPreset(preset);
            config.permissionPreset = preset;
            config.autonomyMode = desc.autonomyMode;
            if (ctx.loop && typeof ctx.loop.setPermissionPreset === 'function') {
                ctx.loop.setPermissionPreset(preset);
            }
            else if (ctx.loop && typeof ctx.loop.setAutonomyMode === 'function') {
                ctx.loop.setAutonomyMode(desc.autonomyMode);
            }
            if (ctx.prompt) {
                ctx.prompt.renderer?.status?.setSession?.({ permissionPreset: preset, autonomyMode: desc.autonomyMode });
                ctx.prompt.surface?.setSessionInfo?.({ permissionPreset: preset, autonomyMode: desc.autonomyMode });
                ctx.prompt.notice = `${desc.label} active`;
                if (ctx.prompt.scheduleDraw)
                    ctx.prompt.scheduleDraw();
                return ok(`Permission preset switched to ${desc.label} (${preset}).`, { effect: 'inline' });
            }
            return ok(`Permission preset switched to ${desc.label} (${preset}).`);
        }
    },
    {
        name: 'doctor',
        aliases: ['health', 'diagnostics'],
        scope: 'local',
        usage: '/doctor [--report|--probe]',
        description: 'Run environment, provider, and tool health diagnostics (--report for redacted errors, --probe for $0 live test)',
        dialogTitle: 'Doctor',
        run: async (argv, ctx = {}) => {
            const config = loadConfig();
            const wantsReport = Array.isArray(argv)
                && argv.some((tok) => tok === '--report' || tok === 'report' || tok === '--errors');
            if (wantsReport) {
                return ok(formatRedactedProviderErrorReport({
                    provider: config.provider,
                    model: config.model,
                    causyneVersion: getPackageVersion()
                }));
            }
            const wantsProbe = Array.isArray(argv)
                && argv.some((tok) => tok === '--probe' || tok === 'probe');
            if (wantsProbe) {
                const report = await runZeroSpendByokProbe();
                return ok(formatByokProbeReport(report));
            }
            const lines = ['Causyne Health & Diagnostics', ''];
            const nodeVer = process.version;
            const nodeOk = parseInt(nodeVer.slice(1).split('.')[0] || '0', 10) >= 24;
            lines.push(`  ${nodeOk ? '✓' : '△'} Node.js version    : ${nodeVer} ${nodeOk ? '(supported)' : '(Node >= 24 required)'}`);
            lines.push(`  • Platform          : ${process.platform} (${process.arch})`);
            const ws = ctx.loop?.workspaceRoot || process.cwd();
            let isGit = false;
            try {
                runGitCommand(['rev-parse', '--is-inside-work-tree'], ws);
                isGit = true;
            }
            catch { }
            lines.push(`  ✓ Workspace root    : ${ws}`);
            lines.push(`  ${isGit ? '✓' : '•'} Git repository    : ${isGit ? 'active' : 'not a git repo'}`);
            const provider = config.provider || 'not configured';
            const model = config.model || 'default';
            lines.push(`  • Provider / Model  : ${safeDisplay(provider)} / ${safeDisplay(model)}`);
            const sandboxCap = probeOsSandbox();
            const sandboxMode = resolveOsSandboxMode(process.env);
            const keychainCap = probeOsKeychain({ env: process.env });
            const keychainMode = resolveKeychainMode(process.env);
            const policyState = loadEnterprisePolicy(ws, process.env);
            const auditCheck = auditLog.verifyAuditChain({ days: 7 });
            lines.push(`  • OS Sandbox        : ${sandboxMode.mode} (${sandboxCap.backend}${sandboxCap.available ? ', available' : ', unavailable'})`);
            lines.push(`  • OS Keychain       : ${keychainMode} (${keychainCap.backend}${keychainCap.available ? ', available' : ', unavailable'})`);
            lines.push(`  • Enterprise Policy : ${!policyState.found ? 'not configured' : (policyState.error ? `INVALID (${safeDisplay(policyState.error)})` : `active (${safeDisplay(policyState.sourcePath)})`)}`);
            lines.push(`  ${auditCheck.ok ? '✓' : '✕'} Audit Chain       : ${auditCheck.ok ? `verified (${auditCheck.entriesVerified} hashed entries)` : `${auditCheck.errors.length} integrity error(s)`}`);
            const servers = serverStatus();
            const grantedCount = servers.filter(s => s.granted).length;
            lines.push(`  • MCP Servers       : ${servers.length} configured (${grantedCount} granted)`);
            const peers = listAllPeers();
            lines.push(`  • ACP Peers         : ${peers.length} available`);
            const zeroCost = await detectZeroCostProviders({ config, probeOllama: true, timeoutMs: 700 });
            const readyZeroCost = zeroCost.filter((z) => z.readiness === 'ready');
            lines.push('');
            lines.push(`Zero-Cost ($0 API) Routes (${readyZeroCost.length} ready)`);
            if (zeroCost.length === 0) {
                lines.push('  • None detected yet — install Ollama (`ollama pull qwen2.5-coder`) or run `/openrouter connect`.');
            }
            else {
                for (const z of zeroCost) {
                    const icon = z.readiness === 'ready' ? '✓' : '△';
                    lines.push(`  ${icon} ${safeDisplay(z.label)} [${safeDisplay(z.provider)}${z.model ? ` / ${safeDisplay(z.model)}` : ''}] — ${safeDisplay(z.readiness)}`);
                }
            }
            const recentHttpErrors = getRecentProviderDiagnostics();
            if (recentHttpErrors.length > 0) {
                lines.push('');
                lines.push(`Recent Provider HTTP Errors: ${recentHttpErrors.length} recorded (run \`/doctor --report\` for a redacted diagnostic report).`);
            }
            const criticalIssues = [];
            const warnings = [];
            if (!nodeOk)
                criticalIssues.push(`Node.js ${nodeVer} is unsupported — upgrade to Node.js >= 24.`);
            if (!auditCheck.ok)
                criticalIssues.push(`Audit log chain has ${auditCheck.errors.length} integrity error(s) — run \`/audit verify\`.`);
            if (policyState.found && policyState.error)
                criticalIssues.push(`Enterprise policy invalid: ${safeDisplay(policyState.error)}`);
            if (!config.provider)
                warnings.push('No active provider configured — run `/setup` or `/model`.');
            lines.push('');
            if (criticalIssues.length > 0) {
                lines.push(`Diagnostics found ${criticalIssues.length} critical issue(s)${warnings.length > 0 ? ` and ${warnings.length} warning(s)` : ''}:`);
                for (const issue of criticalIssues)
                    lines.push(`  ✕ ${issue}`);
                for (const warn of warnings)
                    lines.push(`  △ ${warn}`);
                return { ok: false, output: lines.join('\n') };
            }
            if (warnings.length > 0) {
                lines.push(`Diagnostics passed with ${warnings.length} warning(s):`);
                for (const warn of warnings)
                    lines.push(`  △ ${warn}`);
                return ok(lines.join('\n'));
            }
            lines.push('All diagnostic invariants passed. Run /peers detect or /model list for component details.');
            return ok(lines.join('\n'));
        }
    },
    {
        name: 'export',
        aliases: ['share', 'save'],
        scope: 'local',
        usage: '/export [filename.md]',
        description: 'Export conversation transcript to a Markdown document in the workspace',
        dialogTitle: 'Export Conversation',
        run: async (argv, ctx = {}) => {
            const activeId = getActiveSessionId();
            if (!activeId)
                return fail('No active session to export.');
            const session = getSession(activeId);
            if (!session || !session.messages || session.messages.length === 0) {
                return fail('Session has no messages to export.');
            }
            const ws = ctx.loop?.workspaceRoot || process.cwd();
            const safeId = String(activeId).replace(/[^a-zA-Z0-9._-]/g, '_');
            const defaultFilename = `causyne-session-${safeId}.md`;
            const filename = argv.join(' ').trim() || defaultFilename;
            if (filename.includes('\0')) {
                return fail('Invalid export filename.');
            }
            const targetPath = path.resolve(ws, filename);
            if (!isPhysicalPathAllowed(targetPath, [ws], false)) {
                return fail(`Refusing to export outside the active workspace: ${safeDisplay(targetPath)}`);
            }
            if (isCredentialPath(targetPath)) {
                return fail(`Refusing to overwrite credential or sensitive file: ${safeDisplay(targetPath)}`);
            }
            try {
                const existing = fs.lstatSync(targetPath);
                if (existing.isSymbolicLink() || !existing.isFile()) {
                    return fail(`Refusing to export to symlink or non-regular file: ${safeDisplay(targetPath)}`);
                }
            }
            catch (statErr) {
                const code = typeof statErr === 'object' && statErr !== null && 'code' in statErr ? String(statErr.code) : '';
                if (code !== 'ENOENT') {
                    return fail(`Could not inspect export target: ${errMsg(statErr)}`);
                }
            }
            const createdIso = Number.isFinite(session.createdAt)
                ? new Date(session.createdAt).toISOString()
                : new Date().toISOString();
            const header = `# Causyne Agent Conversation Export\n\n- **Session ID**: \`${safeDisplay(session.id)}\`\n- **Title**: ${safeDisplay(session.title)}\n- **Date**: ${createdIso}\n- **Workspace**: \`${safeDisplay(session.workspace)}\`\n- **Total Messages**: ${session.messages.length}\n\n---\n\n`;
            const body = session.messages
                .filter((m) => m && m.role !== 'system')
                .map((m) => {
                const roleLabel = m.role === 'user' ? '### User' : '### Causyne Agent';
                let rawContent;
                if (typeof m.content === 'string') {
                    rawContent = m.content;
                }
                else {
                    try {
                        rawContent = JSON.stringify(m.content, null, 2) ?? '';
                    }
                    catch {
                        rawContent = String(m.content);
                    }
                }
                return `${roleLabel}\n\n${redactTextSecrets(rawContent)}\n`;
            })
                .join('\n---\n\n');
            try {
                atomicWriteSecretFileSync(targetPath, redactTextSecrets(header + body));
                return ok(`Exported conversation to: ${safeDisplay(targetPath)}`);
            }
            catch (err) {
                return fail(`Could not export conversation: ${errMsg(err)}`);
            }
        }
    },
    {
        name: 'policy',
        scope: 'local',
        usage: '/policy [status|validate]',
        description: 'Inspect or validate declarative enterprise policy (causyne.policy.json)',
        dialogTitle: 'Enterprise Policy',
        complete: () => [
            { value: 'status', label: 'status', description: 'show active enterprise policy rules' },
            { value: 'validate', label: 'validate', description: 'validate enterprise policy syntax and fail-closed status' }
        ],
        run: async (argv, ctx = {}) => {
            const sub = (argv[0] || 'status').toLowerCase();
            if (sub !== 'status' && sub !== 'validate') {
                return fail(`Unknown policy action "${safeDisplay(sub)}". Try: status, validate.`);
            }
            const ws = ctx.loop?.workspaceRoot || process.cwd();
            const report = formatEnterprisePolicyReport(ws);
            return report.ok ? ok(report.text) : fail(report.text);
        }
    },
    {
        name: 'audit',
        scope: 'local',
        usage: '/audit [recent|export] [--format jsonl|csv] [--limit N] [--days N] [--event NAME] [--tool NAME] [--output FILE]',
        description: 'Inspect or export local security audit logs (JSONL or CSV)',
        dialogTitle: 'Audit Log',
        complete: () => [
            { value: 'recent', label: 'recent', description: 'show recent audit log entries' },
            { value: 'verify', label: 'verify', description: 'verify tamper-evident SHA-256 audit hash chain' },
            { value: 'prune --days 30', label: 'prune --days 30', description: 'delete daily audit logs older than N days' },
            { value: 'export --format jsonl', label: 'export --format jsonl', description: 'export audit entries as JSONL' },
            { value: 'export --format csv', label: 'export --format csv', description: 'export audit entries as CSV (formula-safe)' },
            { value: 'export --format ocsf', label: 'export --format ocsf', description: 'export audit entries as OCSF v1.1.0 SIEM JSONL' },
            { value: 'export --format cef', label: 'export --format cef', description: 'export audit entries as ArcSight/SIEM CEF' }
        ],
        run: async (argv, ctx = {}) => {
            let action = '';
            let formatRaw = 'jsonl';
            let limitRaw;
            let daysRaw;
            let eventFilter;
            let toolFilter;
            let outputFile;
            for (let i = 0; i < argv.length; i++) {
                const token = argv[i] ?? '';
                if (!token)
                    continue;
                if (token === '--format' || token === '-f') {
                    formatRaw = argv[++i] ?? '';
                }
                else if (token.startsWith('--format=')) {
                    formatRaw = token.slice('--format='.length);
                }
                else if (token === '--limit' || token === '-n') {
                    limitRaw = argv[++i];
                }
                else if (token.startsWith('--limit=')) {
                    limitRaw = token.slice('--limit='.length);
                }
                else if (token === '--days') {
                    daysRaw = argv[++i];
                }
                else if (token.startsWith('--days=')) {
                    daysRaw = token.slice('--days='.length);
                }
                else if (token === '--event') {
                    eventFilter = argv[++i];
                }
                else if (token.startsWith('--event=')) {
                    eventFilter = token.slice('--event='.length);
                }
                else if (token === '--tool') {
                    toolFilter = argv[++i];
                }
                else if (token.startsWith('--tool=')) {
                    toolFilter = token.slice('--tool='.length);
                }
                else if (token === '--output' || token === '-o') {
                    outputFile = argv[++i];
                }
                else if (token.startsWith('--output=')) {
                    outputFile = token.slice('--output='.length);
                }
                else if (!token.startsWith('-') && !action) {
                    action = token.toLowerCase();
                }
                else {
                    return fail(`Unknown audit option "${safeDisplay(token)}".`);
                }
            }
            const mode = action || 'recent';
            if (mode !== 'recent' && mode !== 'export' && mode !== 'verify' && mode !== 'prune') {
                return fail(`Unknown audit action "${safeDisplay(mode)}". Try: recent, verify, prune, export.`);
            }
            const fmtLower = formatRaw.trim().toLowerCase();
            if (fmtLower !== 'jsonl' && fmtLower !== 'csv' && fmtLower !== 'ocsf' && fmtLower !== 'cef') {
                return fail(`Unsupported audit export format "${safeDisplay(formatRaw)}". Use jsonl, csv, ocsf, or cef.`);
            }
            const format = fmtLower;
            const parsedLimit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : (mode === 'export' ? 1000 : 50);
            const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(50_000, parsedLimit) : (mode === 'export' ? 1000 : 50);
            const parsedDays = daysRaw !== undefined ? Number.parseInt(daysRaw, 10) : undefined;
            const days = parsedDays !== undefined && Number.isFinite(parsedDays) && parsedDays > 0 ? Math.min(365, parsedDays) : undefined;
            if (mode === 'verify') {
                const result = auditLog.verifyAuditChain({ days });
                const summaryLines = [
                    `Audit Chain Verification: ${result.ok ? 'VERIFIED' : 'FAILED'}`,
                    `  Files checked    : ${result.filesChecked}`,
                    `  Entries verified : ${result.entriesVerified}`,
                    ...(result.legacyEntries > 0 ? [`  Legacy entries   : ${result.legacyEntries}`] : [])
                ];
                if (!result.ok) {
                    summaryLines.push(`  Integrity errors : ${result.errors.length}`);
                    for (const err of result.errors.slice(0, 10)) {
                        summaryLines.push(`    • ${safeDisplay(err.file)}:${err.line} — ${safeDisplay(err.reason)}`);
                    }
                    return fail(summaryLines.join('\n'));
                }
                return ok(summaryLines.join('\n'));
            }
            if (mode === 'prune') {
                const retentionDays = days ?? 30;
                const pruned = auditLog.pruneAuditLogs(retentionDays);
                return ok(`Pruned ${pruned.deleted.length} audit log file(s) older than ${retentionDays} day(s); kept ${pruned.kept}.`);
            }
            const entries = auditLog.readAuditLogs({
                limit,
                days,
                event: eventFilter,
                tool: toolFilter
            });
            if (mode === 'export') {
                const payload = formatAuditExport(entries, format);
                if (outputFile) {
                    if (outputFile.includes('\0'))
                        return fail('Invalid output file path.');
                    const ws = ctx.loop?.workspaceRoot || process.cwd();
                    try {
                        const safeOut = await assertSafeWorkspaceOutput(outputFile, { workspaceRoot: ws });
                        if (isCredentialPath(safeOut)) {
                            return fail(`Refusing to overwrite credential or sensitive file: ${safeDisplay(safeOut)}`);
                        }
                        await atomicWriteFileSafe(safeOut, payload, { mode: 0o600 });
                        return ok(`Exported ${entries.length} audit entry(s) (${format}) to ${safeDisplay(safeOut)}`);
                    }
                    catch (err) {
                        return fail(`Could not write audit export: ${safeDisplay(errMsg(err))}`);
                    }
                }
                return ok(payload, { raw: true });
            }
            if (entries.length === 0) {
                return ok('No matching audit log entries found.');
            }
            const lines = [`Recent Audit Events (${entries.length})`, ''];
            for (const entry of entries) {
                const ts = safeDisplay(String(entry.ts || ''));
                const ev = safeDisplay(String(entry.event || 'event'));
                const tool = entry.tool ? ` tool=${safeDisplay(String(entry.tool))}` : '';
                const reason = entry.reason ? ` — ${safeDisplay(String(entry.reason)).slice(0, 120)}` : '';
                lines.push(`  ${ts}  [${ev}]${tool}${reason}`);
            }
            return ok(lines.join('\n'));
        }
    },
    {
        name: 'lsp',
        scope: 'local',
        usage: '/lsp [status|diagnostics <file>|symbols <file>|hover <file> <line> [col]|definition <file> <line> [col]]',
        description: 'Inspect Language Server Protocol servers or run live semantic code intelligence',
        dialogTitle: 'LSP Code Intelligence',
        complete: () => [
            { value: 'status', label: 'status', description: 'list installed and active language servers' },
            { value: 'diagnostics', label: 'diagnostics <file>', description: 'run live compiler/type diagnostics on a file' },
            { value: 'symbols', label: 'symbols <file>', description: 'list semantic symbols in a file' }
        ],
        run: async (argv, ctx = {}) => {
            const ws = ctx.loop?.workspaceRoot || process.cwd();
            const sub = (argv[0] || 'status').toLowerCase();
            if (sub === 'status') {
                return ok(formatLspStatusReport(ws));
            }
            if (sub === 'diagnostics' || sub === 'symbols') {
                const file = argv[1];
                if (!file)
                    return fail(`Usage: /lsp ${sub} <file>`);
                const res = await lspCodeIntel.execute({ action: sub, path: file }, { workspaceRoot: ws });
                return res.success ? ok(res.output || '') : fail(res.error || 'LSP query failed.');
            }
            if (sub === 'definition' || sub === 'references' || sub === 'hover') {
                const file = argv[1];
                const line = Number.parseInt(argv[2] || '', 10);
                const col = Number.parseInt(argv[3] || '1', 10);
                if (!file || !Number.isFinite(line) || line < 1) {
                    return fail(`Usage: /lsp ${sub} <file> <line> [column]`);
                }
                const res = await lspCodeIntel.execute({ action: sub, path: file, line, column: Number.isFinite(col) && col >= 1 ? col : 1 }, { workspaceRoot: ws });
                return res.success ? ok(res.output || '') : fail(res.error || 'LSP query failed.');
            }
            return fail(`Unknown lsp action "${safeDisplay(sub)}". Try: status, diagnostics, symbols, definition, references, hover.`);
        }
    },
    {
        name: 'worktree',
        aliases: ['wt'],
        scope: 'local',
        usage: '/worktree [list|create [name]|diff <id>|merge <id> [--squash] [--cleanup]|remove <id>|prune]',
        description: 'Manage isolated git worktrees for conflict-free parallel work',
        dialogTitle: 'Git Worktrees',
        complete: () => [
            { value: 'list', label: 'list', description: 'list git worktrees in this repository' },
            { value: 'create', label: 'create [name]', description: 'create a new isolated git worktree' },
            { value: 'diff', label: 'diff <id>', description: 'inspect diff for a managed worktree' },
            { value: 'merge', label: 'merge <id>', description: 'merge a managed worktree cleanly into the current branch' },
            { value: 'remove', label: 'remove <id>', description: 'remove a managed worktree and its temporary branch' },
            { value: 'prune', label: 'prune', description: 'clean stale worktree metadata' }
        ],
        run: async (argv, ctx = {}) => {
            const ws = ctx.loop?.workspaceRoot || process.cwd();
            const sub = (argv[0] || 'list').toLowerCase();
            try {
                if (sub === 'list') {
                    const list = listWorktrees(ws);
                    if (list.length === 0)
                        return ok('No Git worktrees found (workspace is not a Git repository).');
                    const lines = [`Git Worktrees (${list.length})`, ''];
                    for (const wt of list) {
                        const badge = wt.managed ? '[causyne]' : '[primary]';
                        lines.push(`  • ${wt.id} ${badge} branch=${safeDisplay(wt.branch || '(detached)')}`);
                        lines.push(`    ${safeDisplay(wt.path)}`);
                    }
                    return ok(lines.join('\n'));
                }
                if (sub === 'create') {
                    const created = createWorktree(ws, { name: argv[1] });
                    return ok(`Created isolated worktree "${created.id}" on branch ${created.branch}\n  Path: ${safeDisplay(created.path)}`);
                }
                if (sub === 'diff') {
                    const id = argv[1];
                    if (!id)
                        return fail('Usage: /worktree diff <id>');
                    const report = inspectWorktreeDiff(ws, id);
                    const header = `Worktree "${report.id}" (${report.branch || 'detached'}) — ${report.changedFiles.length} changed file(s)`;
                    return ok([header, report.stat, '', report.diff || '(no diff)'].filter(Boolean).join('\n'));
                }
                if (sub === 'merge') {
                    const id = argv[1];
                    if (!id)
                        return fail('Usage: /worktree merge <id> [--squash] [--cleanup]');
                    const squash = argv.includes('--squash');
                    const cleanup = argv.includes('--cleanup');
                    const res = mergeWorktree(ws, id, { squash, cleanup });
                    return res.merged ? ok(res.summary) : fail(`${res.summary}${res.error ? `\n${res.error}` : ''}`);
                }
                if (sub === 'remove') {
                    const id = argv[1];
                    if (!id)
                        return fail('Usage: /worktree remove <id>');
                    const res = removeWorktree(ws, id, { deleteBranch: !argv.includes('--keep-branch') });
                    return ok(`Removed worktree "${safeDisplay(id)}" (branch deleted: ${res.branchDeleted ? 'yes' : 'no'}).`);
                }
                if (sub === 'prune') {
                    const res = pruneManagedWorktrees(ws);
                    return ok(`Pruned ${res.pruned} stale managed worktree directory(s).`);
                }
                return fail(`Unknown worktree action "${safeDisplay(sub)}". Try: list, create, diff, merge, remove, prune.`);
            }
            catch (err) {
                return fail(safeDisplay(errMsg(err)));
            }
        }
    },
    {
        name: 'pr',
        scope: 'local',
        usage: '/pr [status|draft [baseBranch]|logs [runId]]',
        description: 'Inspect GitHub Pull Request status, draft diff-grounded PR summaries, or fetch failed CI logs',
        dialogTitle: 'Pull Request & CI',
        complete: () => [
            { value: 'status', label: 'status', description: 'show branch & PR check status' },
            { value: 'draft', label: 'draft [base]', description: 'generate a diff-grounded PR draft' },
            { value: 'logs', label: 'logs [runId]', description: 'fetch redacted failure logs from the latest failed CI run' }
        ],
        run: async (argv, ctx = {}) => {
            const ws = ctx.loop?.workspaceRoot || process.cwd();
            const sub = (argv[0] || 'status').toLowerCase();
            try {
                if (sub === 'status') {
                    return ok(formatPrStatusReport(inspectPrStatus(ws)));
                }
                if (sub === 'draft') {
                    const draft = preparePrDraft(ws, argv[1] || 'main');
                    return ok(`Title: ${draft.title}\n\n${draft.body}`);
                }
                if (sub === 'logs') {
                    const res = fetchFailedCiLogs(ws, argv[1]);
                    return res.ok ? ok(res.output) : fail(res.output);
                }
                return fail(`Unknown pr action "${safeDisplay(sub)}". Try: status, draft, logs.`);
            }
            catch (err) {
                return fail(safeDisplay(errMsg(err)));
            }
        }
    },
    {
        name: 'rules',
        scope: 'local',
        usage: '/rules',
        description: 'Show hierarchical project instructions loaded from .causyne/personalization.md, CAUSYNE.md, AGENTS.md, CLAUDE.md, and .causyne/rules/',
        dialogTitle: 'Project Rules',
        run: async (_argv, ctx = {}) => {
            const ws = ctx.loop?.workspaceRoot || process.cwd();
            return ok(formatProjectRulesReport(ws));
        }
    },
    {
        name: 'personalization',
        aliases: ['persona', 'instructions'],
        scope: 'local',
        usage: '/personalization [show | set <text> | append <text> | global <text> | clear [project|global] | memory on|off [global] | tool-memory on|off [global] | forget [project|all]]',
        description: 'Manage per-project personalization instructions (.causyne/personalization.md), global instructions, and Causyne memory controls',
        dialogTitle: 'Personalization',
        complete: () => [
            { value: 'show', label: 'show', description: 'inspect project & global personalization and memory controls' },
            { value: 'set ', label: 'set <text>', description: 'save per-project personalization (.causyne/personalization.md)' },
            { value: 'append ', label: 'append <text>', description: 'append a directive to this project personalization' },
            { value: 'global ', label: 'global <text>', description: 'save global instructions (~/.causyne/CAUSYNE.md)' },
            { value: 'clear project', label: 'clear project', description: 'clear this project personalization' },
            { value: 'clear global', label: 'clear global', description: 'clear global instructions' },
            { value: 'memory on', label: 'memory on', description: 'enable Causyne memories for this project' },
            { value: 'memory off', label: 'memory off', description: 'disable Causyne memories for this project' },
            { value: 'tool-memory on', label: 'tool-memory on', description: 'allow memories from MCP/web tool-assisted chats' },
            { value: 'tool-memory off', label: 'tool-memory off', description: 'disable memories from MCP/web tool-assisted chats' },
            { value: 'forget project', label: 'forget project', description: 'delete stored memories for this project' },
            { value: 'forget all', label: 'forget all', description: 'delete all Causyne memories on this device' }
        ],
        run: async (argv, ctx = {}) => {
            const ws = ctx.loop?.workspaceRoot || process.cwd();
            const sub = String(argv[0] || 'show').toLowerCase();
            const invalidateLoop = () => {
                if (ctx.loop && 'staticContext' in ctx.loop) {
                    ctx.loop.staticContext = null;
                }
            };
            const renderOverview = () => {
                const info = readPersonalizationOverview(ws);
                const lines = [
                    'Causyne Personalization & Memory',
                    `  Workspace         : ${safeDisplay(info.workspaceRoot)}`,
                    `  Project file      : ${info.project.displayPath} (${info.project.exists ? `${info.project.bytes} bytes` : 'not set'})`,
                    `  Global file       : ${info.global.displayPath} (${info.global.exists ? `${info.global.bytes} bytes` : 'not set'})`,
                    `  Memories          : ${info.memory.enabled ? 'enabled' : 'disabled'} (source: ${info.memory.source})`,
                    `  Tool-assisted mem : ${info.memory.allowToolAssisted ? 'allowed' : 'blocked'} (MCP/web chats)`,
                    `  Stored memories   : ${info.memoryStats.projectFacts} project facts (${info.memoryStats.totalFacts} total), ${info.memoryStats.projectObservations} project observations (${info.memoryStats.totalObservations} total)`
                ];
                if (info.project.content.trim()) {
                    lines.push('', 'Project Personalization (.causyne/personalization.md):', info.project.content.trim());
                }
                if (info.global.content.trim()) {
                    lines.push('', 'Global Instructions (~/.causyne/CAUSYNE.md):', info.global.content.trim());
                }
                if (info.activeRules.length > 0) {
                    lines.push('', `Active Instruction Files (${info.activeRules.length}):`);
                    for (const r of info.activeRules) {
                        lines.push(`  • [${r.scope}] ${safeDisplay(r.label)} (${r.bytes} bytes)`);
                    }
                }
                lines.push('', 'Usage: /personalization set <text> | append <text> | global <text> | clear [project|global] | memory on|off [global] | tool-memory on|off [global] | forget [project|all]');
                return lines.join('\n');
            };
            try {
                if (sub === 'show' || sub === 'status') {
                    return ok(renderOverview());
                }
                if (sub === 'set') {
                    const text = argv.slice(1).join(' ').trim();
                    if (!text)
                        return fail('Usage: /personalization set <project instructions>');
                    const doc = savePersonalizationInstructions(ws, 'project', text);
                    invalidateLoop();
                    return ok(`Saved project personalization to ${doc.displayPath} (${doc.bytes} bytes). Active immediately for this workspace.`);
                }
                if (sub === 'append') {
                    const text = argv.slice(1).join(' ').trim();
                    if (!text)
                        return fail('Usage: /personalization append <additional project instruction>');
                    const existing = readPersonalizationOverview(ws).project.content.trim();
                    const combined = existing ? `${existing}\n\n${text}` : text;
                    const doc = savePersonalizationInstructions(ws, 'project', combined);
                    invalidateLoop();
                    return ok(`Updated project personalization at ${doc.displayPath} (${doc.bytes} bytes). Active immediately for this workspace.`);
                }
                if (sub === 'global') {
                    const text = argv.slice(1).join(' ').trim();
                    if (!text)
                        return fail('Usage: /personalization global <global instructions>');
                    const doc = savePersonalizationInstructions(ws, 'global', text);
                    invalidateLoop();
                    return ok(`Saved global instructions to ${doc.displayPath} (${doc.bytes} bytes).`);
                }
                if (sub === 'clear') {
                    const scopeArg = String(argv[1] || 'project').toLowerCase();
                    if (scopeArg !== 'project' && scopeArg !== 'global') {
                        return fail('Usage: /personalization clear [project|global]');
                    }
                    savePersonalizationInstructions(ws, scopeArg, '');
                    invalidateLoop();
                    return ok(`Cleared ${scopeArg} personalization instructions.`);
                }
                if (sub === 'memory') {
                    const toggle = String(argv[1] || '').toLowerCase();
                    const scopeArg = String(argv[2] || 'project').toLowerCase() === 'global' ? 'global' : 'project';
                    if (toggle !== 'on' && toggle !== 'off' && toggle !== 'inherit') {
                        return fail('Usage: /personalization memory on|off|inherit [project|global]');
                    }
                    const value = toggle === 'inherit' ? null : toggle === 'on';
                    const policy = saveMemoryPreferences(ws, scopeArg, { enabled: value });
                    invalidateLoop();
                    return ok(`Causyne memories (${scopeArg}): ${policy.enabled ? 'enabled' : 'disabled'} (effective source: ${policy.source}).`);
                }
                if (sub === 'tool-memory' || sub === 'tool-assisted') {
                    const toggle = String(argv[1] || '').toLowerCase();
                    const scopeArg = String(argv[2] || 'project').toLowerCase() === 'global' ? 'global' : 'project';
                    if (toggle !== 'on' && toggle !== 'off' && toggle !== 'inherit') {
                        return fail('Usage: /personalization tool-memory on|off|inherit [project|global]');
                    }
                    const value = toggle === 'inherit' ? null : toggle === 'on';
                    const policy = saveMemoryPreferences(ws, scopeArg, { allowToolAssisted: value });
                    invalidateLoop();
                    return ok(`Tool-assisted chat memories (${scopeArg}): ${policy.allowToolAssisted ? 'allowed' : 'blocked'} (effective source: ${policy.source}).`);
                }
                if (sub === 'forget' || sub === 'delete') {
                    const scopeArg = String(argv[1] || 'project').toLowerCase() === 'all' ? 'all' : 'project';
                    const deleted = deleteCausyneMemories(ws, scopeArg);
                    invalidateLoop();
                    return ok(`Deleted Causyne memories (${scopeArg}): ${deleted.factsRemoved} facts, ${deleted.observationsRemoved} observations, ${deleted.summariesRemoved} summaries removed.`);
                }
                return fail(`Unknown /personalization action "${safeDisplay(sub)}". Try: show, set, append, global, clear, memory, tool-memory, forget.`);
            }
            catch (err) {
                return fail(safeDisplay(errMsg(err)));
            }
        }
    },
    {
        name: 'map',
        aliases: ['repomap'],
        scope: 'local',
        usage: '/map [--chars N] [focusFile...]',
        description: 'Render a PageRank-ranked repository symbol and dependency architecture map',
        dialogTitle: 'Repository Map',
        run: async (argv, ctx = {}) => {
            const ws = ctx.loop?.workspaceRoot || process.cwd();
            let maxChars = 6000;
            const focusFiles = [];
            for (let i = 0; i < argv.length; i++) {
                const tok = argv[i] ?? '';
                if (tok === '--chars') {
                    const parsed = Number.parseInt(argv[++i] || '6000', 10);
                    if (Number.isFinite(parsed) && parsed >= 400)
                        maxChars = Math.min(48_000, parsed);
                }
                else if (tok.startsWith('--chars=')) {
                    const parsed = Number.parseInt(tok.slice('--chars='.length), 10);
                    if (Number.isFinite(parsed) && parsed >= 400)
                        maxChars = Math.min(48_000, parsed);
                }
                else if (tok && !tok.startsWith('-')) {
                    focusFiles.push(tok);
                }
            }
            const result = buildRepoMap(ws, { maxChars, focusFiles });
            return ok(result.rendered);
        }
    },
    {
        name: 'tasks',
        scope: 'local',
        usage: '/tasks [list|output <id>|stop <id>]',
        description: 'Inspect or stop managed OS-sandboxed background tasks',
        dialogTitle: 'Background Tasks',
        complete: () => [
            { value: 'list', label: 'list', description: 'list managed background tasks' },
            { value: 'output', label: 'output <id>', description: 'read buffered output from a task' },
            { value: 'stop', label: 'stop <id>', description: 'stop a running background task' }
        ],
        run: async (argv) => {
            const sub = (argv[0] || 'list').toLowerCase();
            if (sub === 'list') {
                const list = backgroundTaskManager.list();
                if (list.length === 0)
                    return ok('No managed background tasks recorded.');
                const lines = [`Background Tasks (${list.length})`, ''];
                for (const t of list) {
                    lines.push(`  • ${t.taskId} [${t.status}] (${t.sandboxBackend}) ${t.label}`);
                }
                return ok(lines.join('\n'));
            }
            const id = argv[1];
            if (!id)
                return fail(`Usage: /tasks ${sub} <taskId>`);
            try {
                if (sub === 'output') {
                    const res = backgroundTaskManager.readOutput(id, 0);
                    return ok(res.output || `(no output yet; status=${res.status.status})`);
                }
                if (sub === 'stop') {
                    const snap = backgroundTaskManager.stop(id);
                    return ok(`Stopped background task ${snap.taskId} (status=${snap.status}).`);
                }
                return fail(`Unknown tasks action "${safeDisplay(sub)}". Try: list, output, stop.`);
            }
            catch (err) {
                return fail(safeDisplay(errMsg(err)));
            }
        }
    },
    {
        name: 'eval',
        scope: 'local',
        usage: '/eval [--json]',
        description: 'Run the reproducible Causyne coding & governance benchmark suite',
        dialogTitle: 'Coding Eval Scorecard',
        run: async (argv) => {
            const asJson = argv.includes('--json');
            const scorecard = await runCodingEvalSuite();
            const output = asJson ? JSON.stringify(scorecard, null, 2) : formatEvalScorecard(scorecard);
            return scorecard.passedTasks === scorecard.totalTasks
                ? ok(output, asJson ? { raw: true } : {})
                : fail(output);
        }
    },
    {
        name: 'update',
        aliases: ['upgrade'],
        scope: 'local',
        usage: '/update [--check]',
        description: 'Check for or install the latest Causyne Agent release',
        dialogTitle: 'Update',
        run: async (argv) => {
            const checkOnly = argv.includes('--check');
            if (checkOnly) {
                try {
                    const check = await checkForUpdate({ timeoutMs: 15_000 });
                    if (check.available) {
                        return ok(`Update available: Causyne Agent v${check.current} → v${check.latest}. Run /update to install.`);
                    }
                    return ok(`Causyne Agent v${check.current} is up to date.`);
                }
                catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    return fail(`Update check failed: ${msg}`);
                }
            }
            const res = await runSelfUpdate(false, { force: true, timeoutMs: 15_000 });
            if (res.updated) {
                return ok(`Updated Causyne Agent v${res.current || getPackageVersion()} → v${res.latest}. Restart \`causyne\` to run the new version.`);
            }
            if (res.reason === 'current') {
                return ok(`Causyne Agent v${res.current || getPackageVersion()} is already up to date.`);
            }
            if (res.reason === 'source-checkout') {
                return ok('This is a source checkout or project-local install. Update with Git or your project package manager.');
            }
            return fail(`Update failed: ${res.error || 'unknown error'}`);
        }
    },
    {
        name: 'version',
        aliases: ['v', 'about'],
        scope: 'local',
        usage: '/version',
        description: 'Display Causyne Agent version and runtime environment',
        dialogTitle: 'Version',
        run: async () => {
            const version = getPackageVersion();
            const config = loadConfig();
            const updateNotice = readUpdateNotice({ currentVersion: version });
            const lines = [
                `Causyne Agent v${version}`,
                `  Runtime  : Node.js ${process.version} (${process.platform} ${process.arch})`,
                `  Provider : ${config.provider || 'default'}`,
                `  Model    : ${config.model || 'default'}`,
                `  License  : Business Source License 1.1 (BUSL-1.1)`,
                `  Website  : https://causyne.com`
            ];
            if (updateNotice?.kind === 'available' && updateNotice.latest) {
                lines.push(`  Update   : v${updateNotice.latest} available — run /update`);
            }
            return ok(lines.join('\n'));
        }
    },
    {
        name: 'exit',
        aliases: ['quit'],
        scope: 'local',
        usage: '/exit',
        description: 'Leave the chat',
        run: () => ok('Goodbye.', { effect: 'exit' })
    }
];
// ---------------------------------------------------------------------------
// Lookup and parsing
// ---------------------------------------------------------------------------
export function resolveCommand(name) {
    const normalized = String(name || '').replace(/^\//, '').trim().toLowerCase();
    if (!normalized)
        return null;
    return COMMANDS.find(c => c.name === normalized || (c.aliases || []).includes(normalized)) || null;
}
/** Commands visible on the local terminal surface. */
/**
 * Drop the YAML frontmatter before showing a skill to a human.
 *
 * The frontmatter is routing metadata for the agent — `name:` and
 * `description:` — and printing it verbatim is why an invoked skill looked like
 * a file dump rather than a procedure.
 */
function stripFrontmatter(content) {
    const text = String(content == null ? '' : content);
    let start = -1;
    if (text.startsWith('---\n')) {
        start = 4;
    }
    else if (text.startsWith('---\r\n')) {
        start = 5;
    }
    if (start === -1)
        return text;
    let pos = start;
    while (pos <= text.length) {
        const nl = text.indexOf('\n', pos);
        const lineEnd = nl === -1 ? text.length : nl;
        const rawLine = text.slice(pos, lineEnd);
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line === '---') {
            let restStart = nl === -1 ? text.length : nl + 1;
            while (restStart < text.length && (text.charCodeAt(restStart) === 10 || text.charCodeAt(restStart) === 13)) {
                restStart++;
            }
            return text.slice(restStart);
        }
        if (nl === -1)
            break;
        pos = nl + 1;
    }
    return text;
}
export function listCommands(surface = 'terminal') {
    return surface === 'terminal' ? COMMANDS.slice() : [];
}
/**
 * Split a raw input line into a command and its arguments.
 *
 * Returns null for anything that is not a slash command, which is the signal to
 * the caller that this line is a task for the agent. A bare "/" is not a
 * command, and neither is a path like "/usr/local/bin" — requiring a letter
 * immediately after the slash keeps absolute paths out of the command namespace.
 */
/**
 * Tokenize slash-command arguments in linear O(n) time supporting single quotes,
 * double quotes, and macOS/POSIX escaped spaces while preserving literal
 * Windows backslashes before ordinary path characters (e.g. `C:\Users\name`).
 */
export function tokenizeCommandArgs(input) {
    const tokens = [];
    let current = '';
    let inToken = false;
    let quote = null;
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (quote === "'") {
            if (ch === "'") {
                quote = null;
            }
            else {
                current += ch;
            }
            continue;
        }
        if (quote === '"') {
            if (ch === '"') {
                quote = null;
            }
            else if (ch === '\\' && i + 1 < input.length) {
                const next = input[i + 1];
                if (next === '"' || next === '\\') {
                    current += next;
                    i++;
                }
                else {
                    current += ch;
                }
            }
            else {
                current += ch;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            inToken = true;
            continue;
        }
        if (ch === '\\' && i + 1 < input.length) {
            const next = input[i + 1];
            if (next === ' ' || next === '\t' || next === '"' || next === "'") {
                current += next;
                inToken = true;
                i++;
                continue;
            }
        }
        if (/\s/.test(ch)) {
            if (inToken) {
                tokens.push(current);
                current = '';
                inToken = false;
            }
            continue;
        }
        current += ch;
        inToken = true;
    }
    if (inToken) {
        tokens.push(current);
    }
    return tokens;
}
export function parseCommand(input) {
    if (typeof input !== 'string' || input.length > 65_536 || input.includes('\0'))
        return null;
    const trimmed = input.trim();
    if (!trimmed.startsWith('/'))
        return null;
    const parts = tokenizeCommandArgs(trimmed.slice(1));
    const name = (parts.shift() || '').toLowerCase();
    // The name must be a single bare word. Requiring that is what keeps absolute
    // paths out of the command namespace: "/usr/local/bin" has a slash in its
    // first token, so it is a task for the agent, not a command named
    // "usr/local/bin". Anchored, not a loose prefix test — see rules.json ZM-09
    // on why guards must be context-aware.
    if (!/^[a-z?][a-z0-9_-]*$/.test(name))
        return null;
    return { name, argv: parts, raw: trimmed };
}
export function isCommandInput(input) {
    return parseCommand(input) !== null;
}
/**
 * Execute a parsed command.
 *
 * Never throws: a command that fails reports it as output, because both surfaces
 * render the result into a conversation rather than a stack trace.
 */
export async function runCommand(name, argv, ctx) {
    const safeCtx = ctx && typeof ctx === 'object' ? ctx : {};
    const safeArgv = Array.isArray(argv) ? argv.map(a => String(a ?? '')) : [];
    const surface = safeCtx.surface || 'terminal';
    const command = resolveCommand(name);
    if (!command) {
        return fail(`Unknown command "/${safeDisplay(name)}". Try /help.`);
    }
    if (surface !== 'terminal') {
        return fail(`"/${command.name}" is not available on this surface.`);
    }
    try {
        const result = await command.run(safeArgv, { ...safeCtx, surface });
        if (command.dialogTitle && result && !result.effect) {
            return { ...result, effect: 'dialog', title: command.dialogTitle };
        }
        return result;
    }
    catch (e) {
        return fail(`/${command.name} failed: ${safeDisplay(redactProviderSecrets(errMsg(e)))}`);
    }
}
/** Convenience for a surface holding a raw line. Returns null if not a command. */
export async function handleInput(input, ctx = {}) {
    const parsed = parseCommand(input);
    if (!parsed)
        return null;
    return runCommand(parsed.name, parsed.argv, ctx);
}

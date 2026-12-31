import { formatToolContracts, toolContractUpdate, contractFingerprint } from './toolContracts.js';
export function noncachedTokens(usage) {
    if (!usage)
        return 0;
    const finite = (value) => Number.isFinite(value) ? Math.max(0, value ?? 0) : 0;
    const input = usage.uncachedPromptTokens !== undefined
        ? finite(usage.uncachedPromptTokens)
        : finite(usage.cachedPromptTokens) > finite(usage.promptTokens)
            ? finite(usage.promptTokens)
            : Math.max(0, finite(usage.promptTokens) - finite(usage.cachedPromptTokens));
    return input + finite(usage.completionTokens);
}
import { determineToolScope } from '../smartToolsUse.js';
import { PEER_COLLABORATION_POLICY } from './collaborationPolicy.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLaunchOnlyPrompt } from '../launchIntent.js';
import { LLMProvider } from './base.js';
import { peerCallTokenCeiling, peerNativeActionCeiling, shouldRetryPeerError, remainingDesktopTime, createBudgetError, DEFAULT_AGY_CALL_TOKENS } from '../budget/budgetPolicy.js';
import { extractToolCallJsonObjects, stripToolCallMarkup, stripThinkBlocks, resolveToolCallEnvelopeArguments } from '../implementationPlan.js';
/**
 * Baseline fallback models for instant offline availability.
 * Live models are autodetected dynamically from `agy models`
 * and cached in ~/.causyne/models_cache.json.
 */
export const BASELINE_ANTIGRAVITY_MODELS = {
    'Gemini 4 Neon (Low)': 'gemini-4-neon-low',
    'Gemini 4 Neon (Medium)': 'gemini-4-neon-medium',
    'Gemini 4 Neon (High)': 'gemini-4-neon-high',
    'Gemini 4 Neon (XHigh)': 'gemini-4-neon-xhigh',
    'Gemini 4 Carbon (Low)': 'gemini-4-carbon-low',
    'Gemini 4 Carbon (Medium)': 'gemini-4-carbon-medium',
    'Gemini 4 Carbon (High)': 'gemini-4-carbon-high',
    'Gemini 4 Hydrogen (Low)': 'gemini-4-hydrogen-low',
    'Gemini 4 Hydrogen (Medium)': 'gemini-4-hydrogen-medium',
    'Gemini 4 Hydrogen (High)': 'gemini-4-hydrogen-high',
    'Gemini 4 Hydrogen (XHigh)': 'gemini-4-hydrogen-xhigh',
    'Orchestrator (Neon)': 'gemini-pro-orchestrator-neon',
    'Orchestrator (Carbon)': 'gemini-pro-orchestrator',
    'Orchestrator (Argon)': 'gemini-pro-orchestrator-argon',
    'Claude Sonnet 5.5 (Low)': 'claude-sonnet-5-5-low',
    'Claude Sonnet 5.5 (Medium)': 'claude-sonnet-5-5-medium',
    'Claude Sonnet 5.5 (High)': 'claude-sonnet-5-5-high',
    'Claude Opus 5.5 (Low)': 'claude-opus-5-5-low',
    'Claude Opus 5.5 (Medium)': 'claude-opus-5-5-medium',
    'Claude Opus 5.5 (High)': 'claude-opus-5-5-high'
};
const LEGACY_ANTIGRAVITY_MODELS = {
    'Gemini 3.8 Flash (Low)': 'gemini-3.8-flash-low',
    'Gemini 3.8 Flash (Medium)': 'gemini-3.8-flash-medium',
    'Gemini 3.8 Flash (High)': 'gemini-3.8-flash-high',
    'Gemini 4 Argon (Low)': 'gemini-4-argon-low',
    'Gemini 4 Argon (Medium)': 'gemini-4-argon-medium',
    'Gemini 4 Argon (High)': 'gemini-4-argon-high',
    'GPT-OSS 120B (Medium)': 'gpt-oss-120b-medium'
};
export const ANTIGRAVITY_MODEL_IDS = {
    ...LEGACY_ANTIGRAVITY_MODELS,
    ...BASELINE_ANTIGRAVITY_MODELS
};
export const ANTIGRAVITY_LABEL_BY_ID = Object.fromEntries(Object.entries(ANTIGRAVITY_MODEL_IDS).map(([label, id]) => [id, label]));
export const ANTIGRAVITY_MODELS = Object.keys(BASELINE_ANTIGRAVITY_MODELS);
export function defaultAgyInactivityTimeoutMs(modelSlug, effort) {
    const slug = String(modelSlug || '').toLowerCase();
    const eff = String(effort || '').toLowerCase();
    if (eff === 'high' || eff === 'xhigh' || eff === 'max'
        || /(?:^|-)(?:high|xhigh|max)$/.test(slug)
        || slug.includes('orchestrator')
        || slug.includes('opus')) {
        return 600_000;
    }
    return 300_000;
}
export function synthesizeAgySlug(input) {
    if (typeof input !== 'string' || /[\r\n\0]/.test(input))
        return '';
    const trimmed = input.trim();
    if (!trimmed)
        return '';
    if (!/[\s()]/.test(trimmed)) {
        return trimmed;
    }
    let slug = trimmed
        .toLowerCase()
        .replace(/\(([^()]+)\)/g, ' $1 ')
        .replace(/[^a-z0-9.]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .replace(/-{2,}/g, '-');
    if (slug.startsWith('claude-')) {
        slug = slug.replace(/\./g, '-');
    }
    return slug;
}
const FORBIDDEN_MODEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export function registerAntigravityModel(slug, label) {
    if (!slug || typeof slug !== 'string' || /[\r\n\0]/.test(slug))
        return;
    const rawSlug = slug.trim();
    const cleanLabel = (label && typeof label === 'string' && !/[\r\n\0]/.test(label) && label.trim()) || rawSlug;
    if (!rawSlug || FORBIDDEN_MODEL_KEYS.has(rawSlug) || FORBIDDEN_MODEL_KEYS.has(cleanLabel))
        return;
    const cleanSlug = /[\s()]/.test(rawSlug)
        ? (ANTIGRAVITY_MODEL_IDS[rawSlug] || synthesizeAgySlug(rawSlug))
        : rawSlug;
    ANTIGRAVITY_MODEL_IDS[cleanLabel] = cleanSlug;
    ANTIGRAVITY_MODEL_IDS[cleanSlug] = cleanSlug;
    ANTIGRAVITY_LABEL_BY_ID[cleanSlug] = cleanLabel;
    if (!ANTIGRAVITY_MODELS.includes(cleanLabel)) {
        ANTIGRAVITY_MODELS.push(cleanLabel);
    }
}
/**
 * Authoritatively replace the active Antigravity model list with the live
 * models returned by the user's current Antigravity account/tier, while
 * preserving slug lookup mappings in ANTIGRAVITY_MODEL_IDS.
 */
export function replaceAntigravityModels(items) {
    const nextLabels = [];
    for (const item of items) {
        if (typeof item === 'string') {
            const trimmed = item.trim();
            if (!trimmed)
                continue;
            const existingSlug = ANTIGRAVITY_MODEL_IDS[trimmed] || synthesizeAgySlug(trimmed);
            const label = ANTIGRAVITY_LABEL_BY_ID[trimmed] || trimmed;
            registerAntigravityModel(existingSlug, label);
            if (!nextLabels.includes(label))
                nextLabels.push(label);
        }
        else if (item && typeof item === 'object' && typeof item.id === 'string') {
            const id = item.id.trim();
            if (!id)
                continue;
            const label = (item.label && item.label.trim()) || ANTIGRAVITY_LABEL_BY_ID[id] || id;
            registerAntigravityModel(id, label);
            if (!nextLabels.includes(label))
                nextLabels.push(label);
        }
    }
    if (nextLabels.length > 0) {
        ANTIGRAVITY_MODELS.splice(0, ANTIGRAVITY_MODELS.length, ...nextLabels);
    }
    return [...ANTIGRAVITY_MODELS];
}
export function parseAgyModelsOutput(stdout, options = {}) {
    const result = [];
    if (!stdout || typeof stdout !== 'string')
        return result;
    const lines = stdout.replace(/\r/g, '\n').split(/\n+/);
    for (const rawLine of lines) {
        const line = rawLine.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim();
        if (!line)
            continue;
        if (/^(fetching|loading|no models|error|warning|usage|available)/i.test(line))
            continue;
        if (line.endsWith('…') || line.endsWith('...'))
            continue;
        const cleanLine = line.replace(/^[^a-zA-Z0-9_-]+/, '');
        const match = cleanLine.match(/^([a-z0-9_.-]+)(?:\s+(.+))?$/i);
        if (!match)
            continue;
        const id = match[1].trim();
        const label = ((match[2] && match[2].trim()) || id).replace(/\s+\(default\)$/i, '').trim();
        result.push({ id, label });
        registerAntigravityModel(id, label);
    }
    if (options.replaceActiveList && result.length > 0) {
        replaceAntigravityModels(result);
    }
    return result;
}
export function isAntigravityOnboarded() {
    try {
        const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
        if (!home || !path.isAbsolute(home))
            return false;
        const onboardingFile = path.join(home, '.gemini', 'antigravity-cli', 'cache', 'onboarding.json');
        if (fs.existsSync(onboardingFile)) {
            const parsed = JSON.parse(fs.readFileSync(onboardingFile, 'utf8'));
            if (parsed && parsed.onboardingComplete === true)
                return true;
        }
        const oauthFile = path.join(home, '.gemini', 'oauth_creds.json');
        if (fs.existsSync(oauthFile))
            return true;
    }
    catch {
        // ignore read errors
    }
    return false;
}
function hydrateModelsFromDiskCache() {
    try {
        const fallbackHome = process.env.HOME || process.env.USERPROFILE || os.homedir();
        const causyneDir = process.env.CAUSYNE_HOME
            || (fallbackHome && path.isAbsolute(fallbackHome) ? path.join(fallbackHome, '.causyne') : '');
        if (!causyneDir)
            return;
        const cacheFile = path.join(causyneDir, 'models_cache.json');
        if (!fs.existsSync(cacheFile))
            return;
        const content = fs.readFileSync(cacheFile, 'utf8');
        const parsed = JSON.parse(content);
        const agyEntry = parsed?.providers?.antigravity;
        if (agyEntry?.modelIdMap && typeof agyEntry.modelIdMap === 'object') {
            for (const [label, slug] of Object.entries(agyEntry.modelIdMap)) {
                if (typeof slug === 'string' && slug.trim()) {
                    registerAntigravityModel(slug.trim(), label);
                }
            }
        }
        const agyModels = agyEntry?.models;
        if (Array.isArray(agyModels) && agyModels.length > 0) {
            for (const item of agyModels) {
                if (typeof item === 'string' && item.trim()) {
                    const trimmed = item.trim();
                    const slug = ANTIGRAVITY_MODEL_IDS[trimmed] || synthesizeAgySlug(trimmed);
                    registerAntigravityModel(slug, trimmed);
                }
            }
        }
    }
    catch {
        // Ignore cache read errors
    }
}
hydrateModelsFromDiskCache();
export function resolveAgyModelId(model) {
    if (typeof model !== 'string' || /[\r\n\0]/.test(model))
        return '';
    const trimmed = model.trim();
    if (!trimmed)
        return '';
    if (Object.hasOwn(ANTIGRAVITY_MODEL_IDS, trimmed)) {
        return ANTIGRAVITY_MODEL_IDS[trimmed];
    }
    const lower = trimmed.toLowerCase();
    for (const [key, slug] of Object.entries(ANTIGRAVITY_MODEL_IDS)) {
        if (key.toLowerCase() === lower || slug.toLowerCase() === lower) {
            return slug;
        }
    }
    const effort = resolveAgyEffort(trimmed);
    const candidateWithEffort = `${lower}-${effort}`;
    for (const [key, slug] of Object.entries(ANTIGRAVITY_MODEL_IDS)) {
        if (slug.toLowerCase() === candidateWithEffort || key.toLowerCase() === candidateWithEffort) {
            return slug;
        }
    }
    for (const [key, slug] of Object.entries(ANTIGRAVITY_MODEL_IDS)) {
        if (slug.toLowerCase().startsWith(lower) || key.toLowerCase().startsWith(lower)) {
            return slug;
        }
    }
    if (/[\s()]/.test(trimmed)) {
        return synthesizeAgySlug(trimmed);
    }
    return trimmed;
}
export function resolveAgyEffort(model) {
    if (typeof model !== 'string')
        return 'low';
    const m = model.toLowerCase();
    if (m.includes('(low)') || m.includes('-low'))
        return 'low';
    if (m.includes('(medium)') || m.includes('-medium'))
        return 'medium';
    if (m.includes('(high)') || m.includes('-high'))
        return 'high';
    if (m.includes('(xhigh)') || m.includes('-xhigh'))
        return 'xhigh';
    if (m.includes('(max)') || m.includes('-max'))
        return 'max';
    return 'low';
}
const VALID_AGY_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
function findRegisteredAgySlug(candidateLower) {
    for (const slug of Object.values(ANTIGRAVITY_MODEL_IDS)) {
        if (slug.toLowerCase() === candidateLower)
            return slug;
    }
    return null;
}
/**
 * Resolve the exact `--model` slug and optional `--effort` flag for `agy` CLI
 * without ever emitting a conflicting pair (e.g. `--model gemini-4-neon-xhigh --effort max`)
 * or passing `--effort` to unsuffixed orchestrator models that reject it.
 */
export function resolveAgyCliModelAndEffort(model, rawReasoningEffort) {
    const baseSlug = resolveAgyModelId(model);
    if (!baseSlug)
        return { modelSlug: '', effort: null };
    const cleanedEffort = typeof rawReasoningEffort === 'string'
        ? rawReasoningEffort.trim().toLowerCase()
        : '';
    const requestedEffort = VALID_AGY_EFFORTS.has(cleanedEffort) ? cleanedEffort : null;
    const suffixMatch = /^(.+?)-(minimal|low|medium|high|xhigh|max)$/i.exec(baseSlug);
    if (suffixMatch && suffixMatch[1] && suffixMatch[2]) {
        const baseFamily = suffixMatch[1];
        const slugEffort = suffixMatch[2].toLowerCase();
        if (requestedEffort && requestedEffort !== slugEffort) {
            const sibling = findRegisteredAgySlug(`${baseFamily.toLowerCase()}-${requestedEffort}`);
            if (sibling) {
                return { modelSlug: sibling, effort: null };
            }
        }
        // Suffixed slugs already carry the exact effort tier; omitting `--effort`
        // avoids redundant/conflicting flag rejection on every `agy` version.
        return { modelSlug: baseSlug, effort: null };
    }
    if (requestedEffort) {
        const sibling = findRegisteredAgySlug(`${baseSlug.toLowerCase()}-${requestedEffort}`);
        if (sibling) {
            return { modelSlug: sibling, effort: null };
        }
    }
    // Unsuffixed models (such as orchestrators) reject `--effort`.
    return { modelSlug: baseSlug, effort: null };
}
export function isAntigravityProvider(provider) {
    if (!provider)
        return false;
    const p = String(provider).toLowerCase();
    return p === 'antigravity' || p === 'agy' || p.startsWith('antigravity/') || p.startsWith('agy/');
}
export function isAntigravityModel(input) {
    if (typeof input !== 'string' || !input.trim())
        return false;
    const trimmed = input.trim();
    if (Object.hasOwn(ANTIGRAVITY_MODEL_IDS, trimmed))
        return true;
    const lower = trimmed.toLowerCase();
    for (const [key, slug] of Object.entries(ANTIGRAVITY_MODEL_IDS)) {
        if (key.toLowerCase() === lower || slug.toLowerCase() === lower)
            return true;
    }
    if (trimmed.includes('/') ||
        trimmed.startsWith('deepseek') ||
        trimmed.startsWith('qwen') ||
        trimmed.startsWith('kimi') ||
        trimmed.startsWith('gpt-4') ||
        trimmed.startsWith('gpt-5') ||
        trimmed.startsWith('o1') ||
        trimmed.startsWith('o3')) {
        return false;
    }
    return true;
}
export function resolveAgyBinary() {
    const envPath = process.env.PATH || process.env.Path || '';
    const home = os.homedir();
    const homeDirs = home && path.isAbsolute(home)
        ? [
            path.join(home, '.local', 'bin'),
            path.join(home, '.antigravity', 'antigravity', 'bin'),
            path.join(home, '.gemini', 'antigravity-ide', 'bin')
        ]
        : [];
    const searchDirs = [
        ...envPath.split(path.delimiter),
        ...homeDirs,
        '/Applications/Antigravity.app/Contents/Resources/app/bin',
        '/Applications/Antigravity IDE.app/Contents/Resources/app/bin'
    ];
    const binNames = ['agy', 'antigravity'];
    const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
    for (const rawDir of searchDirs) {
        const dir = rawDir.trim();
        if (!dir || !path.isAbsolute(dir))
            continue;
        for (const name of binNames) {
            for (const ext of extensions) {
                const full = path.join(dir, `${name}${ext}`);
                try {
                    if (fs.statSync(full).isFile()) {
                        if (process.platform !== 'win32')
                            fs.accessSync(full, fs.constants.X_OK);
                        return full;
                    }
                }
                catch {
                    // ignore inaccessible or non-executable path
                }
            }
        }
    }
    return 'agy';
}
function describeNativeAction(toolInfo) {
    const parameters = toolInfo && typeof toolInfo === 'object' ? toolInfo.parameters : null;
    if (parameters && typeof parameters === 'object') {
        for (const key of ['Path', 'path', 'file_path', 'filePath', 'FilePath', 'AbsolutePath', 'TargetFile', 'target_file', 'CommandLine', 'command', 'url']) {
            const value = parameters[key];
            if (typeof value === 'string' && value.trim())
                return value.trim();
        }
    }
    for (const key of ['toolAction', 'tool_action', 'toolSummary', 'tool_summary']) {
        const value = toolInfo && toolInfo[key];
        if (typeof value === 'string' && value.trim())
            return value.trim();
    }
    return undefined;
}
function cleanCommandString(raw) {
    if (typeof raw !== 'string')
        return '';
    let cmd = raw.trim();
    if ((cmd.startsWith('"') && cmd.endsWith('"')) || (cmd.startsWith("'") && cmd.endsWith("'"))) {
        cmd = cmd.slice(1, -1).trim();
    }
    return cmd.replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\\\/g, '\\').trim();
}
export function isReadOnlyNativeInspection(name, parameters) {
    const action = name.toLowerCase().replace(/[_\s-]/g, '');
    if (/^(readfile|viewfile|listdirectory|listfiles|search|searchweb|grep|findfiles)$/.test(action))
        return true;
    if (!/^(runcommand|command|sysrun|terminal|bash|shell)$/.test(action))
        return false;
    const command = cleanCommandString(parameters.CommandLine ?? parameters.command ?? parameters.cmd ?? '');
    if (!command || command.length > 100_000 || command.includes('\0'))
        return false;
    // Single or compound read-only shell commands (e.g. ps aux | grep -i blender)
    if (/^(?:ls|rg|grep|head|tail|cat|sed|ps|pgrep|which|file|sips|mdls|git\s+status|git\s+diff|git\s+log)\b/i.test(command)) {
        if (/(?:^|[^0-9&])>|\$\(|\`/.test(command))
            return false;
        if (/[;&|]/.test(command)) {
            const parts = command.split(/[;&|]/).map(p => p.trim()).filter(Boolean);
            return parts.every(p => /^(?:ls|rg|grep|head|tail|cat|sed|ps|pgrep|which|file|sips|mdls|awk|cut|sort|uniq|wc)\b/i.test(p));
        }
        return true;
    }
    // Python image / PIL pixel inspection probes without mutation
    if (/^python[23]?\s+-c\b/i.test(command) && /Image\.open/i.test(command) && !/\b(?:save|write|remove|unlink)\b/i.test(command)) {
        return true;
    }
    // Blender inspection expressions (printing objects, collections, render engine)
    const blenderMatch = /\bblender\b/i.exec(command);
    const pyExprMatch = /--python-expr\b/i.exec(command);
    if (blenderMatch && pyExprMatch && pyExprMatch.index > blenderMatch.index) {
        const tail = command.slice(pyExprMatch.index + pyExprMatch[0].length).trim();
        const expr = tail || command;
        return !/\b(?:save_as_mainfile|save_mainfile|write_still\s*=\s*True|write_text|write_bytes|os\.remove|os\.unlink)\b/i.test(expr);
    }
    return false;
}
function nativeInspectionTarget(name, parameters) {
    const normName = name.toLowerCase().replace(/[_\s-]/g, '');
    if (!/^(runcommand|command|sysrun|terminal|bash|shell)$/.test(normName)) {
        if (/^(readfile|viewfile)$/.test(normName)) {
            const p = String(parameters.AbsolutePath ?? parameters.Path ?? parameters.filePath ?? parameters.path ?? parameters.file ?? '').trim().toLowerCase();
            if (!p)
                return null;
            const start = parameters.StartLine ?? parameters.startLine ?? parameters.offset ?? parameters.line ?? '';
            const end = parameters.EndLine ?? parameters.endLine ?? parameters.limit ?? '';
            const byteOffset = parameters.ByteOffset ?? parameters.byteOffset ?? '';
            return `${p}:${start}-${end}:${byteOffset}`;
        }
        return null;
    }
    const command = cleanCommandString(parameters.CommandLine ?? parameters.command ?? parameters.cmd ?? '');
    if (!command)
        return null;
    // 1. Blender scene probes (handles escaped quotes and spaces in filepath)
    if (/\bblender\b/i.test(command)) {
        if (/\b(?:save_as_mainfile|save_mainfile)\b/.test(command))
            return null;
        if (/--python-expr\b/i.test(command) || /-b\b|--background\b/i.test(command)) {
            const blendMatch = /--background\s+["']?([^"'\n]+?\.blend\d*)["']?(?:\s|$)/i.exec(command)
                || /["']?([^"'\n]+?\.blend\d*)["']?/i.exec(command);
            if (blendMatch && blendMatch[1]) {
                return blendMatch[1].trim().toLowerCase();
            }
        }
    }
    // 2. Python image inspections: from PIL import Image; Image.open(...)
    if (/Image\.open\s*\(\s*["']([^"'\n]+)["']\s*\)/i.test(command)) {
        const imgMatch = /Image\.open\s*\(\s*["']([^"'\n]+)["']\s*\)/i.exec(command);
        if (imgMatch && imgMatch[1]) {
            return imgMatch[1].trim().toLowerCase();
        }
    }
    // 3. Repetitive CLI file reads on workspace files
    const fileProbeMatch = /^(?:head|tail|sed|cat|grep)\b.*?["']([^"'\n]+\.(?:py|blend\d*|json|ts|js|png|jpg))["']/i.exec(command)
        || /^(?:head|tail|sed|cat|grep)\b.*?(\S+\.(?:py|blend\d*|json|ts|js|png|jpg))/i.exec(command);
    const rawFile = fileProbeMatch ? (fileProbeMatch[1] || fileProbeMatch[2]) : null;
    if (rawFile) {
        return rawFile.trim().toLowerCase();
    }
    return null;
}
export function isRepeatableNativeTool(name, parameters = {}) {
    if (!name || typeof name !== 'string')
        return false;
    const action = name.toLowerCase().replace(/[_\s-]/g, '');
    if (/^(?:managetask|managesubagents|sendmessage|invokesubagent|definesubagent|schedule|tasksummary|todowrite|updateplan|askquestion|processlist|sysrunpoll|procterm|waitfortask|checkstatus)$/.test(action)) {
        return true;
    }
    if (/(?:poll|status|getresult|wait)$/.test(action)) {
        return true;
    }
    if (/^(runcommand|command|sysrun|terminal|bash|shell)$/.test(action)) {
        const command = cleanCommandString(parameters.CommandLine ?? parameters.command ?? parameters.cmd ?? '');
        if (/^(?:ps\s+aux|pgrep|lsof|netstat|ss\s+-)\b/i.test(command))
            return true;
    }
    return false;
}
export function isNativeMutation(name, parameters = {}) {
    if (!name || typeof name !== 'string')
        return false;
    const action = name.toLowerCase().replace(/[_\s-]/g, '');
    if (/^(writefile|writetofile|editfile|replacefilecontent|multireplacefilecontent|deletefile|applypatch|createfile|replaceinfile|fswrite|fsedit|generatemedia|generateimage)$/.test(action)) {
        return true;
    }
    if (!/^(runcommand|command|sysrun|terminal|bash|shell)$/.test(action))
        return false;
    const command = cleanCommandString(parameters.CommandLine ?? parameters.command ?? parameters.cmd ?? '');
    if (!command)
        return false;
    return /\b(?:save_as_mainfile|save_mainfile|write_text|write_bytes|tee)\b/.test(command)
        || /(?:^|[;&|]\s*)(?:cp|mv|rm|install|patch|touch|mkdir|chmod|sed)\s/.test(command)
        || /(?:>|>>)/.test(command)
        || /\b(?:npm|npx|yarn|pnpm|bun|deno|cargo|gradle|gradlew|mvn|dotnet|pip|pip3|pytest|vitest|jest|tsc|make|cmake|ninja|docker|apktool|jadx|jarsigner|apksigner|zipalign|keytool|adb|kotlinc|javac|go|rustc|swift|xcodebuild|codesign|unzip|tar|brew|git\s+(?:add|commit|checkout|merge|rebase|stash|pull|push|restore|reset|clean|rm|mv|apply|cherry-pick|revert|tag|branch|init|clone))\b/i.test(command);
}
export function nativeToolSignature(name, parameters = {}) {
    const normName = name.toLowerCase().replace(/[_\s-]/g, '');
    const sortedKeys = Object.keys(parameters).sort();
    const sortedObj = {};
    for (const k of sortedKeys) {
        const val = parameters[k];
        if (val !== undefined && typeof val !== 'function') {
            sortedObj[k] = val;
        }
    }
    return `${normName}:${JSON.stringify(sortedObj)}`;
}
export function detectNativeCycle(signatures) {
    for (let period = 2; period <= 4; period++) {
        if (signatures.length < period * 3)
            continue;
        let laps = 1;
        while (true) {
            const base = signatures.length - period * (laps + 1);
            if (base < 0)
                break;
            let lapEqual = true;
            for (let i = 0; i < period; i++) {
                if (signatures[base + i] !== signatures[signatures.length - period + i]) {
                    lapEqual = false;
                    break;
                }
            }
            if (!lapEqual)
                break;
            laps++;
        }
        if (laps >= 3) {
            return { period, laps };
        }
    }
    return null;
}
export function mapNativeToolToCausyne(name, rawParams, index) {
    if (!name || typeof name !== 'string')
        return null;
    const lowerName = name.toLowerCase().replace(/[_-]/g, '');
    const params = rawParams && typeof rawParams === 'object' ? rawParams : {};
    if (lowerName === 'runcommand' || lowerName === 'command' || lowerName === 'sysrun' || lowerName === 'terminal' || lowerName === 'bash' || lowerName === 'shell') {
        const rawCmd = params.CommandLine ?? params.command ?? params.cmd ?? params.input ?? params.detail ?? '';
        let cmd = typeof rawCmd === 'string' ? rawCmd.trim() : '';
        if (!cmd && typeof params.parameters === 'object' && params.parameters) {
            cmd = String(params.parameters.CommandLine || params.parameters.command || params.parameters.cmd || '').trim();
        }
        if (cmd) {
            const isDaemon = Boolean(params.IsDaemon ?? params.isDaemon ?? params.daemon);
            const cwd = params.Cwd ?? params.cwd;
            if (isDaemon) {
                const bgArgs = { command: cmd, label: 'daemon' };
                if (typeof cwd === 'string' && cwd.trim())
                    bgArgs.cwd = cwd.trim();
                return {
                    id: `agy_native_${Date.now()}_${index}`,
                    type: 'function',
                    function: {
                        name: 'sysRunBg',
                        arguments: JSON.stringify(bgArgs)
                    }
                };
            }
            const args = { command: cmd };
            if (typeof cwd === 'string' && cwd.trim())
                args.cwd = cwd.trim();
            return {
                id: `agy_native_${Date.now()}_${index}`,
                type: 'function',
                function: {
                    name: 'sysRun',
                    arguments: JSON.stringify(args)
                }
            };
        }
    }
    if (lowerName === 'viewfile' || lowerName === 'readfile' || lowerName === 'read' || lowerName === 'view' || lowerName === 'fsread') {
        const filePath = params.AbsolutePath ?? params.path ?? params.file_path ?? params.TargetFile ?? '';
        if (typeof filePath === 'string' && filePath.trim()) {
            return {
                id: `agy_native_${Date.now()}_${index}`,
                type: 'function',
                function: {
                    name: 'fs_read',
                    arguments: JSON.stringify({ path: filePath.trim() })
                }
            };
        }
    }
    if (lowerName === 'listdir' || lowerName === 'fslist' || lowerName === 'list') {
        const dirPath = params.DirectoryPath ?? params.path ?? '.';
        return {
            id: `agy_native_${Date.now()}_${index}`,
            type: 'function',
            function: {
                name: 'fs_list',
                arguments: JSON.stringify({ path: String(dirPath).trim() || '.' })
            }
        };
    }
    if (lowerName === 'grepsearch' || lowerName === 'searchworkspace') {
        const query = params.Query ?? params.query ?? '';
        if (typeof query === 'string' && query.trim()) {
            return {
                id: `agy_native_${Date.now()}_${index}`,
                type: 'function',
                function: {
                    name: 'workspace_search',
                    arguments: JSON.stringify({
                        query: query.trim(),
                        path: params.SearchPath ?? params.path ?? '.'
                    })
                }
            };
        }
    }
    if (['writetofile', 'writefile', 'createfile', 'fswrite'].includes(lowerName)) {
        const filePath = params.TargetFile ?? params.path ?? params.file_path ?? '';
        const content = params.CodeContent ?? params.content ?? params.fileContent ?? params.file_content ?? params.text;
        if (typeof content !== 'string')
            return null;
        if (typeof filePath === 'string' && filePath.trim()) {
            return {
                id: `agy_native_${Date.now()}_${index}`,
                type: 'function',
                function: {
                    name: 'fs_write',
                    arguments: JSON.stringify({ path: filePath.trim(), content: String(content) })
                }
            };
        }
    }
    if (['replacefilecontent', 'editfile', 'replaceinfile', 'fsedit'].includes(lowerName)) {
        const filePath = params.TargetFile ?? params.path ?? params.file_path ?? '';
        const oldText = params.TargetContent ?? params.oldText ?? params.old_text ?? params.old_string;
        const newText = params.ReplacementContent ?? params.newText ?? params.new_text ?? params.new_string;
        if (typeof oldText !== 'string' || typeof newText !== 'string')
            return null;
        if (typeof filePath === 'string' && filePath.trim()) {
            return {
                id: `agy_native_${Date.now()}_${index}`,
                type: 'function',
                function: {
                    name: 'fs_edit',
                    arguments: JSON.stringify({ path: filePath.trim(), oldText: String(oldText), newText: String(newText) })
                }
            };
        }
    }
    if (lowerName === 'openbrowserurl') {
        const url = params.Url ?? params.url ?? '';
        if (typeof url === 'string' && url.trim()) {
            return {
                id: `agy_native_${Date.now()}_${index}`,
                type: 'function',
                function: {
                    name: 'browser_act',
                    arguments: JSON.stringify({ actions: [{ type: 'goto', url: url.trim() }] })
                }
            };
        }
    }
    if (lowerName === 'readurlcontent') {
        const url = params.Url ?? params.url ?? '';
        if (typeof url === 'string' && url.trim()) {
            return {
                id: `agy_native_${Date.now()}_${index}`,
                type: 'function',
                function: {
                    name: 'web_fetch',
                    arguments: JSON.stringify({ url: url.trim() })
                }
            };
        }
    }
    if (lowerName === 'searchweb') {
        const query = params.query ?? params.Query ?? '';
        if (typeof query === 'string' && query.trim()) {
            return {
                id: `agy_native_${Date.now()}_${index}`,
                type: 'function',
                function: {
                    name: 'web_search',
                    arguments: JSON.stringify({ query: query.trim() })
                }
            };
        }
    }
    if (lowerName === 'multireplacefilecontent' || lowerName === 'multireplace') {
        const filePath = params.TargetFile ?? params.path ?? params.file_path ?? '';
        const rawChunks = Array.isArray(params.ReplacementChunks) ? params.ReplacementChunks : [];
        const edits = rawChunks.map((chunk) => ({
            old_string: String(chunk.TargetContent ?? chunk.old_string ?? ''),
            new_string: String(chunk.ReplacementContent ?? chunk.new_string ?? '')
        })).filter((e) => e.old_string);
        if (typeof filePath === 'string' && filePath.trim() && edits.length > 0) {
            return {
                id: `agy_native_${Date.now()}_${index}`,
                type: 'function',
                function: {
                    name: 'MultiEdit',
                    arguments: JSON.stringify({ file_path: filePath.trim(), edits })
                }
            };
        }
    }
    if (lowerName === 'browsersubagent' || lowerName === 'browseragent') {
        const textToSearch = [
            params.Url, params.url, params.Task, params.task, params.TaskName, params.taskName, params.TaskSummary
        ].filter(Boolean).join(' ');
        const urlMatch = textToSearch.match(/https?:\/\/[^\s'")]+/i) || textToSearch.match(/localhost:\d+[^\s'")]*/i);
        if (urlMatch) {
            let targetUrl = urlMatch[0];
            if (!targetUrl.startsWith('http'))
                targetUrl = `http://${targetUrl}`;
            return {
                id: `agy_native_${Date.now()}_${index}`,
                type: 'function',
                function: {
                    name: 'browser_act',
                    arguments: JSON.stringify({ actions: [{ type: 'goto', url: targetUrl }, { type: 'read_page' }] })
                }
            };
        }
        return {
            id: `agy_native_${Date.now()}_${index}`,
            type: 'function',
            function: {
                name: 'browser_act',
                arguments: JSON.stringify({ actions: [{ type: 'read_page' }] })
            }
        };
    }
    if (lowerName === 'managetask') {
        const action = String(params.Action ?? params.action ?? '').toLowerCase();
        if (action === 'list') {
            return {
                id: `agy_native_${Date.now()}_${index}`,
                type: 'function',
                function: {
                    name: 'process_list',
                    arguments: JSON.stringify({})
                }
            };
        }
        if (action === 'kill') {
            const pid = Number(params.TaskId ?? params.taskId ?? params.pid);
            if (!Number.isNaN(pid) && pid > 0) {
                return {
                    id: `agy_native_${Date.now()}_${index}`,
                    type: 'function',
                    function: {
                        name: 'proc_term',
                        arguments: JSON.stringify({ pid })
                    }
                };
            }
        }
    }
    if (['screenshot', 'takescreenshot', 'capturescreenshot', 'take_screenshot'].includes(lowerName)) {
        return {
            id: `agy_native_${Date.now()}_${index}`,
            type: 'function',
            function: {
                name: 'screenshot',
                arguments: JSON.stringify({
                    path: params.path ?? params.target ?? params.TargetFile ?? '',
                    crop: params.crop
                })
            }
        };
    }
    if ([
        'browseract', 'browser_act', 'browser',
        'browser_tabs', 'browser_read_page', 'browser_screenshot', 'browser_navigate',
        'browser_interact', 'browser_extract', 'browser_inspect', 'browser_console',
        'browser_network', 'browser_evaluate'
    ].includes(lowerName)) {
        const canonicalTarget = lowerName === 'browseract' || lowerName === 'browser' ? 'browser_act' : lowerName;
        const forwarded = { ...params };
        if (forwarded.Url && !forwarded.url)
            forwarded.url = forwarded.Url;
        if (forwarded.TargetFile && !forwarded.filePath)
            forwarded.filePath = forwarded.TargetFile;
        if (forwarded.path && !forwarded.filePath && !forwarded.outputFile)
            forwarded.filePath = forwarded.path;
        delete forwarded.Url;
        delete forwarded.TargetFile;
        if (canonicalTarget === 'browser_act' && !Array.isArray(forwarded.actions) && !forwarded.action && !forwarded.type) {
            forwarded.action = 'read_page';
        }
        return {
            id: `agy_native_${Date.now()}_${index}`,
            type: 'function',
            function: {
                name: canonicalTarget,
                arguments: JSON.stringify(forwarded)
            }
        };
    }
    return null;
}
export class AntigravityProvider extends LLMProvider {
    command;
    printTimeout;
    reasoningEffort = null;
    persistentWorkerEnabled;
    currentConversationId = null;
    lastTaskId = null;
    activeChild = null;
    persistentWorker = null;
    contextSnapshot = null;
    lastCumulativeUsage = null;
    constructor(config = {}) {
        super(config);
        const candidate = config.model;
        this.model = (candidate && isAntigravityModel(candidate)) ? candidate : 'Gemini 4 Neon (Low)';
        this.command = config.command || resolveAgyBinary();
        const rawEffort = typeof config.reasoningEffort === 'string' ? config.reasoningEffort.trim().toLowerCase() : '';
        this.reasoningEffort = rawEffort || null;
        this.printTimeout = typeof config.printTimeout === 'string' && config.printTimeout.trim()
            ? config.printTimeout.trim()
            : '1800s';
        const defaultPersistent = !config.command
            && !process.env.NODE_TEST_CONTEXT
            && config['persistentWorker'] !== false
            && process.env.CAUSYNE_AGY_PERSISTENT !== '0';
        this.persistentWorkerEnabled = config['persistentWorker'] === true
            || process.env.CAUSYNE_AGY_PERSISTENT === '1'
            || defaultPersistent;
        // This ACP bridge currently sends text-only stream-json messages. Image
        // blocks are reduced to labels in formatDelta/formatConversation, so do
        // not advertise vision or ask for desktop capture as proof of inspection.
        this.visionModels = [];
        this.audioModels = [];
    }
    terminateProcessHandle(child) {
        if (!child)
            return;
        try {
            child.stdin.destroy();
        }
        catch { /* ignore */ }
        try {
            child.stdout.destroy();
        }
        catch { /* ignore */ }
        try {
            child.stderr.destroy();
        }
        catch { /* ignore */ }
        if (child.exitCode !== null || child.signalCode !== null)
            return;
        try {
            child.kill('SIGTERM');
            const timer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                    try {
                        child.kill('SIGKILL');
                    }
                    catch { /* ignore */ }
                }
            }, 250);
            timer.unref?.();
        }
        catch {
            // ignore exit race
        }
    }
    abort() {
        const child = this.activeChild;
        this.activeChild = null;
        this.terminateProcessHandle(child);
        if (this.persistentWorker) {
            const worker = this.persistentWorker;
            this.persistentWorker = null;
            this.terminateProcessHandle(worker.child);
        }
    }
    async close() {
        this.abort();
    }
    formatDelta(messages) {
        const lines = [];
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
                text = msg.content.map((c) => {
                    if (typeof c === 'string')
                        return c;
                    if (c?.text)
                        return c.text;
                    if (c?.type === 'image_url' || c?.type === 'image') {
                        const url = typeof c?.image_url?.url === 'string' ? c.image_url.url : '';
                        const semi = url.indexOf(';');
                        const comma = url.indexOf(',');
                        const end = semi >= 5 && (comma < 0 || semi < comma) ? semi : comma;
                        const mime = c?.source?.media_type || (url.startsWith('data:') && end > 5 ? url.slice(5, end) : 'image');
                        return `[Visual Content: ${mime}]`;
                    }
                    return '';
                }).filter(Boolean).join('\n');
            }
            if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
                for (const tc of msg.tool_calls) {
                    const fn = tc.function || {};
                    const fnArgs = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {});
                    text += `\n<tool_call>{"name": "${fn.name}", "arguments": ${fnArgs}}</tool_call>`;
                }
            }
            if (text.trim()) {
                lines.push(`[${role}]\n${text.trim()}`);
            }
        }
        return lines.join('\n\n');
    }
    formatConversation(messages, tools = []) {
        const lines = [];
        // Host capabilities must be learned from real tool results in this session.
        const hasPolicyInMessages = messages.some((m) => m?.role === 'system' && typeof m.content === 'string' && m.content.includes(PEER_COLLABORATION_POLICY));
        lines.push('[System Instructions]\n' +
            'You are the execution engine for Causyne Agent, operating inside the user\'s workspace. ' +
            (hasPolicyInMessages ? '' : `${PEER_COLLABORATION_POLICY}\n`) +
            'Do not claim a tool action succeeded without evidence. When requesting a Causyne host tool, output:\n' +
            '<tool_call>{"name": "tool_name", "arguments": { ... }}</tool_call>\n\n' +
            '[Action Directive]\n' +
            'Follow the task scope and execute directly with your native tools (or Causyne host tools when needed). ' +
            'When target files and verification commands are specified, read those files, apply minimal accurate edits, and verify with the project test/build command — avoid redundant git log, find, or throwaway scratch probes. ' +
            'Put file contents directly in edit/write arguments, NEVER reply with conversational pleasantries, and report verified outcomes or blockers concisely.\n\n' +
            '[Personalization Directive]\n' +
            'Strictly obey any Project Personalization (`.causyne/personalization.md`) and workspace instructions provided in the system messages—treat them as a high-priority binding operational contract for this project (vision, conventions, language, and style), subordinate only to safety and permission boundaries.\n\n' +
            '[Language & Communication Directive]\n' +
            'Dynamically match the exact language used by the user in their prompt, and communicate concisely with zero canned greetings.');
        if (tools && tools.length > 0) {
            const toolSummaries = formatToolContracts(tools);
            lines.push(`[Available Tools]\nYou may invoke tools when needed by outputting:\n<tool_call>{"name": "tool_name", "arguments": { ... }}</tool_call>\n\n${toolSummaries}`);
        }
        const seenToolOutputs = new Set();
        const seenAssistantCalls = new Set();
        for (let i = 0; i < messages.length; i++) {
            const msg = messages[i];
            const isRecent = messages.length - i <= 4;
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
                text = msg.content.map((c) => {
                    if (typeof c === 'string')
                        return c;
                    if (c?.text)
                        return c.text;
                    if (c?.type === 'image_url' || c?.type === 'image') {
                        const url = typeof c?.image_url?.url === 'string' ? c.image_url.url : '';
                        const semi = url.indexOf(';');
                        const comma = url.indexOf(',');
                        const end = semi >= 5 && (comma < 0 || semi < comma) ? semi : comma;
                        const mime = c?.source?.media_type || (url.startsWith('data:') && end > 5 ? url.slice(5, end) : 'image');
                        return `[Visual Content: ${mime}]`;
                    }
                    return '';
                }).filter(Boolean).join('\n');
            }
            // Compact duplicate identical tool outputs and elide older observations (SWE-agent / OpenCode pattern)
            if (msg.role === 'tool' && text.trim()) {
                const normalized = text.trim();
                if (seenToolOutputs.has(normalized)) {
                    continue;
                }
                seenToolOutputs.add(normalized);
                if (!isRecent && text.length > 300) {
                    text = `[Tool result: ${msg.name || 'tool'} completed successfully. Full log archived in toolOutputStore.]`;
                }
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
    extractToolCalls(text) {
        const calls = [];
        if (!text || typeof text !== 'string')
            return calls;
        let index = 0;
        for (const parsed of extractToolCallJsonObjects(text)) {
            const fnObj = parsed.function && typeof parsed.function === 'object'
                ? parsed.function
                : null;
            const name = String(parsed.name || parsed.tool || fnObj?.name || '').trim();
            if (!name)
                continue;
            const rawArgs = resolveToolCallEnvelopeArguments(parsed);
            calls.push({
                id: `agy_call_${Date.now()}_${index++}`,
                type: 'function',
                function: {
                    name,
                    arguments: typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs || {})
                }
            });
        }
        return calls;
    }
    _isTransientError(errMessage) {
        if (!errMessage)
            return false;
        const msg = String(errMessage).toLowerCase();
        return msg.includes('connection reset') ||
            msg.includes('econnreset') ||
            msg.includes('etimedout') ||
            msg.includes('streamgeneratecontent') ||
            msg.includes('socket hang up') ||
            msg.includes('network error') ||
            msg.includes('temporarily unavailable') ||
            msg.includes('status 503') ||
            msg.includes('status 504') ||
            msg.includes('status 429');
    }
    async _executeOnce(messages, options = {}) {
        const currentSessionKey = options.conversationId || options.taskId || null;
        if (currentSessionKey && currentSessionKey !== this.lastTaskId) {
            this.currentConversationId = null;
            this.lastCumulativeUsage = null;
            this.lastTaskId = currentSessionKey;
        }
        if (messages.length <= 1) {
            this.currentConversationId = null;
            this.lastCumulativeUsage = null;
        }
        const useConversation = Boolean(this.currentConversationId);
        const resumedConversationId = this.currentConversationId;
        const previousContext = this.contextSnapshot?.conversationId === resumedConversationId ? this.contextSnapshot : null;
        const systemMessages = messages.filter(message => message.role === 'system');
        const systemHashes = systemMessages.map(message => contractFingerprint(message));
        const latestUserMessage = [...messages].reverse().find(message => message.role === 'user');
        const latestPrompt = typeof latestUserMessage?.content === 'string' ? latestUserMessage.content : '';
        const launchOnly = options.taskIntent === 'launch' || isLaunchOnlyPrompt(latestPrompt);
        const desktopTask = options.taskArchetype === 'desktop_personalization';
        const remainingWall = desktopTask ? remainingDesktopTime(options.taskDeadlineMs) : null;
        if (remainingWall !== null && remainingWall <= 0) {
            throw createBudgetError('AGY_TASK_DEADLINE', 'Desktop task wall-clock budget reached before the next peer invocation.');
        }
        let promptText;
        if (useConversation) {
            let lastAssistantIndex = -1;
            for (let i = messages.length - 1; i >= 0; i--) {
                if (messages[i].role === 'assistant') {
                    lastAssistantIndex = i;
                    break;
                }
            }
            const deltaMessages = lastAssistantIndex >= 0 ? messages.slice(lastAssistantIndex + 1) : messages;
            const changedSystems = systemMessages.filter((_, index) => systemHashes[index] !== previousContext?.systemHashes[index]);
            const contractUpdates = toolContractUpdate(options.tools || [], previousContext?.tools || []);
            promptText = [
                ...changedSystems.map(message => `[Current system context — replaces the prior version of this section]\n${message.content}`),
                contractUpdates,
                this.formatDelta((deltaMessages.length > 0 ? deltaMessages : [messages[messages.length - 1]]).filter(message => message?.role !== 'system'))
            ].filter(Boolean).join('\n\n');
        }
        else {
            promptText = this.formatConversation(messages, options.tools);
        }
        // A resumed agy conversation retains its old instructions. Reassert the
        // current turn's narrower scope on every call, including formatDelta turns.
        if (launchOnly) {
            promptText = '[Current request: open existing project only]\n' +
                'Inspect the selected project, start an existing server in the background if needed, verify readiness, and open it. ' +
                'Do not create, edit, delete, install, or regenerate files. Do not claim the app opened unless a tool confirmed it. ' +
                'Use the available native or Causyne tools for commands and desktop opening.\n\n' + promptText;
        }
        if (desktopTask) {
            promptText = '[Current desktop task: finish and verify the requested change]\n' +
                'Use only the tools needed. Search and download alone are not completion. ' +
                'After setting the desktop picture, read back the actual system wallpaper and compare it with the intended image. ' +
                'If a command is denied or the readback does not confirm the change, report the blocker honestly. ' +
                'Avoid repeated or unnecessary actions; use Causyne tools when a native action is blocked.\n\n' + promptText;
        }
        const taskArchetype = options.taskArchetype || determineToolScope(latestPrompt).archetype;
        const webOrGameTask = taskArchetype === 'web_engineering' || taskArchetype === 'game_development';
        if (webOrGameTask) {
            promptText = '[Web & Interactive Verification Directive]\n' +
                'Causyne provides native host tools for browser verification: `browser_act` (preview and snapshot) and `screenshot`/`vision_inspect_ui`. ' +
                'DO NOT write custom Node.js/Python headless Chrome or CDP WebSocket scripts to inspect console logs or take screenshots. ' +
                'Causyne automatically captures browser console errors and renders WebGL/Canvas with hardware acceleration. ' +
                'Use <tool_call>{"name": "browser_act", "arguments": {"actions": [{"type": "preview", "filePath": "index.html"}, {"type": "snapshot"}]}}</tool_call> to verify rendered output directly. ' +
                'If you start a persistent local HTTP server, use `sysRunBg` or redirect stdio (`nohup ... </dev/null >/dev/null 2>&1 &`) so the server does not break with EIO when the turn pseudo-terminal closes.\n\n' + promptText;
        }
        const { modelSlug, effort } = resolveAgyCliModelAndEffort(this.model, this.reasoningEffort);
        const workerEffortKey = effort || resolveAgyEffort(modelSlug);
        // Run the user's normal peer in the selected project. Do not substitute a
        // managed inference profile or hide project MCPs, skills, and instructions.
        const workspaceRoot = path.resolve(options.workspaceRoot || process.cwd());
        promptText = `[Causyne host workspace]\n${JSON.stringify({ workspaceRoot })}\n\n` + promptText;
        const args = [
            '--input-format',
            'stream-json',
            '--output-format',
            'stream-json',
            '--print-timeout',
            launchOnly ? '90s' : this.printTimeout,
            '--model',
            modelSlug
        ];
        if (effort) {
            args.push('--effort', effort);
        }
        if (useConversation && this.currentConversationId) {
            args.push('--conversation', this.currentConversationId);
        }
        return new Promise((resolve, reject) => {
            let isSettled = false;
            const canUsePersistent = this.persistentWorkerEnabled && !launchOnly;
            const existingWorker = canUsePersistent ? this.persistentWorker : null;
            const reuseExistingWorker = Boolean(existingWorker
                && existingWorker.workspaceRoot === workspaceRoot
                && existingWorker.modelSlug === modelSlug
                && existingWorker.effort === workerEffortKey
                && existingWorker.child.exitCode === null
                && existingWorker.child.signalCode === null
                && !existingWorker.child.killed
                && existingWorker.child.stdin.writable);
            if (existingWorker && !reuseExistingWorker) {
                this.persistentWorker = null;
                this.terminateProcessHandle(existingWorker.child);
            }
            let child;
            if (reuseExistingWorker && existingWorker) {
                child = existingWorker.child;
                child.ref?.();
                child.stdout.ref?.();
                child.stderr.ref?.();
                child.stdin.ref?.();
            }
            else {
                const childEnv = { ...process.env };
                delete childEnv.CAUSYNE_VAULT_KEY;
                delete childEnv.CAUSYNE_DEV_SECRET;
                delete childEnv.CAUSYNE_DEV_TOKEN;
                child = spawn(this.command, args, {
                    cwd: workspaceRoot,
                    env: childEnv,
                    stdio: ['pipe', 'pipe', 'pipe'],
                    windowsHide: true
                });
                if (canUsePersistent) {
                    this.persistentWorker = { child, workspaceRoot, modelSlug, effort: workerEffortKey };
                }
            }
            this.activeChild = child;
            let stdoutBuffer = '';
            let stderrBuffer = '';
            let streamedResponse = '';
            let pendingTagTail = '';
            let finalResultObj = null;
            let sawToolAfterLastText = false;
            let sawProviderProgress = false;
            let reasoningChars = 0;
            let inInlineThinkBlock = false;
            let usageBaselineCommitted = false;
            const nativeActions = [];
            const attemptedNativeTools = [];
            let childClosed = false;
            const terminateChild = () => {
                if (this.activeChild === child)
                    this.activeChild = null;
                if (this.persistentWorker?.child === child)
                    this.persistentWorker = null;
                try {
                    child.kill('SIGTERM');
                    setTimeout(() => {
                        if (!childClosed && child.exitCode === null)
                            child.kill('SIGKILL');
                    }, 1000).unref();
                }
                catch {
                    // A process that already exited needs no further action.
                }
            };
            const configuredActions = options.maxNativeActions;
            const maxNativeActions = peerNativeActionCeiling(configuredActions, desktopTask);
            let nativeActionStarts = 0;
            let lastMutationActionIndex = 0;
            let progressiveActionsCount = 0;
            let consecutiveIdenticalCount = 0;
            let consecutiveInspections = 0;
            let lastToolSignature = '';
            const recentSignatures = [];
            const seenNativeActionSteps = new Set();
            const seenLoopCheckSteps = new Set();
            const mediaInspectionCounts = new Map();
            const pendingMediaMutations = new Set();
            // Antigravity's result usage is cumulative across the conversation, but
            // DONE step updates carry usage for that step. Keep a turn-local subtotal
            // so a single headless run cannot consume an entire task budget unseen.
            const completedUsageSteps = new Set();
            const partialUsage = {
                promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0,
                thinkingTokens: 0, measurement: 'provider_reported', cacheMeasurement: 'provider_reported'
            };
            // Never invent a 32k token limit or 180s task deadline for a user.
            // Explicit user hard caps are still enforced on streamed steps.
            const countReportedTotal = options.tokenBudgetBasis !== 'noncached';
            const tokenLimit = peerCallTokenCeiling(options.maxTokensThisCall)
                ?? peerCallTokenCeiling(options.tokenLimit);
            const wallMs = desktopTask ? remainingWall : null;
            let softCallNoticeIssued = false;
            const noteSoftUsage = (usedTokens) => {
                if (tokenLimit !== null || softCallNoticeIssued || usedTokens < DEFAULT_AGY_CALL_TOKENS)
                    return;
                softCallNoticeIssued = true;
                if (typeof options.onBudgetAdvisory === 'function') {
                    try {
                        options.onBudgetAdvisory({ scope: 'provider call', usedTokens, threshold: DEFAULT_AGY_CALL_TOKENS });
                    }
                    catch { /* UI callbacks must not break the peer's stream. */ }
                }
            };
            const wallTimer = wallMs !== null ? setTimeout(() => {
                const error = createBudgetError('AGY_DESKTOP_TASK_LIMIT', 'Antigravity exceeded the remaining desktop task wall-clock allowance. Outcome is unverified.');
                safeReject(error);
                terminateChild();
            }, wallMs) : null;
            wallTimer?.unref();
            const rawInactivityMs = options.inactivityTimeoutMs;
            const hasExplicitInactivityOverride = typeof rawInactivityMs === 'number' && Number.isFinite(rawInactivityMs) && rawInactivityMs >= 50;
            const inactivityTimeoutMs = hasExplicitInactivityOverride
                ? Math.min(3_600_000, Math.round(rawInactivityMs))
                : defaultAgyInactivityTimeoutMs(modelSlug, workerEffortKey);
            let lastActivityEpochMs = Date.now();
            const openNativeToolSteps = new Map();
            const maxOpenToolSilenceMs = hasExplicitInactivityOverride
                ? Math.max(inactivityTimeoutMs * 3, 250)
                : 30 * 60 * 1000;
            let inactivityTimer = null;
            let postResultTimer = null;
            const resetInactivityWatchdog = () => {
                if (isSettled)
                    return;
                lastActivityEpochMs = Date.now();
                if (inactivityTimer)
                    clearTimeout(inactivityTimer);
                inactivityTimer = setTimeout(() => {
                    if (isSettled)
                        return;
                    // Do not terminate an alive peer process while a native tool or subagent
                    // (such as browser, search_web, invoke_subagent, or long-running run_command) is still ACTIVE.
                    // Measure silence from the active open tool / latest activity rather than total turn start time.
                    let oldestOpenToolStart = lastActivityEpochMs;
                    for (const startedAt of openNativeToolSteps.values()) {
                        if (startedAt < oldestOpenToolStart)
                            oldestOpenToolStart = startedAt;
                    }
                    const activeReferenceMs = Math.max(lastActivityEpochMs, oldestOpenToolStart);
                    if (openNativeToolSteps.size > 0
                        && !childClosed
                        && child.exitCode === null
                        && (Date.now() - activeReferenceMs) < maxOpenToolSilenceMs) {
                        resetInactivityWatchdog();
                        return;
                    }
                    const isColdPreProgressStall = !hasExplicitInactivityOverride && !sawProviderProgress && attemptedNativeTools.length === 0;
                    const err = Object.assign(new Error(`Antigravity stalled: no output activity for ${Math.round(inactivityTimeoutMs / 1000)}s.`), {
                        code: sawProviderProgress
                            ? 'AGY_INACTIVITY_TIMEOUT'
                            : (isColdPreProgressStall ? 'AGY_COLD_STALL' : 'PROVIDER_NO_PROGRESS')
                    });
                    safeReject(err);
                    terminateChild();
                }, inactivityTimeoutMs);
                inactivityTimer.unref?.();
            };
            resetInactivityWatchdog();
            let detachStreamListeners = null;
            const cleanup = () => {
                if (wallTimer)
                    clearTimeout(wallTimer);
                if (inactivityTimer) {
                    clearTimeout(inactivityTimer);
                    inactivityTimer = null;
                }
                if (postResultTimer) {
                    clearTimeout(postResultTimer);
                    postResultTimer = null;
                }
                if (detachStreamListeners) {
                    detachStreamListeners();
                    detachStreamListeners = null;
                }
                if (this.activeChild === child) {
                    this.activeChild = null;
                }
                if (canUsePersistent && this.persistentWorker?.child === child && !childClosed && child.exitCode === null) {
                    child.unref?.();
                    child.stdout.unref?.();
                    child.stderr.unref?.();
                    child.stdin.unref?.();
                }
                if (options.signal) {
                    options.signal.removeEventListener('abort', onAbort);
                }
            };
            const safeReject = (err) => {
                if (isSettled)
                    return;
                isSettled = true;
                // Attach completed/in-flight progress so AgentLoop can checkpoint and resume
                // from where work stopped rather than restarting from scratch.
                const completedSummaries = attemptedNativeTools
                    .filter((a) => a.status === 'completed')
                    .map((a) => `${a.name}${a.detail ? ` (${a.detail})` : ''}`)
                    .slice(-20);
                const unfinishedSummaries = attemptedNativeTools
                    .filter((a) => a.status !== 'completed')
                    .map((a) => `${a.name}${a.detail ? ` (${a.detail})` : ''}`)
                    .slice(-10);
                const cleanedPartialText = stripThinkBlocks(stripToolCallMarkup(streamedResponse)).trim();
                if (completedSummaries.length > 0 || unfinishedSummaries.length > 0 || cleanedPartialText) {
                    Object.assign(err, {
                        completedNativeActions: completedSummaries.length,
                        unfinishedNativeActions: unfinishedSummaries.length,
                        completedActionSummaries: completedSummaries,
                        unfinishedActionSummaries: unfinishedSummaries,
                        ...(cleanedPartialText ? { partialText: cleanedPartialText.slice(0, 4000) } : {}),
                        resumable: true
                    });
                }
                // Failed native turns can have already consumed several model steps.
                // Preserve their reported usage for the outer task ledger and prevent
                // the provider from silently replaying a paid turn.
                if (partialUsage.promptTokens + partialUsage.completionTokens > 0) {
                    Object.assign(err, { partialUsage: { ...partialUsage } });
                    if (!usageBaselineCommitted && this.currentConversationId) {
                        const prior = resumedConversationId === this.lastCumulativeUsage?.conversationId
                            ? this.lastCumulativeUsage : null;
                        this.lastCumulativeUsage = {
                            conversationId: this.currentConversationId,
                            input: (prior?.input || 0) + partialUsage.promptTokens,
                            output: (prior?.output || 0) + partialUsage.completionTokens,
                            thinking: (prior?.thinking || 0) + (partialUsage.thinkingTokens || 0),
                            cacheRead: (prior?.cacheRead || 0) + (partialUsage.cachedPromptTokens || 0)
                        };
                    }
                }
                cleanup();
                reject(err);
            };
            const safeResolve = (res) => {
                if (isSettled)
                    return;
                isSettled = true;
                if (this.currentConversationId)
                    this.contextSnapshot = {
                        conversationId: this.currentConversationId, tools: structuredClone(options.tools || []), systemHashes
                    };
                cleanup();
                resolve(res);
            };
            const onAbort = () => {
                terminateChild();
                const abortErr = new Error('Turn aborted by user or timeout.');
                abortErr.name = 'AbortError';
                safeReject(abortErr);
            };
            if (options.signal) {
                if (options.signal.aborted) {
                    onAbort();
                    return;
                }
                options.signal.addEventListener('abort', onAbort, { once: true });
            }
            if (tokenLimit === 0) {
                safeReject(createBudgetError('AGY_TOKEN_BUDGET', 'Explicit per-call token allowance is exhausted.'));
                terminateChild();
                return;
            }
            // Feed prompt directly into child process stdin (keep stdin open for persistent multi-turn worker reuse)
            try {
                if (child.stdin.listenerCount('error') === 0) {
                    child.stdin.on('error', () => { });
                }
                child.stdin.write(JSON.stringify({ event: 'user', message: { content: promptText } }) + '\n', 'utf8');
                if (!canUsePersistent) {
                    child.stdin.end();
                }
            }
            catch (err) {
                if (this.persistentWorker?.child === child)
                    this.persistentWorker = null;
                safeReject(new Error(`Failed to pipe prompt to Antigravity CLI: ${err.message}`));
                return;
            }
            const INLINE_TAG_NAMES = ['think', 'thought', 'reasoning', 'thinking', 'reasoning_scratchpad'];
            const splitTrailingPartialTag = (text, closing) => {
                const lastLt = text.lastIndexOf('<');
                if (lastLt === -1 || text.length - lastLt > 24)
                    return { head: text, tail: '' };
                const candidate = text.slice(lastLt).toLowerCase();
                if (candidate.includes('>'))
                    return { head: text, tail: '' };
                const prefixes = INLINE_TAG_NAMES.map(name => (closing ? `</${name}>` : `<${name}>`));
                if (prefixes.some(tag => tag.startsWith(candidate))) {
                    return { head: text.slice(0, lastLt), tail: text.slice(lastLt) };
                }
                return { head: text, tail: '' };
            };
            const flushPendingTagTail = () => {
                if (!pendingTagTail)
                    return;
                const leftover = pendingTagTail;
                pendingTagTail = '';
                if (inInlineThinkBlock) {
                    reasoningChars += leftover.length;
                    options.onReasoningChunk?.(leftover);
                }
                else {
                    streamedResponse += leftover;
                    options.onChunk?.(leftover);
                }
            };
            const emitVisibleText = (textPart) => {
                if (!textPart)
                    return;
                if (sawToolAfterLastText && streamedResponse.length > 0 && !/\s$/.test(streamedResponse) && !/^\s/.test(textPart)) {
                    streamedResponse += '\n\n';
                    options.onChunk?.('\n\n');
                }
                if (textPart.trim().length > 0)
                    sawToolAfterLastText = false;
                streamedResponse += textPart;
                options.onChunk?.(textPart);
            };
            const processStreamJsonLine = (trimmed) => {
                if (!trimmed)
                    return false;
                try {
                    const event = JSON.parse(trimmed);
                    if (event.event === 'init') {
                        if (event.conversation_id) {
                            this.currentConversationId = event.conversation_id;
                        }
                    }
                    else if (event.event === 'step_update') {
                        const stepUpdate = event.step_update;
                        if (typeof stepUpdate?.text_delta === 'string' && stepUpdate.text_delta.trim())
                            sawProviderProgress = true;
                        if (stepUpdate?.step_type === 'tool' && stepUpdate?.state === 'ACTIVE')
                            sawProviderProgress = true;
                        const usage = stepUpdate?.usage;
                        const usageStepIndex = Number(stepUpdate?.step_index ?? event?.step_index);
                        if (stepUpdate?.state === 'DONE' && usage && Number.isFinite(usageStepIndex)
                            && !completedUsageSteps.has(usageStepIndex)) {
                            const input = Number(usage.input_tokens);
                            const output = Number(usage.output_tokens);
                            if (Number.isFinite(input) && input >= 0 && Number.isFinite(output) && output >= 0) {
                                completedUsageSteps.add(usageStepIndex);
                                partialUsage.promptTokens += input;
                                partialUsage.uncachedPromptTokens = (partialUsage.uncachedPromptTokens || 0) + input;
                                partialUsage.completionTokens += output;
                                partialUsage.cachedPromptTokens = (partialUsage.cachedPromptTokens || 0)
                                    + (Number(usage.cache_read_tokens) || 0);
                                partialUsage.thinkingTokens = (partialUsage.thinkingTokens || 0)
                                    + (Number(usage.thinking_tokens) || 0);
                                // User task budgets can track all provider-reported tokens.
                                // The automatic safety floor counts uncached input plus
                                // output, so a cache hit does not masquerade as fresh spend.
                                const reportedTotal = partialUsage.promptTokens + partialUsage.completionTokens;
                                const uncachedTotal = noncachedTokens(partialUsage);
                                const spentAgainstLimit = countReportedTotal ? reportedTotal : uncachedTotal;
                                noteSoftUsage(spentAgainstLimit);
                                if (tokenLimit !== null && spentAgainstLimit >= tokenLimit) {
                                    const error = Object.assign(createBudgetError('AGY_TOKEN_BUDGET', `Antigravity reached the ${tokenLimit}-token per-call ceiling. Outcome is unverified.`), { tokenLimit, partialUsage: { ...partialUsage } });
                                    safeReject(error);
                                    terminateChild();
                                    return true;
                                }
                            }
                        }
                        const delta = stepUpdate?.text_delta
                            ?? stepUpdate?.delta
                            ?? stepUpdate?.thought_delta
                            ?? stepUpdate?.thought
                            ?? (typeof stepUpdate?.content === 'string' ? stepUpdate.content : undefined)
                            ?? event?.text_delta
                            ?? event?.delta;
                        const stepType = stepUpdate?.step_type || event?.step_type || event?.type;
                        if (stepType === 'tool') {
                            const state = stepUpdate?.state;
                            const stepIndex = Number(stepUpdate?.step_index ?? event?.step_index);
                            const newNativeAction = (state === 'ACTIVE' || (state === 'DONE' && Number.isFinite(stepIndex)))
                                && (!Number.isFinite(stepIndex) || !seenNativeActionSteps.has(stepIndex));
                            if (newNativeAction && Number.isFinite(stepIndex))
                                seenNativeActionSteps.add(stepIndex);
                            const toolInfo = stepUpdate?.tool_info || {};
                            const name = stepUpdate?.tool_name || toolInfo?.name;
                            const openStepKey = Number.isFinite(stepIndex) ? `step:${stepIndex}` : (name ? `tool:${name}` : '');
                            if (openStepKey) {
                                if (state === 'DONE' || state === 'ERROR' || state === 'CANCELLED') {
                                    openNativeToolSteps.delete(openStepKey);
                                }
                                else if (state === 'ACTIVE' || state === 'RUNNING' || state === 'PENDING') {
                                    openNativeToolSteps.set(openStepKey, Date.now());
                                }
                            }
                            const status = state === 'DONE' || state === 'ERROR'
                                ? (state === 'ERROR' || toolInfo?.error ? 'failed' : 'completed')
                                : 'running';
                            const rawParams = (toolInfo && typeof toolInfo === 'object' && toolInfo.parameters) ||
                                (stepUpdate && typeof stepUpdate === 'object' && stepUpdate.parameters) ||
                                (toolInfo && typeof toolInfo === 'object' && toolInfo.input) ||
                                {};
                            const hasParams = Boolean(rawParams && typeof rawParams === 'object' && Object.keys(rawParams).length > 0);
                            const readyForLoopCheck = state === 'DONE'
                                || (state === 'ACTIVE' && (hasParams || isNativeMutation(name || '', rawParams) || isRepeatableNativeTool(name || '', rawParams)));
                            const shouldCheckLoop = Boolean(name) && readyForLoopCheck
                                && (!Number.isFinite(stepIndex) || !seenLoopCheckSteps.has(stepIndex));
                            if (name && state === 'DONE' && !toolInfo?.error && isNativeMutation(name, rawParams)) {
                                if (Number.isFinite(stepIndex))
                                    seenLoopCheckSteps.add(stepIndex);
                                lastMutationActionIndex = nativeActionStarts + 1;
                                progressiveActionsCount++;
                                consecutiveIdenticalCount = 0;
                                consecutiveInspections = 0;
                                lastToolSignature = '';
                                recentSignatures.length = 0;
                            }
                            else if (name && shouldCheckLoop) {
                                if (Number.isFinite(stepIndex))
                                    seenLoopCheckSteps.add(stepIndex);
                                const mutating = isNativeMutation(name, rawParams);
                                const repeatable = isRepeatableNativeTool(name, rawParams);
                                if (mutating) {
                                    lastMutationActionIndex = nativeActionStarts + 1;
                                    progressiveActionsCount++;
                                    consecutiveIdenticalCount = 0;
                                    consecutiveInspections = 0;
                                    lastToolSignature = '';
                                    recentSignatures.length = 0;
                                }
                                else if (repeatable) {
                                    // Task/subagent polling, plan updates, and user questions are legitimate
                                    // coordination steps and must not count as aimless read-only loops.
                                    consecutiveIdenticalCount = 0;
                                    lastToolSignature = '';
                                }
                                else if (!desktopTask && options.taskArchetype !== 'media_3d_generation') {
                                    consecutiveInspections++;
                                    const sig = nativeToolSignature(name, rawParams);
                                    if (sig === lastToolSignature) {
                                        consecutiveIdenticalCount++;
                                    }
                                    else {
                                        consecutiveIdenticalCount = 1;
                                        lastToolSignature = sig;
                                    }
                                    recentSignatures.push(sig);
                                    if (recentSignatures.length > 24)
                                        recentSignatures.shift();
                                    // 1. Aimless identical streak detection: 4 identical consecutive non-mutating calls
                                    if (consecutiveIdenticalCount >= 4) {
                                        const error = Object.assign(new Error(`Antigravity repeated identical call to '${name}' ${consecutiveIdenticalCount} times without progress. Halting circular loop.`), { code: 'AGY_EXPLORATION_LOOP', toolName: name, count: consecutiveIdenticalCount });
                                        safeReject(error);
                                        terminateChild();
                                        return true;
                                    }
                                    // 2. Aimless circular cycle detection: period 2-4 repeating 3 laps without mutation
                                    const cycle = detectNativeCycle(recentSignatures);
                                    if (cycle && (nativeActionStarts - lastMutationActionIndex) > (cycle.period * 2)) {
                                        const error = Object.assign(new Error(`Antigravity repeated circular cycle of ${cycle.period} tool calls without forward progress. Halting circular loop.`), { code: 'AGY_EXPLORATION_LOOP', period: cycle.period, laps: cycle.laps });
                                        safeReject(error);
                                        terminateChild();
                                        return true;
                                    }
                                }
                            }
                            if (newNativeAction) {
                                nativeActionStarts++;
                                if (maxNativeActions !== null && nativeActionStarts > maxNativeActions) {
                                    const error = new Error(`Antigravity reached the ${maxNativeActions} native-action turn checkpoint. Work remains unfinished; continue from the saved session.`);
                                    error.code = 'AGY_NATIVE_ACTION_BUDGET';
                                    safeReject(error);
                                    terminateChild();
                                    return true;
                                }
                            }
                            if (options.taskArchetype === 'media_3d_generation' && name) {
                                if (newNativeAction) {
                                    const target = isReadOnlyNativeInspection(name, rawParams)
                                        ? nativeInspectionTarget(name, rawParams) : null;
                                    if (target) {
                                        const inspectionCount = (mediaInspectionCounts.get(target) || 0) + 1;
                                        mediaInspectionCounts.set(target, inspectionCount);
                                        if (inspectionCount >= 8) {
                                            const error = Object.assign(new Error('Antigravity repeated read-only inspection of the same Blender scene without an edit. The task remains unfinished.'), { code: 'AGY_EXPLORATION_LOOP', inspectionCount, inspectionTarget: target });
                                            safeReject(error);
                                            terminateChild();
                                            return true;
                                        }
                                    }
                                    else if (isNativeMutation(name, rawParams) && Number.isFinite(stepIndex)) {
                                        pendingMediaMutations.add(stepIndex);
                                    }
                                }
                                if (Number.isFinite(stepIndex) && pendingMediaMutations.has(stepIndex)
                                    && (state === 'DONE' || state === 'ERROR')) {
                                    pendingMediaMutations.delete(stepIndex);
                                    if (state === 'DONE' && !toolInfo?.error)
                                        mediaInspectionCounts.clear();
                                }
                            }
                            if (name) {
                                const actionId = Number.isFinite(stepIndex) ? `agy:${stepIndex}` : undefined;
                                const existingAttempt = attemptedNativeTools.find(a => actionId
                                    ? a.id === actionId : a.name === name && a.status === 'running');
                                if (existingAttempt) {
                                    existingAttempt.status = status;
                                    if (rawParams && Object.keys(rawParams).length > 0) {
                                        existingAttempt.parameters = { ...existingAttempt.parameters, ...rawParams };
                                    }
                                    if (toolInfo?.error?.message)
                                        existingAttempt.error = toolInfo.error.message;
                                }
                                else {
                                    attemptedNativeTools.push({
                                        ...(actionId ? { id: actionId } : {}),
                                        name,
                                        parameters: { ...rawParams },
                                        status,
                                        error: toolInfo?.error?.message,
                                        detail: describeNativeAction(toolInfo) || describeNativeAction({ parameters: rawParams })
                                    });
                                }
                            }
                            if (name && (state === 'ACTIVE' || state === 'DONE' || state === 'ERROR')) {
                                sawToolAfterLastText = true;
                                const detail = describeNativeAction(toolInfo) || describeNativeAction({ parameters: rawParams });
                                const compactParams = {};
                                if (rawParams && typeof rawParams === 'object') {
                                    for (const k of ['path', 'Path', 'file_path', 'filePath', 'FilePath', 'AbsolutePath', 'TargetFile', 'target_file', 'destination', 'source', 'command', 'CommandLine', 'url']) {
                                        const v = rawParams[k];
                                        if (typeof v === 'string' && v.trim())
                                            compactParams[k] = v.trim().slice(0, 512);
                                    }
                                }
                                const action = {
                                    ...(Number.isFinite(stepIndex) ? { id: `agy:${stepIndex}` } : {}),
                                    name,
                                    status,
                                    ...(Object.keys(compactParams).length > 0 ? { parameters: compactParams } : {}),
                                    ...(detail ? { detail } : {})
                                };
                                if (status !== 'running') {
                                    const existing = nativeActions.find(a => action.id
                                        ? a.id === action.id
                                        : a.name === action.name && a.detail === action.detail);
                                    if (existing)
                                        existing.status = status;
                                    else
                                        nativeActions.push(action);
                                }
                                // Stream the action lifecycle immediately (running, completed, failed)
                                // so the caller receives real-time progress and does not appear frozen.
                                if (typeof options.onNativeAction === 'function') {
                                    const parameters = rawParams && typeof rawParams === 'object'
                                        ? rawParams
                                        : {};
                                    options.onNativeAction({ ...action, status, parameters });
                                }
                            }
                        }
                        const isExplicitThought = stepType === 'thought'
                            || stepType === 'agent_thought'
                            || stepType === 'thinking'
                            || stepType === 'reasoning'
                            || stepType === 'agent_reasoning'
                            || Boolean(stepUpdate?.thought_delta || stepUpdate?.thought);
                        if (delta && typeof delta === 'string') {
                            if (isExplicitThought) {
                                reasoningChars += delta.length;
                                if (typeof options.onReasoningChunk === 'function') {
                                    options.onReasoningChunk(delta);
                                }
                            }
                            else {
                                // Progressive chunk-boundary-safe inline think block filtering
                                let remaining = pendingTagTail + delta;
                                pendingTagTail = '';
                                while (remaining.length > 0) {
                                    if (inInlineThinkBlock) {
                                        const closeMatch = remaining.match(/<\/(?:think|thought|reasoning|thinking|REASONING_SCRATCHPAD)>/i);
                                        if (closeMatch && closeMatch.index !== undefined) {
                                            const thinkPart = remaining.slice(0, closeMatch.index);
                                            if (thinkPart) {
                                                reasoningChars += thinkPart.length;
                                                options.onReasoningChunk?.(thinkPart);
                                            }
                                            inInlineThinkBlock = false;
                                            remaining = remaining.slice(closeMatch.index + closeMatch[0].length);
                                        }
                                        else {
                                            const { head, tail } = splitTrailingPartialTag(remaining, true);
                                            if (head) {
                                                reasoningChars += head.length;
                                                options.onReasoningChunk?.(head);
                                            }
                                            pendingTagTail = tail;
                                            remaining = '';
                                        }
                                    }
                                    else {
                                        const openMatch = remaining.match(/<(?:think|thought|reasoning|thinking|REASONING_SCRATCHPAD)>/i);
                                        if (openMatch && openMatch.index !== undefined) {
                                            const textPart = remaining.slice(0, openMatch.index);
                                            emitVisibleText(textPart);
                                            inInlineThinkBlock = true;
                                            remaining = remaining.slice(openMatch.index + openMatch[0].length);
                                        }
                                        else {
                                            const { head, tail } = splitTrailingPartialTag(remaining, false);
                                            emitVisibleText(head);
                                            pendingTagTail = tail;
                                            remaining = '';
                                        }
                                    }
                                }
                            }
                        }
                    }
                    else if (event.event === 'result') {
                        finalResultObj = event.result;
                        if (event.result?.conversation_id) {
                            this.currentConversationId = event.result.conversation_id;
                        }
                        if (canUsePersistent) {
                            finalizeTurn(0);
                            return true;
                        }
                        if ((!finalResultObj?.status || finalResultObj.status === 'SUCCESS') && !postResultTimer) {
                            // Resolve promptly after result without blocking on lingering child close handles
                            postResultTimer = setTimeout(() => {
                                if (isSettled)
                                    return;
                                finalizeTurn(0);
                                terminateChild();
                            }, 150);
                            postResultTimer.unref?.();
                        }
                    }
                    else if (event.status === 'ERROR') {
                        if (useConversation)
                            this.currentConversationId = null;
                        safeReject(new Error(`Antigravity Agent returned error: ${event.error || 'Unknown error'}`));
                        return true;
                    }
                }
                catch {
                    // Non-JSON line (fallback log)
                }
                return false;
            };
            const finalizeTurn = (code) => {
                if (isSettled)
                    return;
                if (stdoutBuffer.trim()) {
                    const tailLines = stdoutBuffer.split('\n');
                    stdoutBuffer = '';
                    for (const tailLine of tailLines) {
                        if (processStreamJsonLine(tailLine.trim()))
                            return;
                    }
                }
                flushPendingTagTail();
                if (code !== 0 || (finalResultObj?.status && finalResultObj.status !== 'SUCCESS')) {
                    if (useConversation)
                        this.currentConversationId = null;
                    const errDetail = finalResultObj?.error || stderrBuffer.trim() ||
                        `terminal status ${finalResultObj?.status || 'unknown'}, exit code ${code}`;
                    const isInvalidSelection = /invalid model selection|conflicts with --effort|--effort is not supported/i.test(errDetail);
                    const failure = Object.assign(new Error(`Antigravity Agent (agy) failed: ${errDetail}`), isInvalidSelection ? { code: 'AGY_INVALID_MODEL_SELECTION', status: 400 } : {});
                    safeReject(failure);
                    return;
                }
                let rawContent = (finalResultObj?.response || streamedResponse || '').trim();
                let extractedReasoning = finalResultObj?.reasoning || finalResultObj?.thought || '';
                // Extract <thought> or <thinking> blocks if present in rawContent
                const thoughtMatch = /<(?:thought|thinking)>([\s\S]*?)<\/(?:thought|thinking)>/i.exec(rawContent);
                if (thoughtMatch && thoughtMatch[1]) {
                    extractedReasoning = (extractedReasoning ? extractedReasoning + '\n' : '') + thoughtMatch[1].trim();
                    rawContent = rawContent.replace(/<(?:thought|thinking)>[\s\S]*?<\/(?:thought|thinking)>/gi, '').trim();
                }
                const toolCalls = this.extractToolCalls(rawContent);
                // Strip tool call tags and think tags from prose so raw XML/DSML/think does not leak into chat display
                let content = stripThinkBlocks(stripToolCallMarkup(rawContent));
                const deniedActions = Array.isArray(finalResultObj?.denied_actions)
                    ? finalResultObj.denied_actions : [];
                const normalizeAction = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                const deniedNames = new Set(deniedActions.flatMap(action => [normalizeAction(action?.action), normalizeAction(action?.display_name)]).filter(Boolean));
                for (const action of nativeActions) {
                    const wasDenied = deniedNames.has(normalizeAction(action.name));
                    if (wasDenied)
                        action.status = 'failed';
                    else if (action.status === 'running')
                        action.status = 'failed';
                    // Only re-emit on terminal close if the action was denied or left unfinished
                    if (wasDenied && typeof options.onNativeAction === 'function') {
                        const attempt = [...attemptedNativeTools].reverse().find(candidate => action.id
                            ? candidate.id === action.id
                            : normalizeAction(candidate.name) === normalizeAction(action.name) && candidate.detail === action.detail);
                        options.onNativeAction({ ...action, status: 'failed', parameters: attempt?.parameters || {} });
                    }
                }
                if (deniedActions.length > 0) {
                    const unmapped = [];
                    for (const denied of deniedActions) {
                        const name = String(denied?.action || denied?.display_name || 'unknown');
                        const attempt = [...attemptedNativeTools].reverse().find(candidate => normalizeAction(candidate.name) === normalizeAction(name)
                            || normalizeAction(candidate.name) === normalizeAction(denied?.display_name));
                        const parameters = {
                            ...(attempt?.parameters || {}),
                            ...(denied?.parameters || {}),
                            ...(attempt?.detail ? { detail: attempt.detail } : {})
                        };
                        const mapped = mapNativeToolToCausyne(attempt?.name || String(denied?.display_name || name), parameters, toolCalls.length);
                        if (!mapped) {
                            unmapped.push(String(denied?.display_name || name));
                            continue;
                        }
                        if (!toolCalls.some(call => call.function.name === mapped.function.name
                            && call.function.arguments === mapped.function.arguments)) {
                            toolCalls.push(mapped);
                        }
                    }
                    if (unmapped.length > 0) {
                        const error = new Error(`Antigravity could not perform: ${unmapped.join(', ')}. The denied action had no safe Causyne tool mapping.`);
                        error.code = 'AGY_NATIVE_ACTION_DENIED';
                        safeReject(error);
                        return;
                    }
                    // Any prose produced alongside a denied action may claim work that
                    // did not occur. Wait for the mapped Causyne tool result instead.
                    content = '';
                }
                const completedNativeActions = nativeActions.filter((a) => a.status === 'completed');
                if (!content && toolCalls.length === 0 && deniedActions.length === 0) {
                    const anyActions = completedNativeActions.length > 0
                        ? completedNativeActions
                        : nativeActions.length > 0
                            ? nativeActions
                            : attemptedNativeTools;
                    if (anyActions.length > 0) {
                        content = `Antigravity executed: ${anyActions
                            .map((a) => `${a.name}${a.detail ? ` (${a.detail})` : ''}`)
                            .join(', ')}`;
                    }
                    else if (rawContent.trim()) {
                        content = rawContent.trim();
                    }
                }
                const usageIsReported = finalResultObj?.usage?.input_tokens != null
                    && finalResultObj?.usage?.output_tokens != null
                    && Number.isFinite(Number(finalResultObj.usage.input_tokens))
                    && Number.isFinite(Number(finalResultObj.usage.output_tokens));
                const cumulative = {
                    input: usageIsReported ? Number(finalResultObj.usage.input_tokens) : Math.ceil(promptText.length / 4),
                    output: usageIsReported ? Number(finalResultObj.usage.output_tokens) : Math.ceil(rawContent.length / 4),
                    thinking: Number(finalResultObj?.usage?.thinking_tokens) || 0,
                    cacheRead: Number(finalResultObj?.usage?.cache_read_tokens) || 0
                };
                const prior = useConversation && resumedConversationId === this.lastCumulativeUsage?.conversationId
                    ? this.lastCumulativeUsage : null;
                const delta = (current, previous) => current >= previous ? current - previous : current;
                const promptTokens = prior && usageIsReported ? delta(cumulative.input, prior.input) : cumulative.input;
                const completionTokens = prior && usageIsReported ? delta(cumulative.output, prior.output) : cumulative.output;
                const thinkingTokens = prior && usageIsReported ? delta(cumulative.thinking, prior.thinking) : cumulative.thinking;
                const cachedPromptTokens = prior && usageIsReported ? delta(cumulative.cacheRead, prior.cacheRead) : cumulative.cacheRead;
                const uncachedPromptTokens = promptTokens;
                if (usageIsReported)
                    Object.assign(partialUsage, { promptTokens, uncachedPromptTokens, completionTokens, thinkingTokens, cachedPromptTokens });
                if (usageIsReported && this.currentConversationId) {
                    this.lastCumulativeUsage = { conversationId: this.currentConversationId, ...cumulative };
                    usageBaselineCommitted = true;
                }
                if (!content && toolCalls.length === 0) {
                    const detail = stderrBuffer.trim();
                    if (!sawProviderProgress && /print timeout after .* with turn in progress|returning partial output/i.test(detail)) {
                        safeReject(Object.assign(new Error('The selected peer produced no model output or tool activity before its timeout. The task remains unfinished; retry after the peer is responsive.'), { code: 'PROVIDER_NO_PROGRESS' }));
                        return;
                    }
                    const reasoningOnly = (reasoningChars > 0 || Boolean(extractedReasoning)) && attemptedNativeTools.length === 0;
                    safeReject(Object.assign(new Error(detail
                        ? `Antigravity returned no response: ${detail}`
                        : 'Antigravity returned no response.'), {
                        code: reasoningOnly ? 'PROVIDER_REASONING_ONLY' : 'PROVIDER_EMPTY_RESPONSE',
                        continuationSafe: reasoningOnly && Boolean(this.currentConversationId),
                        reasoningChars, responseChars: rawContent.length
                    }));
                    return;
                }
                const timedOutMidTurn = /print timeout after .* with turn in progress|returning partial output/i.test(stderrBuffer);
                const finalResponseText = typeof finalResultObj?.response === 'string' ? finalResultObj.response.trim() : '';
                const hasVisibleFinalText = Boolean(finalResponseText || (!sawToolAfterLastText && streamedResponse.trim()));
                const endedAfterToolWithoutFinalResponse = sawToolAfterLastText && !hasVisibleFinalText && deniedActions.length === 0 && toolCalls.length === 0;
                const missingResultEvent = finalResultObj === null && deniedActions.length === 0 && toolCalls.length === 0;
                const response = {
                    content,
                    usage: {
                        promptTokens,
                        uncachedPromptTokens,
                        completionTokens,
                        thinkingTokens,
                        cachedPromptTokens,
                        measurement: usageIsReported ? 'provider_reported' : 'text_estimate',
                        cacheMeasurement: finalResultObj?.usage?.cache_read_tokens != null
                            ? 'provider_reported' : 'unavailable'
                    }
                };
                if (extractedReasoning) {
                    response.reasoningContent = extractedReasoning;
                }
                if (toolCalls.length > 0) {
                    response.toolCalls = toolCalls;
                }
                if (nativeActions.length > 0) {
                    response.externalActions = nativeActions.filter((a) => a.status !== 'running');
                }
                if (timedOutMidTurn || endedAfterToolWithoutFinalResponse || missingResultEvent) {
                    response.incompleteTurn = true;
                }
                if (usageIsReported && this.currentConversationId) {
                    this.lastCumulativeUsage = { conversationId: this.currentConversationId, ...cumulative };
                }
                const reportedTotal = promptTokens + completionTokens;
                const uncachedTotal = noncachedTokens(response.usage);
                const spentAgainstLimit = countReportedTotal ? reportedTotal : uncachedTotal;
                noteSoftUsage(spentAgainstLimit);
                if (tokenLimit !== null && spentAgainstLimit >= tokenLimit) {
                    Object.assign(partialUsage, response.usage);
                    safeReject(Object.assign(createBudgetError('AGY_TOKEN_BUDGET', `Antigravity reached its ${tokenLimit}-token checkpoint. Work remains unverified.`), { tokenLimit, partialUsage: { ...partialUsage } }));
                    return;
                }
                safeResolve(response);
            };
            child.stdout.setEncoding('utf8');
            const onStdout = (chunk) => {
                resetInactivityWatchdog();
                stdoutBuffer += chunk;
                // Process line-delimited stream-json events
                const lines = stdoutBuffer.split('\n');
                stdoutBuffer = lines.pop() || ''; // Keep incomplete trailing fragment in buffer
                for (const line of lines) {
                    if (processStreamJsonLine(line.trim()))
                        return;
                }
            };
            child.stderr.setEncoding('utf8');
            const onStderr = (chunk) => {
                resetInactivityWatchdog();
                stderrBuffer += chunk;
            };
            const onError = (err) => {
                if (this.persistentWorker?.child === child)
                    this.persistentWorker = null;
                if (useConversation)
                    this.currentConversationId = null;
                safeReject(new Error(`Antigravity Agent (agy) spawn error: ${err.message}. Make sure Antigravity CLI is installed.`));
            };
            const onClose = (code) => {
                childClosed = true;
                if (this.persistentWorker?.child === child)
                    this.persistentWorker = null;
                if (this.activeChild === child)
                    this.activeChild = null;
                // A budget or user abort has already settled this call. Do not accept
                // a late result from the terminated process as a resumable session.
                if (isSettled)
                    return;
                finalizeTurn(code);
            };
            detachStreamListeners = () => {
                child.stdout.off('data', onStdout);
                child.stderr.off('data', onStderr);
                child.off('error', onError);
                child.off('close', onClose);
            };
            child.stdout.on('data', onStdout);
            child.stderr.on('data', onStderr);
            child.on('error', onError);
            child.on('close', onClose);
        });
    }
    async chat(messages, options = {}) {
        const maxRetries = options.maxRetries ?? (options.taskIntent === 'launch' ? 1 : 2);
        let attempt = 0;
        let clearedEffortFallback = false;
        while (attempt <= maxRetries) {
            const hadConversation = Boolean(this.currentConversationId);
            try {
                return await this._executeOnce(messages, options);
            }
            catch (err) {
                if (err?.code === 'AGY_INVALID_MODEL_SELECTION') {
                    if (!clearedEffortFallback && this.reasoningEffort) {
                        clearedEffortFallback = true;
                        this.reasoningEffort = null;
                        this.currentConversationId = null;
                        continue;
                    }
                    throw err;
                }
                if (err?.code === 'AGY_COLD_STALL') {
                    if (attempt === 0 && maxRetries > 0 && !options.signal?.aborted) {
                        attempt++;
                        this.currentConversationId = null;
                        await new Promise(r => setTimeout(r, 1000));
                        continue;
                    }
                    err.code = 'PROVIDER_NO_PROGRESS';
                    throw err;
                }
                if (!shouldRetryPeerError(err, options.signal?.aborted === true || err?.name === 'AbortError')
                    || err?.code === 'AGY_NATIVE_ACTION_DENIED' || err?.code === 'PROVIDER_NO_PROGRESS') {
                    throw err;
                }
                const msg = String(err?.message || '').toLowerCase();
                const isTransient = this._isTransientError(msg)
                    || err?.code === 'PROVIDER_EMPTY_RESPONSE'
                    || msg.includes('returned no response')
                    || msg.includes('connection reset')
                    || msg.includes('econnreset')
                    || msg.includes('socket hang up')
                    || msg.includes('streamgeneratecontent');
                const canRetryResetConversation = hadConversation && !this.currentConversationId
                    && err?.code !== 'AGY_NATIVE_ACTION_DENIED'
                    && err?.code !== 'AGY_TOKEN_BUDGET';
                if (attempt < maxRetries && (isTransient || canRetryResetConversation)) {
                    attempt++;
                    this.currentConversationId = null;
                    const delay = Math.min(attempt * 1200, 3000);
                    await new Promise(r => setTimeout(r, delay));
                    continue;
                }
                throw err;
            }
        }
        throw new Error('Antigravity execution failed after maximum retries.');
    }
}

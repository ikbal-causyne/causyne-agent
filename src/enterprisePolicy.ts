/**
 * Causyne Agent — Declarative Enterprise Policy Engine (Phase A)
 *
 * Loads and enforces organization/workspace tool rules (`causyne.policy.json`)
 * deterministically outside the model. Precedence:
 *   1. `deny` always wins (blocks execution, logged to auditLog)
 *   2. `ask` forces explicit human approval (overrides Mode C & standing grants)
 *   3. `allow` skips interactive prompt for non-destructive in-scope actions
 *   4. `defaultEffect` (when configured) applies if no rule matched
 *
 * Security invariants:
 *   - Fail-closed when a discovered policy file is unreadable, symlinked,
 *     oversized (>256 KiB), or malformed JSON.
 *   - Pure iterative linear wildcard/glob matcher — zero dynamic RegExp
 *     construction, zero ReDoS surface.
 *   - Never strips or degrades ACP peer capabilities, and never overrides
 *     Sandbox workspace boundaries or Cold Observer vetoes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { causyneHome } from './utils/paths.js';
import { safeDisplay } from './tui/text.js';
import { extractPatchTargetPaths } from './tools/applyPatch.js';
import { analyzeShellCommand } from './sandboxPolicy.js';
import { physicalPath } from './agent/workspaceBoundary.js';

export type EnterprisePolicyEffect = 'allow' | 'ask' | 'deny';
export type EnterprisePolicyDecisionEffect = EnterprisePolicyEffect | 'none';
export type OsSandboxPolicyMode = 'off' | 'workspace-write' | 'strict' | 'read-only' | 'read-only-strict';

export interface PolicyRuleBucket {
  allow: string[];
  ask: string[];
  deny: string[];
}

export interface EnterpriseBudgetPolicy {
  maxCostUsd?: number | undefined;
  maxTokensPerTask?: number | undefined;
  maxTokensPerDay?: number | undefined;
  hardStop?: boolean | undefined;
}

export interface EnterpriseUpdatePolicy {
  disabled?: boolean | undefined;
  pinnedVersion?: string | undefined;
  registryUrl?: string | undefined;
  requireProvenance?: boolean | undefined;
}

export interface EnterprisePolicyConfig {
  version: number;
  defaultEffect?: EnterprisePolicyEffect | undefined;
  tools: PolicyRuleBucket;
  commands: PolicyRuleBucket;
  paths: PolicyRuleBucket;
  domains: PolicyRuleBucket;
  mcpServers: PolicyRuleBucket;
  providers: PolicyRuleBucket;
  models: PolicyRuleBucket;
  disableBypassPermissions?: boolean | undefined;
  minOsSandboxMode?: OsSandboxPolicyMode | undefined;
  disallowSandboxNetwork?: boolean | undefined;
  disableRemoteWebOrigins?: boolean | undefined;
  budget?: EnterpriseBudgetPolicy | undefined;
  updatePolicy?: EnterpriseUpdatePolicy | undefined;
}

export interface EnterprisePolicyLayer {
  sourcePath: string;
  policy: EnterprisePolicyConfig;
}

export interface LoadedEnterprisePolicy {
  found: boolean;
  sourcePath: string | null;
  sourcePaths?: string[] | undefined;
  layers?: EnterprisePolicyLayer[] | undefined;
  policy: EnterprisePolicyConfig | null;
  error: string | null;
}

export interface EnterprisePolicyEvaluation {
  effect: EnterprisePolicyDecisionEffect;
  matchedRule: string | null;
  matchedDimension:
    | 'tools'
    | 'commands'
    | 'paths'
    | 'domains'
    | 'mcpServers'
    | 'providers'
    | 'models'
    | 'default'
    | 'policy_error'
    | null;
  reason: string;
  sourcePath: string | null;
}

export interface EnterpriseGovernanceControls {
  found: boolean;
  error: string | null;
  sourcePath: string | null;
  disableBypassPermissions: boolean;
  minOsSandboxMode: OsSandboxPolicyMode | null;
  disallowSandboxNetwork: boolean;
  disableRemoteWebOrigins: boolean;
  budget: EnterpriseBudgetPolicy | null;
  updatePolicy: EnterpriseUpdatePolicy | null;
}

export interface EvaluatePolicyInput {
  tool: string;
  args?: Record<string, unknown> | undefined;
  workspaceRoot?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

const MAX_POLICY_FILE_BYTES = 256 * 1024;
const MAX_RULES_PER_BUCKET = 512;
const MAX_PATTERN_LENGTH = 512;
const MAX_MATCH_TEXT_LENGTH = 8192;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SHELL_TOOL_NAMES = new Set(['sysRun', 'sysRunBg', 'terminal_persistent_shell', 'task_bg', 'gitOp']);
const PATH_ARG_KEYS = [
  'path', 'filePath', 'file_path', 'filepath', 'searchPath', 'workdir', 'inputPath',
  'targetFile', 'targetPath', 'source', 'destination', 'dest', 'outputFile', 'outputPath',
  'outFile', 'previewFile', 'outputFileName', 'outputDir', 'projectDir', 'scenePath',
  'cwd', 'dir', 'directory', 'file', 'target', 'root'
] as const;
const URL_ARG_KEYS = ['url', 'href', 'endpoint', 'assetUrl', 'uri'] as const;

interface CachedPolicyFile {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  policy: EnterprisePolicyConfig | null;
  error: string | null;
}

const policyFileCache = new Map<string, CachedPolicyFile>();

export function clearEnterprisePolicyCache(): void {
  policyFileCache.clear();
}

function emptyBucket(): PolicyRuleBucket {
  return { allow: [], ask: [], deny: [] };
}

function normalizePatternList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= MAX_RULES_PER_BUCKET) break;
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_PATTERN_LENGTH || trimmed.includes('\0')) continue;
    out.push(trimmed);
  }
  return out;
}

function parseRuleBucket(raw: unknown): PolicyRuleBucket {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyBucket();
  const obj = raw as Record<string, unknown>;
  return {
    allow: normalizePatternList(obj.allow),
    ask: normalizePatternList(obj.ask),
    deny: normalizePatternList(obj.deny)
  };
}

function stripForbiddenKeys(value: unknown, depth = 0): unknown {
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => stripForbiddenKeys(item, depth + 1));
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = stripForbiddenKeys(v, depth + 1);
  }
  return out;
}

/**
 * Iterative O(N * M) wildcard matcher supporting `*`, `**`, and `?`.
 * No RegExp compilation — immune to ReDoS and regex injection.
 */
export function matchWildcard(pattern: string, text: string, caseInsensitive = false): boolean {
  if (typeof pattern !== 'string' || typeof text !== 'string') return false;
  if (pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH) return false;
  const boundedText = text.length > MAX_MATCH_TEXT_LENGTH ? text.slice(0, MAX_MATCH_TEXT_LENGTH) : text;
  // Collapse consecutive `*` runs (`**` behaves identically to `*` over normalized strings)
  let normPattern = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*' && normPattern.endsWith('*')) continue;
    normPattern += ch;
  }
  const p = caseInsensitive ? normPattern.toLowerCase() : normPattern;
  const s = caseInsensitive ? boundedText.toLowerCase() : boundedText;

  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < s.length) {
    if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) {
      pi++;
      si++;
    } else if (pi < p.length && p[pi] === '*') {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}

export function defaultSystemManagedPolicyPath(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === 'darwin') {
    return '/Library/Application Support/Causyne/policy.json';
  }
  if (process.platform === 'win32') {
    const programData = typeof env.ProgramData === 'string' && env.ProgramData.trim()
      ? env.ProgramData.trim()
      : 'C:\\ProgramData';
    return path.join(programData, 'Causyne', 'policy.json');
  }
  return '/etc/causyne/policy.json';
}

export function systemManagedPolicyPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env.CAUSYNE_MANAGED_POLICY_FILE === 'string' ? env.CAUSYNE_MANAGED_POLICY_FILE.trim() : '';
  if (override && !override.includes('\0')) return path.resolve(override);
  return defaultSystemManagedPolicyPath(env);
}

export function discoverPolicyPaths(
  workspaceRoot?: string,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const candidates: string[] = [];
  const pushUnique = (candidate: string): void => {
    const resolved = path.resolve(candidate);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };
  // Highest-precedence tier first: OS-level MDM policy can NEVER be skipped by an env var.
  // An explicit CAUSYNE_MANAGED_POLICY_FILE layers additively after the OS managed path.
  pushUnique(defaultSystemManagedPolicyPath(env));
  const managedOverride = typeof env.CAUSYNE_MANAGED_POLICY_FILE === 'string'
    ? env.CAUSYNE_MANAGED_POLICY_FILE.trim()
    : '';
  if (managedOverride && !managedOverride.includes('\0')) {
    pushUnique(managedOverride);
  }
  const home = env.CAUSYNE_HOME && String(env.CAUSYNE_HOME).trim()
    ? path.resolve(String(env.CAUSYNE_HOME).trim())
    : causyneHome();
  pushUnique(path.join(home, 'policy.json'));
  if (typeof workspaceRoot === 'string' && workspaceRoot.trim() && !workspaceRoot.includes('\0')) {
    const resolvedWs = path.resolve(workspaceRoot);
    pushUnique(path.join(resolvedWs, 'causyne.policy.json'));
    pushUnique(path.join(resolvedWs, '.causyne', 'policy.json'));
  }
  const envFile = typeof env.CAUSYNE_POLICY_FILE === 'string' ? env.CAUSYNE_POLICY_FILE.trim() : '';
  if (envFile && !envFile.includes('\0')) {
    pushUnique(envFile);
  }
  return candidates;
}

const VALID_MIN_OS_SANDBOX_MODES = new Set<OsSandboxPolicyMode>([
  'off',
  'workspace-write',
  'strict',
  'read-only',
  'read-only-strict'
]);

function osSandboxRank(mode: OsSandboxPolicyMode | undefined): number {
  switch (mode) {
    case 'read-only-strict': return 4;
    case 'read-only': return 3;
    case 'strict': return 2;
    case 'workspace-write': return 1;
    case 'off':
    default: return 0;
  }
}

function stricterOsSandboxMode(
  upper: OsSandboxPolicyMode | undefined,
  lower: OsSandboxPolicyMode | undefined
): OsSandboxPolicyMode | undefined {
  if (!upper) return lower;
  if (!lower) return upper;
  return osSandboxRank(lower) > osSandboxRank(upper) ? lower : upper;
}

function parseOptionalPositiveNumber(raw: unknown, fieldName: string): { value?: number | undefined; error?: string | undefined } {
  if (raw === undefined || raw === null) return {};
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    return { error: `Invalid ${fieldName} "${String(raw)}". Expected a positive number.` };
  }
  return { value: num };
}

function parseBudgetPolicy(raw: unknown): { value?: EnterpriseBudgetPolicy | undefined; error?: string | undefined } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Invalid budget policy. Expected an object.' };
  }
  const obj = raw as Record<string, unknown>;
  const maxCostUsd = parseOptionalPositiveNumber(obj.maxCostUsd, 'budget.maxCostUsd');
  if (maxCostUsd.error) return { error: maxCostUsd.error };
  const maxTokensPerTask = parseOptionalPositiveNumber(obj.maxTokensPerTask, 'budget.maxTokensPerTask');
  if (maxTokensPerTask.error) return { error: maxTokensPerTask.error };
  const maxTokensPerDay = parseOptionalPositiveNumber(obj.maxTokensPerDay, 'budget.maxTokensPerDay');
  if (maxTokensPerDay.error) return { error: maxTokensPerDay.error };
  if (obj.hardStop !== undefined && typeof obj.hardStop !== 'boolean') {
    return { error: 'Invalid budget.hardStop. Expected a boolean.' };
  }
  const budget: EnterpriseBudgetPolicy = {
    ...(maxCostUsd.value !== undefined ? { maxCostUsd: maxCostUsd.value } : {}),
    ...(maxTokensPerTask.value !== undefined ? { maxTokensPerTask: maxTokensPerTask.value } : {}),
    ...(maxTokensPerDay.value !== undefined ? { maxTokensPerDay: maxTokensPerDay.value } : {}),
    ...(obj.hardStop !== undefined ? { hardStop: obj.hardStop } : {})
  };
  return Object.keys(budget).length > 0 ? { value: budget } : {};
}

function parseUpdatePolicy(raw: unknown): { value?: EnterpriseUpdatePolicy | undefined; error?: string | undefined } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Invalid updatePolicy. Expected an object.' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.disabled !== undefined && typeof obj.disabled !== 'boolean') {
    return { error: 'Invalid updatePolicy.disabled. Expected a boolean.' };
  }
  if (obj.requireProvenance !== undefined && typeof obj.requireProvenance !== 'boolean') {
    return { error: 'Invalid updatePolicy.requireProvenance. Expected a boolean.' };
  }
  let pinnedVersion: string | undefined;
  if (obj.pinnedVersion !== undefined && obj.pinnedVersion !== null) {
    if (typeof obj.pinnedVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(obj.pinnedVersion.trim())) {
      return { error: `Invalid updatePolicy.pinnedVersion "${String(obj.pinnedVersion)}". Expected a semver version.` };
    }
    pinnedVersion = obj.pinnedVersion.trim();
  }
  let registryUrl: string | undefined;
  if (obj.registryUrl !== undefined && obj.registryUrl !== null) {
    if (typeof obj.registryUrl !== 'string') {
      return { error: 'Invalid updatePolicy.registryUrl. Expected a URL string.' };
    }
    try {
      const parsed = new URL(obj.registryUrl.trim());
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { error: 'Invalid updatePolicy.registryUrl protocol. Expected https: or http:.' };
      }
      registryUrl = parsed.origin + parsed.pathname.replace(/\/+$/, '');
    } catch {
      return { error: `Invalid updatePolicy.registryUrl "${String(obj.registryUrl)}".` };
    }
  }
  const updatePolicy: EnterpriseUpdatePolicy = {
    ...(obj.disabled !== undefined ? { disabled: obj.disabled } : {}),
    ...(pinnedVersion !== undefined ? { pinnedVersion } : {}),
    ...(registryUrl !== undefined ? { registryUrl } : {}),
    ...(obj.requireProvenance !== undefined ? { requireProvenance: obj.requireProvenance } : {})
  };
  return Object.keys(updatePolicy).length > 0 ? { value: updatePolicy } : {};
}

function mergeBudgetPolicy(
  upper: EnterpriseBudgetPolicy | undefined,
  lower: EnterpriseBudgetPolicy | undefined
): EnterpriseBudgetPolicy | undefined {
  if (!upper) return lower ? { ...lower } : undefined;
  if (!lower) return { ...upper };
  const minOpt = (a?: number, b?: number): number | undefined => {
    if (a === undefined) return b;
    if (b === undefined) return a;
    return Math.min(a, b);
  };
  return {
    ...(minOpt(upper.maxCostUsd, lower.maxCostUsd) !== undefined ? { maxCostUsd: minOpt(upper.maxCostUsd, lower.maxCostUsd) } : {}),
    ...(minOpt(upper.maxTokensPerTask, lower.maxTokensPerTask) !== undefined ? { maxTokensPerTask: minOpt(upper.maxTokensPerTask, lower.maxTokensPerTask) } : {}),
    ...(minOpt(upper.maxTokensPerDay, lower.maxTokensPerDay) !== undefined ? { maxTokensPerDay: minOpt(upper.maxTokensPerDay, lower.maxTokensPerDay) } : {}),
    ...(upper.hardStop || lower.hardStop ? { hardStop: true } : upper.hardStop !== undefined ? { hardStop: upper.hardStop } : lower.hardStop !== undefined ? { hardStop: lower.hardStop } : {})
  };
}

function mergeUpdatePolicy(
  upper: EnterpriseUpdatePolicy | undefined,
  lower: EnterpriseUpdatePolicy | undefined
): EnterpriseUpdatePolicy | undefined {
  if (!upper) return lower ? { ...lower } : undefined;
  if (!lower) return { ...upper };
  const pinnedVersion = upper.pinnedVersion ?? lower.pinnedVersion;
  const registryUrl = upper.registryUrl ?? lower.registryUrl;
  return {
    ...(upper.disabled || lower.disabled ? { disabled: true } : {}),
    ...(pinnedVersion ? { pinnedVersion } : {}),
    ...(registryUrl ? { registryUrl } : {}),
    ...(upper.requireProvenance || lower.requireProvenance ? { requireProvenance: true } : {})
  };
}

function readSinglePolicyFile(selectedPath: string): { policy: EnterprisePolicyConfig | null; error: string | null } {
  try {
    const stat = fs.lstatSync(selectedPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return {
        policy: null,
        error: `Refusing symlink or non-regular enterprise policy file: ${safeDisplay(selectedPath)}`
      };
    }
    if (stat.size > MAX_POLICY_FILE_BYTES) {
      return {
        policy: null,
        error: `Enterprise policy file exceeds maximum size of ${MAX_POLICY_FILE_BYTES} bytes.`
      };
    }
    const cached = policyFileCache.get(selectedPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs && cached.size === stat.size) {
      return { policy: cached.policy, error: cached.error };
    }
    const rawText = fs.readFileSync(selectedPath, 'utf8').replace(/^\uFEFF/, '');
    const parsedRaw: unknown = JSON.parse(rawText);
    if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
      const error = 'Enterprise policy file must contain a JSON object.';
      policyFileCache.set(selectedPath, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, policy: null, error });
      return { policy: null, error };
    }
    const clean = stripForbiddenKeys(parsedRaw) as Record<string, unknown>;
    const version = clean.version === undefined ? 1 : Number(clean.version);
    if (version !== 1) {
      const error = `Unsupported enterprise policy version "${String(clean.version)}". Expected version 1.`;
      policyFileCache.set(selectedPath, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, policy: null, error });
      return { policy: null, error };
    }
    let defaultEffect: EnterprisePolicyEffect | undefined;
    if (clean.defaultEffect !== undefined) {
      if (clean.defaultEffect === 'allow' || clean.defaultEffect === 'ask' || clean.defaultEffect === 'deny') {
        defaultEffect = clean.defaultEffect;
      } else {
        const error = `Invalid defaultEffect "${String(clean.defaultEffect)}". Expected "allow", "ask", or "deny".`;
        policyFileCache.set(selectedPath, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, policy: null, error });
        return { policy: null, error };
      }
    }

    let disableBypassPermissions: boolean | undefined;
    if (clean.disableBypassPermissions !== undefined) {
      if (typeof clean.disableBypassPermissions !== 'boolean') {
        const error = 'Invalid disableBypassPermissions. Expected a boolean.';
        policyFileCache.set(selectedPath, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, policy: null, error });
        return { policy: null, error };
      }
      disableBypassPermissions = clean.disableBypassPermissions;
    }

    let minOsSandboxMode: OsSandboxPolicyMode | undefined;
    if (clean.minOsSandboxMode !== undefined) {
      const candidateMode = typeof clean.minOsSandboxMode === 'string' ? clean.minOsSandboxMode.trim().toLowerCase() : '';
      if (!VALID_MIN_OS_SANDBOX_MODES.has(candidateMode as OsSandboxPolicyMode)) {
        const error = `Invalid minOsSandboxMode "${String(clean.minOsSandboxMode)}".`;
        policyFileCache.set(selectedPath, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, policy: null, error });
        return { policy: null, error };
      }
      minOsSandboxMode = candidateMode as OsSandboxPolicyMode;
    }

    let disallowSandboxNetwork: boolean | undefined;
    if (clean.disallowSandboxNetwork !== undefined) {
      if (typeof clean.disallowSandboxNetwork !== 'boolean') {
        const error = 'Invalid disallowSandboxNetwork. Expected a boolean.';
        policyFileCache.set(selectedPath, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, policy: null, error });
        return { policy: null, error };
      }
      disallowSandboxNetwork = clean.disallowSandboxNetwork;
    }

    let disableRemoteWebOrigins: boolean | undefined;
    if (clean.disableRemoteWebOrigins !== undefined) {
      if (typeof clean.disableRemoteWebOrigins !== 'boolean') {
        const error = 'Invalid disableRemoteWebOrigins. Expected a boolean.';
        policyFileCache.set(selectedPath, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, policy: null, error });
        return { policy: null, error };
      }
      disableRemoteWebOrigins = clean.disableRemoteWebOrigins;
    }

    const parsedBudget = parseBudgetPolicy(clean.budget);
    if (parsedBudget.error) {
      policyFileCache.set(selectedPath, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, policy: null, error: parsedBudget.error });
      return { policy: null, error: parsedBudget.error };
    }

    const parsedUpdate = parseUpdatePolicy(clean.updatePolicy);
    if (parsedUpdate.error) {
      policyFileCache.set(selectedPath, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, policy: null, error: parsedUpdate.error });
      return { policy: null, error: parsedUpdate.error };
    }

    const policy: EnterprisePolicyConfig = {
      version: 1,
      defaultEffect,
      tools: parseRuleBucket(clean.tools),
      commands: parseRuleBucket(clean.commands),
      paths: parseRuleBucket(clean.paths),
      domains: parseRuleBucket(clean.domains),
      mcpServers: parseRuleBucket(clean.mcpServers),
      providers: parseRuleBucket(clean.providers),
      models: parseRuleBucket(clean.models),
      ...(disableBypassPermissions !== undefined ? { disableBypassPermissions } : {}),
      ...(minOsSandboxMode !== undefined ? { minOsSandboxMode } : {}),
      ...(disallowSandboxNetwork !== undefined ? { disallowSandboxNetwork } : {}),
      ...(disableRemoteWebOrigins !== undefined ? { disableRemoteWebOrigins } : {}),
      ...(parsedBudget.value !== undefined ? { budget: parsedBudget.value } : {}),
      ...(parsedUpdate.value !== undefined ? { updatePolicy: parsedUpdate.value } : {})
    };
    policyFileCache.set(selectedPath, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, policy, error: null });
    return { policy, error: null };
  } catch (err: unknown) {
    return {
      policy: null,
      error: `Invalid enterprise policy file: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

function mergePatternLists(a: readonly string[], b: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of [a, b]) {
    for (const item of list) {
      if (out.length >= MAX_RULES_PER_BUCKET) return out;
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

function mergeRuleBuckets(upper: PolicyRuleBucket, lower: PolicyRuleBucket): PolicyRuleBucket {
  return {
    allow: mergePatternLists(upper.allow, lower.allow),
    ask: mergePatternLists(upper.ask, lower.ask),
    deny: mergePatternLists(upper.deny, lower.deny)
  };
}

function stricterDefaultEffect(
  upper: EnterprisePolicyEffect | undefined,
  lower: EnterprisePolicyEffect | undefined
): EnterprisePolicyEffect | undefined {
  const rank = (effect: EnterprisePolicyEffect | undefined): number => {
    if (effect === 'deny') return 3;
    if (effect === 'ask') return 2;
    if (effect === 'allow') return 1;
    return 0;
  };
  return rank(lower) > rank(upper) ? lower : upper;
}

export function loadEnterprisePolicy(
  workspaceRoot?: string,
  env: NodeJS.ProcessEnv = process.env
): LoadedEnterprisePolicy {
  const envFile = typeof env.CAUSYNE_POLICY_FILE === 'string' ? env.CAUSYNE_POLICY_FILE.trim() : '';
  const resolvedEnvFile = envFile && !envFile.includes('\0') ? path.resolve(envFile) : '';
  const managedOverride = typeof env.CAUSYNE_MANAGED_POLICY_FILE === 'string' ? env.CAUSYNE_MANAGED_POLICY_FILE.trim() : '';
  const resolvedManagedOverride = managedOverride && !managedOverride.includes('\0') ? path.resolve(managedOverride) : '';
  const candidates = discoverPolicyPaths(workspaceRoot, env);

  const existingPaths: string[] = [];
  for (const candidate of candidates) {
    try {
      fs.lstatSync(candidate);
      existingPaths.push(candidate);
    } catch (err: unknown) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (resolvedEnvFile && candidate === resolvedEnvFile) {
          return {
            found: true,
            sourcePath: candidate,
            sourcePaths: [candidate],
            policy: null,
            error: `Configured CAUSYNE_POLICY_FILE does not exist: ${safeDisplay(candidate)}`
          };
        }
        if (resolvedManagedOverride && candidate === resolvedManagedOverride) {
          return {
            found: true,
            sourcePath: candidate,
            sourcePaths: [candidate],
            policy: null,
            error: `Configured CAUSYNE_MANAGED_POLICY_FILE does not exist: ${safeDisplay(candidate)}`
          };
        }
        continue;
      }
      // Permission-denied on default system managed path is only fatal if explicitly configured
      if ((code === 'EACCES' || code === 'EPERM') && candidate === defaultSystemManagedPolicyPath(env)) {
        continue;
      }
      return {
        found: true,
        sourcePath: candidate,
        sourcePaths: [candidate],
        policy: null,
        error: `Could not inspect policy file ${safeDisplay(candidate)}: ${err instanceof Error ? err.message : String(err)}`
      };
    }
  }

  if (existingPaths.length === 0) {
    return { found: false, sourcePath: null, sourcePaths: [], layers: [], policy: null, error: null };
  }

  // Layer additively from highest-precedence tier (OS system managed -> managed override -> user -> workspace -> env override).
  // Retain individual layers so lower-tier allow rules can NEVER weaken an upper-tier defaultEffect, ask, or deny.
  let merged: EnterprisePolicyConfig | null = null;
  const layers: EnterprisePolicyLayer[] = [];
  for (const layerPath of existingPaths) {
    const parsed = readSinglePolicyFile(layerPath);
    if (parsed.error || !parsed.policy) {
      return {
        found: true,
        sourcePath: layerPath,
        sourcePaths: existingPaths,
        layers,
        policy: null,
        error: parsed.error || `Enterprise policy file failed to load: ${safeDisplay(layerPath)}`
      };
    }
    layers.push({ sourcePath: layerPath, policy: parsed.policy });
    if (!merged) {
      merged = {
        version: 1,
        defaultEffect: parsed.policy.defaultEffect,
        tools: { ...parsed.policy.tools },
        commands: { ...parsed.policy.commands },
        paths: { ...parsed.policy.paths },
        domains: { ...parsed.policy.domains },
        mcpServers: { ...parsed.policy.mcpServers },
        providers: { ...parsed.policy.providers },
        models: { ...parsed.policy.models },
        ...(parsed.policy.disableBypassPermissions !== undefined ? { disableBypassPermissions: parsed.policy.disableBypassPermissions } : {}),
        ...(parsed.policy.minOsSandboxMode !== undefined ? { minOsSandboxMode: parsed.policy.minOsSandboxMode } : {}),
        ...(parsed.policy.disallowSandboxNetwork !== undefined ? { disallowSandboxNetwork: parsed.policy.disallowSandboxNetwork } : {}),
        ...(parsed.policy.disableRemoteWebOrigins !== undefined ? { disableRemoteWebOrigins: parsed.policy.disableRemoteWebOrigins } : {}),
        ...(parsed.policy.budget !== undefined ? { budget: { ...parsed.policy.budget } } : {}),
        ...(parsed.policy.updatePolicy !== undefined ? { updatePolicy: { ...parsed.policy.updatePolicy } } : {})
      };
    } else {
      const mergedBudget = mergeBudgetPolicy(merged.budget, parsed.policy.budget);
      const mergedUpdate = mergeUpdatePolicy(merged.updatePolicy, parsed.policy.updatePolicy);
      const stricterSandbox = stricterOsSandboxMode(merged.minOsSandboxMode, parsed.policy.minOsSandboxMode);
      merged = {
        version: 1,
        defaultEffect: stricterDefaultEffect(merged.defaultEffect, parsed.policy.defaultEffect),
        tools: mergeRuleBuckets(merged.tools, parsed.policy.tools),
        commands: mergeRuleBuckets(merged.commands, parsed.policy.commands),
        paths: mergeRuleBuckets(merged.paths, parsed.policy.paths),
        domains: mergeRuleBuckets(merged.domains, parsed.policy.domains),
        mcpServers: mergeRuleBuckets(merged.mcpServers, parsed.policy.mcpServers),
        providers: mergeRuleBuckets(merged.providers, parsed.policy.providers),
        models: mergeRuleBuckets(merged.models, parsed.policy.models),
        ...(merged.disableBypassPermissions || parsed.policy.disableBypassPermissions ? { disableBypassPermissions: true } : {}),
        ...(stricterSandbox ? { minOsSandboxMode: stricterSandbox } : {}),
        ...(merged.disallowSandboxNetwork || parsed.policy.disallowSandboxNetwork ? { disallowSandboxNetwork: true } : {}),
        ...(merged.disableRemoteWebOrigins || parsed.policy.disableRemoteWebOrigins ? { disableRemoteWebOrigins: true } : {}),
        ...(mergedBudget ? { budget: mergedBudget } : {}),
        ...(mergedUpdate ? { updatePolicy: mergedUpdate } : {})
      };
    }
  }

  return {
    found: true,
    sourcePath: existingPaths[existingPaths.length - 1] ?? null,
    sourcePaths: existingPaths,
    layers,
    policy: merged,
    error: null
  };
}

function canonicalTool(tool: string): string {
  return String(tool || '').trim().replace(/\./g, '_');
}

function extractMcpServer(tool: string): string | null {
  if (!tool.startsWith('mcp__')) return null;
  const rest = tool.slice('mcp__'.length);
  const idx = rest.indexOf('__');
  return idx > 0 ? rest.slice(0, idx) : null;
}

function extractCommandStrings(tool: string, args: Record<string, unknown>): string[] {
  if (!SHELL_TOOL_NAMES.has(tool)) return [];
  const out = new Set<string>();
  const addSegmented = (cmdText: string): void => {
    const trimmed = cmdText.trim();
    if (!trimmed) return;
    out.add(trimmed);
    try {
      const analyzed = analyzeShellCommand(trimmed);
      for (const unit of analyzed.allRawUnits) {
        if (unit.trim()) out.add(unit.trim());
      }
      for (const seg of analyzed.normalizedSegments) {
        if (seg.normalized.trim()) out.add(seg.normalized.trim());
      }
      for (const seg of analyzed.unwrappedRawSegments) {
        if (seg.normalized.trim()) out.add(seg.normalized.trim());
      }
    } catch {
      // Fallback to raw trimmed command
    }
  };
  if (tool === 'gitOp') {
    const raw = typeof args.command === 'string' ? args.command : typeof args.action === 'string' ? args.action : '';
    const trimmed = raw.trim();
    if (trimmed) {
      addSegmented(`git ${trimmed}`);
      out.add(trimmed);
    }
    return [...out];
  }
  const cmd = typeof args.command === 'string'
    ? args.command
    : typeof args.cmd === 'string'
      ? args.cmd
      : typeof args.input === 'string'
        ? args.input
        : '';
  addSegmented(cmd);
  return [...out];
}

function normalizePosixPath(value: string): string {
  return value.replace(/\\/g, '/');
}

function extractPathCandidates(args: Record<string, unknown>, workspaceRoot?: string): string[] {
  const out = new Set<string>();
  const resolvedRoot = workspaceRoot ? path.resolve(workspaceRoot) : null;
  const physicalRoot = resolvedRoot ? (physicalPath(resolvedRoot) || resolvedRoot) : null;
  const addPath = (raw: unknown): void => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes('\0')) return;
    out.add(normalizePosixPath(trimmed));
    const abs = resolvedRoot && !path.isAbsolute(trimmed)
      ? path.resolve(resolvedRoot, trimmed)
      : path.resolve(trimmed);
    out.add(normalizePosixPath(abs));
    if (resolvedRoot) {
      const rel = path.relative(resolvedRoot, abs);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        out.add(normalizePosixPath(rel));
      }
    }
    const real = physicalPath(abs);
    if (real) {
      out.add(normalizePosixPath(real));
      if (physicalRoot) {
        const realRel = path.relative(physicalRoot, real);
        if (realRel && !realRel.startsWith('..') && !path.isAbsolute(realRel)) {
          out.add(normalizePosixPath(realRel));
        }
      }
    }
  };
  for (const key of PATH_ARG_KEYS) {
    if (Object.hasOwn(args, key)) addPath(args[key]);
  }
  if (Array.isArray(args.target_directories)) {
    for (const dir of args.target_directories.slice(0, 64)) {
      addPath(dir);
    }
  }
  if (Array.isArray(args.files)) {
    for (const file of args.files.slice(0, 64)) {
      addPath(file);
    }
  }
  if (Array.isArray(args.edits)) {
    for (const edit of args.edits.slice(0, 64)) {
      if (edit && typeof edit === 'object' && 'path' in edit) {
        addPath((edit as { path?: unknown }).path);
      }
    }
  }
  if (typeof args.patch === 'string') {
    for (const target of extractPatchTargetPaths(args.patch).paths) {
      addPath(target);
    }
  }
  return [...out];
}

function extractDomains(args: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const addUrl = (raw: unknown): void => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    try {
      const parsed = new URL(raw.trim());
      if (parsed.hostname) out.add(parsed.hostname.toLowerCase());
    } catch {
      // Not a full URL
    }
  };
  for (const key of URL_ARG_KEYS) {
    if (Object.hasOwn(args, key)) addUrl(args[key]);
  }
  if (Array.isArray(args.actions)) {
    for (const act of args.actions.slice(0, 64)) {
      if (act && typeof act === 'object' && 'url' in act) {
        addUrl((act as { url?: unknown }).url);
      }
    }
  }
  return [...out];
}

function firstMatch(patterns: readonly string[], candidates: readonly string[], caseInsensitive = false): string | null {
  for (const pattern of patterns) {
    for (const candidate of candidates) {
      if (matchWildcard(pattern, candidate, caseInsensitive)) {
        return pattern;
      }
    }
  }
  return null;
}

function evaluateSinglePolicyLayer(
  policy: EnterprisePolicyConfig,
  sourcePath: string | null,
  toolCandidates: string[],
  mcpCandidates: string[],
  commandCandidates: string[],
  pathCandidates: string[],
  domainCandidates: string[]
): EnterprisePolicyEvaluation {
  const checks: Array<{
    dim: 'tools' | 'commands' | 'paths' | 'domains' | 'mcpServers';
    bucket: PolicyRuleBucket;
    candidates: string[];
    caseInsensitive: boolean;
  }> = [
    { dim: 'tools', bucket: policy.tools, candidates: toolCandidates, caseInsensitive: true },
    { dim: 'mcpServers', bucket: policy.mcpServers, candidates: mcpCandidates, caseInsensitive: true },
    { dim: 'commands', bucket: policy.commands, candidates: commandCandidates, caseInsensitive: false },
    { dim: 'paths', bucket: policy.paths, candidates: pathCandidates, caseInsensitive: process.platform === 'win32' },
    { dim: 'domains', bucket: policy.domains, candidates: domainCandidates, caseInsensitive: true }
  ];

  // Pass 1: explicit DENY always wins
  for (const check of checks) {
    if (check.candidates.length === 0) continue;
    const hit = firstMatch(check.bucket.deny, check.candidates, check.caseInsensitive);
    if (hit) {
      return {
        effect: 'deny',
        matchedRule: hit,
        matchedDimension: check.dim,
        reason: `Blocked by enterprise policy (${check.dim}.deny matched "${safeDisplay(hit)}").`,
        sourcePath
      };
    }
  }

  // Pass 2: explicit ASK overrides allow and autonomous modes
  for (const check of checks) {
    if (check.candidates.length === 0) continue;
    const hit = firstMatch(check.bucket.ask, check.candidates, check.caseInsensitive);
    if (hit) {
      return {
        effect: 'ask',
        matchedRule: hit,
        matchedDimension: check.dim,
        reason: `Approval required by enterprise policy (${check.dim}.ask matched "${safeDisplay(hit)}").`,
        sourcePath
      };
    }
  }

  // Pass 3: explicit ALLOW within this layer
  for (const check of checks) {
    if (check.candidates.length === 0) continue;
    const hit = firstMatch(check.bucket.allow, check.candidates, check.caseInsensitive);
    if (hit) {
      return {
        effect: 'allow',
        matchedRule: hit,
        matchedDimension: check.dim,
        reason: `Allowed by enterprise policy (${check.dim}.allow matched "${safeDisplay(hit)}").`,
        sourcePath
      };
    }
  }

  if (policy.defaultEffect) {
    return {
      effect: policy.defaultEffect,
      matchedRule: '*',
      matchedDimension: 'default',
      reason: `Enterprise policy defaultEffect="${policy.defaultEffect}" applied.`,
      sourcePath
    };
  }

  return {
    effect: 'none',
    matchedRule: null,
    matchedDimension: null,
    reason: 'No matching enterprise policy rule.',
    sourcePath
  };
}

/**
 * Evaluates a tool invocation against a loaded enterprise policy.
 * Evaluates each policy tier independently so lower-tier `allow` rules can NEVER
 * override an upper-tier `deny`, `ask`, or stricter `defaultEffect`.
 */
export function evaluateEnterprisePolicy(
  input: EvaluatePolicyInput,
  loaded?: LoadedEnterprisePolicy
): EnterprisePolicyEvaluation {
  const state = loaded ?? loadEnterprisePolicy(input.workspaceRoot, input.env);
  if (!state.found) {
    return { effect: 'none', matchedRule: null, matchedDimension: null, reason: 'No enterprise policy configured.', sourcePath: null };
  }
  if (state.error || !state.policy) {
    return {
      effect: 'deny',
      matchedRule: null,
      matchedDimension: 'policy_error',
      reason: state.error || 'Enterprise policy file failed to load (fail-closed).',
      sourcePath: state.sourcePath
    };
  }

  const toolRaw = String(input.tool || '').trim();
  const toolNorm = canonicalTool(toolRaw);
  const toolCandidates = toolRaw && toolRaw !== toolNorm ? [toolRaw, toolNorm] : [toolNorm];
  const args = input.args && typeof input.args === 'object' ? input.args : {};
  const mcpServer = extractMcpServer(toolRaw);
  const mcpCandidates = mcpServer ? [mcpServer] : [];
  const commandCandidates = extractCommandStrings(toolNorm, args);
  const pathCandidates = extractPathCandidates(args, input.workspaceRoot);
  const domainCandidates = extractDomains(args);

  const layers: EnterprisePolicyLayer[] = Array.isArray(state.layers) && state.layers.length > 0
    ? state.layers
    : [{ sourcePath: state.sourcePath || '', policy: state.policy }];

  let firstAsk: EnterprisePolicyEvaluation | null = null;
  let firstAllow: EnterprisePolicyEvaluation | null = null;

  for (const layer of layers) {
    const verdict = evaluateSinglePolicyLayer(
      layer.policy,
      layer.sourcePath || state.sourcePath,
      toolCandidates,
      mcpCandidates,
      commandCandidates,
      pathCandidates,
      domainCandidates
    );
    if (verdict.effect === 'deny') return verdict;
    if (verdict.effect === 'ask' && !firstAsk) firstAsk = verdict;
    if (verdict.effect === 'allow' && !firstAllow) firstAllow = verdict;
  }

  if (firstAsk) return firstAsk;
  if (firstAllow) return firstAllow;

  return {
    effect: 'none',
    matchedRule: null,
    matchedDimension: null,
    reason: 'No matching enterprise policy rule.',
    sourcePath: state.sourcePath
  };
}

/**
 * Evaluates whether a provider and/or model is permitted under enterprise policy.
 * Non-empty `providers.allow` or `models.allow` acts as a strict enterprise allowlist.
 */
export function evaluateProviderModelPolicy(
  input: {
    provider?: string | undefined;
    model?: string | undefined;
    workspaceRoot?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
  },
  loaded?: LoadedEnterprisePolicy
): EnterprisePolicyEvaluation {
  const state = loaded ?? loadEnterprisePolicy(input.workspaceRoot, input.env);
  if (!state.found) {
    return { effect: 'none', matchedRule: null, matchedDimension: null, reason: 'No enterprise policy configured.', sourcePath: null };
  }
  if (state.error || !state.policy) {
    return {
      effect: 'deny',
      matchedRule: null,
      matchedDimension: 'policy_error',
      reason: state.error || 'Enterprise policy file failed to load (fail-closed).',
      sourcePath: state.sourcePath
    };
  }

  const provider = typeof input.provider === 'string' ? input.provider.trim().toLowerCase() : '';
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  const layers: EnterprisePolicyLayer[] = Array.isArray(state.layers) && state.layers.length > 0
    ? state.layers
    : [{ sourcePath: state.sourcePath || '', policy: state.policy }];

  let firstAsk: EnterprisePolicyEvaluation | null = null;
  let firstAllow: EnterprisePolicyEvaluation | null = null;

  for (const layer of layers) {
    const src = layer.sourcePath || state.sourcePath;
    const provBucket = layer.policy.providers ?? emptyBucket();
    const modelBucket = layer.policy.models ?? emptyBucket();

    if (provider) {
      const denyProv = firstMatch(provBucket.deny, [provider], true);
      if (denyProv) {
        return {
          effect: 'deny',
          matchedRule: denyProv,
          matchedDimension: 'providers',
          reason: `Provider "${safeDisplay(provider)}" is blocked by enterprise policy (providers.deny matched "${safeDisplay(denyProv)}").`,
          sourcePath: src
        };
      }
      if (provBucket.allow.length > 0 && !firstMatch(provBucket.allow, [provider], true)) {
        return {
          effect: 'deny',
          matchedRule: provBucket.allow.join(', '),
          matchedDimension: 'providers',
          reason: `Provider "${safeDisplay(provider)}" is not in enterprise policy providers.allow.`,
          sourcePath: src
        };
      }
      const askProv = firstMatch(provBucket.ask, [provider], true);
      if (askProv && !firstAsk) {
        firstAsk = {
          effect: 'ask',
          matchedRule: askProv,
          matchedDimension: 'providers',
          reason: `Provider "${safeDisplay(provider)}" requires approval by enterprise policy.`,
          sourcePath: src
        };
      }
      const allowProv = firstMatch(provBucket.allow, [provider], true);
      if (allowProv && !firstAllow) {
        firstAllow = {
          effect: 'allow',
          matchedRule: allowProv,
          matchedDimension: 'providers',
          reason: `Provider "${safeDisplay(provider)}" allowed by enterprise policy.`,
          sourcePath: src
        };
      }
    }

    if (model) {
      const denyModel = firstMatch(modelBucket.deny, [model], true);
      if (denyModel) {
        return {
          effect: 'deny',
          matchedRule: denyModel,
          matchedDimension: 'models',
          reason: `Model "${safeDisplay(model)}" is blocked by enterprise policy (models.deny matched "${safeDisplay(denyModel)}").`,
          sourcePath: src
        };
      }
      if (modelBucket.allow.length > 0 && !firstMatch(modelBucket.allow, [model], true)) {
        return {
          effect: 'deny',
          matchedRule: modelBucket.allow.join(', '),
          matchedDimension: 'models',
          reason: `Model "${safeDisplay(model)}" is not in enterprise policy models.allow.`,
          sourcePath: src
        };
      }
      const askModel = firstMatch(modelBucket.ask, [model], true);
      if (askModel && !firstAsk) {
        firstAsk = {
          effect: 'ask',
          matchedRule: askModel,
          matchedDimension: 'models',
          reason: `Model "${safeDisplay(model)}" requires approval by enterprise policy.`,
          sourcePath: src
        };
      }
      const allowModel = firstMatch(modelBucket.allow, [model], true);
      if (allowModel && !firstAllow) {
        firstAllow = {
          effect: 'allow',
          matchedRule: allowModel,
          matchedDimension: 'models',
          reason: `Model "${safeDisplay(model)}" allowed by enterprise policy.`,
          sourcePath: src
        };
      }
    }
  }

  if (firstAsk) return firstAsk;
  if (firstAllow) return firstAllow;
  return {
    effect: 'none',
    matchedRule: null,
    matchedDimension: null,
    reason: 'Provider and model permitted by enterprise policy.',
    sourcePath: state.sourcePath
  };
}

/**
 * Evaluates whether an MCP server may be connected/spawned under enterprise policy.
 * Enforced BEFORE spawning stdio processes or opening HTTP MCP connections.
 */
export function evaluateMcpServerPolicy(
  serverName: string,
  workspaceRoot?: string,
  env: NodeJS.ProcessEnv = process.env,
  loaded?: LoadedEnterprisePolicy
): EnterprisePolicyEvaluation {
  const state = loaded ?? loadEnterprisePolicy(workspaceRoot, env);
  if (!state.found) {
    return { effect: 'none', matchedRule: null, matchedDimension: null, reason: 'No enterprise policy configured.', sourcePath: null };
  }
  if (state.error || !state.policy) {
    return {
      effect: 'deny',
      matchedRule: null,
      matchedDimension: 'policy_error',
      reason: state.error || 'Enterprise policy file failed to load (fail-closed).',
      sourcePath: state.sourcePath
    };
  }

  const normalized = String(serverName || '').trim();
  const layers: EnterprisePolicyLayer[] = Array.isArray(state.layers) && state.layers.length > 0
    ? state.layers
    : [{ sourcePath: state.sourcePath || '', policy: state.policy }];

  let firstAsk: EnterprisePolicyEvaluation | null = null;
  let firstAllow: EnterprisePolicyEvaluation | null = null;

  for (const layer of layers) {
    const src = layer.sourcePath || state.sourcePath;
    const bucket = layer.policy.mcpServers ?? emptyBucket();
    const denyHit = firstMatch(bucket.deny, [normalized], true);
    if (denyHit) {
      return {
        effect: 'deny',
        matchedRule: denyHit,
        matchedDimension: 'mcpServers',
        reason: `MCP server "${safeDisplay(normalized)}" is blocked by enterprise policy (mcpServers.deny matched "${safeDisplay(denyHit)}").`,
        sourcePath: src
      };
    }
    const askHit = firstMatch(bucket.ask, [normalized], true);
    if (askHit) {
      if (!firstAsk) {
        firstAsk = {
          effect: 'ask',
          matchedRule: askHit,
          matchedDimension: 'mcpServers',
          reason: `MCP server "${safeDisplay(normalized)}" requires approval by enterprise policy.`,
          sourcePath: src
        };
      }
      continue;
    }
    const allowHit = firstMatch(bucket.allow, [normalized], true);
    if (allowHit) {
      if (!firstAllow) {
        firstAllow = {
          effect: 'allow',
          matchedRule: allowHit,
          matchedDimension: 'mcpServers',
          reason: `MCP server "${safeDisplay(normalized)}" allowed by enterprise policy.`,
          sourcePath: src
        };
      }
      continue;
    }
    if (layer.policy.defaultEffect === 'deny') {
      return {
        effect: 'deny',
        matchedRule: '*',
        matchedDimension: 'default',
        reason: `MCP server "${safeDisplay(normalized)}" is blocked by enterprise policy defaultEffect="deny".`,
        sourcePath: src
      };
    }
    if (layer.policy.defaultEffect === 'ask' && !firstAsk) {
      firstAsk = {
        effect: 'ask',
        matchedRule: '*',
        matchedDimension: 'default',
        reason: `MCP server "${safeDisplay(normalized)}" requires approval by enterprise policy defaultEffect="ask".`,
        sourcePath: src
      };
    }
  }

  if (firstAsk) return firstAsk;
  if (firstAllow) return firstAllow;
  return {
    effect: 'none',
    matchedRule: null,
    matchedDimension: null,
    reason: 'MCP server permitted by enterprise policy.',
    sourcePath: state.sourcePath
  };
}

/**
 * Returns monotonically merged enterprise governance lockdown controls across all policy tiers.
 */
export function getEnterpriseGovernanceControls(
  workspaceRoot?: string,
  env: NodeJS.ProcessEnv = process.env,
  loaded?: LoadedEnterprisePolicy
): EnterpriseGovernanceControls {
  const state = loaded ?? loadEnterprisePolicy(workspaceRoot, env);
  if (!state.found) {
    return {
      found: false,
      error: null,
      sourcePath: null,
      disableBypassPermissions: false,
      minOsSandboxMode: null,
      disallowSandboxNetwork: false,
      disableRemoteWebOrigins: false,
      budget: null,
      updatePolicy: null
    };
  }
  if (state.error || !state.policy) {
    // Fail-closed lockdown when a configured policy file is corrupt/unreadable
    return {
      found: true,
      error: state.error || 'Enterprise policy file failed to load (fail-closed).',
      sourcePath: state.sourcePath,
      disableBypassPermissions: true,
      minOsSandboxMode: 'read-only-strict',
      disallowSandboxNetwork: true,
      disableRemoteWebOrigins: true,
      budget: null,
      updatePolicy: null
    };
  }
  return {
    found: true,
    error: null,
    sourcePath: state.sourcePath,
    disableBypassPermissions: state.policy.disableBypassPermissions === true,
    minOsSandboxMode: state.policy.minOsSandboxMode ?? null,
    disallowSandboxNetwork: state.policy.disallowSandboxNetwork === true,
    disableRemoteWebOrigins: state.policy.disableRemoteWebOrigins === true,
    budget: state.policy.budget ? { ...state.policy.budget } : null,
    updatePolicy: state.policy.updatePolicy ? { ...state.policy.updatePolicy } : null
  };
}

export function formatEnterprisePolicyReport(
  workspaceRoot = process.cwd(),
  env: NodeJS.ProcessEnv = process.env
): { ok: boolean; text: string } {
  const loaded = loadEnterprisePolicy(workspaceRoot, env);
  if (!loaded.found) {
    return {
      ok: true,
      text: [
        'Enterprise policy',
        '  Status : not configured',
        `  Lookup : ${discoverPolicyPaths(workspaceRoot, env).map((p) => safeDisplay(p)).join(', ')}`,
        '',
        'Create causyne.policy.json in your workspace (or ~/.causyne/policy.json) with',
        'version: 1 and allow/ask/deny rules for tools, commands, paths, domains, and mcpServers.'
      ].join('\n')
    };
  }
  if (loaded.error || !loaded.policy) {
    return {
      ok: false,
      text: [
        'Enterprise policy',
        '  Status : INVALID (fail-closed)',
        `  Source : ${safeDisplay(loaded.sourcePath || '')}`,
        `  Error  : ${safeDisplay(loaded.error || 'Unknown error')}`
      ].join('\n')
    };
  }
  const p = loaded.policy;
  const count = (b: PolicyRuleBucket): string => `allow:${b.allow.length} ask:${b.ask.length} deny:${b.deny.length}`;
  const lines = [
    'Enterprise policy',
    '  Status        : active',
    `  Source        : ${safeDisplay(loaded.sourcePath || '')}`,
    `  Default effect: ${p.defaultEffect ?? '(none — falls through to autonomy mode)'}`,
    `  tools         : ${count(p.tools)}`,
    `  commands      : ${count(p.commands)}`,
    `  paths         : ${count(p.paths)}`,
    `  domains       : ${count(p.domains)}`,
    `  mcpServers    : ${count(p.mcpServers)}`,
    `  providers     : ${count(p.providers)}`,
    `  models        : ${count(p.models)}`
  ];
  if (p.disableBypassPermissions) lines.push('  bypass lock   : enabled (full-access blocked)');
  if (p.minOsSandboxMode) lines.push(`  min OS sandbox: ${p.minOsSandboxMode}`);
  if (p.disallowSandboxNetwork) lines.push('  sandbox net   : disabled');
  if (p.disableRemoteWebOrigins) lines.push('  remote web UI : disabled (loopback only)');
  if (p.budget) {
    const parts: string[] = [];
    if (p.budget.maxCostUsd !== undefined) parts.push(`maxCostUsd=$${p.budget.maxCostUsd}`);
    if (p.budget.maxTokensPerTask !== undefined) parts.push(`maxTokensPerTask=${p.budget.maxTokensPerTask}`);
    if (p.budget.maxTokensPerDay !== undefined) parts.push(`maxTokensPerDay=${p.budget.maxTokensPerDay}`);
    if (p.budget.hardStop) parts.push('hardStop=true');
    if (parts.length > 0) lines.push(`  budget        : ${parts.join(', ')}`);
  }
  if (p.updatePolicy) {
    const parts: string[] = [];
    if (p.updatePolicy.disabled) parts.push('disabled');
    if (p.updatePolicy.pinnedVersion) parts.push(`pin=${p.updatePolicy.pinnedVersion}`);
    if (p.updatePolicy.registryUrl) parts.push(`registry=${safeDisplay(p.updatePolicy.registryUrl)}`);
    if (p.updatePolicy.requireProvenance) parts.push('requireProvenance=true');
    if (parts.length > 0) lines.push(`  updates       : ${parts.join(', ')}`);
  }
  return {
    ok: true,
    text: lines.join('\n')
  };
}

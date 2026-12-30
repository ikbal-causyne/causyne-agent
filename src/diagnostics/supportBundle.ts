/**
 * Causyne Agent — Enterprise Diagnostics, Crash Dump Persistence & Redacted Support Bundle
 *
 * Writes zero-secret crash reports to `~/.causyne/logs/crash-*.json`, loads persisted
 * provider diagnostics across CLI invocations, and exports a single redacted JSON
 * support bundle (`causyne doctor --bundle [path]`) for enterprise IT & support triage.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { causyneHome } from '../utils/paths.js';
import { getPackageVersion } from '../version.js';
import { redactProviderSecrets, getRecentProviderDiagnostics } from '../providers/byokHttp.js';
import { diagnoseCorporateNetwork } from '../providers/corporateNetwork.js';
import { probeOsSandbox, resolveOsSandboxMode } from '../tools/osSandbox.js';
import { probeOsKeychain, resolveKeychainMode } from '../osKeychain.js';
import { loadEnterprisePolicy } from '../enterprisePolicy.js';
import { auditLog } from '../auditLog.js';
import { resolveOtlpConfig } from '../infra/telemetry.js';
import { loadActiveEnterpriseLicense } from '../licensing/enterpriseLicense.js';
import { loadConfig } from '../config.js';
import { safeDisplay } from '../tui/text.js';

const MAX_CRASH_FILES = 20;
const CRASH_FILENAME_RE = /^crash-\d{8}-\d{6}-[a-z0-9]+\.json$/;

export interface CrashDumpRecord {
  timestamp: string;
  version: string;
  source: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  errorName: string;
  message: string;
  stack: string;
}

function logsDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = typeof env.CAUSYNE_HOME === 'string' && env.CAUSYNE_HOME.trim()
    ? path.resolve(env.CAUSYNE_HOME.trim())
    : causyneHome();
  return path.join(home, 'logs');
}

export function writeCrashDump(
  error: unknown,
  source = 'fatal',
  env: NodeJS.ProcessEnv = process.env
): string | null {
  try {
    const dir = logsDir(env);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const now = new Date();
    const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const file = path.join(dir, `crash-${stamp}-${process.pid.toString(36)}.json`);
    const errObj = error instanceof Error ? error : new Error(String(error ?? 'Unknown error'));
    const record: CrashDumpRecord = {
      timestamp: now.toISOString(),
      version: getPackageVersion(),
      source: safeDisplay(source),
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      errorName: safeDisplay(errObj.name || 'Error'),
      message: redactProviderSecrets(errObj.message || '').slice(0, 1000),
      stack: redactProviderSecrets(errObj.stack || '').slice(0, 4000)
    };
    fs.writeFileSync(file, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });

    // Prune older crash dumps beyond MAX_CRASH_FILES
    const crashFiles = fs.readdirSync(dir)
      .filter((name) => CRASH_FILENAME_RE.test(name))
      .sort();
    while (crashFiles.length > MAX_CRASH_FILES) {
      const oldest = crashFiles.shift();
      if (oldest) {
        try { fs.unlinkSync(path.join(dir, oldest)); } catch { /* ignore */ }
      }
    }
    return file;
  } catch {
    return null;
  }
}

export function readRecentCrashDumps(limit = 5, env: NodeJS.ProcessEnv = process.env): CrashDumpRecord[] {
  try {
    const dir = logsDir(env);
    if (!fs.existsSync(dir)) return [];
    const files = fs.readdirSync(dir)
      .filter((name) => CRASH_FILENAME_RE.test(name))
      .sort()
      .slice(-Math.max(1, Math.min(20, limit)));
    const out: CrashDumpRecord[] = [];
    for (const f of files) {
      try {
        const full = path.join(dir, f);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 64 * 1024) continue;
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as CrashDumpRecord;
        if (parsed && typeof parsed === 'object') out.push(parsed);
      } catch {
        continue;
      }
    }
    return out;
  } catch {
    return [];
  }
}

export interface RedactedSupportBundle {
  schemaVersion: 1;
  generatedAt: string;
  causyneVersion: string;
  redactionGuarantee: 'Zero API keys, tokens, or secrets included';
  runtime: {
    nodeVersion: string;
    platform: string;
    arch: string;
    cpus: number;
    totalMemMb: number;
  };
  activeConfiguration: {
    provider: string;
    model: string;
    permissionPreset: string;
    configuredProviders: string[];
    mcpServerCount: number;
  };
  corporateNetwork: ReturnType<typeof diagnoseCorporateNetwork>;
  securityPosture: {
    osSandboxMode: ReturnType<typeof resolveOsSandboxMode>;
    osSandboxCapabilities: ReturnType<typeof probeOsSandbox>;
    osKeychainMode: ReturnType<typeof resolveKeychainMode>;
    osKeychainCapabilities: ReturnType<typeof probeOsKeychain>;
    enterprisePolicy: {
      found: boolean;
      valid: boolean;
      sourcePaths: string[];
      error: string | null;
    };
    auditChain: ReturnType<typeof auditLog.verifyAuditChain>;
  };
  enterpriseLicense: {
    found: boolean;
    valid: boolean;
    tier: string | null;
    orgId: string | null;
    seats: number | null;
    expiresAt: string | null;
    error: string | null;
  };
  telemetry: {
    otlpEnabled: boolean;
    serviceName: string;
    costCenterConfigured: boolean;
    orgIdConfigured: boolean;
  };
  recentProviderDiagnostics: ReturnType<typeof getRecentProviderDiagnostics>;
  recentCrashDumps: CrashDumpRecord[];
}

export function buildRedactedSupportBundle(options?: {
  workspaceRoot?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}): RedactedSupportBundle {
  const env = options?.env ?? process.env;
  const workspaceRoot = options?.workspaceRoot ?? process.cwd();
  const cfg = loadConfig();
  const policyState = loadEnterprisePolicy(workspaceRoot, env);
  const entLicense = loadActiveEnterpriseLicense({ env });
  const otlp = resolveOtlpConfig(env);
  const mcpCount = Array.isArray(cfg.mcpServers)
    ? cfg.mcpServers.length
    : (cfg.mcpServers && typeof cfg.mcpServers === 'object' ? Object.keys(cfg.mcpServers).length : 0);

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    causyneVersion: getPackageVersion(),
    redactionGuarantee: 'Zero API keys, tokens, or secrets included',
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      totalMemMb: Math.round(os.totalmem() / (1024 * 1024))
    },
    activeConfiguration: {
      provider: safeDisplay(String(cfg.provider || 'unconfigured')),
      model: safeDisplay(String(cfg.model || 'default')),
      permissionPreset: safeDisplay(String(cfg.permissionPreset || cfg.autonomyMode || 'workspace-write')),
      configuredProviders: cfg.providerKeys && typeof cfg.providerKeys === 'object'
        ? Object.keys(cfg.providerKeys).filter((k) => Boolean(cfg.providerKeys[k]))
        : [],
      mcpServerCount: mcpCount
    },
    corporateNetwork: diagnoseCorporateNetwork(env),
    securityPosture: {
      osSandboxMode: resolveOsSandboxMode(env, cfg.osSandbox, workspaceRoot),
      osSandboxCapabilities: probeOsSandbox(),
      osKeychainMode: resolveKeychainMode(env),
      osKeychainCapabilities: probeOsKeychain({ env }),
      enterprisePolicy: {
        found: policyState.found,
        valid: Boolean(policyState.found && !policyState.error && policyState.policy),
        sourcePaths: policyState.sourcePaths ?? (policyState.sourcePath ? [policyState.sourcePath] : []),
        error: policyState.error
      },
      auditChain: auditLog.verifyAuditChain({ days: 7 })
    },
    enterpriseLicense: {
      found: entLicense.found,
      valid: entLicense.valid,
      tier: entLicense.license?.tier ?? null,
      orgId: entLicense.license?.orgId ?? null,
      seats: entLicense.license?.seats ?? null,
      expiresAt: entLicense.license?.expiresAt ?? null,
      error: entLicense.error
    },
    telemetry: {
      otlpEnabled: otlp.enabled,
      serviceName: otlp.serviceName,
      costCenterConfigured: Boolean(otlp.costCenter),
      orgIdConfigured: Boolean(otlp.orgId)
    },
    recentProviderDiagnostics: getRecentProviderDiagnostics(),
    recentCrashDumps: readRecentCrashDumps(5, env)
  };
}

export function writeSupportBundle(
  outputPath?: string,
  options?: { workspaceRoot?: string | undefined; env?: NodeJS.ProcessEnv | undefined }
): { path: string; bundle: RedactedSupportBundle } {
  const bundle = buildRedactedSupportBundle(options);
  const target = outputPath && outputPath.trim()
    ? path.resolve(outputPath.trim())
    : path.join(logsDir(options?.env), `causyne-support-bundle-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(target, JSON.stringify(bundle, null, 2), { encoding: 'utf8', mode: 0o600 });
  return { path: target, bundle };
}

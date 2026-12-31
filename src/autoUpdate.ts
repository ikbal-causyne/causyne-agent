// Causyne package updates.
//
// Updates are intentionally limited to installations managed by npm or by the
// causyne.com installer. A source checkout is never rewritten. Commands are
// passed as argv arrays with shell disabled, and the only accepted package is
// the public @causyne/agent package from the npm registry.

import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';

import { UI } from './utils/cli_ui.js';
import { causyneHome } from './utils/paths.js';
import { reconcileWindowsPathEnv, resolveWindowsSpawnTarget } from './utils/winSpawn.js';
import { getPackageVersion } from './version.js';
import { probeOsSandbox, resolveOsSandboxMode } from './tools/osSandbox.js';
import { probeOsKeychain, resolveKeychainMode } from './osKeychain.js';
import { loadEnterprisePolicy, getEnterpriseGovernanceControls } from './enterprisePolicy.js';
import { listLocalOllamaDiskModels } from './zeroCostRouting.js';
import { diagnoseCorporateNetwork } from './providers/corporateNetwork.js';
import { resolveOtlpConfig } from './infra/telemetry.js';
import { loadActiveEnterpriseLicense } from './licensing/enterpriseLicense.js';

const PACKAGE_NAME = '@causyne/agent';
const REGISTRY_ORIGIN = 'https://registry.npmjs.org';
const REGISTRY_LATEST = `${REGISTRY_ORIGIN}/@causyne%2fagent/latest`;
const DEFAULT_CHECK_INTERVAL_MS = 0; // A bare 'causyne' checks the published version on every launch
const ERROR_RETRY_INTERVAL_MS = 2 * 60 * 1000;    // 2 minutes retry on network error
const DEFAULT_REGISTRY_TIMEOUT_MS = 8000;         // 8s per transport attempt for global/mobile/VPN networks
const EXPLICIT_REGISTRY_TIMEOUT_MS = 15000;       // 15s for explicit `causyne update` / `doctor`
const MAX_REGISTRY_RESPONSE_BYTES = 256 * 1024;   // 256 KiB ceiling for registry JSON payload
const NPM_INSTALL_TIMEOUT_MS = 120_000;           // 2 minutes cap so dead sockets never hang startup
const RECENT_FAILURE_NOTICE_WINDOW_MS = 60 * 1000;
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export interface VersionParts {
  numbers: [number, number, number];
  prerelease: string;
}

export interface InstallationInfo {
  managed: boolean;
  type: 'causyne.com installer' | 'global npm' | 'source checkout';
  prefix: string | null;
  packageRoot: string;
  npmCommand: string;
}

export interface UpdateState {
  checkedAt?: number;
  latest?: string;
  previousVersion?: string;
  installedAt?: number;
  error?: string;
}

export interface CheckUpdateOptions {
  currentVersion?: string;
  fetchImpl?: typeof fetch;
  ipv4FallbackImpl?: (timeoutMs: number, signal?: AbortSignal) => Promise<unknown>;
  npmViewFallbackImpl?: (timeoutMs: number) => unknown;
  allowFallbacks?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  requireProvenance?: boolean;
  spawnSyncImpl?: (command: string, args: readonly string[], options: Record<string, unknown>) => SpawnSyncReturns<string | Buffer>;
}

export interface VerifiedReleaseMetadata {
  version: string;
  tarballUrl?: string | undefined;
  integrity?: string | undefined;
  provenanceVerified: boolean;
  attestationUrl?: string | undefined;
}

export interface UpdateProgressEvent {
  stage: 'checking' | 'installing';
  current: string;
  latest?: string;
}

export interface SelfUpdateOptions extends CheckUpdateOptions {
  force?: boolean;
  stateFile?: string;
  packageRoot?: string;
  verbose?: boolean;
  version?: string;
  rollback?: boolean;
  registryUrl?: string;
  onProgress?: (event: UpdateProgressEvent) => void;
}

export interface UpdateNotice {
  kind: 'available' | 'failed';
  current: string;
  latest?: string;
  error?: string;
  bannerText: string;
  detailText: string;
}

export interface CheckResult {
  current: string;
  latest: string;
  available: boolean;
  provenanceVerified?: boolean | undefined;
  integrity?: string | undefined;
}

export interface UpdateResult extends InstallationInfo {
  current?: string | undefined;
  latest?: string | undefined;
  available?: boolean | undefined;
  updated: boolean;
  installedPackageRoot?: string | undefined;
  reason?: 'disabled' | 'source-checkout' | 'recently-checked' | 'current' | 'failed' | undefined;
  error?: string | undefined;
}

export interface DiagnosisResult extends InstallationInfo {
  current?: string | undefined;
  latest?: string | null | undefined;
  available?: boolean | undefined;
  provenanceVerified?: boolean | undefined;
  integrity?: string | undefined;
  autoUpdates: boolean;
  error?: string | undefined;
}

function updateStateFile(options: { stateFile?: string; env?: NodeJS.ProcessEnv } = {}): string {
  if (options.stateFile) return path.resolve(options.stateFile);
  const env = options.env || process.env;
  const root = env.CAUSYNE_HOME && String(env.CAUSYNE_HOME).trim()
    ? path.resolve(String(env.CAUSYNE_HOME).trim())
    : causyneHome();
  return path.join(root, 'update-state.json');
}

export function versionParts(version: string | undefined): VersionParts | null {
  const match = String(version || '').trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  const num1 = Number(match[1]);
  const num2 = Number(match[2]);
  const num3 = Number(match[3]);
  return { numbers: [num1, num2, num3], prerelease: match[4] || '' };
}

export function compareVersions(left: string | undefined, right: string | undefined): number {
  const a = versionParts(left);
  const b = versionParts(right);
  if (!a || !b) return 0;
  for (let index = 0; index < 3; index++) {
    const aNum = a.numbers[index] ?? 0;
    const bNum = b.numbers[index] ?? 0;
    if (aNum !== bNum) return aNum > bNum ? 1 : -1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  const aParts = a.prerelease.split('.');
  const bParts = b.prerelease.split('.');
  const length = Math.max(aParts.length, bParts.length);
  for (let index = 0; index < length; index++) {
    const aPart = aParts[index];
    const bPart = bParts[index];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;
    const aNumeric = /^\d+$/.test(aPart);
    const bNumeric = /^\d+$/.test(bPart);
    if (aNumeric && bNumeric) return Number(aPart) > Number(bPart) ? 1 : -1;
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return aPart.localeCompare(bPart);
  }
  return 0;
}

function isEphemeralPackageCache(packageRoot: string): boolean {
  const normalized = packageRoot.replace(/\\/g, '/').toLowerCase();
  return normalized.includes('/_npx/')
    || normalized.includes('/.pnpm/')
    || normalized.includes('/pnpm-store/')
    || normalized.includes('/.yarn/');
}

function managedPrefix(packageRoot: string = PACKAGE_ROOT, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.CAUSYNE_INSTALL_ROOT) return path.resolve(env.CAUSYNE_INSTALL_ROOT);
  if (isEphemeralPackageCache(packageRoot)) return null;

  const unixGlobalMarker = path.join('lib', 'node_modules', '@causyne', 'agent');
  const flatMarker = path.join('node_modules', '@causyne', 'agent');
  const markers = [
    { marker: unixGlobalMarker, requireNoProjectManifest: false },
    { marker: flatMarker, requireNoProjectManifest: true }
  ];
  for (const { marker, requireNoProjectManifest } of markers) {
    const index = packageRoot.lastIndexOf(marker);
    const atBoundary = index === 0 || packageRoot[index - 1] === '/' || packageRoot[index - 1] === '\\';
    if (index >= 0 && atBoundary && index + marker.length === packageRoot.length) {
      const rawPrefix = packageRoot.slice(0, index);
      const root = path.parse(rawPrefix).root;
      const cleanPrefix = rawPrefix === root ? rawPrefix : rawPrefix.replace(/[\\/]$/, '');
      // Never mistake a project-local `my-app/node_modules/@causyne/agent` install for a global prefix.
      if (requireNoProjectManifest && fs.existsSync(path.join(cleanPrefix, 'package.json'))) {
        return null;
      }
      return cleanPrefix;
    }
  }
  return null;
}

export function resolveNpmExecutable(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CAUSYNE_NPM_COMMAND && String(env.CAUSYNE_NPM_COMMAND).trim()) {
    return String(env.CAUSYNE_NPM_COMMAND).trim();
  }

  const isWin = process.platform === 'win32';
  const npmName = isWin ? 'npm.cmd' : 'npm';

  // 1. Sibling of running node binary (most reliable across all Node version managers: nvm, fnm, volta, mise)
  if (process.execPath) {
    const sibling = path.join(path.dirname(process.execPath), npmName);
    if (fs.existsSync(sibling)) {
      return sibling;
    }
  }

  // 2. Private Causyne runtime if provisioned
  const privateNpm = path.join(causyneHome(), 'runtime', 'node', isWin ? '' : 'bin', npmName);
  if (fs.existsSync(privateNpm)) {
    return privateNpm;
  }

  // 3. Default fallback to system PATH
  return npmName;
}

export function installationInfo(options: { env?: NodeJS.ProcessEnv; packageRoot?: string } = {}): InstallationInfo {
  const env = options.env || process.env;
  const packageRoot = options.packageRoot || PACKAGE_ROOT;
  const prefix = managedPrefix(packageRoot, env);
  const npmCommand = resolveNpmExecutable(env);
  return {
    managed: Boolean(prefix),
    type: env.CAUSYNE_INSTALL_ROOT ? 'causyne.com installer' : (prefix ? 'global npm' : 'source checkout'),
    prefix,
    packageRoot,
    npmCommand
  };
}

function readState(options: { stateFile?: string; env?: NodeJS.ProcessEnv } = {}): UpdateState {
  try {
    return JSON.parse(fs.readFileSync(updateStateFile(options), 'utf8')) as UpdateState;
  } catch {
    return {};
  }
}

function writeState(state: UpdateState, options: { stateFile?: string; env?: NodeJS.ProcessEnv } = {}): void {
  try {
    const stateFile = updateStateFile(options);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  } catch {
    // Update state is an optimisation. Failure must never stop the CLI.
  }
}

const SRI_PATTERN = /^(sha512|sha384|sha256)-([A-Za-z0-9+/]+={0,2})$/;

function isOfficialRegistryHttpsUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' && parsed.hostname === 'registry.npmjs.org';
  } catch {
    return false;
  }
}

/**
 * Verifies constant-time SRI integrity (`sha512-...`, `sha384-...`, or `sha256-...`)
 * of a downloaded tarball buffer against the registry-declared integrity string.
 */
export function verifyTarballIntegrity(data: Buffer, expectedIntegrity: string): boolean {
  if (!Buffer.isBuffer(data) || typeof expectedIntegrity !== 'string') return false;
  const match = expectedIntegrity.trim().match(SRI_PATTERN);
  if (!match) return false;
  const algorithm = match[1]!;
  const expectedDigest = Buffer.from(match[2]!, 'base64');
  const actualDigest = crypto.createHash(algorithm).update(data).digest();
  if (expectedDigest.length !== actualDigest.length) return false;
  return crypto.timingSafeEqual(expectedDigest, actualDigest);
}

/**
 * Validates npm registry metadata for `@causyne/agent`, enforcing official HTTPS
 * tarball origin, valid SRI integrity format, and optional Sigstore provenance
 * attestation checks (`requireProvenance` or `CAUSYNE_REQUIRE_PROVENANCE=1`).
 */
export function verifyRegistryMetadataIntegrity(
  metadata: unknown,
  options: { requireProvenance?: boolean | undefined } = {}
): VerifiedReleaseMetadata {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error('npm registry returned invalid package metadata');
  }
  const record = metadata as {
    name?: unknown;
    version?: unknown;
    dist?: {
      tarball?: unknown;
      integrity?: unknown;
      attestations?: {
        url?: unknown;
        provenance?: { predicateType?: unknown };
      };
    };
  };

  if (record.name !== PACKAGE_NAME || typeof record.version !== 'string' || !versionParts(record.version)) {
    throw new Error('npm registry returned invalid package metadata');
  }

  let tarballUrl: string | undefined;
  let integrity: string | undefined;
  let attestationUrl: string | undefined;
  let provenanceVerified = false;

  if (record.dist !== undefined) {
    if (!record.dist || typeof record.dist !== 'object' || Array.isArray(record.dist)) {
      throw new Error('npm registry returned malformed dist metadata');
    }
    if (record.dist.tarball !== undefined) {
      if (!isOfficialRegistryHttpsUrl(record.dist.tarball)) {
        throw new Error('npm registry tarball URL must use HTTPS on registry.npmjs.org');
      }
      tarballUrl = record.dist.tarball;
    }
    if (record.dist.integrity !== undefined) {
      if (typeof record.dist.integrity !== 'string' || !SRI_PATTERN.test(record.dist.integrity.trim())) {
        throw new Error('npm registry returned malformed SRI integrity digest');
      }
      integrity = record.dist.integrity.trim();
    }
    if (record.dist.attestations && typeof record.dist.attestations === 'object') {
      const attUrl = record.dist.attestations.url;
      const predicateType = record.dist.attestations.provenance?.predicateType;
      if (isOfficialRegistryHttpsUrl(attUrl) && typeof predicateType === 'string' && predicateType.length > 0) {
        attestationUrl = attUrl;
        provenanceVerified = true;
      }
    }
  }

  if (options.requireProvenance && !provenanceVerified) {
    throw new Error(`Release ${PACKAGE_NAME}@${record.version} lacks verified npm provenance attestations.`);
  }

  return {
    version: record.version,
    ...(tarballUrl ? { tarballUrl } : {}),
    ...(integrity ? { integrity } : {}),
    provenanceVerified,
    ...(attestationUrl ? { attestationUrl } : {})
  };
}

function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return String(error || 'unknown network error');
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message && !error.message.includes(cause.message)) {
    const code = (cause as NodeJS.ErrnoException).code;
    return code ? `${error.message} (${code}: ${cause.message})` : `${error.message} (${cause.message})`;
  }
  return error.message;
}

function fetchRegistryMetadataIpv4(timeoutMs: number, externalSignal?: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);

    const req = https.get(REGISTRY_LATEST, {
      family: 4,
      rejectUnauthorized: true,
      signal,
      headers: {
        accept: 'application/json',
        'user-agent': `causyne/${getPackageVersion()}`
      }
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        reject(new Error(`npm registry attempted unexpected redirect (HTTP ${status})`));
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        reject(new Error(`npm registry returned HTTP ${status}`));
        return;
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      res.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_REGISTRY_RESPONSE_BYTES) {
          req.destroy(new Error('npm registry metadata response exceeded size limit'));
          return;
        }
        chunks.push(buf);
      });
      res.on('error', reject);
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('npm registry returned invalid JSON metadata'));
        }
      });
    });
    req.on('error', reject);
  });
}

function sanitizeNpmChildEnv(baseEnv: NodeJS.ProcessEnv, npmCommand: string): NodeJS.ProcessEnv {
  const extraPaths = [path.dirname(process.execPath)];
  if (npmCommand.includes('/') || npmCommand.includes('\\')) {
    extraPaths.push(path.dirname(npmCommand));
  }
  const merged = reconcileWindowsPathEnv(baseEnv, extraPaths);
  // Clear ambient prefix overrides that can silently divert `npm --global --prefix <dir>`.
  delete merged.npm_config_prefix;
  delete merged.NPM_CONFIG_PREFIX;
  return merged;
}

function fetchRegistryMetadataViaNpm(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  spawnSyncImpl?: SelfUpdateOptions['spawnSyncImpl']
): unknown {
  const npmCommand = resolveNpmExecutable(env);
  const args = [
    'view',
    `${PACKAGE_NAME}@latest`,
    '--json',
    `--registry=${REGISTRY_ORIGIN}`,
    '--prefer-online'
  ];
  const childEnv = sanitizeNpmChildEnv(env, npmCommand);
  const runner = spawnSyncImpl || spawnSync;
  const target = spawnSyncImpl
    ? { command: npmCommand, args }
    : resolveWindowsSpawnTarget(npmCommand, args, { env: childEnv });

  const result = runner(target.command, target.args, {
    shell: false,
    stdio: 'pipe',
    encoding: 'utf8',
    windowsHide: true,
    timeout: Math.max(timeoutMs, 10_000),
    maxBuffer: 512 * 1024,
    env: childEnv
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim().split(/\r?\n/)[0] || `npm view exited with status ${result.status}`;
    throw new Error(detail);
  }
  const raw = String(result.stdout || '').trim();
  if (!raw) throw new Error('npm view returned empty metadata');
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed;
}

export async function latestPackageRelease(options: CheckUpdateOptions = {}): Promise<VerifiedReleaseMetadata> {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('This Node.js runtime has no fetch implementation.');
  const timeoutMs = options.timeoutMs || DEFAULT_REGISTRY_TIMEOUT_MS;
  const env = options.env || process.env;
  const requireProvenance = options.requireProvenance
    ?? (env.CAUSYNE_REQUIRE_PROVENANCE === '1' || env.CAUSYNE_REQUIRE_PROVENANCE === 'true');
  const allowFallbacks = options.allowFallbacks ?? (!options.fetchImpl);

  const attemptErrors: string[] = [];

  // Stage 1: Standard Node fetch (fast path when dual-stack / warm DNS works)
  try {
    const signal = options.signal || AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(REGISTRY_LATEST, {
      headers: { accept: 'application/json', 'user-agent': `causyne/${getPackageVersion()}` },
      redirect: 'error',
      signal
    });
    if (!response.ok) {
      const httpErr = new Error(`npm registry returned HTTP ${response.status}`);
      // Permanent 4xx errors (other than 408 timeout / 429 rate limit) do not benefit from transport fallback.
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        throw httpErr;
      }
      throw httpErr;
    }
    const metadata: unknown = await response.json();
    return verifyRegistryMetadataIntegrity(metadata, { requireProvenance });
  } catch (error) {
    const message = describeNetworkError(error);
    const isPermanentHttp = /returned HTTP 4(?!08\b|29\b)\d\d/.test(message);
    if (!allowFallbacks || options.signal?.aborted || isPermanentHttp) {
      throw error;
    }
    attemptErrors.push(`fetch: ${message}`);
  }

  // Stage 2: Direct IPv4 HTTPS fallback (recovers from broken dual-stack IPv6 routes & ISP blackholes)
  try {
    const metadata = options.ipv4FallbackImpl
      ? await options.ipv4FallbackImpl(timeoutMs, options.signal)
      : await fetchRegistryMetadataIpv4(timeoutMs, options.signal);
    return verifyRegistryMetadataIntegrity(metadata, { requireProvenance });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    attemptErrors.push(`ipv4: ${describeNetworkError(error)}`);
  }

  // Stage 3: Read-only `npm view` fallback (honors corporate .npmrc proxies & custom CA bundles)
  try {
    const metadata = options.npmViewFallbackImpl
      ? options.npmViewFallbackImpl(timeoutMs)
      : fetchRegistryMetadataViaNpm(env, timeoutMs, options.spawnSyncImpl);
    return verifyRegistryMetadataIntegrity(metadata, { requireProvenance });
  } catch (error) {
    attemptErrors.push(`npm: ${describeNetworkError(error)}`);
    throw new Error(`Could not reach npm registry (${attemptErrors.join('; ')})`);
  }
}

export async function latestPackageVersion(options: CheckUpdateOptions = {}): Promise<string> {
  const release = await latestPackageRelease(options);
  return release.version;
}

function readPackageVersionAt(rootDir: string): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown };
    if (pkg.name === PACKAGE_NAME && typeof pkg.version === 'string' && versionParts(pkg.version)) {
      return pkg.version;
    }
  } catch {
    // ignore missing/unreadable candidate
  }
  return null;
}

function locateInstalledPackageRoot(info: InstallationInfo, expectedVersion: string): string | null {
  const candidates = [info.packageRoot];
  if (info.prefix) {
    candidates.push(
      path.join(info.prefix, 'lib', 'node_modules', '@causyne', 'agent'),
      path.join(info.prefix, 'node_modules', '@causyne', 'agent')
    );
  }
  const seen = new Set<string>();
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (readPackageVersionAt(resolved) === expectedVersion) {
      return resolved;
    }
  }
  return null;
}

function formatInstallFailure(detail: string, info: InstallationInfo, targetVersion: string): string {
  if (/\b(?:EACCES|EPERM|EROFS)\b/i.test(detail)) {
    const unixHint = `sudo npm install -g ${PACKAGE_NAME}@${targetVersion} --ignore-scripts`;
    const winHint = `Run PowerShell as Administrator and execute: npm install -g ${PACKAGE_NAME}@${targetVersion} --ignore-scripts`;
    return process.platform === 'win32'
      ? `Permission denied updating ${info.prefix || info.packageRoot}. ${winHint}`
      : `Permission denied updating ${info.prefix || info.packageRoot}. Run: ${unixHint} (or reinstall into ~/.causyne via causyne.com/install.sh).`;
  }
  if (/\bETIMEDOUT\b/i.test(detail)) {
    return `npm install timed out while downloading ${PACKAGE_NAME}@${targetVersion}. Check network connectivity and run \`causyne update\`.`;
  }
  return detail;
}

function installLatest(info: InstallationInfo, options: SelfUpdateOptions = {}): void {
  if (!info.prefix) {
    throw new Error('Cannot install package: prefix is not defined for this installation.');
  }
  const runner = options.spawnSyncImpl || spawnSync;
  const targetVersion = options.version;
  if (!targetVersion) {
    throw new Error('Target version must be specified for installation.');
  }

  const envObj = options.env || process.env;
  const updatePolicy = getEnterpriseGovernanceControls(undefined, envObj).updatePolicy;
  const effectiveRegistry = (
    options.registryUrl
    || updatePolicy?.registryUrl
    || envObj.CAUSYNE_NPM_REGISTRY
    || ''
  ).trim();
  const args = [
    'install', '--global', '--prefix', info.prefix,
    ...(effectiveRegistry ? ['--registry', effectiveRegistry] : []),
    `${PACKAGE_NAME}@${targetVersion}`,
    '--ignore-scripts', '--no-audit', '--no-fund',
    '--prefer-online', '--fetch-retries=2', '--fetch-retry-mintimeout=1000', '--fetch-retry-maxtimeout=5000'
  ];

  const env = sanitizeNpmChildEnv(options.env || process.env, info.npmCommand);
  const target = options.spawnSyncImpl
    ? { command: info.npmCommand, args }
    : resolveWindowsSpawnTarget(info.npmCommand, args, { env });

  const result = runner(target.command, target.args, {
    shell: false,
    stdio: options.verbose ? 'inherit' : 'pipe',
    encoding: 'utf8',
    windowsHide: true,
    timeout: NPM_INSTALL_TIMEOUT_MS,
    env
  });

  if (result.error) {
    throw new Error(formatInstallFailure(describeNetworkError(result.error), info, targetVersion));
  }
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim();
    throw new Error(formatInstallFailure(detail || `npm exited with status ${result.status}`, info, targetVersion));
  }
}

export async function checkForUpdate(options: CheckUpdateOptions = {}): Promise<CheckResult> {
  const current = options.currentVersion || getPackageVersion();
  const release = await latestPackageRelease(options);
  return {
    current,
    latest: release.version,
    available: compareVersions(release.version, current) > 0,
    provenanceVerified: release.provenanceVerified,
    ...(release.integrity ? { integrity: release.integrity } : {})
  };
}

export async function runSelfUpdate(verbose: boolean = false, options: SelfUpdateOptions = {}): Promise<UpdateResult> {
  const info = installationInfo(options);
  if (!info.managed) {
    if (verbose) UI.printInfo('This is a source checkout or project-local install. Update it with Git or your project package manager; Causyne will not rewrite developer source.');
    return { updated: false, reason: 'source-checkout', ...info };
  }

  const envObj = options.env || process.env;
  const updatePolicy = getEnterpriseGovernanceControls(undefined, envObj).updatePolicy;
  if (updatePolicy?.disabled && !options.rollback) {
    if (verbose) UI.printInfo('Updates are disabled by enterprise policy (updatePolicy.disabled = true).');
    return { updated: false, reason: 'disabled', ...info };
  }

  const effectiveTimeoutMs = options.timeoutMs ?? (verbose ? EXPLICIT_REGISTRY_TIMEOUT_MS : DEFAULT_REGISTRY_TIMEOUT_MS);
  const current = options.currentVersion || getPackageVersion();
  const requireProvenance = Boolean(options.requireProvenance || updatePolicy?.requireProvenance);

  // Explicit version pin or rollback path
  let explicitTarget = typeof options.version === 'string' ? options.version.trim() : '';
  if (options.rollback) {
    const prevState = readState(options);
    if (!prevState.previousVersion || !versionParts(prevState.previousVersion)) {
      const msg = 'No previous Causyne Agent version recorded for rollback.';
      if (verbose) UI.printError(msg);
      return { updated: false, reason: 'failed', error: msg, ...info };
    }
    explicitTarget = prevState.previousVersion;
  } else if (!explicitTarget && updatePolicy?.pinnedVersion) {
    explicitTarget = updatePolicy.pinnedVersion;
  }

  try {
    if (explicitTarget) {
      if (!versionParts(explicitTarget)) {
        throw new Error(`Invalid target version "${explicitTarget}". Expected semver (e.g. 1.20.142).`);
      }
      if (explicitTarget === current) {
        if (verbose) UI.printSuccess(`Causyne ${current} already matches target version ${explicitTarget}.`);
        return { updated: false, reason: 'current', current, latest: explicitTarget, available: false, ...info };
      }
      options.onProgress?.({ stage: 'installing', current, latest: explicitTarget });
      if (verbose) UI.printInfo(`${options.rollback ? 'Rolling back' : 'Installing'} Causyne ${current} → ${explicitTarget}...`);
      installLatest(info, { ...options, version: explicitTarget, verbose });
      let installedPackageRoot = info.packageRoot;
      if (!options.spawnSyncImpl) {
        const verifiedRoot = locateInstalledPackageRoot(info, explicitTarget);
        if (!verifiedRoot) {
          throw new Error(`npm completed, but ${PACKAGE_NAME}@${explicitTarget} was not verified on disk.`);
        }
        installedPackageRoot = verifiedRoot;
      }
      writeState({ checkedAt: Date.now(), latest: explicitTarget, previousVersion: current, installedAt: Date.now() }, options);
      if (!options.spawnSyncImpl) {
        try {
          const { recycleStaleGuiServerAfterUpdate } = await import('./web/guiLauncher.js');
          const recycled = await recycleStaleGuiServerAfterUpdate(explicitTarget);
          if (verbose && recycled.action === 'stopped') {
            UI.printInfo(`Recycled outdated Web Studio GUI server${recycled.previousVersion ? ` (v${recycled.previousVersion})` : ''}. Run \`causyne gui\` to open v${explicitTarget}.`);
          } else if (verbose && recycled.action === 'busy') {
            UI.printInfo(`Active Web Studio GUI session${recycled.previousVersion ? ` (v${recycled.previousVersion})` : ''} is busy; restart \`causyne gui\` when idle to load v${explicitTarget}.`);
          }
        } catch {
          // Non-fatal: update already succeeded on disk.
        }
      }
      if (verbose) UI.printSuccess(`${options.rollback ? 'Rolled back' : 'Updated'} to Causyne ${explicitTarget}.`);
      return { updated: true, installedPackageRoot, current, latest: explicitTarget, available: true, ...info };
    }

    options.onProgress?.({ stage: 'checking', current });
    const status = await checkForUpdate({ ...options, requireProvenance, timeoutMs: effectiveTimeoutMs });
    if (!status.available) {
      const prev = readState(options);
      writeState({ checkedAt: Date.now(), latest: status.latest, ...(prev.previousVersion ? { previousVersion: prev.previousVersion } : {}) }, options);
      if (verbose) UI.printSuccess(`Causyne ${status.current} is up to date.`);
      return { updated: false, reason: 'current', ...status, ...info };
    }

    options.onProgress?.({ stage: 'installing', current: status.current, latest: status.latest });
    if (verbose) UI.printInfo(`Updating Causyne ${status.current} → ${status.latest}...`);
    installLatest(info, { ...options, version: status.latest, verbose });

    let installedPackageRoot = info.packageRoot;
    if (!options.spawnSyncImpl) {
      const verifiedRoot = locateInstalledPackageRoot(info, status.latest);
      if (!verifiedRoot) {
        throw new Error(`npm completed, but ${PACKAGE_NAME}@${status.latest} was not verified on disk under ${info.prefix || info.packageRoot}. Run \`causyne update\` or reinstall.`);
      }
      installedPackageRoot = verifiedRoot;
    }

    writeState({ checkedAt: Date.now(), latest: status.latest, previousVersion: current, installedAt: Date.now() }, options);
    if (!options.spawnSyncImpl) {
      try {
        const { recycleStaleGuiServerAfterUpdate } = await import('./web/guiLauncher.js');
        const recycled = await recycleStaleGuiServerAfterUpdate(status.latest);
        if (verbose && recycled.action === 'stopped') {
          UI.printInfo(`Recycled outdated Web Studio GUI server${recycled.previousVersion ? ` (v${recycled.previousVersion})` : ''}. Run \`causyne gui\` to open v${status.latest}.`);
        } else if (verbose && recycled.action === 'busy') {
          UI.printInfo(`Active Web Studio GUI session${recycled.previousVersion ? ` (v${recycled.previousVersion})` : ''} is busy; restart \`causyne gui\` when idle to load v${status.latest}.`);
        }
      } catch {
        // Non-fatal: update already succeeded on disk.
      }
    }
    if (verbose) UI.printSuccess(`Updated to Causyne ${status.latest}.`);
    return { updated: true, installedPackageRoot, ...status, ...info };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const prevState = readState(options);
    writeState({
      checkedAt: Date.now(),
      ...(prevState.latest ? { latest: prevState.latest } : {}),
      ...(prevState.previousVersion ? { previousVersion: prevState.previousVersion } : {}),
      error: message
    }, options);
    if (verbose) UI.printError(`Update failed: ${message}`);
    return { updated: false, reason: 'failed', error: message, ...info };
  }
}

export function readUpdateNotice(options: {
  currentVersion?: string;
  stateFile?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
} = {}): UpdateNotice | null {
  const env = options.env || process.env;
  if (env.CAUSYNE_DISABLE_AUTOUPDATE === '1' || env.CAUSYNE_DISABLE_AUTOUPDATE === 'true') {
    return null;
  }
  const current = options.currentVersion || getPackageVersion();
  const state = readState(options);
  const now = options.now ?? Date.now();

  if (state.latest && compareVersions(state.latest, current) > 0) {
    return {
      kind: 'available',
      current,
      latest: state.latest,
      bannerText: `v${state.latest} available (/update)`,
      detailText: `Causyne Agent v${state.latest} is available (installed v${current}). Run /update or \`causyne update\`.`
    };
  }

  const startupStatus = String(env.CAUSYNE_STARTUP_UPDATE_STATUS || '').trim();
  if (startupStatus.startsWith('failed:')) {
    const reason = startupStatus.slice('failed:'.length).trim() || 'network unavailable';
    return {
      kind: 'failed',
      current,
      error: reason,
      bannerText: 'update check failed (/update)',
      detailText: `Startup update check failed (${reason}). Run /update or \`causyne update\`.`
    };
  }

  if (state.error && Number.isFinite(state.checkedAt) && (now - (state.checkedAt as number)) >= 0 && (now - (state.checkedAt as number)) <= RECENT_FAILURE_NOTICE_WINDOW_MS) {
    return {
      kind: 'failed',
      current,
      error: state.error,
      bannerText: 'update check failed (/update)',
      detailText: `Last update check failed (${state.error}). Run /update or \`causyne update\`.`
    };
  }

  return null;
}

/**
 * Non-blocking read-only update metadata refresh for fast-launch entrypoints
 * such as Web Studio (`causyne web`). Never modifies files on disk.
 */
export function refreshUpdateStateInBackground(options: SelfUpdateOptions = {}): Promise<void> {
  const env = options.env || process.env;
  if (
    env.NODE_TEST_CONTEXT
    || env.CAUSYNE_DISABLE_AUTOUPDATE === '1'
    || env.CAUSYNE_DISABLE_AUTOUPDATE === 'true'
  ) {
    return Promise.resolve();
  }
  const info = installationInfo(options);
  if (!info.managed) return Promise.resolve();

  return checkForUpdate({ ...options, timeoutMs: options.timeoutMs ?? DEFAULT_REGISTRY_TIMEOUT_MS })
    .then((status) => {
      writeState({ checkedAt: Date.now(), latest: status.latest }, options);
    })
    .catch(() => {
      // Best-effort read-only metadata refresh; never interrupt Web Studio startup.
    });
}

/** Check on every launch by default; an explicit env interval may opt into caching. */
export async function startUpdateChecker(options: SelfUpdateOptions = {}): Promise<UpdateResult> {
  const env = options.env || process.env;
  if (env.CAUSYNE_DISABLE_AUTOUPDATE === '1' || env.CAUSYNE_DISABLE_AUTOUPDATE === 'true') {
    return {
      updated: false,
      reason: 'disabled',
      managed: false,
      type: 'source checkout',
      prefix: null,
      packageRoot: PACKAGE_ROOT,
      npmCommand: resolveNpmExecutable(env)
    };
  }

  const info = installationInfo(options);
  if (!info.managed) return { updated: false, reason: 'source-checkout', ...info };

  const customInterval = Number(env.CAUSYNE_UPDATE_INTERVAL_MS);
  const checkInterval = Number.isFinite(customInterval) && customInterval > 0
    ? customInterval
    : DEFAULT_CHECK_INTERVAL_MS;

  const state = readState(options);
  if (!options.force && checkInterval > 0 && Number.isFinite(state.checkedAt)) {
    const elapsed = Date.now() - (state.checkedAt as number);
    const intervalToUse = state.error ? Math.min(ERROR_RETRY_INTERVAL_MS, checkInterval) : checkInterval;
    if (elapsed < intervalToUse) {
      return { updated: false, reason: 'recently-checked', latest: state.latest, ...info };
    }
  }

  return runSelfUpdate(false, options);
}

export async function diagnoseInstallation(options: CheckUpdateOptions = {}): Promise<DiagnosisResult> {
  const info = installationInfo(options);
  let update: CheckResult | { current: string; latest: null; available: false; error: string };
  try {
    update = await checkForUpdate({ ...options, timeoutMs: options.timeoutMs ?? EXPLICIT_REGISTRY_TIMEOUT_MS });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    update = { current: getPackageVersion(), latest: null, available: false, error: message };
  }
  return {
    ...info,
    ...update,
    autoUpdates: !['1', 'true'].includes(String((options.env || process.env).CAUSYNE_DISABLE_AUTOUPDATE || '').toLowerCase())
  };
}

export function formatDoctorReport(status: DiagnosisResult, runtime: typeof process = process): string {
  const sandboxCap = probeOsSandbox();
  const sandboxMode = resolveOsSandboxMode(runtime.env);
  const keychainCap = probeOsKeychain({ env: runtime.env });
  const keychainMode = resolveKeychainMode(runtime.env);
  const policyState = loadEnterprisePolicy(runtime.cwd(), runtime.env);
  const policySummary = !policyState.found
    ? 'not configured'
    : (policyState.error || !policyState.policy
      ? `INVALID (fail-closed: ${policyState.error || 'parse error'})`
      : `active (${policyState.sourcePath})`);
  const ollamaDiskModels = listLocalOllamaDiskModels(undefined, runtime.env);
  const zeroCostHints: string[] = [];
  if (ollamaDiskModels.length > 0) zeroCostHints.push(`ollama (${ollamaDiskModels.length} local model(s))`);
  if (runtime.env.OPENROUTER_API_KEY) zeroCostHints.push('openrouter-free');
  if (runtime.env.GEMINI_API_KEY || runtime.env.GOOGLE_API_KEY) zeroCostHints.push('gemini-free');
  if (runtime.env.GROQ_API_KEY) zeroCostHints.push('groq-free');
  if (runtime.env.CEREBRAS_API_KEY) zeroCostHints.push('cerebras-free');
  const zeroCostSummary = zeroCostHints.length > 0
    ? zeroCostHints.join(', ')
    : 'install Ollama or run /openrouter connect for $0 usage';
  const netDiag = diagnoseCorporateNetwork(runtime.env);
  const otlpCfg = resolveOtlpConfig(runtime.env);
  const entLicense = loadActiveEnterpriseLicense({ env: runtime.env });
  const netSummary = [
    netDiag.proxyConfigured ? `proxy(${netDiag.httpsProxyRedacted || netDiag.httpProxyRedacted})` : 'direct',
    netDiag.customCaPath ? `ca(${netDiag.customCaLoaded ? 'loaded' : 'unreadable'})` : '',
    netDiag.mtlsConfigured ? 'mTLS' : ''
  ].filter(Boolean).join(', ');
  const rows = [
    `Version       : ${status.current || 'unknown'}`,
    `Latest        : ${status.latest || `unavailable (${status.error || 'unknown error'})`}`,
    `Provenance    : ${status.provenanceVerified ? 'verified (npm Sigstore attestation)' : 'unverified / not reported'}`,
    `Installation  : ${status.type}`,
    `Package root  : ${status.packageRoot}`,
    `NPM command   : ${status.npmCommand}`,
    `Node.js       : ${runtime.version}`,
    `Platform      : ${runtime.platform} ${runtime.arch}`,
    `Network       : ${netSummary}`,
    `OS Sandbox    : ${sandboxMode.mode} (backend: ${sandboxCap.backend}${sandboxCap.available ? ', available' : ', unavailable'})`,
    `OS Keychain   : ${keychainMode} (backend: ${keychainCap.backend}${keychainCap.available ? ', available' : ', unavailable'})`,
    `Policy        : ${policySummary}`,
    `Telemetry     : ${otlpCfg.enabled ? `OTLP enabled (${otlpCfg.serviceName})` : 'local only'}`,
    ...(entLicense.found ? [`Enterprise Lic: ${entLicense.valid && entLicense.license ? `active (${entLicense.license.orgName}, ${entLicense.license.seats} seats)` : `INVALID (${entLicense.error || 'error'})`}`] : []),
    `Zero-Cost $0  : ${zeroCostSummary}`,
    `Auto updates  : ${status.autoUpdates ? 'enabled' : 'disabled'}`,
    `Workspace     : ${runtime.cwd()}`
  ];
  if (status.available) rows.push('Update         : available — run `causyne update`');
  return rows.join('\n');
}

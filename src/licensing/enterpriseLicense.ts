/**
 * Causyne Agent — Air-Gapped Enterprise License & Signed Offline Grace Lease Cache
 *
 * Supports two enterprise-grade resilience mechanisms without adding external dependencies:
 *   1. Air-gapped Ed25519-signed enterprise license files (`enterprise.lic`) placed in
 *      OS-managed MDM locations (`/Library/Application Support/Causyne/enterprise.lic`,
 *      `/etc/causyne/enterprise.lic`, `%ProgramData%\Causyne\enterprise.lic`) or `~/.causyne/enterprise.lic`.
 *   2. Tamper-evident locally cached offline grace leases (`~/.causyne/lease-cache.json`)
 *      signed by the installation's Ed25519 private key and strictly bounded to `min(paidUntil, cachedAt + 72h)`
 *      so paid users are never hard-blocked during flights or transient network outages.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { causyneHome } from '../utils/paths.js';
import { OFFLINE_GRACE_MAX_MS } from './policy.js';

const MAX_LICENSE_FILE_BYTES = 64 * 1024;
const MAX_LEASE_CACHE_BYTES = 16 * 1024;
const LEASE_CACHE_FILENAME = 'lease-cache.json';
const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type EnterpriseLicenseTier = 'enterprise' | 'advanced' | 'pro' | 'starter';

export interface EnterpriseLicensePayload {
  version: 1;
  licenseId: string;
  orgId: string;
  orgName: string;
  tier: EnterpriseLicenseTier;
  seats: number;
  issuedAt: string;
  expiresAt: string;
  offlineOnly?: boolean | undefined;
  features?: string[] | undefined;
}

export interface SignedEnterpriseLicenseEnvelope {
  version: 1;
  keyId?: string | undefined;
  payload: EnterpriseLicensePayload;
  signature: string;
}

export interface EnterpriseLicenseCheckResult {
  found: boolean;
  valid: boolean;
  sourcePath: string | null;
  license: EnterpriseLicensePayload | null;
  error: string | null;
}

export interface OfflineGraceLeaseRecord {
  version: 1;
  installationId: string;
  plan: string;
  paidUntil: string | null;
  cachedAt: string;
  graceUntil: string;
  signature: string;
}

function canonicalizeValue(value: unknown, depth = 0): unknown {
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  const keys = Object.keys(value as Record<string, unknown>).filter((k) => !FORBIDDEN_KEYS.has(k)).sort();
  for (const key of keys) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) {
      out[key] = canonicalizeValue(v, depth + 1);
    }
  }
  return out;
}

export function canonicalEnterprisePayloadJson(payload: EnterpriseLicensePayload): string {
  return JSON.stringify(canonicalizeValue(payload));
}

export function signEnterpriseLicensePayload(
  payload: EnterpriseLicensePayload,
  privateKeyPem: string,
  keyId?: string
): SignedEnterpriseLicenseEnvelope {
  const canonical = canonicalEnterprisePayloadJson(payload);
  const signature = crypto.sign(null, Buffer.from(`CAUSYNE_ENTERPRISE_LICENSE_V1\n${canonical}`, 'utf8'), privateKeyPem).toString('base64url');
  return {
    version: 1,
    ...(keyId ? { keyId } : {}),
    payload,
    signature
  };
}

function parseEnterprisePublicKey(
  options?: { publicKeyPem?: string | undefined; env?: NodeJS.ProcessEnv | undefined }
): crypto.KeyObject | null {
  const env = options?.env ?? process.env;
  const direct = typeof options?.publicKeyPem === 'string' && options.publicKeyPem.trim()
    ? options.publicKeyPem.trim()
    : (typeof env.CAUSYNE_LICENSE_PUBLIC_KEY === 'string' ? env.CAUSYNE_LICENSE_PUBLIC_KEY.trim() : '');
  if (direct) {
    const pem = direct.includes('BEGIN PUBLIC KEY')
      ? direct
      : Buffer.from(direct, 'base64url');
    try {
      return typeof pem === 'string'
        ? crypto.createPublicKey(pem)
        : crypto.createPublicKey({ key: pem, format: 'der', type: 'spki' });
    } catch {
      return null;
    }
  }
  const pubKeyCandidates: string[] = [];
  if (process.platform === 'darwin') {
    pubKeyCandidates.push('/Library/Application Support/Causyne/license-pubkey.pem');
  } else if (process.platform === 'win32') {
    const programData = typeof env.ProgramData === 'string' && env.ProgramData.trim()
      ? env.ProgramData.trim()
      : 'C:\\ProgramData';
    pubKeyCandidates.push(path.join(programData, 'Causyne', 'license-pubkey.pem'));
  } else {
    pubKeyCandidates.push('/etc/causyne/license-pubkey.pem');
  }
  for (const candidate of pubKeyCandidates) {
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 8192) continue;
      const pem = fs.readFileSync(candidate, 'utf8').trim();
      if (pem) return crypto.createPublicKey(pem);
    } catch {
      continue;
    }
  }
  return null;
}

export function discoverEnterpriseLicensePaths(
  stateRoot = causyneHome(),
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const paths: string[] = [];
  const pushUnique = (candidate: string): void => {
    if (!candidate || candidate.includes('\0')) return;
    const resolved = path.resolve(candidate);
    if (!paths.includes(resolved)) paths.push(resolved);
  };
  if (process.platform === 'darwin') {
    pushUnique('/Library/Application Support/Causyne/enterprise.lic');
  } else if (process.platform === 'win32') {
    const programData = typeof env.ProgramData === 'string' && env.ProgramData.trim()
      ? env.ProgramData.trim()
      : 'C:\\ProgramData';
    pushUnique(path.join(programData, 'Causyne', 'enterprise.lic'));
  } else {
    pushUnique('/etc/causyne/enterprise.lic');
  }
  const envFile = typeof env.CAUSYNE_ENTERPRISE_LICENSE_FILE === 'string'
    ? env.CAUSYNE_ENTERPRISE_LICENSE_FILE.trim()
    : '';
  if (envFile) pushUnique(envFile);
  if (stateRoot && !stateRoot.includes('\0')) {
    pushUnique(path.join(path.resolve(stateRoot), 'enterprise.lic'));
  }
  const envHome = typeof env.CAUSYNE_HOME === 'string' && env.CAUSYNE_HOME.trim()
    ? path.resolve(env.CAUSYNE_HOME.trim())
    : '';
  if (envHome) {
    pushUnique(path.join(envHome, 'enterprise.lic'));
  }
  return paths;
}

const VALID_TIERS = new Set<EnterpriseLicenseTier>(['enterprise', 'advanced', 'pro', 'starter']);

export function verifyEnterpriseLicenseData(
  rawText: string,
  options?: {
    publicKeyPem?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    nowMs?: number | undefined;
  }
): { valid: boolean; license: EnterpriseLicensePayload | null; error: string | null } {
  const pubKey = parseEnterprisePublicKey(options);
  if (!pubKey) {
    return {
      valid: false,
      license: null,
      error: 'Enterprise license verification public key is not configured.'
    };
  }
  let parsed: unknown;
  try {
    const trimmed = rawText.replace(/^\uFEFF/, '').trim();
    if (trimmed.startsWith('{')) {
      parsed = JSON.parse(trimmed);
    } else {
      const parts = trimmed.split('.');
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return { valid: false, license: null, error: 'Malformed enterprise license format.' };
      }
      const payloadJson = Buffer.from(parts[0], 'base64url').toString('utf8');
      parsed = { version: 1, payload: JSON.parse(payloadJson), signature: parts[1] };
    }
  } catch {
    return { valid: false, license: null, error: 'Enterprise license is not valid JSON.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, license: null, error: 'Enterprise license must be a JSON object.' };
  }
  const envObj = parsed as Record<string, unknown>;
  if (envObj.version !== 1 || typeof envObj.signature !== 'string' || !envObj.signature.trim()) {
    return { valid: false, license: null, error: 'Enterprise license envelope is missing version 1 or signature.' };
  }
  const p = envObj.payload;
  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    return { valid: false, license: null, error: 'Enterprise license payload is missing.' };
  }
  const payloadObj = p as Record<string, unknown>;
  const licenseId = typeof payloadObj.licenseId === 'string' ? payloadObj.licenseId.trim() : '';
  const orgId = typeof payloadObj.orgId === 'string' ? payloadObj.orgId.trim() : '';
  const orgName = typeof payloadObj.orgName === 'string' ? payloadObj.orgName.trim() : '';
  const tier = typeof payloadObj.tier === 'string' ? payloadObj.tier.trim().toLowerCase() : '';
  const seats = typeof payloadObj.seats === 'number' ? payloadObj.seats : Number.NaN;
  const issuedAt = typeof payloadObj.issuedAt === 'string' ? payloadObj.issuedAt.trim() : '';
  const expiresAt = typeof payloadObj.expiresAt === 'string' ? payloadObj.expiresAt.trim() : '';

  if (!licenseId || !orgId || !orgName || !VALID_TIERS.has(tier as EnterpriseLicenseTier)) {
    return { valid: false, license: null, error: 'Enterprise license payload has invalid org, id, or tier.' };
  }
  if (!Number.isInteger(seats) || seats < 1 || seats > 1_000_000) {
    return { valid: false, license: null, error: 'Enterprise license seat count is invalid.' };
  }
  const issuedMs = Date.parse(issuedAt);
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs) {
    return { valid: false, license: null, error: 'Enterprise license timestamps are invalid.' };
  }

  const normalizedPayload: EnterpriseLicensePayload = {
    version: 1,
    licenseId,
    orgId,
    orgName,
    tier: tier as EnterpriseLicenseTier,
    seats,
    issuedAt,
    expiresAt,
    ...(typeof payloadObj.offlineOnly === 'boolean' ? { offlineOnly: payloadObj.offlineOnly } : {}),
    ...(Array.isArray(payloadObj.features)
      ? { features: payloadObj.features.filter((f): f is string => typeof f === 'string' && f.trim().length > 0) }
      : {})
  };

  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(envObj.signature.trim(), 'base64url');
    if (sigBytes.length !== 64) {
      return { valid: false, license: null, error: 'Enterprise license signature length is invalid.' };
    }
  } catch {
    return { valid: false, license: null, error: 'Enterprise license signature encoding is invalid.' };
  }

  const signingInput = Buffer.from(
    `CAUSYNE_ENTERPRISE_LICENSE_V1\n${canonicalEnterprisePayloadJson(normalizedPayload)}`,
    'utf8'
  );
  const verified = crypto.verify(null, signingInput, pubKey, sigBytes);
  if (!verified) {
    return { valid: false, license: null, error: 'Enterprise license cryptographic signature verification failed.' };
  }

  const nowMs = options?.nowMs ?? Date.now();
  if (issuedMs > nowMs + CLOCK_SKEW_TOLERANCE_MS) {
    return { valid: false, license: null, error: 'Enterprise license is not yet valid (issuedAt is in the future).' };
  }
  if (expiresMs <= nowMs) {
    return { valid: false, license: null, error: `Enterprise license expired at ${expiresAt}.` };
  }

  return { valid: true, license: normalizedPayload, error: null };
}

export function loadActiveEnterpriseLicense(options?: {
  stateRoot?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  publicKeyPem?: string | undefined;
  nowMs?: number | undefined;
}): EnterpriseLicenseCheckResult {
  const env = options?.env ?? process.env;
  const stateRoot = options?.stateRoot ?? causyneHome();
  const candidates = discoverEnterpriseLicensePaths(stateRoot, env);

  for (const candidate of candidates) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(candidate);
    } catch (err: unknown) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM') continue;
      return { found: true, valid: false, sourcePath: candidate, license: null, error: `Failed to inspect enterprise license: ${String(err)}` };
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_LICENSE_FILE_BYTES) {
      return {
        found: true,
        valid: false,
        sourcePath: candidate,
        license: null,
        error: 'Enterprise license file must be a regular non-symlink file under 64 KiB.'
      };
    }
    const raw = fs.readFileSync(candidate, 'utf8');
    const verified = verifyEnterpriseLicenseData(raw, options);
    return {
      found: true,
      valid: verified.valid,
      sourcePath: candidate,
      license: verified.license,
      error: verified.error
    };
  }

  return { found: false, valid: false, sourcePath: null, license: null, error: null };
}

function signOfflineGraceRecord(
  record: Omit<OfflineGraceLeaseRecord, 'signature'>,
  privateKeyPem: string
): string {
  const text = [
    'CAUSYNE_OFFLINE_GRACE_V1',
    record.installationId,
    record.plan,
    record.paidUntil ?? '',
    record.cachedAt,
    record.graceUntil
  ].join('\n');
  return crypto.sign(null, Buffer.from(text, 'utf8'), privateKeyPem).toString('base64url');
}

export function saveOfflineGraceLease(params: {
  stateRoot: string;
  installationId: string;
  privateKeyPem: string;
  plan: string;
  paidUntil?: string | null | undefined;
  nowMs?: number | undefined;
}): void {
  const plan = String(params.plan || '').trim().toLowerCase();
  if (!plan || plan === 'free' || plan === 'development-disabled') return;
  const nowMs = params.nowMs ?? Date.now();
  const paidUntilMs = typeof params.paidUntil === 'string' ? Date.parse(params.paidUntil) : NaN;
  const graceLimitMs = nowMs + OFFLINE_GRACE_MAX_MS;
  const effectiveGraceMs = Number.isFinite(paidUntilMs) && paidUntilMs > nowMs
    ? Math.min(paidUntilMs, graceLimitMs)
    : graceLimitMs;

  const base: Omit<OfflineGraceLeaseRecord, 'signature'> = {
    version: 1,
    installationId: params.installationId,
    plan: params.plan,
    paidUntil: typeof params.paidUntil === 'string' ? params.paidUntil : null,
    cachedAt: new Date(nowMs).toISOString(),
    graceUntil: new Date(effectiveGraceMs).toISOString()
  };
  const record: OfflineGraceLeaseRecord = {
    ...base,
    signature: signOfflineGraceRecord(base, params.privateKeyPem)
  };
  const file = path.join(path.resolve(params.stateRoot), LEASE_CACHE_FILENAME);
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    try {
      const payload = Buffer.from(JSON.stringify(record), 'utf8');
      fs.writeSync(fd, payload, 0, payload.length);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } catch {
    try { fs.unlinkSync(temp); } catch { /* ignore */ }
  }
}

export function loadValidOfflineGraceLease(params: {
  stateRoot: string;
  installationId: string | null;
  publicKeyBase64Url: string;
  nowMs?: number | undefined;
}): { plan: string; graceUntil: string; paidUntil: string | null } | null {
  if (!params.installationId) return null;
  const file = path.join(path.resolve(params.stateRoot), LEASE_CACHE_FILENAME);
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_LEASE_CACHE_BYTES) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<OfflineGraceLeaseRecord>;
    if (
      raw.version !== 1
      || raw.installationId !== params.installationId
      || typeof raw.plan !== 'string'
      || !raw.plan
      || raw.plan === 'free'
      || typeof raw.cachedAt !== 'string'
      || typeof raw.graceUntil !== 'string'
      || typeof raw.signature !== 'string'
    ) {
      return null;
    }
    const pubKey = crypto.createPublicKey({
      key: Buffer.from(params.publicKeyBase64Url, 'base64url'),
      format: 'der',
      type: 'spki'
    });
    const text = [
      'CAUSYNE_OFFLINE_GRACE_V1',
      raw.installationId,
      raw.plan,
      raw.paidUntil ?? '',
      raw.cachedAt,
      raw.graceUntil
    ].join('\n');
    const sigBytes = Buffer.from(raw.signature, 'base64url');
    if (sigBytes.length !== 64 || !crypto.verify(null, Buffer.from(text, 'utf8'), pubKey, sigBytes)) {
      return null;
    }
    const nowMs = params.nowMs ?? Date.now();
    const cachedMs = Date.parse(raw.cachedAt);
    const graceMs = Date.parse(raw.graceUntil);
    if (!Number.isFinite(cachedMs) || !Number.isFinite(graceMs)) return null;
    // Cap strictly against OFFLINE_GRACE_MAX_MS and prevent clock-rewind abuse
    if (nowMs + CLOCK_SKEW_TOLERANCE_MS < cachedMs) return null;
    const hardCapMs = cachedMs + OFFLINE_GRACE_MAX_MS;
    if (nowMs >= Math.min(graceMs, hardCapMs)) return null;
    return {
      plan: raw.plan,
      graceUntil: new Date(Math.min(graceMs, hardCapMs)).toISOString(),
      paidUntil: typeof raw.paidUntil === 'string' ? raw.paidUntil : null
    };
  } catch {
    return null;
  }
}

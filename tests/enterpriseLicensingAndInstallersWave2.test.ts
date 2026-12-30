import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  EntitlementAccessError,
  EntitlementClient,
  EntitlementGate
} from '../src/licensing/entitlements.js';
import {
  LICENSE_ENFORCEMENT_ENABLED,
  LICENSE_PLAN_KEYS,
  isValidLicensePlan
} from '../src/licensing/policy.js';
import {
  loadActiveEnterpriseLicense,
  loadValidOfflineGraceLease,
  saveOfflineGraceLease,
  signEnterpriseLicensePayload,
  verifyEnterpriseLicenseData,
  type EnterpriseLicensePayload
} from '../src/licensing/enterpriseLicense.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('commercial plan catalog includes Starter, Pro, Advanced, and Passes while keeping enforcement flag false', () => {
  assert.equal(LICENSE_ENFORCEMENT_ENABLED, false);
  for (const plan of [
    'starter_monthly',
    'starter_annual',
    'monthly',
    'annual',
    'advanced_monthly',
    'advanced_annual',
    'two_month_pass',
    'two_year_pass'
  ]) {
    assert.equal(isValidLicensePlan(plan), true, `Expected plan ${plan} to be valid`);
  }
  assert.equal(LICENSE_PLAN_KEYS.length, 8);
});

test('air-gapped Ed25519 enterprise.lic verification validates signature, expiry, tampering, and gate offline unlock', async () => {
  const dir = makeTempDir('causyne-ent-lic-');
  const prevPub = process.env.CAUSYNE_LICENSE_PUBLIC_KEY;
  try {
    const pair = crypto.generateKeyPairSync('ed25519');
    const privPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pubPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const now = Date.now();
    const payload: EnterpriseLicensePayload = {
      version: 1,
      licenseId: 'lic_acme_001',
      orgId: 'org_acme',
      orgName: 'Acme Corp',
      tier: 'enterprise',
      seats: 250,
      issuedAt: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 30 * 86_400_000).toISOString(),
      offlineOnly: true,
      features: ['sso', 'siem', 'airgap']
    };
    const envelope = signEnterpriseLicensePayload(payload, privPem, 'k1');

    // Valid signature passes
    const validRes = verifyEnterpriseLicenseData(JSON.stringify(envelope), { publicKeyPem: pubPem, nowMs: now });
    assert.equal(validRes.valid, true);
    assert.equal(validRes.license?.orgId, 'org_acme');
    assert.equal(validRes.license?.seats, 250);

    // Tampered seats fails cryptographically
    const tampered = structuredClone(envelope);
    tampered.payload.seats = 99999;
    const tamperedRes = verifyEnterpriseLicenseData(JSON.stringify(tampered), { publicKeyPem: pubPem, nowMs: now });
    assert.equal(tamperedRes.valid, false);
    assert.match(tamperedRes.error || '', /signature/i);

    // Expired license fails
    const expiredRes = verifyEnterpriseLicenseData(JSON.stringify(envelope), {
      publicKeyPem: pubPem,
      nowMs: now + 31 * 86_400_000
    });
    assert.equal(expiredRes.valid, false);
    assert.match(expiredRes.error || '', /expired/i);

    // Disk discovery + EntitlementGate works 100% offline with failing fetch
    fs.writeFileSync(path.join(dir, 'enterprise.lic'), JSON.stringify(envelope), 'utf8');
    process.env.CAUSYNE_LICENSE_PUBLIC_KEY = pubPem;
    const diskRes = loadActiveEnterpriseLicense({ stateRoot: dir, env: { CAUSYNE_HOME: dir, CAUSYNE_LICENSE_PUBLIC_KEY: pubPem } });
    assert.equal(diskRes.found, true);
    assert.equal(diskRes.valid, true);

    const offlineClient = new EntitlementClient({
      apiBase: 'https://license.causyne.com',
      stateRoot: dir,
      fetchFn: async () => { throw new Error('offline'); }
    });
    const gate = new EntitlementGate({ enabled: true, client: offlineClient });
    const lease = await gate.ensureLease();
    assert.equal(lease.plan, 'enterprise:enterprise');
    assert.equal(lease.orgId, 'org_acme');
    assert.equal(lease.offline, true);
  } finally {
    if (prevPub === undefined) delete process.env.CAUSYNE_LICENSE_PUBLIC_KEY;
    else process.env.CAUSYNE_LICENSE_PUBLIC_KEY = prevPub;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('EntitlementGate caches signed offline grace lease for paid plans and rejects tampered/expired cache', async () => {
  const dir = makeTempDir('causyne-grace-lease-');
  try {
    let online = true;
    const installationId = crypto.randomUUID();
    const fetchMock: typeof globalThis.fetch = async (input) => {
      const parsed = new URL(typeof input === 'string' ? input : input.toString());
      if (!online) throw new Error('network down');
      if (parsed.pathname === '/v1/installations') {
        return new Response(JSON.stringify({ installationId }), { status: 200 });
      }
      if (parsed.pathname === '/v1/leases') {
        return new Response(JSON.stringify({
          plan: 'advanced_monthly',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          paidUntil: new Date(Date.now() + 10 * 86_400_000).toISOString()
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const client = new EntitlementClient({ apiBase: 'https://license.causyne.com', stateRoot: dir, fetchFn: fetchMock });
    const gate = new EntitlementGate({ enabled: true, client });
    const onlineLease = await gate.ensureLease();
    assert.equal(onlineLease.plan, 'advanced_monthly');

    // Now go offline and simulate lease expiry -> offline grace succeeds
    online = false;
    gate.leaseUntil = 0;
    const graceLease = await gate.ensureLease();
    assert.equal(graceLease.plan, 'advanced_monthly');
    assert.equal(graceLease.offlineGrace, true);

    // Tampering with lease-cache.json invalidates signature
    const cacheFile = path.join(dir, 'lease-cache.json');
    const tampered = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    tampered.plan = 'enterprise';
    fs.writeFileSync(cacheFile, JSON.stringify(tampered), 'utf8');
    const verified = loadValidOfflineGraceLease({
      stateRoot: dir,
      installationId,
      publicKeyBase64Url: client.identity!.publicKey
    });
    assert.equal(verified, null);

    // Free plans are never cached for offline grace
    saveOfflineGraceLease({
      stateRoot: dir,
      installationId,
      privateKeyPem: client.identity!.privateKeyPem,
      plan: 'free'
    });
    assert.equal(loadValidOfflineGraceLease({
      stateRoot: dir,
      installationId,
      publicKeyBase64Url: client.identity!.publicKey
    }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('EntitlementClient implements Phase 2 device login, devices/revoke, invites/join, and smart activate()', async () => {
  const dir = makeTempDir('causyne-phase2-client-');
  try {
    const instId = crypto.randomUUID();
    const otherId = crypto.randomUUID();
    const calls: string[] = [];
    const fetchMock: typeof globalThis.fetch = async (input, init) => {
      const parsed = new URL(typeof input === 'string' ? input : input.toString());
      calls.push(`${init?.method || 'GET'} ${parsed.pathname}`);
      if (parsed.pathname === '/v1/installations') {
        return new Response(JSON.stringify({ installationId: instId }), { status: 200 });
      }
      if (parsed.pathname === '/v1/auth/device/start') {
        return new Response(JSON.stringify({
          ok: true,
          deviceCode: 'dev_code_1234567890abcdef',
          userCode: 'ABCD-EFGH',
          verificationUrl: 'https://causyne.com/activate?code=ABCD-EFGH',
          intervalSeconds: 3,
          expiresAt: new Date(Date.now() + 600_000).toISOString()
        }), { status: 200 });
      }
      if (parsed.pathname === '/v1/auth/device/poll') {
        return new Response(JSON.stringify({ ok: true, status: 'approved', plan: 'advanced_monthly' }), { status: 200 });
      }
      if (parsed.pathname === '/v1/devices') {
        return new Response(JSON.stringify({
          ok: true,
          plan: 'advanced_monthly',
          maxDevices: 5,
          usedDevices: 2,
          devices: [
            { installationId: instId, deviceLabel: 'Box-A', isCurrent: true },
            { installationId: otherId, deviceLabel: 'Box-B', isCurrent: false }
          ]
        }), { status: 200 });
      }
      if (parsed.pathname === '/v1/devices/revoke') {
        return new Response(JSON.stringify({ ok: true, revokedInstallationId: otherId, usedDevices: 1, maxDevices: 5 }), { status: 200 });
      }
      if (parsed.pathname === '/v1/invites') {
        return new Response(JSON.stringify({
          ok: true,
          inviteCode: 'CSYN-INV-2345-6789',
          inviteUrl: 'https://causyne.com/activate?invite=CSYN-INV-2345-6789',
          expiresAt: new Date(Date.now() + 86_400_000).toISOString()
        }), { status: 200 });
      }
      if (parsed.pathname === '/v1/invites/accept') {
        return new Response(JSON.stringify({ ok: true, plan: 'advanced_monthly' }), { status: 200 });
      }
      if (parsed.pathname === '/v1/recovery/claim') {
        return new Response(JSON.stringify({ ok: true, plan: 'monthly' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const client = new EntitlementClient({ apiBase: 'https://license.causyne.com', stateRoot: dir, fetchFn: fetchMock });
    const started = await client.startDeviceLogin('Workstation-1');
    assert.equal(started.userCode, 'ABCD-EFGH');
    const polled = await client.pollDeviceLogin(started.deviceCode);
    assert.equal(polled.status, 'approved');
    const list = await client.listDevices();
    assert.equal(list.usedDevices, 2);
    const rev = await client.revokeDevice(otherId);
    assert.equal(rev.usedDevices, 1);
    const inv = await client.createInvite();
    assert.equal(inv.inviteCode, 'CSYN-INV-2345-6789');

    // Smart activate extracts both recovery keys and team invites from pasted CLI commands
    const actKey = await client.activate('  causyne license recover CSYN-ABCD-1234-EFGH-5678  ');
    assert.equal(actKey.plan, 'monthly');
    const actInv = await client.activate('causyne activate CSYN-INV-2345-6789', 'Box-C');
    assert.equal(actInv.plan, 'advanced_monthly');

    await assert.rejects(
      () => client.activate('not-a-valid-code'),
      (err: unknown) => err instanceof EntitlementAccessError && err.code === 'INVALID_RECOVERY_CODE'
    );
    assert.ok(calls.includes('POST /v1/auth/device/start'));
    assert.ok(calls.includes('POST /v1/auth/device/poll'));
    assert.ok(calls.includes('GET /v1/devices'));
    assert.ok(calls.includes('POST /v1/devices/revoke'));
    assert.ok(calls.includes('POST /v1/invites'));
    assert.ok(calls.includes('POST /v1/invites/accept'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install.sh passes bash -n, fixes nvm PATH shadowing, and supports --version and --uninstall', () => {
  const shPath = path.resolve('install/install.sh');
  if (process.platform !== 'win32') {
    execFileSync('bash', ['-n', shPath], { stdio: 'pipe' });
  }
  const sh = fs.readFileSync(shPath, 'utf8').replace(/\r\n/g, '\n');
  assert.ok(sh.includes('--uninstall'), 'install.sh must support --uninstall');
  assert.ok(sh.includes('--version'), 'install.sh must support --version pinning');
  assert.ok(sh.includes('--registry'), 'install.sh must support enterprise --registry mirror');
  assert.ok(sh.includes('ACTIVE_TEMP_DIR'), 'install.sh cleanup trap must remove temp dir');
  // Critical fix: nvm fallback must be inside `else`, never unconditionally shadowing private Node 24
  assert.ok(sh.includes('else\n  for nvm_node in'), 'nvm fallback must not shadow private Node 24 runtime');
  // Fish PATH guard must check for /.local/bin without failing when another fish_add_path exists
  assert.equal(sh.includes("! grep -Fq 'fish_add_path'"), false);

  const ps1 = fs.readFileSync(path.resolve('install/install.ps1'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(ps1.includes('[switch]$Uninstall'), 'install.ps1 must support -Uninstall');
  assert.ok(ps1.includes('TimeoutSec 300'), 'install.ps1 Node zip download timeout must be >= 300s');
  assert.ok(ps1.includes('ProxyUseDefaultCredentials'), 'install.ps1 must support corporate proxies');
  assert.ok(ps1.includes('${ActiveNodePosix}/node.exe'), 'install.ps1 Git Bash wrapper must include ActiveNodeDir fallback');
  assert.ok(ps1.includes('${ActiveNodePosix}:`$PATH'), 'install.ps1 must brace ActiveNodePosix before colon');
});

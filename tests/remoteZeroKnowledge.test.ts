import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  computeKeyFingerprint,
  computePairingSasCode,
  generateX25519KeyPair,
  openPushBox,
  processNoiseIKResponder,
  sealPushBox,
  startNoiseIKInitiator
} from '../src/remote/crypto.js';
import { RemoteDeviceStore } from '../src/remote/deviceStore.js';
import { decodePairingUri, formatPairingDisplay, PairingManager } from '../src/remote/pairing.js';
import { authorizeRemoteAcp, authorizeRemoteHttp, scopeRemoteEventPath, type RemoteDeviceRole } from '../src/remote/remotePolicy.js';
import { RemotePushNotifier, remotePushForEvent, validatePushCallbackUrl } from '../src/remote/pushNotifier.js';
import { CausyneRemoteClient, CausyneRemoteGateway } from '../src/remote/remoteGateway.js';
import { buildRelayEndpoint } from '../src/remote/relayClient.js';
import { REMOTE_COMPANION_ENABLED, REMOTE_HOLD_NOTICE, runRemoteCliCommand } from '../src/remote/remoteCli.js';
import { AcpClient } from '../src/acp/client.js';
import { startSkybridgeServer } from '../src/web/skybridgeServer.js';
import { setSessionPermissionPreset } from '../src/permissionPresets.js';

test('Noise_IK_25519_ChaChaPoly_SHA256 handshake authenticates both peers, rejects replay/tamper, and seals AES-256-GCM push boxes', () => {
  const host = generateX25519KeyPair();
  const phone = generateX25519KeyPair();
  const attacker = generateX25519KeyPair();

  const init = startNoiseIKInitiator(phone, host.publicKey, Buffer.from(JSON.stringify({ pairingToken: 'tok-1' })));
  // Wrong host key cannot decrypt frame1
  assert.throws(() => processNoiseIKResponder(attacker, init.frame1));

  const resp = processNoiseIKResponder(host, init.frame1);
  assert.deepEqual(resp.initiatorStaticPublicKey, phone.publicKey);
  assert.equal(JSON.parse(resp.payload1.toString('utf8')).pairingToken, 'tok-1');

  const { frame2, transport: hostTransport } = resp.accept(Buffer.from(JSON.stringify({ hostId: 'host_1' })));
  const { payload: ackBuf, transport: phoneTransport } = init.finish(frame2);
  assert.equal(JSON.parse(ackBuf.toString('utf8')).hostId, 'host_1');
  assert.deepEqual(hostTransport.handshakeHash, phoneTransport.handshakeHash);

  const wireMsg = phoneTransport.encryptFrame('hello zero-knowledge host');
  assert.equal(hostTransport.decryptFrame(wireMsg).toString('utf8'), 'hello zero-knowledge host');
  // Strict monotonic replay protection rejects replayed frames
  assert.throws(() => hostTransport.decryptFrame(wireMsg), /Out-of-order or replayed/);

  const wireReply = hostTransport.encryptFrame('hello mobile');
  // Tampering any ciphertext byte fails Poly1305 tag verification
  const tampered = Buffer.from(wireReply);
  tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
  assert.throws(() => phoneTransport.decryptFrame(tampered));
  assert.equal(phoneTransport.decryptFrame(wireReply).toString('utf8'), 'hello mobile');

  // AES-256-GCM push box round-trip & tamper rejection
  const pushKey = crypto.randomBytes(32);
  const box = sealPushBox(pushKey, { type: 'approval_required', sessionId: 's_1', title: 'Approve bash' });
  const opened = openPushBox(pushKey, box);
  assert.equal(opened.type, 'approval_required');
  assert.equal(opened.sessionId, 's_1');
  assert.throws(() => openPushBox(crypto.randomBytes(32), box));

  assert.match(computeKeyFingerprint(host.publicKey), /^[0-9A-F]{4}(?:-[0-9A-F]{4}){5}$/);
  assert.match(computePairingSasCode(host.publicKey, 'tok-1'), /^\d{6}$/);
});

test('PairingManager enforces 256-bit single-use synchronous consumption and valid causyne://pair/v1 URIs', () => {
  const host = generateX25519KeyPair();
  const pm = new PairingManager();
  const ticket = pm.createTicket({
    hostPublicKey: host.publicKey,
    hostName: 'Causyne Test Host',
    relayUrl: 'wss://relay.causyne.com',
    lanUrl: 'ws://192.168.1.20:8443/remote/v1/ws',
    ttlMs: 120_000
  });

  const decoded = decodePairingUri(ticket.uri);
  assert.ok(decoded);
  assert.equal(decoded!.v, 1);
  assert.equal(decoded!.h, host.publicKey.toString('base64'));
  assert.equal(decoded!.t, ticket.token);
  assert.equal(decoded!.r, 'wss://relay.causyne.com');
  assert.match(formatPairingDisplay(ticket), /Verify SAS:/);
  assert.equal(formatPairingDisplay(ticket, 20).includes('Scan in Causyne Agent Android:'), false);
  assert.match(formatPairingDisplay(ticket, 180), /Scan in Causyne Agent Android:/);

  const first = pm.consumeTicket(ticket.token);
  assert.ok(first);
  assert.equal(first!.role, 'operator');
  // Second consume must fail synchronously (zero TOCTOU race)
  assert.equal(pm.consumeTicket(ticket.token), null);
});

test('Remote policy hard-blocks vault, keys, CDP, and shutdown for all roles including owner, and enforces role hierarchy', () => {
  for (const role of ['owner', 'operator', 'viewer'] as const) {
    assert.equal(authorizeRemoteHttp(role, 'GET', '/api/vault/list').allowed, false);
    assert.equal(authorizeRemoteHttp(role, 'POST', '/api/keys/rotate').allowed, false);
    assert.equal(authorizeRemoteHttp(role, 'GET', '/api/browser/cdp/targets').allowed, false);
    assert.equal(authorizeRemoteHttp(role, 'POST', '/api/shutdown').allowed, false);
    assert.equal(authorizeRemoteHttp(role, 'GET', '/api/terminal/stream').allowed, false);
    assert.equal(scopeRemoteEventPath(role, '/api/v2/events?scopes=terminal'), null);
    assert.equal(authorizeRemoteHttp(role, 'POST', '/api/update/install').allowed, false);
    assert.equal(authorizeRemoteHttp(role, 'GET', '/api/sessions/../vault/secrets').allowed, false);
  }

  // Viewer is strictly read-only
  assert.equal(authorizeRemoteHttp('viewer', 'GET', '/api/v2/info').allowed, true);
  assert.equal(authorizeRemoteHttp('viewer', 'POST', '/api/chat').allowed, false);
  assert.equal(authorizeRemoteAcp('viewer', 'session/list').allowed, true);
  assert.equal(authorizeRemoteAcp('viewer', 'session/prompt').allowed, false);

  // Operator can chat/approve/fork but not delete sessions
  assert.equal(authorizeRemoteHttp('operator', 'POST', '/api/chat').allowed, true);
  assert.equal(authorizeRemoteHttp('operator', 'POST', '/api/approval').allowed, true);
  assert.equal(authorizeRemoteHttp('operator', 'DELETE', '/api/sessions/s_123').allowed, false);
  assert.equal(authorizeRemoteAcp('operator', 'session/prompt').allowed, true);
  assert.equal(authorizeRemoteAcp('operator', 'session/delete').allowed, false);

  // Owner can delete sessions and switch models
  assert.equal(authorizeRemoteHttp('owner', 'DELETE', '/api/sessions/s_123').allowed, true);
  assert.equal(authorizeRemoteAcp('owner', 'session/delete').allowed, true);
  assert.equal(authorizeRemoteAcp('owner', 'session/set_model').allowed, true);
});

test('remote CLI is disabled by default on hold and creates no local state or listeners', async (t) => {
  assert.equal(REMOTE_COMPANION_ENABLED, false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-remote-hold-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, 'remote');
  for (const action of ['start', 'pair', 'status', 'devices', 'revoke']) {
    const result = await runRemoteCliCommand(action, undefined, { stateDir, noRelay: true });
    assert.equal(result.ok, false);
    assert.equal(result.output, REMOTE_HOLD_NOTICE);
  }
  assert.equal(fs.existsSync(stateDir), false);
});

test('remote pairing rejects an invalid role before creating local state', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-remote-role-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, 'remote');
  for (const action of ['start', 'pair']) {
    const result = await runRemoteCliCommand(action, undefined, {
      role: 'owne',
      stateDir,
      noRelay: true,
      allowDisabledForTest: true
    });
    assert.equal(result.ok, false);
    assert.match(result.output, /Invalid remote role/);
  }
  const store = new RemoteDeviceStore(stateDir);
  const pairing = new PairingManager();
  const { publicKey } = generateX25519KeyPair();
  for (const value of ['owne', 'OWNER', '', null, 0, {}]) {
    // Runtime callers may supply data that bypasses compile-time validation.
    const role = value as RemoteDeviceRole;
    assert.throws(() => pairing.createTicket({ hostName: 'Test', hostPublicKey: publicKey, role }), /Invalid remote role/);
    assert.throws(() => store.registerDevice({ name: 'Phone', publicKey, role }), /Invalid remote role/);
    assert.equal(authorizeRemoteHttp(role, 'GET', '/api/v2/info').status, 403);
    assert.equal(authorizeRemoteHttp(role, 'DELETE', '/api/sessions/a').status, 403);
    assert.equal(authorizeRemoteAcp(role, 'session/delete').status, 403);
    assert.equal(scopeRemoteEventPath(role, '/api/v2/events'), null);
  }
  assert.equal(pairing.activeCount(), 0);
  assert.equal(fs.existsSync(stateDir), false);
});

test('re-pairing a revoked device counts against the active device limit', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-remote-limit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RemoteDeviceStore(dir);
  const register = (publicKey: Buffer) => store.registerDevice({ name: 'Phone', publicKey, role: 'viewer' });
  const phone = generateX25519KeyPair();
  const old = register(phone.publicKey);
  assert.ok(store.revokeDevice(old.deviceId));
  for (let i = 0; i < 32; i++) register(generateX25519KeyPair().publicKey);
  assert.throws(() => register(phone.publicKey), /Maximum paired devices/);
  assert.equal(store.listDevices(false).length, 32);
  assert.ok(store.getDevice(old.deviceId)?.revokedAt);
});

test('a new grant for the same key never authorizes an old tunnel', { timeout: 8_000 }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-remote-repair-')));
  const store = new RemoteDeviceStore(root);
  const gateway = new CausyneRemoteGateway({
    deviceStore: store, allowedWorkspaces: [root], lanBindHost: '127.0.0.1', enableRelay: false,
    httpDispatcher: async () => ({ status: 200, body: 'ok' })
  });
  const clientKeyPair = generateX25519KeyPair();
  const options = { clientKeyPair, hostPublicKey: gateway.identity.keyPair.publicKey };
  const old = new CausyneRemoteClient(options);
  const fresh = new CausyneRemoteClient(options);
  t.after(async () => {
    old.close();
    fresh.close();
    await gateway.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await gateway.start();
  const ticket = gateway.createPairingTicket({ role: 'owner' });
  const ack = await old.connect(gateway.lanWsUrl!, { pairingToken: ticket.token });
  assert.equal(ack.role, 'owner');
  assert.ok(store.revokeDevice(String(ack.deviceId)));
  const replacement = store.registerDevice({
    name: 'Phone', publicKey: clientKeyPair.publicKey, role: 'owner', allowedWorkspaces: [root]
  });
  assert.equal(replacement.deviceId, ack.deviceId);
  await assert.rejects(old.requestHttp('GET', '/api/v2/info'), /closed|disconnected/i);
  const resumed = await fresh.connect(gateway.lanWsUrl!, {});
  assert.equal(resumed.deviceId, ack.deviceId);
  assert.notEqual(resumed.channelId, ack.channelId);
  assert.equal((await fresh.requestHttp('GET', '/api/v2/info')).status, 200);
});

test('a CLI revocation stops an in-flight response before it reaches the device', { timeout: 8_000 }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-remote-revoke-')));
  const stateDir = path.join(root, 'devices');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const gateway = new CausyneRemoteGateway({
    deviceStore: new RemoteDeviceStore(stateDir), allowedWorkspaces: [root],
    lanBindHost: '127.0.0.1', enableRelay: false,
    httpDispatcher: async () => {
      entered.resolve();
      await release.promise;
      return { status: 200, body: 'response generated after revocation' };
    }
  });
  const phone = new CausyneRemoteClient({
    clientKeyPair: generateX25519KeyPair(), hostPublicKey: gateway.identity.keyPair.publicKey
  });
  t.after(async () => {
    release.resolve();
    phone.close();
    await gateway.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await gateway.start();
  const ticket = gateway.createPairingTicket({ role: 'viewer' });
  const ack = await phone.connect(gateway.lanWsUrl!, { pairingToken: ticket.token });
  const disconnected = assert.rejects(phone.requestHttp('GET', '/api/v2/info'), /connection closed/i);
  await entered.promise;
  const revoked = await runRemoteCliCommand('revoke', String(ack.deviceId), {
    stateDir,
    allowDisabledForTest: true
  });
  assert.equal(revoked.ok, true);
  release.resolve();
  await disconnected;
  assert.equal(gateway.connectedDeviceIds().size, 0);
});

test('RemotePushNotifier blocks SSRF targets, encrypts push payloads end-to-end, and clears dead callback URLs on 410 Gone', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(validatePushCallbackUrl('http://169.254.169.254/latest/meta-data'), null);
  assert.equal(validatePushCallbackUrl('http://10.0.0.5/notify'), null);
  assert.equal(validatePushCallbackUrl('http://192.168.1.1/notify'), null);
  assert.equal(validatePushCallbackUrl('file:///etc/passwd'), null);
  const callback = 'https://notify.causyne.com/v1/notify/fixture-sealed-token';
  assert.equal(validatePushCallbackUrl(callback), callback);
  for (const invalid of [
    callback.replace('notify.causyne.com', 'example.org'),
    callback.replace('notify.causyne.com', 'notify.causyne.com:8443'),
    callback.replace('/v1/notify', '/v1/register'),
    callback + '?query', callback + '#fragment', callback + '/another', callback.replace('https:', 'http:')
  ]) assert.equal(validatePushCallbackUrl(invalid), null);
  const loopback = callback.replace('https://notify.causyne.com', 'http://127.0.0.1:8787');
  assert.equal(validatePushCallbackUrl(loopback), null);
  assert.equal(validatePushCallbackUrl(loopback, true), loopback);

  const store = new RemoteDeviceStore(dir);
  const phone = generateX25519KeyPair();
  const pushKey = crypto.randomBytes(32);
  const device = store.registerDevice({
    name: 'Pixel 9 Pro',
    publicKey: phone.publicKey,
    role: 'owner',
    pushCallbackUrl: callback,
    pushKeyBase64: pushKey.toString('base64')
  });

  let capturedBody: { box?: string; silent?: boolean } = {};
  let nextStatus = 202;
  const notifier = new RemotePushNotifier({
    store,
    fetchFn: async (_url, init) => {
      capturedBody = JSON.parse(String(init.body || '{}')) as { box?: string; silent?: boolean };
      return new Response(JSON.stringify({ status: nextStatus === 202 ? 'sent' : 'gone' }), { status: nextStatus });
    }
  });

  const sent = await notifier.notifyDevice(device, {
    type: 'approval_required',
    sessionId: 's_abc',
    title: 'Approval required',
    summary: 'Allow editing src/app.ts?',
    approvalId: 'appr_1',
    tool: 'fs_edit'
  });
  assert.equal(sent.status, 'sent');
  const listed = await runRemoteCliCommand('devices', undefined, {
    stateDir: dir,
    json: true,
    allowDisabledForTest: true
  });
  const [summary] = JSON.parse(listed.output).devices as Array<Record<string, unknown>>;
  assert.equal(summary?.pushEnabled, true);
  for (const field of ['pushKeyBase64', 'pushCallbackUrl', 'publicKeyBase64', 'channelId', 'allowedWorkspaces']) {
    assert.ok(summary && !Object.hasOwn(summary, field));
  }
  assert.ok(typeof capturedBody.box === 'string' && capturedBody.box.length > 30);
  // Relay body must contain ONLY opaque encrypted box (zero plaintext title/summary)
  assert.equal('title' in capturedBody, false);
  assert.equal('summary' in capturedBody, false);

  const decrypted = openPushBox(pushKey, capturedBody.box!);
  assert.equal(decrypted.type, 'approval_required');
  assert.equal(decrypted.approvalId, 'appr_1');

  // 410 Gone automatically clears dead push callback from device store
  nextStatus = 410;
  const gone = await notifier.notifyDevice(device, {
    type: 'turn_completed',
    sessionId: 's_abc',
    title: 'Done',
    summary: 'Build passed'
  });
  assert.equal(gone.status, 'gone');
  const refreshed = store.getDevice(device.deviceId);
  assert.equal(refreshed?.pushCallbackUrl, undefined);
});

test('push drops stale registrations and a late 410 preserves a new registration', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-rotate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RemoteDeviceStore(dir);
  const old = store.registerDevice({
    name: 'Phone', publicKey: generateX25519KeyPair().publicKey, role: 'operator',
    pushCallbackUrl: 'https://notify.causyne.com/v1/notify/fixture-old-push',
    pushKeyBase64: crypto.randomBytes(32).toString('base64')
  });
  let requests = 0;
  const reply = Promise.withResolvers<Response>();
  const notifier = new RemotePushNotifier({ store, fetchFn: () => { requests++; return reply.promise; } });
  const event = remotePushForEvent({ scope: 'approval', id: 's1', event: { type: 'decision_request' } });
  assert.ok(event);
  const first = notifier.notifyDevice(old, event);
  const replacement = 'https://notify.causyne.com/v1/notify/fixture-new-push';
  store.updateDevicePush(old.deviceId, replacement, crypto.randomBytes(32).toString('base64'));
  reply.resolve(new Response(null, { status: 410 }));
  assert.equal((await first).status, 'gone');
  const fresh = store.getDevice(old.deviceId);
  assert.ok(fresh && fresh.pushCallbackUrl === replacement);
  assert.equal((await notifier.notifyDevice(old, event)).status, 'skipped');
  assert.ok(store.revokeDevice(old.deviceId));
  assert.equal((await notifier.notifyDevice(fresh, event)).status, 'skipped');
  assert.equal(requests, 1);
});

test('offline approval and decision pushes only reach eligible devices for the active workspace', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-notify-scope-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = fs.mkdtempSync(path.join(root, 'active-'));
  const outside = fs.mkdtempSync(path.join(root, 'other-'));
  const store = new RemoteDeviceStore(path.join(root, 'state'));
  const pushKey = crypto.randomBytes(32);
  const delivered: string[] = [];
  for (const [name, role, allowed] of [
    ['eligible', 'operator', workspace], ['viewer', 'viewer', workspace], ['other', 'owner', outside]
  ] as const) {
    store.registerDevice({
      name, publicKey: generateX25519KeyPair().publicKey, role, allowedWorkspaces: [allowed],
      pushCallbackUrl: `https://notify.causyne.com/v1/notify/fixture-token-${name}`, pushKeyBase64: pushKey.toString('base64')
    });
  }
  const gateway = new CausyneRemoteGateway({
    allowedWorkspaces: [workspace], deviceStore: store, enableLan: false, enableRelay: false,
    pushFetchFn: async (url, init) => {
      const outbound = JSON.parse(String(init.body)) as { box: string };
      assert.equal(openPushBox(pushKey, outbound.box).sessionId, 'fixture-session');
      delivered.push(new URL(url).pathname.split('/').at(-1)!);
      return new Response(null, { status: 202 });
    }
  });
  t.after(() => gateway.close());
  await gateway.notifyOfflineDevices({ type: 'approval_required', sessionId: 'fixture-session', title: 'Causyne Agent', summary: 'Review on the desktop.' });
  const request = { id: 'fixture-session', event: { type: 'decision_request', question: 'Confidential' } };
  assert.equal(remotePushForEvent({ ...request, scope: 'session' }), null);
  const notice = remotePushForEvent({ ...request, scope: 'approval' });
  assert.ok(notice && notice.type === 'decision_required');
  assert.equal(JSON.stringify(notice).includes('Confidential'), false);
  await gateway.notifyOfflineDevices(notice);
  assert.deepEqual(delivered, ['fixture-token-eligible', 'fixture-token-eligible']);
});

for (const [family, host] of [['IPv4', '127.0.0.1'], ['IPv6', '::1']] as const) {
  test(`Direct ${family} pairing carries encrypted HTTP and ACP, enforces roles, and revokes devices`, {
    timeout: 10_000
  }, (t) => verifyDirectLan(t, host));
}

async function verifyDirectLan(t: TestContext, lanBindHost: '127.0.0.1' | '::1'): Promise<void> {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-remote-state-'));
  const workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'causyne workspace café-')));
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  const store = new RemoteDeviceStore(stateDir);
  const seenDeviceHeaders: string[] = [];

  const gateway = new CausyneRemoteGateway({
    allowedWorkspaces: [workspaceDir],
    deviceStore: store,
    lanBindHost,
    lanPort: 0,
    enableLan: true,
    enableRelay: false,
    agentVersion: '1.20.137',
    httpDispatcher: async (req) => {
      seenDeviceHeaders.push(req.deviceId);
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true, method: req.method, path: req.path, actor: req.deviceId })
      };
    },
    acpLoopFactory: ({ sink, userPrompt }) => ({
      setAutonomyMode() {},
      waitForDecision: async () => null,
      handleApprovalResponse() {},
      abort() {},
      async run() {
        sink.send(JSON.stringify({ type: 'agent_message', content: `E2EE ACP reply: ${userPrompt}` }));
      }
    }) as any
  });
  t.after(() => gateway.close());
  try {
    await gateway.start();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (lanBindHost !== '::1' || !['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(code ?? '')) throw error;
    t.skip(`IPv6 loopback unavailable (${code})`);
    return;
  }

  const ticket = gateway.createPairingTicket();
  const wsUrl = decodePairingUri(ticket.uri)?.l;
  assert.ok(wsUrl);
  assert.equal(new URL(wsUrl).hostname, lanBindHost === '::1' ? '[::1]' : lanBindHost);
  assert.equal(new URL(wsUrl).port, String(gateway.lanPort));

  // Unpaired rogue phone without valid pairing token must be rejected
  const rogue = new CausyneRemoteClient({
    clientKeyPair: generateX25519KeyPair(),
    hostPublicKey: gateway.identity.keyPair.publicKey
  });
  await assert.rejects(() => rogue.connect(wsUrl, { pairingToken: 'forged-token' }));

  // Legitimate Android phone pairs via single-use QR token
  const phoneKey = generateX25519KeyPair();
  const phone = new CausyneRemoteClient({
    clientKeyPair: phoneKey,
    hostPublicKey: gateway.identity.keyPair.publicKey
  });
  const ack = await phone.connect(wsUrl, {
    pairingToken: ticket.token,
    deviceName: 'Galaxy S25 Ultra'
  });
  t.after(() => phone.close());

  assert.equal(ack.hostId, gateway.identity.hostId);
  assert.equal(ack.role, 'operator');
  const deviceId = String(ack.deviceId);
  assert.ok(deviceId.startsWith('dev_'));

  // E2EE HTTP request allowed for operator
  const infoRes = await phone.requestHttp('GET', '/api/v2/info');
  assert.equal(infoRes.status, 200);
  assert.equal(JSON.parse(infoRes.body).actor, deviceId);
  assert.equal(seenDeviceHeaders[0], deviceId);

  // Vault endpoint MUST be blocked even over authenticated E2EE tunnel
  const vaultRes = await phone.requestHttp('GET', '/api/vault/keys');
  assert.equal(vaultRes.status, 403);

  // Owner-only delete endpoint blocked for operator role
  const delRes = await phone.requestHttp('DELETE', '/api/sessions/s_1');
  assert.equal(delRes.status, 403);

  // Full ACP Engine v2 session over the SAME Noise_IK encrypted tunnel!
  const acpClient = new AcpClient({ cwd: workspaceDir, transport: phone.acpTransport });
  const initRes = await acpClient.start();
  assert.equal(initRes.protocolVersion, 1);
  const sid = await acpClient.newSession(workspaceDir, []);
  const turn = await acpClient.prompt(sid, 'verify e2ee tunnel');
  assert.equal(turn.stopReason, 'end_turn');
  assert.equal(turn.text, 'E2EE ACP reply: verify e2ee tunnel');

  // Operator role cannot invoke owner-only ACP session/delete
  await assert.rejects(() => acpClient.deleteSession(sid), /requires owner role|AUTH_REQUIRED|-32000/i);

  // Verify CLI status/devices/revoke subcommands
  const statusOut = await runRemoteCliCommand('status', undefined, {
    stateDir,
    json: true,
    allowDisabledForTest: true
  });
  assert.equal(statusOut.ok, true);
  assert.equal(JSON.parse(statusOut.output).activeDevices, 1);

  const devicesOut = await runRemoteCliCommand('devices', undefined, {
    stateDir,
    allowDisabledForTest: true
  });
  assert.equal(devicesOut.ok, true);
  assert.match(devicesOut.output, /Galaxy S25 Ultra/);

  // Revoking the device drops its active tunnel immediately and blocks reconnect
  const revoked = await runRemoteCliCommand('revoke', deviceId, {
    stateDir,
    allowDisabledForTest: true
  });
  assert.equal(revoked.ok, true);
  const deadline = Date.now() + 3_000;
  while (gateway.connectedDeviceIds().size > 0 && Date.now() < deadline) await delay(25);
  assert.equal(gateway.connectedDeviceIds().size, 0);

  const phoneReconnect = new CausyneRemoteClient({
    clientKeyPair: phoneKey,
    hostPublicKey: gateway.identity.keyPair.publicKey
  });
  await assert.rejects(() => phoneReconnect.connect(wsUrl, {}));
}

test('paired devices stream real Skybridge responses with resume, cancellation, and scoped approvals', {
  timeout: 10_000
}, async (t) => {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-remote-studio-')));
  let settleApproval: ((approved: boolean) => void) | undefined;
  let preset: string | undefined;
  const longMessage = 'Workspace café '.repeat(1700);
  const studio = await startSkybridgeServer({
    workspaceRoot: workspace,
    loopFactory: (sink, _taskId, _prompt, options) => ({
      async run() {
        preset = options.permissionPreset;
        const decision = new Promise<boolean>((resolve) => { settleApproval = resolve; });
        sink.send(JSON.stringify({ type: 'approval_request', toolCallId: 'fixture-tool-id', tool: 'write_file' }));
        if (await decision) sink.send(JSON.stringify({ type: 'agent_message', content: longMessage }));
      },
      resolveApproval(_id, approved) { settleApproval?.(approved); },
      abort() { settleApproval?.(false); }
    })
  });
  const gateway = new CausyneRemoteGateway({
    allowedWorkspaces: [workspace],
    deviceStore: new RemoteDeviceStore(path.join(workspace, 'test-device-state')),
    lanBindHost: '127.0.0.1',
    enableRelay: false,
    skybridgePort: studio.port,
    skybridgeToken: studio.token,
    skybridgeWorkspace: studio.workspaceRoot
  });
  const client = new CausyneRemoteClient({
    clientKeyPair: generateX25519KeyPair(), hostPublicKey: gateway.identity.keyPair.publicKey
  });
  t.after(async () => {
    client.close();
    await gateway.close();
    await studio.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  await gateway.start();
  assert.ok(gateway.lanWsUrl);
  const ticket = gateway.createPairingTicket({ role: 'operator' });
  const ack = await client.connect(gateway.lanWsUrl, { pairingToken: ticket.token });
  const headers = { 'content-type': 'application/json' };
  assert.equal((await client.requestHttp('GET', '/api/v2/info')).status, 200);
  assert.equal((await client.requestHttp('GET', '/api/v2/events?scopes=browser')).status, 403);
  assert.equal((await client.requestHttp('POST', '/api/command', '{}', headers)).status, 403);

  const streamAbort = new AbortController();
  const eventStream = await client.requestHttpStream('GET', '/api/v2/events?scopes=workspace', { signal: streamAbort.signal });
  assert.equal(eventStream.status, 200);
  const events = eventStream.body.getReader();
  const connected = await events.read();
  assert.match(new TextDecoder().decode(connected.value), /"type":"connected"/);
  const creation = await client.requestHttp('POST', '/api/sessions', JSON.stringify({ title: 'Remote stream fixture' }), headers);
  assert.equal(creation.status, 201);
  const sessionId = (JSON.parse(creation.body) as { session: { id: string } }).session.id;
  setSessionPermissionPreset(sessionId, 'workspace-write');
  const event = await events.read();
  const workspaceEvent = JSON.parse(new TextDecoder().decode(event.value)) as { seq: number; scope: string; id: string };
  assert.equal(workspaceEvent.scope, 'workspace');
  assert.equal(workspaceEvent.id, sessionId);
  streamAbort.abort();
  await assert.rejects(() => events.read(), /cancelled/);

  const replay = await client.requestHttpStream('GET', '/api/v2/events?scopes=workspace', {
    headers: { 'last-event-id': String(workspaceEvent.seq - 1), accept: 'text/event-stream' }
  });
  assert.match(replay.headers['content-type'] ?? '', /text\/event-stream/);
  const replayReader = replay.body.getReader();
  let replayText = '';
  while (!replayText.includes(sessionId)) {
    const part = await replayReader.read();
    assert.ok(!part.done);
    replayText += new TextDecoder().decode(part.value);
  }
  assert.match(replayText, new RegExp(`id: ${workspaceEvent.seq}\\n`));
  await replayReader.cancel();

  const chat = await client.requestHttpStream('POST', '/api/chat', {
    headers, body: JSON.stringify({ sessionId, prompt: 'Run the fixture', permissionPreset: 'danger-full-access' })
  });
  assert.equal(chat.status, 200);
  const reader = chat.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes('fixture-tool-id')) {
    const part = await reader.read();
    assert.ok(!part.done);
    text += decoder.decode(part.value, { stream: true });
  }
  assert.equal(preset, 'workspace-write');
  const approval = (toolCallId: string) => client.requestHttp('POST', '/api/approve', JSON.stringify({
    sessionId, toolCallId, actorDeviceId: 'untrusted-actor', approved: true, remember: true, tool: 'another_tool'
  }), headers);
  assert.equal((await approval('missing-tool-id')).status, 400);
  const accepted = await approval('fixture-tool-id');
  assert.equal(accepted.status, 200);
  assert.equal(JSON.parse(accepted.body).actorDeviceId, ack.deviceId);
  assert.equal(JSON.parse(accepted.body).remembered, false);
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    text += decoder.decode(part.value, { stream: true });
  }
  text += decoder.decode();
  const frames = text.trim().split('\n').map((line) => JSON.parse(line) as { type: string; content?: string; tool?: string });
  assert.equal(frames.find((frame) => frame.type === 'approval_resolved')?.tool, 'write_file');
  assert.equal(frames.find((frame) => frame.type === 'agent_message')?.content, longMessage);
});

const localRelayUrl = process.env.CAUSYNE_LOCAL_RELAY_URL;
test('local Workerd relay authenticates the host, reconnects a paired device, and revokes access', {
  skip: !localRelayUrl,
  timeout: 12_000
}, async (t) => {
  assert.ok(localRelayUrl);
  const relay = new URL(localRelayUrl);
  assert.equal(relay.protocol, 'ws:');
  assert.equal(relay.hostname, '127.0.0.1');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-relay-integration-')));
  const studio = await startSkybridgeServer({ workspaceRoot: dir });
  const clients: CausyneRemoteClient[] = [];
  const gateway = new CausyneRemoteGateway({
    deviceStore: new RemoteDeviceStore(dir),
    allowedWorkspaces: [dir],
    enableLan: false,
    relayUrl: relay.href,
    skybridgeWorkspace: studio.workspaceRoot,
    skybridgePort: studio.port,
    skybridgeToken: studio.token
  });
  t.after(async () => {
    for (const client of clients) client.close();
    await gateway.close();
    await studio.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await gateway.start();
  const ticket = gateway.createPairingTicket({ role: 'viewer' });
  const qr = decodePairingUri(ticket.uri);
  assert.ok(qr?.c);
  const clientKeyPair = generateX25519KeyPair();
  const hostPublicKey = Buffer.from(qr.h, 'base64');

  async function attach(channel: string, data: Record<string, unknown> = {}) {
    const deadline = Date.now() + 4_000;
    for (;;) {
      const client = new CausyneRemoteClient({ clientKeyPair, hostPublicKey });
      clients.push(client);
      try {
        const ack = await client.connect(buildRelayEndpoint(relay.href, channel, 'client'), data);
        return { client, ack };
      } catch (error) {
        client.close();
        if (Date.now() >= deadline) throw error;
        await delay(150);
      }
    }
  }

  const paired = await attach(qr.c, { pairingToken: ticket.token, deviceName: 'Local relay fixture' });
  assert.equal(paired.ack.role, 'viewer');
  assert.equal(typeof paired.ack.channelId, 'string');
  assert.notEqual(paired.ack.channelId, qr.c);
  assert.equal(typeof paired.ack.deviceId, 'string');
  const info = await paired.client.requestHttp('GET', '/api/v2/info');
  assert.equal(info.status, 200);
  assert.equal(JSON.parse(info.body).apiVersion, 2);
  const resumed = await attach(paired.ack.channelId as string);
  assert.equal(resumed.ack.deviceId, paired.ack.deviceId);
  assert.equal((await resumed.client.requestHttp('POST', '/api/chat', '{}')).status, 403);
  const stream = await resumed.client.requestHttpStream('GET', '/api/v2/events?scopes=workspace');
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /"type":"connected"/);
  await reader.cancel();
  assert.ok(gateway.revokeDevice(paired.ack.deviceId as string));
  assert.equal(gateway.connectedDeviceIds().size, 0);
});

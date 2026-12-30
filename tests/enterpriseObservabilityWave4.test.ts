import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  TelemetryCollector,
  buildOtlpMetricsPayload,
  buildOtlpTracesPayload,
  resolveOtlpConfig
} from '../src/infra/telemetry.js';
import {
  AuditLog,
  computeAuditEntryHmac,
  formatAuditExport
} from '../src/auditLog.js';
import {
  clearProviderDiagnostics,
  formatRedactedProviderErrorReport,
  getRecentProviderDiagnostics,
  recordProviderDiagnostic
} from '../src/providers/byokHttp.js';
import {
  buildRedactedSupportBundle,
  readRecentCrashDumps,
  writeCrashDump,
  writeSupportBundle
} from '../src/diagnostics/supportBundle.js';
import { runSelfUpdate } from '../src/autoUpdate.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('OTLP/HTTP exporter builds valid resourceSpans + resourceMetrics and posts to collector endpoint', async () => {
  const receivedPaths: string[] = [];
  const receivedAuth: string[] = [];
  const receivedBodies: any[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedPaths.push(req.url || '');
      receivedAuth.push(String(req.headers.authorization || ''));
      receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.statusCode = 200;
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    const env = {
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20otel-secret-123',
      OTEL_SERVICE_NAME: 'causyne-enterprise-test',
      CAUSYNE_COST_CENTER: 'eng-platform',
      CAUSYNE_ORG_ID: 'org_acme'
    };
    const cfg = resolveOtlpConfig(env);
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.tracesEndpoint, `http://127.0.0.1:${port}/v1/traces`);
    assert.equal(cfg.metricsEndpoint, `http://127.0.0.1:${port}/v1/metrics`);

    const collector = new TelemetryCollector();
    const turn = collector.recordTurn({
      sessionId: 'sess_1',
      taskId: 'task_1',
      turnIndex: 1,
      provider: 'bedrock',
      model: 'claude-sonnet-4-5',
      promptTokens: 1200,
      completionTokens: 300,
      cachedPromptTokens: 900,
      noncachedTokens: 300,
      costUsd: 0.012,
      durationMs: 1450,
      planCacheHit: false,
      toolOutputTruncatedCount: 0,
      historyCompactedChars: 0
    });
    collector.recordToolSpan({ sessionId: 'sess_1', taskId: 'task_1', tool: 'fs_edit', status: 'ok', durationMs: 42 });
    collector.recordPolicyDenial({ dimension: 'providers', rule: 'deepseek', provider: 'deepseek' });

    const tracePayload = buildOtlpTracesPayload([turn], [], cfg) as any;
    assert.equal(tracePayload.resourceSpans[0].scopeSpans[0].spans.length, 1);
    const metricsPayload = buildOtlpMetricsPayload([turn], [], cfg) as any;
    assert.equal(metricsPayload.resourceMetrics[0].scopeMetrics[0].metrics.length, 5);

    const flushed = await collector.flushOtlp({ env });
    assert.equal(flushed.exportedTraces, 2);
    assert.equal(flushed.exportedMetrics, 2);
    assert.deepEqual(receivedPaths.sort(), ['/v1/metrics', '/v1/traces']);
    assert.equal(receivedAuth[0], 'Bearer otel-secret-123');
    assert.equal(receivedBodies.length, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('AuditLog supports concurrent multi-instance chaining, HMAC signatures, costCenter context, and CEF export', () => {
  const prevHome = process.env.CAUSYNE_HOME;
  const prevHmac = process.env.CAUSYNE_AUDIT_HMAC_KEY;
  const prevCc = process.env.CAUSYNE_COST_CENTER;
  const tmp = makeTempDir('causyne-audit-w4-');
  try {
    process.env.CAUSYNE_HOME = tmp;
    process.env.CAUSYNE_AUDIT_HMAC_KEY = 'enterprise-hmac-key-256';
    process.env.CAUSYNE_COST_CENTER = 'cc-finops-01';

    // Simulate two separate AuditLog instances (representing two OS processes) writing interleaved entries
    const procA = new AuditLog();
    const procB = new AuditLog();
    procA.setContext({ actor: 'alice', sessionId: 's_a', provider: 'bedrock' });
    procB.setContext({ actor: 'bob', sessionId: 's_b', provider: 'vertex' });

    procA.log({ event: 'tool_exec', tool: 'fs_read', reason: 'Read src/index.ts' });
    procB.log({ event: 'policy_denied', tool: 'sysRun', risk: 'high', reason: 'Blocked command' });
    procA.log({ event: 'tool_exec', tool: 'fs_edit', reason: 'Patched config' });

    const verification = procA.verifyAuditChain();
    assert.equal(verification.ok, true, `Chain verification failed: ${JSON.stringify(verification.errors)}`);
    assert.equal(verification.entriesVerified, 3);

    const recent = procA.getRecentLogs(10);
    assert.equal(recent.length, 3);
    assert.equal(recent[0]!.costCenter, 'cc-finops-01');
    assert.equal(recent[0]!.hmacSig, computeAuditEntryHmac(recent[0]!.entryHash!, 'enterprise-hmac-key-256'));

    const cef = formatAuditExport(recent, 'cef');
    assert.ok(cef.includes('CEF:0|Causyne|Causyne Agent|1.0|policy_denied|policy_denied|'));
    assert.ok(cef.includes('cs3=cc-finops-01 cs3Label=CostCenter'));
  } finally {
    if (prevHome === undefined) delete process.env.CAUSYNE_HOME;
    else process.env.CAUSYNE_HOME = prevHome;
    if (prevHmac === undefined) delete process.env.CAUSYNE_AUDIT_HMAC_KEY;
    else process.env.CAUSYNE_AUDIT_HMAC_KEY = prevHmac;
    if (prevCc === undefined) delete process.env.CAUSYNE_COST_CENTER;
    else process.env.CAUSYNE_COST_CENTER = prevCc;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('persisted diagnostics survive process reset, crash dumps redact secrets, and support bundle writes cleanly', () => {
  const prevHome = process.env.CAUSYNE_HOME;
  const tmp = makeTempDir('causyne-diag-w4-');
  try {
    process.env.CAUSYNE_HOME = tmp;
    clearProviderDiagnostics();

    const diagFixtureToken = ['sk', 'test-fixture-token-999999999999'].join('-');
    recordProviderDiagnostic({
      providerLabel: 'Azure OpenAI',
      url: 'https://acme.openai.azure.com/openai/deployments/gpt-5/chat/completions?api-version=2025-01-01-preview',
      status: 429,
      retryAfterMs: 5000,
      errorText: `Rate limit exceeded for Bearer ${diagFixtureToken}`,
      secrets: [diagFixtureToken]
    });

    const diagPath = path.join(tmp, 'logs', 'diagnostics.jsonl');
    assert.equal(fs.existsSync(diagPath), true);
    const onDisk = fs.readFileSync(diagPath, 'utf8');
    assert.equal(onDisk.includes(diagFixtureToken), false);
    assert.ok(getRecentProviderDiagnostics().length >= 1);
    assert.ok(formatRedactedProviderErrorReport().includes('Azure OpenAI'));

    const crashFixtureToken = ['sk', 'crash-fixture-1234567890abcdef'].join('-');
    const crashPath = writeCrashDump(new Error(`Fatal crash with ${crashFixtureToken}`), 'uncaughtException', { CAUSYNE_HOME: tmp });
    assert.ok(crashPath && fs.existsSync(crashPath));
    const dumps = readRecentCrashDumps(5, { CAUSYNE_HOME: tmp });
    assert.equal(dumps.length, 1);
    assert.equal(dumps[0]!.message.includes(crashFixtureToken), false);

    const bundleOut = path.join(tmp, 'support-bundle.json');
    const { bundle } = writeSupportBundle(bundleOut, { workspaceRoot: tmp, env: { CAUSYNE_HOME: tmp } });
    assert.equal(fs.existsSync(bundleOut), true);
    assert.equal(bundle.schemaVersion, 1);
    assert.equal(bundle.recentCrashDumps.length, 1);
    assert.equal(buildRedactedSupportBundle({ workspaceRoot: tmp, env: { CAUSYNE_HOME: tmp } }).securityPosture.auditChain.ok, true);
  } finally {
    clearProviderDiagnostics();
    if (prevHome === undefined) delete process.env.CAUSYNE_HOME;
    else process.env.CAUSYNE_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runSelfUpdate honors enterprise updatePolicy.disabled, pinnedVersion, custom registry, and rollback', async () => {
  const tmp = makeTempDir('causyne-update-w4-');
  try {
    const prefix = path.join(tmp, 'prefix');
    const pkgRoot = path.join(prefix, 'lib', 'node_modules', '@causyne', 'agent');
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, 'package.json'), JSON.stringify({ name: '@causyne/agent', version: '1.20.142' }));
    const stateFile = path.join(tmp, 'update-state.json');

    // 1. Update with custom registry + pinned version saves previousVersion
    const spawnedArgs: string[][] = [];
    const spawnStub = ((_cmd: string, args: readonly string[]) => {
      spawnedArgs.push([...args]);
      return { status: 0, stdout: '', stderr: '' } as any;
    }) as any;

    const pinnedRes = await runSelfUpdate(false, {
      packageRoot: pkgRoot,
      currentVersion: '1.20.142',
      stateFile,
      version: '1.20.145',
      registryUrl: 'https://npm.corp.internal/registry',
      spawnSyncImpl: spawnStub,
      env: { CAUSYNE_INSTALL_ROOT: prefix, CAUSYNE_HOME: tmp }
    });
    assert.equal(pinnedRes.updated, true);
    assert.equal(pinnedRes.latest, '1.20.145');
    const registryFlagIdx = spawnedArgs[0]!.indexOf('--registry');
    assert.ok(registryFlagIdx >= 0);
    const passedRegistry = new URL(spawnedArgs[0]![registryFlagIdx + 1]!);
    assert.equal(passedRegistry.protocol, 'https:');
    assert.equal(passedRegistry.hostname, 'npm.corp.internal');
    assert.equal(passedRegistry.pathname, '/registry');
    assert.ok(spawnedArgs[0]!.includes('@causyne/agent@1.20.145'));

    // 2. Rollback restores previousVersion (1.20.142)
    const rollbackRes = await runSelfUpdate(false, {
      packageRoot: pkgRoot,
      currentVersion: '1.20.145',
      stateFile,
      rollback: true,
      spawnSyncImpl: spawnStub,
      env: { CAUSYNE_INSTALL_ROOT: prefix, CAUSYNE_HOME: tmp }
    });
    assert.equal(rollbackRes.updated, true);
    assert.equal(rollbackRes.latest, '1.20.142');
    assert.ok(spawnedArgs[1]!.includes('@causyne/agent@1.20.142'));

    // 3. Managed updatePolicy.disabled blocks normal update
    const policyFile = path.join(tmp, 'managed-policy.json');
    fs.writeFileSync(policyFile, JSON.stringify({
      version: 1,
      updatePolicy: { disabled: true }
    }));
    const disabledRes = await runSelfUpdate(false, {
      packageRoot: pkgRoot,
      currentVersion: '1.20.142',
      stateFile,
      spawnSyncImpl: spawnStub,
      env: { CAUSYNE_INSTALL_ROOT: prefix, CAUSYNE_HOME: tmp, CAUSYNE_MANAGED_POLICY_FILE: policyFile }
    });
    assert.equal(disabledRes.updated, false);
    assert.equal(disabledRes.reason, 'disabled');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

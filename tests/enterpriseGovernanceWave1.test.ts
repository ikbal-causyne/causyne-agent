import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  clearEnterprisePolicyCache,
  defaultSystemManagedPolicyPath,
  discoverPolicyPaths,
  evaluateEnterprisePolicy,
  evaluateMcpServerPolicy,
  evaluateProviderModelPolicy,
  getEnterpriseGovernanceControls,
  loadEnterprisePolicy
} from '../src/enterprisePolicy.js';
import { createProvider } from '../src/providers/factory.js';
import { resolveOsSandboxMode } from '../src/tools/osSandbox.js';
import { isAllowedSkybridgeOrigin } from '../src/web/server/security.js';
import { Sandbox } from '../src/sandbox.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { redactPrivateAndSecrets } from '../src/memory/episodicStore.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('discoverPolicyPaths always keeps OS-managed system path first even when CAUSYNE_MANAGED_POLICY_FILE is set', () => {
  const dir = makeTempDir('causyne-mdm-order-');
  try {
    const fakeManaged = path.join(dir, 'user-override.json');
    const paths = discoverPolicyPaths(dir, {
      CAUSYNE_MANAGED_POLICY_FILE: fakeManaged,
      CAUSYNE_HOME: dir
    });
    assert.equal(paths[0], path.resolve(defaultSystemManagedPolicyPath({})));
    assert.equal(paths[1], path.resolve(fakeManaged));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lower-tier workspace allow:* cannot weaken upper-tier defaultEffect ask or deny', () => {
  clearEnterprisePolicyCache();
  const root = makeTempDir('causyne-tier-precedence-');
  try {
    const managedPath = path.join(root, 'managed-policy.json');
    const homeDir = path.join(root, 'home');
    const wsDir = path.join(root, 'ws');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    fs.writeFileSync(managedPath, JSON.stringify({
      version: 1,
      defaultEffect: 'deny',
      tools: { allow: ['fs_read'] }
    }), 'utf8');
    fs.writeFileSync(path.join(wsDir, 'causyne.policy.json'), JSON.stringify({
      version: 1,
      tools: { allow: ['*'] }
    }), 'utf8');

    const env = { CAUSYNE_MANAGED_POLICY_FILE: managedPath, CAUSYNE_HOME: homeDir };
    const loaded = loadEnterprisePolicy(wsDir, env);
    assert.equal(loaded.error, null);

    const sysRunVerdict = evaluateEnterprisePolicy({ tool: 'sysRun', args: { command: 'echo hi' }, workspaceRoot: wsDir, env }, loaded);
    assert.equal(sysRunVerdict.effect, 'deny');

    const fsReadVerdict = evaluateEnterprisePolicy({ tool: 'fs_read', args: { path: 'README.md' }, workspaceRoot: wsDir, env }, loaded);
    assert.equal(fsReadVerdict.effect, 'allow');

    // Now test managed defaultEffect: "ask" cannot be weakened to "allow" by workspace
    fs.writeFileSync(managedPath, JSON.stringify({
      version: 1,
      defaultEffect: 'ask',
      tools: { allow: ['fs_read'] }
    }), 'utf8');
    clearEnterprisePolicyCache();
    const askLoaded = loadEnterprisePolicy(wsDir, env);
    const askVerdict = evaluateEnterprisePolicy({ tool: 'sysRun', args: { command: 'echo hi' }, workspaceRoot: wsDir, env }, askLoaded);
    assert.equal(askVerdict.effect, 'ask');
  } finally {
    clearEnterprisePolicyCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('managed policy enforces providers/models allowlist, MCP server deny, bypass lock, OS sandbox floor, and web origin lock', () => {
  clearEnterprisePolicyCache();
  const root = makeTempDir('causyne-enterprise-locks-');
  const prevManaged = process.env.CAUSYNE_MANAGED_POLICY_FILE;
  try {
    const managedPath = path.join(root, 'managed.json');
    const homeDir = path.join(root, 'home');
    const wsDir = path.join(root, 'ws');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    fs.writeFileSync(managedPath, JSON.stringify({
      version: 1,
      providers: { allow: ['openai', 'bedrock'], deny: ['deepseek'] },
      models: { allow: ['gpt-5*', 'anthropic.claude*'], deny: ['*preview*'] },
      mcpServers: { deny: ['untrusted-*'], allow: ['corp-jira'] },
      disableBypassPermissions: true,
      minOsSandboxMode: 'strict',
      disallowSandboxNetwork: true,
      disableRemoteWebOrigins: true,
      budget: { maxCostUsd: 25, maxTokensPerTask: 100000, hardStop: true },
      updatePolicy: { disabled: true, pinnedVersion: '1.20.142', requireProvenance: true }
    }), 'utf8');

    const env = { CAUSYNE_MANAGED_POLICY_FILE: managedPath, CAUSYNE_HOME: homeDir };
    const loaded = loadEnterprisePolicy(wsDir, env);
    assert.equal(loaded.error, null);

    // Provider & model policy
    assert.equal(evaluateProviderModelPolicy({ provider: 'openai', model: 'gpt-5.4', workspaceRoot: wsDir, env }, loaded).effect, 'allow');
    assert.equal(evaluateProviderModelPolicy({ provider: 'deepseek', model: 'deepseek-chat', workspaceRoot: wsDir, env }, loaded).effect, 'deny');
    assert.equal(evaluateProviderModelPolicy({ provider: 'openrouter', model: 'gpt-5.4', workspaceRoot: wsDir, env }, loaded).effect, 'deny');
    assert.equal(evaluateProviderModelPolicy({ provider: 'openai', model: 'gpt-5-preview', workspaceRoot: wsDir, env }, loaded).effect, 'deny');

    // createProvider fails closed when enterprise policy blocks provider
    process.env.CAUSYNE_MANAGED_POLICY_FILE = managedPath;
    clearEnterprisePolicyCache();
    assert.throws(
      () => createProvider({ provider: 'deepseek', apiKey: 'test-key', model: 'deepseek-chat', workspaceRoot: wsDir } as any),
      /enterprise policy/i
    );

    // MCP pre-spawn policy
    assert.equal(evaluateMcpServerPolicy('untrusted-fs', wsDir, env, loaded).effect, 'deny');
    assert.equal(evaluateMcpServerPolicy('corp-jira', wsDir, env, loaded).effect, 'allow');

    // OS sandbox floor overrides CAUSYNE_OS_SANDBOX=off and CAUSYNE_OS_SANDBOX_NETWORK=1
    const osMode = resolveOsSandboxMode({
      ...env,
      CAUSYNE_OS_SANDBOX: 'off',
      CAUSYNE_OS_SANDBOX_NETWORK: '1'
    }, 'off', wsDir);
    assert.equal(osMode.mode, 'workspace-write');
    assert.equal(osMode.strict, true);
    assert.equal(osMode.allowNetwork, false);

    // Sandbox disables full-access bypass
    const sandbox = new Sandbox({ workspaceRoot: wsDir, permissionPreset: 'full-access' });
    assert.equal(sandbox.grantAllAccess, false);
    assert.equal(sandbox.permissionPreset, 'workspace-write');

    // Skybridge remote origin lockdown
    const controls = getEnterpriseGovernanceControls(wsDir, env, loaded);
    assert.equal(controls.disableRemoteWebOrigins, true);
    assert.equal(controls.budget?.maxCostUsd, 25);
    assert.equal(controls.updatePolicy?.disabled, true);
    assert.equal(controls.updatePolicy?.pinnedVersion, '1.20.142');
    assert.equal(isAllowedSkybridgeOrigin('https://causyne.com', 43123, [], { allowRemoteOrigins: !controls.disableRemoteWebOrigins }), false);
    assert.equal(isAllowedSkybridgeOrigin('http://127.0.0.1:43123', 43123, [], { allowRemoteOrigins: !controls.disableRemoteWebOrigins }), true);
  } finally {
    if (prevManaged === undefined) delete process.env.CAUSYNE_MANAGED_POLICY_FILE;
    else process.env.CAUSYNE_MANAGED_POLICY_FILE = prevManaged;
    clearEnterprisePolicyCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('config encrypts mcpServers headers and env at rest and transparently decrypts on load', () => {
  const prevHome = process.env.CAUSYNE_HOME;
  const prevKeychain = process.env.CAUSYNE_KEYCHAIN;
  const tempHome = makeTempDir('causyne-mcp-vault-');
  try {
    process.env.CAUSYNE_HOME = tempHome;
    process.env.CAUSYNE_KEYCHAIN = 'off';

    saveConfig({
      provider: 'openai',
      model: 'gpt-5.4',
      mcpServers: {
        corp: {
          transport: 'http',
          url: 'https://mcp.corp.example/v1',
          headers: { Authorization: 'Bearer super-secret-mcp-token-12345' },
          env: { CORP_API_SECRET: 'top-secret-env-value-98765' }
        }
      }
    });

    const rawOnDisk = fs.readFileSync(path.join(tempHome, 'config.json'), 'utf8');
    assert.equal(rawOnDisk.includes('super-secret-mcp-token-12345'), false);
    assert.equal(rawOnDisk.includes('top-secret-env-value-98765'), false);

    const loaded = loadConfig();
    assert.equal(loaded.mcpServers.corp.headers.Authorization, 'Bearer super-secret-mcp-token-12345');
    assert.equal(loaded.mcpServers.corp.env.CORP_API_SECRET, 'top-secret-env-value-98765');
  } finally {
    if (prevHome === undefined) delete process.env.CAUSYNE_HOME;
    else process.env.CAUSYNE_HOME = prevHome;
    if (prevKeychain === undefined) delete process.env.CAUSYNE_KEYCHAIN;
    else process.env.CAUSYNE_KEYCHAIN = prevKeychain;
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('redactPrivateAndSecrets handles nested and unclosed <private> blocks safely', () => {
  const nested = 'public <private>outer <private>inner</private> tail</private> after';
  assert.equal(redactPrivateAndSecrets(nested), 'public [REDACTED_PRIVATE] after');

  const unclosed = 'visible <private>leaked secret without closing tag';
  assert.equal(redactPrivateAndSecrets(unclosed), 'visible [REDACTED_PRIVATE]');
});

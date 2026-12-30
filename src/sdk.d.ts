/**
 * Public TypeScript declarations for @causyne/agent / @causyne/agent/sdk.
 * Self-contained public API contract with zero internal module leakage.
 */

export type SdkPermissionMode = 'read-only' | 'workspace-write' | 'full-access';

export interface SdkToolRecord {
  tool: string;
  status: 'started' | 'completed' | 'error';
  error?: string | undefined;
}

export interface SdkUsageSummary {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  totalTokens?: number | undefined;
  cachedTokens?: number | undefined;
  estimatedCostUsd?: number | undefined;
}

export interface SdkRunResult {
  ok: boolean;
  status: 'completed' | 'incomplete' | 'error';
  taskId: string;
  sessionId: string | null;
  provider: string;
  model: string;
  response: string;
  structuredOutput?: unknown;
  error: string | null;
  steps: number;
  toolCalls: SdkToolRecord[];
  usage: SdkUsageSummary | null;
  durationMs: number;
}

export interface SdkRunOptions {
  workspaceRoot?: string | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  variant?: string | undefined;
  permissionMode?: SdkPermissionMode | undefined;
  maxTurns?: number | undefined;
  maxTokens?: number | undefined;
  maxBudgetUsd?: number | undefined;
  timeoutMs?: number | undefined;
  jsonSchema?: string | Record<string, unknown> | undefined;
  sessionId?: string | undefined;
  resumeSession?: boolean | undefined;
  loopFactory?: ((sink: unknown, taskId: string, prompt: string) => unknown) | undefined;
}

export type SdkStreamEvent =
  | { type: 'start'; taskId: string; provider: string; model: string }
  | { type: 'delta'; text: string }
  | { type: 'message'; role: 'assistant'; text: string }
  | { type: 'tool_call'; tool: string }
  | { type: 'tool_result'; tool: string; ok: boolean; error?: string | undefined }
  | ({ type: 'usage' } & SdkUsageSummary)
  | { type: 'error'; message: string }
  | ({ type: 'result' } & SdkRunResult);

export type EnterprisePolicyEffect = 'allow' | 'ask' | 'deny';
export type EnterprisePolicyDecisionEffect = EnterprisePolicyEffect | 'none';

export interface PolicyRuleBucket {
  allow: string[];
  ask: string[];
  deny: string[];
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
  minOsSandboxMode: 'off' | 'workspace-write' | 'strict' | 'read-only' | 'read-only-strict' | null;
  disallowSandboxNetwork: boolean;
  disableRemoteWebOrigins: boolean;
  budget: {
    maxCostUsd?: number | undefined;
    maxTokensPerTask?: number | undefined;
    maxTokensPerDay?: number | undefined;
    hardStop?: boolean | undefined;
  } | null;
  updatePolicy: {
    disabled?: boolean | undefined;
    pinnedVersion?: string | undefined;
    registryUrl?: string | undefined;
    requireProvenance?: boolean | undefined;
  } | null;
}

export interface EnterpriseLicensePayload {
  version: 1;
  licenseId: string;
  orgId: string;
  orgName: string;
  tier: 'enterprise' | 'advanced' | 'pro' | 'starter';
  seats: number;
  issuedAt: string;
  expiresAt: string;
  offlineOnly?: boolean | undefined;
  features?: string[] | undefined;
}

export interface EnterpriseLicenseCheckResult {
  found: boolean;
  valid: boolean;
  sourcePath: string | null;
  license: EnterpriseLicensePayload | null;
  error: string | null;
}

export interface CorporateNetworkDiagnostic {
  proxyConfigured: boolean;
  httpProxyRedacted: string | null;
  httpsProxyRedacted: string | null;
  noProxy: string | null;
  customCaPath: string | null;
  customCaLoaded: boolean;
  mtlsConfigured: boolean;
}

export interface OtlpConfig {
  enabled: boolean;
  tracesEndpoint: string | null;
  metricsEndpoint: string | null;
  headers: Record<string, string>;
  serviceName: string;
  costCenter: string | null;
  orgId: string | null;
}

export type AuditExportFormat = 'jsonl' | 'csv' | 'ocsf' | 'cef';

export interface AuditLogContext {
  actor?: string | undefined;
  sessionId?: string | undefined;
  workspace?: string | undefined;
  provider?: string | undefined;
  costCenter?: string | undefined;
  orgId?: string | undefined;
}

export declare function runTask(prompt: string, options?: SdkRunOptions): Promise<SdkRunResult>;
export declare function streamTask(prompt: string, options?: SdkRunOptions): AsyncGenerator<SdkStreamEvent, SdkRunResult, void>;

export declare class CausyneAgent {
  constructor(defaults?: SdkRunOptions);
  run(prompt: string, overrides?: SdkRunOptions): Promise<SdkRunResult>;
  stream(prompt: string, overrides?: SdkRunOptions): AsyncGenerator<SdkStreamEvent, SdkRunResult, void>;
}

export declare function evaluateEnterprisePolicy(input: {
  tool: string;
  args?: Record<string, unknown> | undefined;
  workspaceRoot?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}): EnterprisePolicyEvaluation;

export declare function evaluateProviderModelPolicy(input: {
  provider?: string | undefined;
  model?: string | undefined;
  workspaceRoot?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}): EnterprisePolicyEvaluation;

export declare function evaluateMcpServerPolicy(
  serverName: string,
  workspaceRoot?: string,
  env?: NodeJS.ProcessEnv
): EnterprisePolicyEvaluation;

export declare function getEnterpriseGovernanceControls(
  workspaceRoot?: string,
  env?: NodeJS.ProcessEnv
): EnterpriseGovernanceControls;

export declare function loadEnterprisePolicy(
  workspaceRoot?: string,
  env?: NodeJS.ProcessEnv
): {
  found: boolean;
  sourcePath: string | null;
  sourcePaths?: string[] | undefined;
  policy: Record<string, unknown> | null;
  error: string | null;
};

export declare function loadActiveEnterpriseLicense(options?: {
  stateRoot?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  publicKeyPem?: string | undefined;
  nowMs?: number | undefined;
}): EnterpriseLicenseCheckResult;

export declare function verifyEnterpriseLicenseData(
  rawText: string,
  options?: {
    publicKeyPem?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    nowMs?: number | undefined;
  }
): { valid: boolean; license: EnterpriseLicensePayload | null; error: string | null };

export declare function buildRedactedSupportBundle(options?: {
  workspaceRoot?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}): Record<string, unknown>;

export declare function writeSupportBundle(
  outputPath?: string,
  options?: { workspaceRoot?: string | undefined; env?: NodeJS.ProcessEnv | undefined }
): { path: string; bundle: Record<string, unknown> };

export declare function diagnoseCorporateNetwork(env?: NodeJS.ProcessEnv): CorporateNetworkDiagnostic;
export declare function resolveOtlpConfig(env?: NodeJS.ProcessEnv): OtlpConfig;
export declare function getPackageVersion(): string;

export declare const defaultTelemetry: {
  flushOtlp(options?: { env?: NodeJS.ProcessEnv | undefined }): Promise<{ exportedTraces: number; exportedMetrics: number }>;
  getSummary(taskId?: string): Record<string, number>;
  clear(): void;
};

export declare const auditLog: {
  setContext(ctx: AuditLogContext | null | undefined): void;
  log(eventData: unknown): void;
  verifyAuditChain(options?: { days?: number | undefined }): {
    ok: boolean;
    filesChecked: number;
    entriesVerified: number;
    legacyEntries: number;
    errors: Array<{ file: string; line: number; reason: string }>;
  };
};

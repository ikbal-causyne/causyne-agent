/**
 * @file src/sdk.ts
 * Causyne Agent — Typed Enterprise Programmatic SDK (`@causyne/agent` / `@causyne/agent/sdk`)
 *
 * Provides first-class TypeScript/JavaScript embedding for CI/CD pipelines, IDE bridges,
 * automated PR review bots, internal developer platforms, and enterprise orchestrators.
 */

import { Writable } from 'node:stream';
import {
  runHeadlessTask,
  type HeadlessRunOptions,
  type HeadlessRunResult,
  type HeadlessToolRecord,
  type HeadlessUsageSummary
} from './headlessCli.js';
import {
  evaluateEnterprisePolicy,
  evaluateMcpServerPolicy,
  evaluateProviderModelPolicy,
  getEnterpriseGovernanceControls,
  loadEnterprisePolicy,
  type EnterpriseGovernanceControls,
  type EnterprisePolicyConfig,
  type EnterprisePolicyEvaluation,
  type LoadedEnterprisePolicy
} from './enterprisePolicy.js';
import {
  loadActiveEnterpriseLicense,
  verifyEnterpriseLicenseData,
  type EnterpriseLicenseCheckResult,
  type EnterpriseLicensePayload
} from './licensing/enterpriseLicense.js';
import {
  buildRedactedSupportBundle,
  writeSupportBundle,
  type RedactedSupportBundle
} from './diagnostics/supportBundle.js';
import {
  diagnoseCorporateNetwork,
  type CorporateNetworkDiagnostic
} from './providers/corporateNetwork.js';
import {
  defaultTelemetry,
  resolveOtlpConfig,
  type OtlpConfig,
  type TurnTelemetryRecord
} from './infra/telemetry.js';
import { auditLog, type AuditLogContext, type AuditExportFormat } from './auditLog.js';
import { getPackageVersion } from './version.js';

export type SdkPermissionMode = 'read-only' | 'workspace-write' | 'full-access';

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
  loopFactory?: HeadlessRunOptions['loopFactory'] | undefined;
}

export type SdkStreamEvent =
  | { type: 'start'; taskId: string; provider: string; model: string }
  | { type: 'delta'; text: string }
  | { type: 'message'; role: 'assistant'; text: string }
  | { type: 'tool_call'; tool: string }
  | { type: 'tool_result'; tool: string; ok: boolean; error?: string | undefined }
  | { type: 'usage'; inputTokens?: number | undefined; outputTokens?: number | undefined; totalTokens?: number | undefined; cachedTokens?: number | undefined; estimatedCostUsd?: number | undefined }
  | { type: 'error'; message: string }
  | ({ type: 'result' } & HeadlessRunResult);

export type SdkRunResult = HeadlessRunResult;
export type SdkToolRecord = HeadlessToolRecord;
export type SdkUsageSummary = HeadlessUsageSummary;

/**
 * Execute a single governed Causyne Agent task programmatically and return a typed result.
 */
export async function runTask(prompt: string, options: SdkRunOptions = {}): Promise<SdkRunResult> {
  const sinkBuf: string[] = [];
  const captureOut = new Writable({
    write(chunk, _enc, cb) {
      sinkBuf.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      cb();
    }
  });
  const captureErr = new Writable({
    write(_chunk, _enc, cb) { cb(); }
  });
  const jsonSchemaStr = typeof options.jsonSchema === 'object' && options.jsonSchema !== null
    ? JSON.stringify(options.jsonSchema)
    : options.jsonSchema;

  return runHeadlessTask(prompt, {
    outputFormat: 'json',
    workspaceRoot: options.workspaceRoot,
    provider: options.provider,
    model: options.model,
    variant: options.variant,
    permissionMode: options.permissionMode,
    maxTurns: options.maxTurns,
    maxTokens: options.maxTokens,
    maxBudgetUsd: options.maxBudgetUsd,
    timeoutMs: options.timeoutMs,
    jsonSchema: jsonSchemaStr,
    sessionId: options.sessionId,
    resumeSession: options.resumeSession,
    loopFactory: options.loopFactory,
    stdout: captureOut as unknown as NodeJS.WriteStream,
    stderr: captureErr as unknown as NodeJS.WriteStream
  });
}

/**
 * Stream typed NDJSON events (`start`, `chunk`, `reasoning`, `tool`, `usage`, `error`, `result`)
 * from a governed Causyne Agent execution as an AsyncGenerator.
 */
export async function* streamTask(
  prompt: string,
  options: SdkRunOptions = {}
): AsyncGenerator<SdkStreamEvent, SdkRunResult, void> {
  const queue: SdkStreamEvent[] = [];
  let notify: (() => void) | null = null;
  let finished = false;
  let finalResult: SdkRunResult | null = null;
  let lineBuffer = '';

  const pushEvent = (ev: SdkStreamEvent): void => {
    queue.push(ev);
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };

  const streamOut = new Writable({
    write(chunk, _enc, cb) {
      lineBuffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      let nl: number;
      while ((nl = lineBuffer.indexOf('\n')) !== -1) {
        const line = lineBuffer.slice(0, nl).trim();
        lineBuffer = lineBuffer.slice(nl + 1);
        if (!line) continue;
        try {
          pushEvent(JSON.parse(line) as SdkStreamEvent);
        } catch {
          // ignore malformed event line
        }
      }
      cb();
    }
  });
  const streamErr = new Writable({
    write(_chunk, _enc, cb) { cb(); }
  });

  const jsonSchemaStr = typeof options.jsonSchema === 'object' && options.jsonSchema !== null
    ? JSON.stringify(options.jsonSchema)
    : options.jsonSchema;

  const taskPromise = runHeadlessTask(prompt, {
    outputFormat: 'stream-json',
    workspaceRoot: options.workspaceRoot,
    provider: options.provider,
    model: options.model,
    variant: options.variant,
    permissionMode: options.permissionMode,
    maxTurns: options.maxTurns,
    maxTokens: options.maxTokens,
    maxBudgetUsd: options.maxBudgetUsd,
    timeoutMs: options.timeoutMs,
    jsonSchema: jsonSchemaStr,
    sessionId: options.sessionId,
    resumeSession: options.resumeSession,
    loopFactory: options.loopFactory,
    stdout: streamOut as unknown as NodeJS.WriteStream,
    stderr: streamErr as unknown as NodeJS.WriteStream
  }).then((res) => {
    finalResult = res;
    finished = true;
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
    return res;
  });

  while (!finished || queue.length > 0) {
    if (queue.length > 0) {
      yield queue.shift()!;
      continue;
    }
    await new Promise<void>((resolve) => {
      notify = resolve;
    });
  }

  return finalResult ?? await taskPromise;
}

/**
 * Reusable configured Causyne Agent SDK client for multi-task applications.
 */
export class CausyneAgent {
  private readonly defaults: SdkRunOptions;

  constructor(defaults: SdkRunOptions = {}) {
    this.defaults = { ...defaults };
  }

  run(prompt: string, overrides: SdkRunOptions = {}): Promise<SdkRunResult> {
    return runTask(prompt, { ...this.defaults, ...overrides });
  }

  stream(prompt: string, overrides: SdkRunOptions = {}): AsyncGenerator<SdkStreamEvent, SdkRunResult, void> {
    return streamTask(prompt, { ...this.defaults, ...overrides });
  }
}

export {
  evaluateEnterprisePolicy,
  evaluateMcpServerPolicy,
  evaluateProviderModelPolicy,
  getEnterpriseGovernanceControls,
  loadEnterprisePolicy,
  loadActiveEnterpriseLicense,
  verifyEnterpriseLicenseData,
  buildRedactedSupportBundle,
  writeSupportBundle,
  diagnoseCorporateNetwork,
  defaultTelemetry,
  resolveOtlpConfig,
  auditLog,
  getPackageVersion,
  type EnterpriseGovernanceControls,
  type EnterprisePolicyConfig,
  type EnterprisePolicyEvaluation,
  type LoadedEnterprisePolicy,
  type EnterpriseLicenseCheckResult,
  type EnterpriseLicensePayload,
  type RedactedSupportBundle,
  type CorporateNetworkDiagnostic,
  type OtlpConfig,
  type TurnTelemetryRecord,
  type AuditLogContext,
  type AuditExportFormat
};

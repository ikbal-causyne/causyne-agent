/**
 * @file src/sdk.ts
 * Causyne Agent — Typed Enterprise Programmatic SDK (`@causyne/agent` / `@causyne/agent/sdk`)
 *
 * Provides first-class TypeScript/JavaScript embedding for CI/CD pipelines, IDE bridges,
 * automated PR review bots, internal developer platforms, and enterprise orchestrators.
 */
import { Writable } from 'node:stream';
import { runHeadlessTask } from './headlessCli.js';
import { evaluateEnterprisePolicy, evaluateMcpServerPolicy, evaluateProviderModelPolicy, getEnterpriseGovernanceControls, loadEnterprisePolicy } from './enterprisePolicy.js';
import { loadActiveEnterpriseLicense, verifyEnterpriseLicenseData } from './licensing/enterpriseLicense.js';
import { buildRedactedSupportBundle, writeSupportBundle } from './diagnostics/supportBundle.js';
import { diagnoseCorporateNetwork } from './providers/corporateNetwork.js';
import { defaultTelemetry, resolveOtlpConfig } from './infra/telemetry.js';
import { auditLog } from './auditLog.js';
import { getPackageVersion } from './version.js';
/**
 * Execute a single governed Causyne Agent task programmatically and return a typed result.
 */
export async function runTask(prompt, options = {}) {
    const sinkBuf = [];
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
        stdout: captureOut,
        stderr: captureErr
    });
}
/**
 * Stream typed NDJSON events (`start`, `chunk`, `reasoning`, `tool`, `usage`, `error`, `result`)
 * from a governed Causyne Agent execution as an AsyncGenerator.
 */
export async function* streamTask(prompt, options = {}) {
    const queue = [];
    let notify = null;
    let finished = false;
    let finalResult = null;
    let lineBuffer = '';
    const pushEvent = (ev) => {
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
            let nl;
            while ((nl = lineBuffer.indexOf('\n')) !== -1) {
                const line = lineBuffer.slice(0, nl).trim();
                lineBuffer = lineBuffer.slice(nl + 1);
                if (!line)
                    continue;
                try {
                    pushEvent(JSON.parse(line));
                }
                catch {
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
        stdout: streamOut,
        stderr: streamErr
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
            yield queue.shift();
            continue;
        }
        await new Promise((resolve) => {
            notify = resolve;
        });
    }
    return finalResult ?? await taskPromise;
}
/**
 * Reusable configured Causyne Agent SDK client for multi-task applications.
 */
export class CausyneAgent {
    defaults;
    constructor(defaults = {}) {
        this.defaults = { ...defaults };
    }
    run(prompt, overrides = {}) {
        return runTask(prompt, { ...this.defaults, ...overrides });
    }
    stream(prompt, overrides = {}) {
        return streamTask(prompt, { ...this.defaults, ...overrides });
    }
}
export { evaluateEnterprisePolicy, evaluateMcpServerPolicy, evaluateProviderModelPolicy, getEnterpriseGovernanceControls, loadEnterprisePolicy, loadActiveEnterpriseLicense, verifyEnterpriseLicenseData, buildRedactedSupportBundle, writeSupportBundle, diagnoseCorporateNetwork, defaultTelemetry, resolveOtlpConfig, auditLog, getPackageVersion };

/**
 * @file src/infra/telemetry.ts
 * Causyne Agent — Zero-Dependency OpenTelemetry (OTLP/HTTP JSON) Turn, Tool & Policy Telemetry
 *
 * Tracks per-turn tokens, cache hits, cost, tool spans, and enterprise policy denials,
 * and exports standard OTLP/HTTP JSON (`resourceSpans` + `resourceMetrics`) when
 * `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `_METRICS_ENDPOINT`)
 * is configured. Never ships external OTel SDK bloat; routes cleanly through `corporateFetch`.
 */

import crypto from 'node:crypto';
import os from 'node:os';
import { corporateFetch } from '../providers/corporateNetwork.js';
import { getPackageVersion } from '../version.js';

export interface TurnTelemetryRecord {
  sessionId: string;
  taskId: string;
  turnIndex: number;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  noncachedTokens: number;
  costUsd?: number | undefined;
  durationMs: number;
  planCacheHit: boolean;
  toolOutputTruncatedCount: number;
  historyCompactedChars: number;
  timestamp: number;
}

export interface ToolSpanRecord {
  sessionId: string;
  taskId: string;
  tool: string;
  status: 'ok' | 'error' | 'denied';
  durationMs: number;
  timestamp: number;
}

export interface PolicyDenialRecord {
  dimension: string;
  rule: string;
  tool?: string | undefined;
  provider?: string | undefined;
  timestamp: number;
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

const MAX_IN_MEMORY_RECORDS = 2000;
const OTLP_TIMEOUT_MS = 5000;

function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'string') return out;
  for (const pair of raw.split(',')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key && val && !/[\r\n\0]/.test(key) && !/[\r\n\0]/.test(val)) {
      out[key] = decodeURIComponent(val);
    }
  }
  return out;
}

function validateOtlpUrl(raw: string | undefined, defaultSuffix: string): string | null {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.protocol === 'http:') {
      const host = parsed.hostname.toLowerCase();
      const isLocal = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
      if (!isLocal) return null;
    }
    const base = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    if (base.endsWith('/v1/traces') || base.endsWith('/v1/metrics')) return base;
    return `${base}${defaultSuffix}`;
  } catch {
    return null;
  }
}

export function resolveOtlpConfig(env: NodeJS.ProcessEnv = process.env): OtlpConfig {
  const disabled = env.OTEL_SDK_DISABLED === 'true' || env.CAUSYNE_OTEL_ENABLED === '0' || env.CAUSYNE_OTEL_ENABLED === 'false';
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const tracesEndpoint = disabled ? null : (validateOtlpUrl(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, '/v1/traces') ?? validateOtlpUrl(base, '/v1/traces'));
  const metricsEndpoint = disabled ? null : (validateOtlpUrl(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, '/v1/metrics') ?? validateOtlpUrl(base, '/v1/metrics'));
  const enabled = !disabled && Boolean(tracesEndpoint || metricsEndpoint);
  return {
    enabled,
    tracesEndpoint,
    metricsEndpoint,
    headers: parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
    serviceName: (env.OTEL_SERVICE_NAME || 'causyne-agent').trim(),
    costCenter: env.CAUSYNE_COST_CENTER?.trim() || null,
    orgId: env.CAUSYNE_ORG_ID?.trim() || null
  };
}

function otlpAttr(key: string, value: string | number | boolean): Record<string, unknown> {
  if (typeof value === 'boolean') return { key, value: { boolValue: value } };
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? { key, value: { intValue: String(value) } }
      : { key, value: { doubleValue: value } };
  }
  return { key, value: { stringValue: value } };
}

function buildResourceAttributes(cfg: OtlpConfig): Array<Record<string, unknown>> {
  const attrs = [
    otlpAttr('service.name', cfg.serviceName),
    otlpAttr('service.version', getPackageVersion()),
    otlpAttr('host.arch', process.arch),
    otlpAttr('os.type', process.platform),
    otlpAttr('host.name', os.hostname())
  ];
  if (cfg.costCenter) attrs.push(otlpAttr('causyne.cost_center', cfg.costCenter));
  if (cfg.orgId) attrs.push(otlpAttr('causyne.org_id', cfg.orgId));
  return attrs;
}

export function buildOtlpTracesPayload(
  turns: readonly TurnTelemetryRecord[],
  toolSpans: readonly ToolSpanRecord[],
  cfg: OtlpConfig = resolveOtlpConfig()
): Record<string, unknown> {
  const spans: Array<Record<string, unknown>> = [];
  for (const r of turns) {
    const endNs = BigInt(r.timestamp) * 1_000_000n;
    const startNs = endNs - BigInt(Math.max(0, Math.floor(r.durationMs))) * 1_000_000n;
    spans.push({
      traceId: crypto.createHash('sha256').update(r.taskId || r.sessionId).digest('hex').slice(0, 32),
      spanId: crypto.randomBytes(8).toString('hex'),
      name: `causyne.turn.${r.provider || 'unknown'}`,
      kind: 3, // SPAN_KIND_CLIENT
      startTimeUnixNano: startNs.toString(),
      endTimeUnixNano: endNs.toString(),
      attributes: [
        otlpAttr('causyne.session_id', r.sessionId),
        otlpAttr('causyne.task_id', r.taskId),
        otlpAttr('causyne.turn_index', r.turnIndex),
        otlpAttr('gen_ai.system', r.provider),
        otlpAttr('gen_ai.request.model', r.model),
        otlpAttr('gen_ai.usage.input_tokens', r.promptTokens),
        otlpAttr('gen_ai.usage.output_tokens', r.completionTokens),
        otlpAttr('causyne.usage.cached_tokens', r.cachedPromptTokens),
        otlpAttr('causyne.plan_cache_hit', r.planCacheHit),
        ...(typeof r.costUsd === 'number' ? [otlpAttr('causyne.cost_usd', r.costUsd)] : [])
      ],
      status: { code: 1 }
    });
  }
  for (const s of toolSpans) {
    const endNs = BigInt(s.timestamp) * 1_000_000n;
    const startNs = endNs - BigInt(Math.max(0, Math.floor(s.durationMs))) * 1_000_000n;
    spans.push({
      traceId: crypto.createHash('sha256').update(s.taskId || s.sessionId).digest('hex').slice(0, 32),
      spanId: crypto.randomBytes(8).toString('hex'),
      name: `causyne.tool.${s.tool}`,
      kind: 1, // SPAN_KIND_INTERNAL
      startTimeUnixNano: startNs.toString(),
      endTimeUnixNano: endNs.toString(),
      attributes: [
        otlpAttr('causyne.session_id', s.sessionId),
        otlpAttr('causyne.task_id', s.taskId),
        otlpAttr('causyne.tool.name', s.tool),
        otlpAttr('causyne.tool.status', s.status)
      ],
      status: { code: s.status === 'ok' ? 1 : 2 }
    });
  }
  return {
    resourceSpans: [{
      resource: { attributes: buildResourceAttributes(cfg) },
      scopeSpans: [{
        scope: { name: 'causyne-agent', version: getPackageVersion() },
        spans
      }]
    }]
  };
}

export function buildOtlpMetricsPayload(
  turns: readonly TurnTelemetryRecord[],
  denials: readonly PolicyDenialRecord[],
  cfg: OtlpConfig = resolveOtlpConfig()
): Record<string, unknown> {
  const nowNs = (BigInt(Date.now()) * 1_000_000n).toString();
  const metrics: Array<Record<string, unknown>> = [];

  if (turns.length > 0) {
    const promptSum = turns.reduce((s, r) => s + r.promptTokens, 0);
    const completionSum = turns.reduce((s, r) => s + r.completionTokens, 0);
    const cachedSum = turns.reduce((s, r) => s + r.cachedPromptTokens, 0);
    const costSum = turns.reduce((s, r) => s + (r.costUsd || 0), 0);
    const durationSum = turns.reduce((s, r) => s + r.durationMs, 0);
    const last = turns[turns.length - 1]!;
    const attrs = [
      otlpAttr('gen_ai.system', last.provider),
      otlpAttr('gen_ai.request.model', last.model)
    ];

    metrics.push(
      {
        name: 'causyne.tokens.prompt',
        unit: '{token}',
        sum: {
          aggregationTemporality: 1,
          isMonotonic: true,
          dataPoints: [{ timeUnixNano: nowNs, asInt: String(promptSum), attributes: attrs }]
        }
      },
      {
        name: 'causyne.tokens.completion',
        unit: '{token}',
        sum: {
          aggregationTemporality: 1,
          isMonotonic: true,
          dataPoints: [{ timeUnixNano: nowNs, asInt: String(completionSum), attributes: attrs }]
        }
      },
      {
        name: 'causyne.tokens.cached',
        unit: '{token}',
        sum: {
          aggregationTemporality: 1,
          isMonotonic: true,
          dataPoints: [{ timeUnixNano: nowNs, asInt: String(cachedSum), attributes: attrs }]
        }
      },
      {
        name: 'causyne.turn.duration_ms',
        unit: 'ms',
        sum: {
          aggregationTemporality: 1,
          isMonotonic: true,
          dataPoints: [{ timeUnixNano: nowNs, asDouble: durationSum, attributes: attrs }]
        }
      },
      {
        name: 'causyne.cost.usd',
        unit: 'USD',
        sum: {
          aggregationTemporality: 1,
          isMonotonic: true,
          dataPoints: [{ timeUnixNano: nowNs, asDouble: costSum, attributes: attrs }]
        }
      }
    );
  }

  if (denials.length > 0) {
    metrics.push({
      name: 'causyne.policy.denials',
      unit: '{denial}',
      sum: {
        aggregationTemporality: 1,
        isMonotonic: true,
        dataPoints: [{
          timeUnixNano: nowNs,
          asInt: String(denials.length),
          attributes: [otlpAttr('causyne.policy.dimension', denials[denials.length - 1]!.dimension)]
        }]
      }
    });
  }

  return {
    resourceMetrics: [{
      resource: { attributes: buildResourceAttributes(cfg) },
      scopeMetrics: [{
        scope: { name: 'causyne-agent', version: getPackageVersion() },
        metrics
      }]
    }]
  };
}

export class TelemetryCollector {
  private records: TurnTelemetryRecord[] = [];
  private pendingTurns: TurnTelemetryRecord[] = [];
  private pendingToolSpans: ToolSpanRecord[] = [];
  private pendingDenials: PolicyDenialRecord[] = [];

  public recordTurn(record: Omit<TurnTelemetryRecord, 'timestamp'>): TurnTelemetryRecord {
    const fullRecord: TurnTelemetryRecord = {
      ...record,
      timestamp: Date.now()
    };
    this.records.push(fullRecord);
    if (this.records.length > MAX_IN_MEMORY_RECORDS) {
      this.records.splice(0, this.records.length - MAX_IN_MEMORY_RECORDS);
    }
    this.pendingTurns.push(fullRecord);
    if (resolveOtlpConfig().enabled && this.pendingTurns.length >= 1) {
      void this.flushOtlp().catch(() => {});
    }
    return fullRecord;
  }

  public recordToolSpan(span: Omit<ToolSpanRecord, 'timestamp'>): ToolSpanRecord {
    const full: ToolSpanRecord = { ...span, timestamp: Date.now() };
    this.pendingToolSpans.push(full);
    if (this.pendingToolSpans.length > MAX_IN_MEMORY_RECORDS) {
      this.pendingToolSpans.splice(0, this.pendingToolSpans.length - MAX_IN_MEMORY_RECORDS);
    }
    return full;
  }

  public recordPolicyDenial(denial: Omit<PolicyDenialRecord, 'timestamp'>): PolicyDenialRecord {
    const full: PolicyDenialRecord = { ...denial, timestamp: Date.now() };
    this.pendingDenials.push(full);
    if (resolveOtlpConfig().enabled) {
      void this.flushOtlp().catch(() => {});
    }
    return full;
  }

  public async flushOtlp(options?: {
    env?: NodeJS.ProcessEnv | undefined;
    fetchFn?: typeof corporateFetch | undefined;
  }): Promise<{ exportedTraces: number; exportedMetrics: number }> {
    const cfg = resolveOtlpConfig(options?.env);
    if (!cfg.enabled) {
      return { exportedTraces: 0, exportedMetrics: 0 };
    }
    const turns = this.pendingTurns.splice(0, this.pendingTurns.length);
    const toolSpans = this.pendingToolSpans.splice(0, this.pendingToolSpans.length);
    const denials = this.pendingDenials.splice(0, this.pendingDenials.length);
    if (turns.length === 0 && toolSpans.length === 0 && denials.length === 0) {
      return { exportedTraces: 0, exportedMetrics: 0 };
    }

    const doFetch = options?.fetchFn ?? corporateFetch;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...cfg.headers
    };

    let exportedTraces = 0;
    let exportedMetrics = 0;

    if (cfg.tracesEndpoint && (turns.length > 0 || toolSpans.length > 0)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), OTLP_TIMEOUT_MS);
      timer.unref?.();
      try {
        const res = await doFetch(cfg.tracesEndpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(buildOtlpTracesPayload(turns, toolSpans, cfg)),
          redirect: 'error',
          signal: controller.signal
        });
        if (res.ok) exportedTraces = turns.length + toolSpans.length;
      } catch {
        // Non-fatal telemetry failure
      } finally {
        clearTimeout(timer);
      }
    }

    if (cfg.metricsEndpoint && (turns.length > 0 || denials.length > 0)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), OTLP_TIMEOUT_MS);
      timer.unref?.();
      try {
        const res = await doFetch(cfg.metricsEndpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(buildOtlpMetricsPayload(turns, denials, cfg)),
          redirect: 'error',
          signal: controller.signal
        });
        if (res.ok) exportedMetrics = turns.length + denials.length;
      } catch {
        // Non-fatal telemetry failure
      } finally {
        clearTimeout(timer);
      }
    }

    return { exportedTraces, exportedMetrics };
  }

  public getRecordsForTask(taskId: string): readonly TurnTelemetryRecord[] {
    return this.records.filter(r => r.taskId === taskId);
  }

  public getSummary(taskId?: string): {
    totalPromptTokens: number;
    totalCompletionTokens: number;
    totalCachedPromptTokens: number;
    totalNoncachedTokens: number;
    totalCostUsd: number;
    totalDurationMs: number;
    turnCount: number;
  } {
    const active = taskId ? this.getRecordsForTask(taskId) : this.records;
    return {
      totalPromptTokens: active.reduce((sum, r) => sum + r.promptTokens, 0),
      totalCompletionTokens: active.reduce((sum, r) => sum + r.completionTokens, 0),
      totalCachedPromptTokens: active.reduce((sum, r) => sum + r.cachedPromptTokens, 0),
      totalNoncachedTokens: active.reduce((sum, r) => sum + r.noncachedTokens, 0),
      totalCostUsd: active.reduce((sum, r) => sum + (r.costUsd || 0), 0),
      totalDurationMs: active.reduce((sum, r) => sum + r.durationMs, 0),
      turnCount: active.length
    };
  }

  public clear(): void {
    this.records = [];
    this.pendingTurns = [];
    this.pendingToolSpans = [];
    this.pendingDenials = [];
  }
}

export const defaultTelemetry = new TelemetryCollector();

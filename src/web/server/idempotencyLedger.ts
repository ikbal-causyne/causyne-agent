import crypto from 'node:crypto';
import fs from 'node:fs';
import { atomicWriteFileSync } from '../../infra/atomicWriter.js';

export const SAFE_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;

export interface StoredIdempotencyRecord {
  readonly key: string;
  readonly payloadHash: string;
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export type IdempotencyLookupResult =
  | { kind: 'miss' }
  | { kind: 'in_flight' }
  | { kind: 'conflict' }
  | { kind: 'replay'; status: number; body: Record<string, unknown> };

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_LEDGER_ENTRIES = 2048;

export function extractIdempotencyKey(
  headerValue: string | string[] | undefined,
  bodyClientRequestId: unknown
): string | null {
  const fromHeader = typeof headerValue === 'string' ? headerValue.trim() : '';
  const fromBody = typeof bodyClientRequestId === 'string' ? bodyClientRequestId.trim() : '';
  const candidate = fromHeader || fromBody;
  if (!candidate || !SAFE_IDEMPOTENCY_KEY_RE.test(candidate)) return null;
  return candidate;
}

export function hashIdempotencyPayload(payload: unknown): string {
  const normalized = stableJson(payload);
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(',')}}`;
}

/**
 * Bounded exactly-once mutation ledger keyed by `(scope, clientRequestId)`.
 * Prevents duplicate sessions, prompts, forks, or checkpoint mutations when mobile/remote
 * clients retry after transient network drops.
 */
export class IdempotencyLedger {
  private readonly records = new Map<string, StoredIdempotencyRecord>();
  private readonly inFlight = new Map<string, string>();
  private readonly ttlMs: number;
  private readonly persistPath: string | null;

  constructor(options: { ttlMs?: number; persistPath?: string | null } = {}) {
    this.ttlMs = Math.max(60_000, options.ttlMs ?? DEFAULT_TTL_MS);
    this.persistPath = options.persistPath ?? null;
    if (this.persistPath) {
      this.loadFromDisk();
    }
  }

  private compositeKey(scope: string, clientKey: string): string {
    return `${scope}::${clientKey}`;
  }

  private pruneExpired(now: number): void {
    for (const [k, rec] of this.records) {
      if (rec.expiresAt <= now) {
        this.records.delete(k);
      }
    }
    while (this.records.size > MAX_LEDGER_ENTRIES) {
      const oldestKey = this.records.keys().next().value;
      if (!oldestKey) break;
      this.records.delete(oldestKey);
    }
  }

  public begin(scope: string, clientKey: string, payloadHash: string): IdempotencyLookupResult {
    const now = Date.now();
    this.pruneExpired(now);
    const fullKey = this.compositeKey(scope, clientKey);

    const existing = this.records.get(fullKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) return { kind: 'conflict' };
      return { kind: 'replay', status: existing.status, body: existing.body };
    }

    const activeHash = this.inFlight.get(fullKey);
    if (activeHash) {
      return activeHash === payloadHash ? { kind: 'in_flight' } : { kind: 'conflict' };
    }

    this.inFlight.set(fullKey, payloadHash);
    return { kind: 'miss' };
  }

  public commit(
    scope: string,
    clientKey: string,
    payloadHash: string,
    status: number,
    body: Record<string, unknown>
  ): void {
    const now = Date.now();
    const fullKey = this.compositeKey(scope, clientKey);
    this.inFlight.delete(fullKey);
    this.records.delete(fullKey);
    this.records.set(fullKey, {
      key: fullKey,
      payloadHash,
      status,
      body,
      createdAt: now,
      expiresAt: now + this.ttlMs
    });
    this.pruneExpired(now);
    this.flushToDisk();
  }

  public abort(scope: string, clientKey: string): void {
    const fullKey = this.compositeKey(scope, clientKey);
    this.inFlight.delete(fullKey);
  }

  private loadFromDisk(): void {
    if (!this.persistPath) return;
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const raw = fs.readFileSync(this.persistPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      const now = Date.now();
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Partial<StoredIdempotencyRecord>;
        if (
          typeof rec.key === 'string'
          && typeof rec.payloadHash === 'string'
          && typeof rec.status === 'number'
          && rec.body && typeof rec.body === 'object' && !Array.isArray(rec.body)
          && typeof rec.expiresAt === 'number'
          && rec.expiresAt > now
        ) {
          this.records.set(rec.key, {
            key: rec.key,
            payloadHash: rec.payloadHash,
            status: rec.status,
            body: rec.body as Record<string, unknown>,
            createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : now,
            expiresAt: rec.expiresAt
          });
        }
      }
      this.pruneExpired(now);
    } catch {
      // Corrupt or unreadable ledger starts fresh cleanly.
    }
  }

  private flushToDisk(): void {
    if (!this.persistPath) return;
    try {
      const payload = JSON.stringify([...this.records.values()]);
      atomicWriteFileSync(this.persistPath, payload, { mode: 0o600 });
    } catch {
      // Non-fatal persistence error; in-memory ledger remains active.
    }
  }
}

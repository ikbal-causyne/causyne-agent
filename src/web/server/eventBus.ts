import type http from 'node:http';
import { createBoundedStreamWriter } from './streamBackpressure.js';

export const SKYBRIDGE_EVENT_SCOPES = ['session', 'approval', 'workspace', 'terminal', 'browser', 'system'] as const;
export type SkybridgeEventScope = typeof SKYBRIDGE_EVENT_SCOPES[number];

export interface SkybridgeEventEnvelope {
  readonly seq: number;
  readonly ts: number;
  readonly scope: SkybridgeEventScope;
  readonly id: string;
  readonly event: Record<string, unknown>;
}

interface BufferedBusEvent {
  readonly envelope: SkybridgeEventEnvelope;
  readonly serialized: string;
  readonly bytes: number;
}

export interface AttachEventBusOptions {
  readonly afterSeq?: number | undefined;
  readonly scopes?: ReadonlySet<SkybridgeEventScope> | undefined;
  readonly format?: 'ndjson' | 'sse' | undefined;
}

const MAX_BUS_BUFFERED_EVENTS = 2000;
const MAX_BUS_BUFFERED_BYTES = 2 * 1024 * 1024;
const BUS_HEARTBEAT_MS = 15_000;
const VALID_SCOPES = new Set<SkybridgeEventScope>(SKYBRIDGE_EVENT_SCOPES);

export function parseEventScopes(raw: string | null): ReadonlySet<SkybridgeEventScope> | undefined {
  if (!raw || !raw.trim()) return undefined;
  const set = new Set<SkybridgeEventScope>();
  for (const part of raw.split(',')) {
    const clean = part.trim().toLowerCase() as SkybridgeEventScope;
    if (VALID_SCOPES.has(clean)) set.add(clean);
  }
  return set.size > 0 ? set : undefined;
}

export function parseAfterSeq(
  queryParam: string | null,
  lastEventIdHeader: string | string[] | undefined
): number | undefined {
  const raw = (queryParam && queryParam.trim())
    || (typeof lastEventIdHeader === 'string' ? lastEventIdHeader.trim() : '');
  if (!raw) return undefined;
  if (!/^\d{1,12}$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/**
 * Unified multiplexed event bus (`GET /api/v2/events`) with monotonic global sequence numbers,
 * oldest-evicting bounded ring buffer, `?afterSeq=` / `Last-Event-ID` catch-up + gap detection,
 * and per-socket backpressure protection.
 */
export class SkybridgeEventBus {
  private nextSeq = 1;
  private oldestBufferedSeq = 0;
  private bufferedBytes = 0;
  private readonly buffer: BufferedBusEvent[] = [];
  private readonly subscribers = new Set<(item: BufferedBusEvent) => void>();
  private readonly onPublish: ((envelope: SkybridgeEventEnvelope) => void) | undefined;

  constructor(onPublish?: (envelope: SkybridgeEventEnvelope) => void) {
    this.onPublish = onPublish;
  }

  public get latestSeq(): number {
    return this.nextSeq - 1;
  }

  public get oldestSeq(): number {
    return this.oldestBufferedSeq;
  }

  public get subscriberCount(): number {
    return this.subscribers.size;
  }

  public publish(
    scope: SkybridgeEventScope,
    id: string,
    event: Record<string, unknown>
  ): SkybridgeEventEnvelope {
    const seq = this.nextSeq++;
    const envelope: SkybridgeEventEnvelope = {
      seq,
      ts: Date.now(),
      scope,
      id,
      event
    };
    const serialized = JSON.stringify(envelope);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    const item: BufferedBusEvent = { envelope, serialized, bytes };

    // Evict oldest frames when ring limits are exceeded (never silently drop newest events).
    while (
      this.buffer.length > 0
      && (this.buffer.length >= MAX_BUS_BUFFERED_EVENTS || this.bufferedBytes + bytes > MAX_BUS_BUFFERED_BYTES)
    ) {
      const evicted = this.buffer.shift();
      if (evicted) this.bufferedBytes = Math.max(0, this.bufferedBytes - evicted.bytes);
    }
    if (bytes <= MAX_BUS_BUFFERED_BYTES) {
      this.buffer.push(item);
      this.bufferedBytes += bytes;
      this.oldestBufferedSeq = this.buffer[0]?.envelope.seq ?? seq;
    } else {
      this.oldestBufferedSeq = seq + 1;
    }

    for (const sub of [...this.subscribers]) {
      try {
        sub(item);
      } catch {
        // Isolate subscriber write failures.
      }
    }
    try {
      this.onPublish?.(envelope);
    } catch {
      // Keep event delivery independent of observers.
    }
    return envelope;
  }

  public attachStream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    options: AttachEventBusOptions = {}
  ): void {
    const format = options.format === 'sse' ? 'sse' : 'ndjson';
    const scopes = options.scopes;
    const afterSeq = options.afterSeq;

    req.setTimeout(0);
    res.setTimeout(0);
    try { req.socket?.setKeepAlive(true, BUS_HEARTBEAT_MS); } catch { /* ignore */ }
    res.statusCode = 200;
    res.setHeader(
      'Content-Type',
      format === 'sse'
        ? 'text/event-stream; charset=utf-8'
        : 'application/x-ndjson; charset=utf-8'
    );
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let detached = false;
    let heartbeat: NodeJS.Timeout | null = null;
    const detach = (): void => {
      if (detached) return;
      detached = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      this.subscribers.delete(onEvent);
      writer.dispose();
    };

    const writer = createBoundedStreamWriter(res, {
      onStallDestroy: detach
    });

    const emitFrame = (seq: number | null, serialized: string): boolean => {
      if (format === 'sse') {
        const prefix = seq !== null ? `id: ${seq}\n` : '';
        return writer.writeRaw(`${prefix}data: ${serialized}\n\n`);
      }
      return writer.writeLine(serialized);
    };

    const onEvent = (item: BufferedBusEvent): void => {
      if (scopes && !scopes.has(item.envelope.scope)) return;
      if (!emitFrame(item.envelope.seq, item.serialized)) {
        detach();
      }
    };

    res.on('close', detach);
    req.on('close', detach);

    const connectedPayload = JSON.stringify({
      type: 'connected',
      latestSeq: this.latestSeq,
      oldestAvailableSeq: this.oldestBufferedSeq,
      ts: Date.now()
    });
    if (!emitFrame(null, connectedPayload)) {
      detach();
      return;
    }

    if (typeof afterSeq === 'number') {
      if (this.oldestBufferedSeq > 0 && afterSeq < this.oldestBufferedSeq - 1) {
        const gapPayload = JSON.stringify({
          type: 'stream_gap',
          requestedAfterSeq: afterSeq,
          oldestAvailableSeq: this.oldestBufferedSeq,
          latestSeq: this.latestSeq,
          ts: Date.now()
        });
        if (!emitFrame(null, gapPayload)) {
          detach();
          return;
        }
      }
      for (const item of this.buffer) {
        if (item.envelope.seq <= afterSeq) continue;
        if (scopes && !scopes.has(item.envelope.scope)) continue;
        if (!emitFrame(item.envelope.seq, item.serialized)) {
          detach();
          return;
        }
      }
    }

    this.subscribers.add(onEvent);

    heartbeat = setInterval(() => {
      if (!writer.isAlive()) {
        detach();
        return;
      }
      const ok = format === 'sse'
        ? writer.writeRaw(`: heartbeat ${Date.now()}\n\n`)
        : writer.writeLine(JSON.stringify({ type: 'heartbeat', latestSeq: this.latestSeq, ts: Date.now() }));
      if (!ok) detach();
    }, BUS_HEARTBEAT_MS);
    heartbeat.unref?.();
  }

  public closeAll(): void {
    this.subscribers.clear();
  }
}

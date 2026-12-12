import { createBoundedStreamWriter } from './streamBackpressure.js';
export const SKYBRIDGE_EVENT_SCOPES = ['session', 'approval', 'workspace', 'terminal', 'browser', 'system'];
const MAX_BUS_BUFFERED_EVENTS = 2000;
const MAX_BUS_BUFFERED_BYTES = 2 * 1024 * 1024;
const BUS_HEARTBEAT_MS = 15_000;
const VALID_SCOPES = new Set(SKYBRIDGE_EVENT_SCOPES);
export function parseEventScopes(raw) {
    if (!raw || !raw.trim())
        return undefined;
    const set = new Set();
    for (const part of raw.split(',')) {
        const clean = part.trim().toLowerCase();
        if (VALID_SCOPES.has(clean))
            set.add(clean);
    }
    return set.size > 0 ? set : undefined;
}
export function parseAfterSeq(queryParam, lastEventIdHeader) {
    const raw = (queryParam && queryParam.trim())
        || (typeof lastEventIdHeader === 'string' ? lastEventIdHeader.trim() : '');
    if (!raw)
        return undefined;
    if (!/^\d{1,12}$/.test(raw))
        return undefined;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}
/**
 * Unified multiplexed event bus (`GET /api/v2/events`) with monotonic global sequence numbers,
 * oldest-evicting bounded ring buffer, `?afterSeq=` / `Last-Event-ID` catch-up + gap detection,
 * and per-socket backpressure protection.
 */
export class SkybridgeEventBus {
    nextSeq = 1;
    oldestBufferedSeq = 0;
    bufferedBytes = 0;
    buffer = [];
    subscribers = new Set();
    onPublish;
    constructor(onPublish) {
        this.onPublish = onPublish;
    }
    get latestSeq() {
        return this.nextSeq - 1;
    }
    get oldestSeq() {
        return this.oldestBufferedSeq;
    }
    get subscriberCount() {
        return this.subscribers.size;
    }
    publish(scope, id, event) {
        const seq = this.nextSeq++;
        const envelope = {
            seq,
            ts: Date.now(),
            scope,
            id,
            event
        };
        const serialized = JSON.stringify(envelope);
        const bytes = Buffer.byteLength(serialized, 'utf8');
        const item = { envelope, serialized, bytes };
        // Evict oldest frames when ring limits are exceeded (never silently drop newest events).
        while (this.buffer.length > 0
            && (this.buffer.length >= MAX_BUS_BUFFERED_EVENTS || this.bufferedBytes + bytes > MAX_BUS_BUFFERED_BYTES)) {
            const evicted = this.buffer.shift();
            if (evicted)
                this.bufferedBytes = Math.max(0, this.bufferedBytes - evicted.bytes);
        }
        if (bytes <= MAX_BUS_BUFFERED_BYTES) {
            this.buffer.push(item);
            this.bufferedBytes += bytes;
            this.oldestBufferedSeq = this.buffer[0]?.envelope.seq ?? seq;
        }
        else {
            this.oldestBufferedSeq = seq + 1;
        }
        for (const sub of [...this.subscribers]) {
            try {
                sub(item);
            }
            catch {
                // Isolate subscriber write failures.
            }
        }
        try {
            this.onPublish?.(envelope);
        }
        catch {
            // Keep event delivery independent of observers.
        }
        return envelope;
    }
    attachStream(req, res, options = {}) {
        const format = options.format === 'sse' ? 'sse' : 'ndjson';
        const scopes = options.scopes;
        const afterSeq = options.afterSeq;
        req.setTimeout(0);
        res.setTimeout(0);
        try {
            req.socket?.setKeepAlive(true, BUS_HEARTBEAT_MS);
        }
        catch { /* ignore */ }
        res.statusCode = 200;
        res.setHeader('Content-Type', format === 'sse'
            ? 'text/event-stream; charset=utf-8'
            : 'application/x-ndjson; charset=utf-8');
        res.setHeader('Transfer-Encoding', 'chunked');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
        let detached = false;
        let heartbeat = null;
        const detach = () => {
            if (detached)
                return;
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
        const emitFrame = (seq, serialized) => {
            if (format === 'sse') {
                const prefix = seq !== null ? `id: ${seq}\n` : '';
                return writer.writeRaw(`${prefix}data: ${serialized}\n\n`);
            }
            return writer.writeLine(serialized);
        };
        const onEvent = (item) => {
            if (scopes && !scopes.has(item.envelope.scope))
                return;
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
                if (item.envelope.seq <= afterSeq)
                    continue;
                if (scopes && !scopes.has(item.envelope.scope))
                    continue;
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
            if (!ok)
                detach();
        }, BUS_HEARTBEAT_MS);
        heartbeat.unref?.();
    }
    closeAll() {
        this.subscribers.clear();
    }
}

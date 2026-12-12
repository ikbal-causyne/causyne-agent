import http from 'node:http';
const REQUEST_HEADERS = new Set(['accept', 'content-type', 'idempotency-key', 'last-event-id']);
const RESPONSE_HEADERS = new Set(['cache-control', 'content-type', 'retry-after']);
export const MAX_REMOTE_HTTP_REQUEST_BYTES = 128 * 1024;
export const REMOTE_HTTP_CHUNK_BYTES = 16 * 1024;
const MAX_HTTP_RESPONSE_BYTES = 128 * 1024;
const SKYBRIDGE_TIMEOUT_MS = 30_000;
const STREAM_ACK_TIMEOUT_MS = 30_000;
export class RemoteHttpResponseTooLargeError extends Error {
}
export function isRemoteHttpId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{6,80}$/.test(value);
}
export function filterRemoteRequestHeaders(raw) {
    const headers = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return headers;
    for (const [key, value] of Object.entries(raw)) {
        const name = key.toLowerCase();
        if (REQUEST_HEADERS.has(name) && typeof value === 'string' && value.length <= 4096 && !/[\r\n\0]/.test(value)) {
            headers[name] = value;
        }
    }
    return headers;
}
export function filterRemoteResponseHeaders(raw) {
    const headers = {};
    for (const [key, value] of Object.entries(raw)) {
        const name = key.toLowerCase();
        if (RESPONSE_HEADERS.has(name) && typeof value === 'string' && value.length <= 4096)
            headers[name] = value;
    }
    return headers;
}
export function openSkybridgeResponse({ port, method, path, headers, body, signal }) {
    return new Promise((resolve, reject) => {
        const request = http.request({
            hostname: '127.0.0.1', port, method, path, headers, signal, timeout: SKYBRIDGE_TIMEOUT_MS
        }, resolve);
        request.on('error', reject);
        request.on('timeout', () => request.destroy(new Error('Skybridge response timed out')));
        request.end(body);
    });
}
export async function readSkybridgeBody(response) {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += data.length;
        if (bytes > MAX_HTTP_RESPONSE_BYTES)
            throw new RemoteHttpResponseTooLargeError();
        chunks.push(data);
    }
    return Buffer.concat(chunks, bytes).toString('utf8');
}
export async function sendRemoteHttpStream(response, reqId, operation, send) {
    const { signal } = operation.controller;
    let seq = 0;
    send({
        kind: 'http_stream_start', reqId, status: response.statusCode ?? 502,
        headers: filterRemoteResponseHeaders(response.headers)
    });
    try {
        for await (const chunk of response) {
            const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            for (let offset = 0; offset < data.length; offset += REMOTE_HTTP_CHUNK_BYTES) {
                signal.throwIfAborted();
                const part = data.subarray(offset, offset + REMOTE_HTTP_CHUNK_BYTES);
                await sendAcknowledgedChunk(operation, { kind: 'http_stream_chunk', reqId, seq: ++seq, data: part.toString('base64') }, send);
            }
        }
        if (!signal.aborted)
            send({ kind: 'http_stream_end', reqId });
    }
    catch {
        if (!signal.aborted)
            send({ kind: 'http_stream_end', reqId, error: 'Skybridge stream ended before completion.' });
        operation.controller.abort();
    }
}
function sendAcknowledgedChunk(operation, frame, send) {
    const { signal } = operation.controller;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error('Remote HTTP consumer timed out'));
        }, STREAM_ACK_TIMEOUT_MS);
        timer.unref();
        const cleanup = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            operation.acknowledge = undefined;
        };
        const onAbort = () => {
            cleanup();
            reject(signal.reason);
        };
        operation.acknowledge = (seq) => {
            if (seq !== frame.seq)
                return;
            cleanup();
            resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
            send(frame);
        }
        catch (error) {
            cleanup();
            reject(error);
        }
    });
}

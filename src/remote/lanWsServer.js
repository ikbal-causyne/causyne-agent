/**
 * Causyne Agent — Minimal Zero-Dependency RFC 6455 Binary WebSocket Server
 *
 * Powers direct LAN / Tailscale Noise_IK encrypted connections without adding
 * any third-party WebSocket dependency (strictly Node.js 24 `node:http` +
 * `node:crypto` + `node:net`).
 *
 * Enforces strict client masking (RFC 6455 §5.1), 1 MiB frame ceiling,
 * ping/pong keepalive, and clean close handshakes.
 */
import crypto from 'node:crypto';
const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_PAYLOAD_BYTES = 1024 * 1024; // 1 MiB
const MAX_WS_OUTBOUND_BYTES = 2 * 1024 * 1024;
export function encodeServerWsFrame(opcode, payload) {
    const len = payload.length;
    let header;
    if (len < 126) {
        header = Buffer.alloc(2);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = len;
    }
    else if (len <= 0xffff) {
        header = Buffer.alloc(4);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 126;
        header.writeUInt16BE(len, 2);
    }
    else {
        header = Buffer.alloc(10);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 127;
        header.writeUInt32BE(0, 2);
        header.writeUInt32BE(len >>> 0, 6);
    }
    return Buffer.concat([header, payload]);
}
export function acceptLanWebSocketUpgrade(req, socket, head) {
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    const key = String(req.headers['sec-websocket-key'] || '').trim();
    const version = String(req.headers['sec-websocket-version'] || '').trim();
    if (upgrade !== 'websocket' || !key || version !== '13') {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return null;
    }
    const acceptKey = crypto
        .createHash('sha1')
        .update(`${key}${WS_MAGIC_GUID}`, 'utf8')
        .digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`);
    let closed = false;
    let recvBuffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragmentedChunks = [];
    let fragmentedBytes = 0;
    let frameHandler = null;
    let closeHandler = null;
    const notifyClose = () => {
        if (closed)
            return;
        closed = true;
        recvBuffer = Buffer.alloc(0);
        fragmentedChunks = [];
        fragmentedBytes = 0;
        try {
            closeHandler?.();
        }
        catch {
            // ignore consumer close error
        }
    };
    const sendControl = (opcode, payload = Buffer.alloc(0)) => {
        if (closed || socket.destroyed)
            return;
        try {
            socket.write(encodeServerWsFrame(opcode, payload.subarray(0, 125)));
        }
        catch {
            notifyClose();
        }
    };
    const closeWithCode = (code = 1000) => {
        if (closed)
            return;
        const body = Buffer.alloc(2);
        body.writeUInt16BE(code, 0);
        sendControl(0x08, body);
        notifyClose();
        try {
            socket.end();
        }
        catch {
            socket.destroy();
        }
    };
    const parseBuffer = () => {
        while (!closed && recvBuffer.length >= 2) {
            const b0 = recvBuffer[0];
            const b1 = recvBuffer[1];
            const fin = (b0 & 0x80) !== 0;
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let payloadLen = b1 & 0x7f;
            let offset = 2;
            if (!masked) {
                // RFC 6455 §5.1: client-to-server frames MUST be masked
                closeWithCode(1002);
                return;
            }
            if (payloadLen === 126) {
                if (recvBuffer.length < 4)
                    return;
                payloadLen = recvBuffer.readUInt16BE(2);
                offset = 4;
            }
            else if (payloadLen === 127) {
                if (recvBuffer.length < 10)
                    return;
                const high = recvBuffer.readUInt32BE(2);
                const low = recvBuffer.readUInt32BE(6);
                if (high > 0 || low > MAX_WS_PAYLOAD_BYTES) {
                    closeWithCode(1009);
                    return;
                }
                payloadLen = low;
                offset = 10;
            }
            if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
                closeWithCode(1009);
                return;
            }
            if (recvBuffer.length < offset + 4 + payloadLen) {
                return;
            }
            const mask = recvBuffer.subarray(offset, offset + 4);
            const maskedPayload = recvBuffer.subarray(offset + 4, offset + 4 + payloadLen);
            recvBuffer = recvBuffer.subarray(offset + 4 + payloadLen);
            const unmasked = Buffer.allocUnsafe(payloadLen);
            for (let i = 0; i < payloadLen; i++) {
                unmasked[i] = maskedPayload[i] ^ mask[i & 3];
            }
            if (opcode === 0x08) {
                closeWithCode(1000);
                return;
            }
            if (opcode === 0x09) {
                sendControl(0x0a, unmasked);
                continue;
            }
            if (opcode === 0x0a) {
                continue;
            }
            if (opcode === 0x02 || opcode === 0x01 || opcode === 0x00) {
                if (opcode !== 0x00) {
                    fragmentedChunks = [unmasked];
                    fragmentedBytes = unmasked.length;
                }
                else {
                    fragmentedBytes += unmasked.length;
                    if (fragmentedBytes > MAX_WS_PAYLOAD_BYTES) {
                        closeWithCode(1009);
                        return;
                    }
                    fragmentedChunks.push(unmasked);
                }
                if (fin) {
                    const assembled = fragmentedChunks.length === 1
                        ? fragmentedChunks[0]
                        : Buffer.concat(fragmentedChunks);
                    fragmentedChunks = [];
                    fragmentedBytes = 0;
                    try {
                        frameHandler?.(assembled);
                    }
                    catch {
                        // isolate consumer error
                    }
                }
            }
            else {
                closeWithCode(1002);
                return;
            }
        }
    };
    socket.on('data', (chunk) => {
        if (closed)
            return;
        recvBuffer = recvBuffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([recvBuffer, chunk]);
        if (recvBuffer.length > MAX_WS_PAYLOAD_BYTES + 16_384) {
            closeWithCode(1009);
            return;
        }
        parseBuffer();
    });
    socket.on('close', notifyClose);
    socket.on('end', notifyClose);
    socket.on('error', notifyClose);
    if (recvBuffer.length > 0) {
        queueMicrotask(parseBuffer);
    }
    return {
        remoteAddress: String(socket.remoteAddress || 'unknown'),
        path: String(req.url || '/'),
        sendBinary(payload) {
            if (closed || socket.destroyed)
                throw new Error('LAN socket is closed');
            const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
            if (buf.length > MAX_WS_PAYLOAD_BYTES) {
                throw new Error('Outbound WebSocket binary frame exceeds 1 MiB');
            }
            const frame = encodeServerWsFrame(0x02, buf);
            if (socket.writableLength + frame.length > MAX_WS_OUTBOUND_BYTES) {
                notifyClose();
                socket.destroy();
                throw new Error('LAN socket backlog exceeded its limit');
            }
            socket.write(frame);
        },
        close: closeWithCode,
        onBinaryFrame(handler) {
            frameHandler = handler;
        },
        onClose(handler) {
            closeHandler = handler;
        }
    };
}

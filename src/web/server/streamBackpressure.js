const DEFAULT_SOFT_LIMIT_BYTES = 1 * 1024 * 1024;
const DEFAULT_HARD_LIMIT_BYTES = 16 * 1024 * 1024;
const DEFAULT_STALL_TIMEOUT_MS = 30_000;
/**
 * Wraps an HTTP streaming response (NDJSON or SSE) with bounded backpressure guards:
 * - Above softLimitBytes (1 MiB), starts a stall timer (30s) reset on `drain`.
 * - Above hardLimitBytes (16 MiB), destroys the stalled socket immediately so sleeping
 *   or unreachable remote/mobile clients can never exhaust host memory.
 */
export function createBoundedStreamWriter(res, options = {}) {
    const softLimitBytes = Math.max(64 * 1024, options.softLimitBytes ?? DEFAULT_SOFT_LIMIT_BYTES);
    const hardLimitBytes = Math.max(softLimitBytes * 2, options.hardLimitBytes ?? DEFAULT_HARD_LIMIT_BYTES);
    const stallTimeoutMs = Math.max(1000, options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS);
    let disposed = false;
    let stallTimer = null;
    const clearStallTimer = () => {
        if (stallTimer) {
            clearTimeout(stallTimer);
            stallTimer = null;
        }
    };
    const destroyForBackpressure = () => {
        if (disposed)
            return;
        disposed = true;
        clearStallTimer();
        try {
            options.onStallDestroy?.();
        }
        catch { /* ignore */ }
        try {
            if (!res.destroyed)
                res.destroy();
        }
        catch {
            // ignore socket destroy error
        }
    };
    const onDrain = () => {
        clearStallTimer();
    };
    const onClose = () => {
        disposed = true;
        clearStallTimer();
        res.off('drain', onDrain);
    };
    res.on('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onClose);
    const isAlive = () => !disposed && !res.writableEnded && !res.destroyed;
    const writeRaw = (chunk) => {
        if (!isAlive())
            return false;
        const queued = res.writableLength + Buffer.byteLength(chunk, 'utf8');
        if (queued > hardLimitBytes) {
            destroyForBackpressure();
            return false;
        }
        try {
            const ok = res.write(chunk);
            if (!ok || res.writableLength >= softLimitBytes) {
                if (!stallTimer) {
                    stallTimer = setTimeout(() => {
                        stallTimer = null;
                        if (!isAlive())
                            return;
                        if (res.writableLength >= softLimitBytes) {
                            destroyForBackpressure();
                        }
                    }, stallTimeoutMs);
                    stallTimer.unref?.();
                }
            }
            return true;
        }
        catch {
            onClose();
            return false;
        }
    };
    return {
        writeLine(line) {
            return writeRaw(`${line}\n`);
        },
        writeRaw,
        isAlive,
        dispose() {
            if (disposed)
                return;
            disposed = true;
            clearStallTimer();
            res.off('drain', onDrain);
            res.off('close', onClose);
            res.off('error', onClose);
        }
    };
}

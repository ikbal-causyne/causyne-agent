/**
 * Causyne Agent — Enterprise Corporate Network Transport
 *
 * Zero-dependency support for corporate HTTP/HTTPS proxies (`HTTP_PROXY`, `HTTPS_PROXY`,
 * `ALL_PROXY`, `NO_PROXY`), custom enterprise root CA bundles (`CAUSYNE_CA_BUNDLE`,
 * `NODE_EXTRA_CA_CERTS`), and optional mTLS client certificates (`CAUSYNE_CLIENT_CERT`,
 * `CAUSYNE_CLIENT_KEY`, `CAUSYNE_CLIENT_KEY_PASSPHRASE`).
 *
 * When neither a matching proxy nor custom CA/mTLS is configured for a target URL,
 * delegates directly to global `fetch()` with zero overhead.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { Readable } from 'node:stream';
const MAX_PEM_BYTES = 1024 * 1024;
function readEnvTrim(env, ...names) {
    for (const name of names) {
        const val = env[name];
        if (typeof val === 'string' && val.trim() && !val.includes('\0')) {
            return val.trim();
        }
    }
    return '';
}
export function redactProxyUrl(raw) {
    try {
        const parsed = new URL(raw);
        if (parsed.username || parsed.password) {
            parsed.username = '***';
            parsed.password = '***';
        }
        return parsed.toString();
    }
    catch {
        return '[invalid-proxy-url]';
    }
}
function readPemFileSafe(filePath) {
    if (!filePath || filePath.includes('\0'))
        return null;
    try {
        const stat = fs.lstatSync(filePath);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > MAX_PEM_BYTES) {
            return null;
        }
        return fs.readFileSync(filePath, 'utf8');
    }
    catch {
        return null;
    }
}
/**
 * Standard NO_PROXY evaluation (exact host, leading-dot suffix, wildcard `*`, and optional `:port`).
 */
export function shouldBypassProxy(targetUrl, noProxyRaw) {
    if (!noProxyRaw.trim())
        return false;
    const host = targetUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const port = targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80');
    for (const entryRaw of noProxyRaw.split(',')) {
        const entry = entryRaw.trim().toLowerCase();
        if (!entry)
            continue;
        if (entry === '*')
            return true;
        let entryHost = entry;
        let entryPort = '';
        const lastColon = entry.lastIndexOf(':');
        if (lastColon > 0 && !entry.includes(']')) {
            entryHost = entry.slice(0, lastColon);
            entryPort = entry.slice(lastColon + 1);
        }
        if (entryPort && entryPort !== port)
            continue;
        if (entryHost.startsWith('.')) {
            const bare = entryHost.slice(1);
            if (host === bare || host.endsWith(entryHost))
                return true;
        }
        else if (host === entryHost || host.endsWith(`.${entryHost}`)) {
            return true;
        }
    }
    return false;
}
export function resolveProxyForUrl(targetUrl, env = process.env) {
    const noProxy = readEnvTrim(env, 'NO_PROXY', 'no_proxy');
    if (shouldBypassProxy(targetUrl, noProxy))
        return null;
    const rawProxy = targetUrl.protocol === 'https:'
        ? readEnvTrim(env, 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy')
        : readEnvTrim(env, 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy');
    if (!rawProxy)
        return null;
    try {
        const parsed = new URL(rawProxy);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
            return null;
        return parsed.toString();
    }
    catch {
        return null;
    }
}
export function resolveCorporateNetworkConfig(targetUrl, env = process.env) {
    const proxyUrl = resolveProxyForUrl(targetUrl, env);
    const caPath = readEnvTrim(env, 'CAUSYNE_CA_BUNDLE') || null;
    const caPem = caPath ? readPemFileSafe(caPath) : null;
    const certPath = readEnvTrim(env, 'CAUSYNE_CLIENT_CERT');
    const keyPath = readEnvTrim(env, 'CAUSYNE_CLIENT_KEY');
    const clientCertPem = certPath ? readPemFileSafe(certPath) : null;
    const clientKeyPem = keyPath ? readPemFileSafe(keyPath) : null;
    const passphrase = readEnvTrim(env, 'CAUSYNE_CLIENT_KEY_PASSPHRASE') || undefined;
    return {
        proxyUrl,
        caPem,
        caPath,
        clientCertPem,
        clientKeyPem,
        clientKeyPassphrase: passphrase
    };
}
export function diagnoseCorporateNetwork(env = process.env) {
    const httpProxy = readEnvTrim(env, 'HTTP_PROXY', 'http_proxy');
    const httpsProxy = readEnvTrim(env, 'HTTPS_PROXY', 'https_proxy');
    const noProxy = readEnvTrim(env, 'NO_PROXY', 'no_proxy') || null;
    const customCaPath = readEnvTrim(env, 'CAUSYNE_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE') || null;
    const customCaLoaded = customCaPath ? readPemFileSafe(customCaPath) !== null : false;
    const certPath = readEnvTrim(env, 'CAUSYNE_CLIENT_CERT');
    const keyPath = readEnvTrim(env, 'CAUSYNE_CLIENT_KEY');
    const mtlsConfigured = Boolean(certPath && keyPath && readPemFileSafe(certPath) && readPemFileSafe(keyPath));
    return {
        proxyConfigured: Boolean(httpProxy || httpsProxy),
        httpProxyRedacted: httpProxy ? redactProxyUrl(httpProxy) : null,
        httpsProxyRedacted: httpsProxy ? redactProxyUrl(httpsProxy) : null,
        noProxy,
        customCaPath,
        customCaLoaded,
        mtlsConfigured
    };
}
function buildCombinedCa(extraCaPem) {
    if (!extraCaPem)
        return undefined;
    return [...tls.rootCertificates, extraCaPem];
}
function normalizeInitHeaders(rawHeaders) {
    const out = {};
    if (!rawHeaders)
        return out;
    if (rawHeaders instanceof Headers) {
        rawHeaders.forEach((value, key) => { out[key] = value; });
        return out;
    }
    if (Array.isArray(rawHeaders)) {
        for (const pair of rawHeaders) {
            const k = pair[0];
            const v = pair[1];
            if (typeof k === 'string' && typeof v === 'string')
                out[k] = v;
        }
        return out;
    }
    for (const [k, v] of Object.entries(rawHeaders)) {
        if (typeof v === 'string')
            out[k] = v;
    }
    return out;
}
async function normalizeBodyBuffer(body) {
    if (body === undefined || body === null)
        return null;
    if (typeof body === 'string')
        return Buffer.from(body, 'utf8');
    if (Buffer.isBuffer(body))
        return body;
    if (body instanceof Uint8Array)
        return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    if (body instanceof ArrayBuffer)
        return Buffer.from(body);
    if (body instanceof URLSearchParams)
        return Buffer.from(body.toString(), 'utf8');
    throw new Error('Unsupported request body type for corporate network transport.');
}
function openProxyConnectTunnel(proxyUrl, targetUrl, netCfg, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
            return;
        }
        const targetPort = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));
        const authority = `${targetUrl.hostname}:${targetPort}`;
        const proxyHeaders = {
            Host: authority,
            'Proxy-Connection': 'keep-alive'
        };
        if (proxyUrl.username || proxyUrl.password) {
            const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
            proxyHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(creds, 'utf8').toString('base64')}`;
        }
        const proxyIsHttps = proxyUrl.protocol === 'https:';
        const proxyPort = Number(proxyUrl.port || (proxyIsHttps ? 443 : 80));
        const combinedCa = buildCombinedCa(netCfg.caPem);
        const connectReq = proxyIsHttps
            ? https.request({
                host: proxyUrl.hostname,
                port: proxyPort,
                method: 'CONNECT',
                path: authority,
                headers: proxyHeaders,
                rejectUnauthorized: true,
                ...(combinedCa ? { ca: combinedCa } : {})
            })
            : http.request({
                host: proxyUrl.hostname,
                port: proxyPort,
                method: 'CONNECT',
                path: authority,
                headers: proxyHeaders
            });
        const onAbort = () => {
            connectReq.destroy(new DOMException('Aborted', 'AbortError'));
            reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        connectReq.once('connect', (res, socket) => {
            signal?.removeEventListener('abort', onAbort);
            if (res.statusCode !== 200) {
                socket.destroy();
                reject(new Error(`Corporate proxy CONNECT tunnel failed with HTTP ${res.statusCode ?? 0}.`));
                return;
            }
            const tlsSocket = tls.connect({
                socket,
                servername: targetUrl.hostname,
                rejectUnauthorized: true,
                ...(combinedCa ? { ca: combinedCa } : {}),
                ...(netCfg.clientCertPem && netCfg.clientKeyPem
                    ? {
                        cert: netCfg.clientCertPem,
                        key: netCfg.clientKeyPem,
                        ...(netCfg.clientKeyPassphrase ? { passphrase: netCfg.clientKeyPassphrase } : {})
                    }
                    : {})
            });
            tlsSocket.once('secureConnect', () => resolve(tlsSocket));
            tlsSocket.once('error', (err) => {
                tlsSocket.destroy();
                reject(err);
            });
        });
        connectReq.once('error', (err) => {
            signal?.removeEventListener('abort', onAbort);
            reject(err);
        });
        connectReq.end();
    });
}
function nodeIncomingToWebResponse(res) {
    const status = res.statusCode ?? 502;
    const headers = new Headers();
    for (const [key, val] of Object.entries(res.headers)) {
        if (Array.isArray(val)) {
            for (const item of val)
                headers.append(key, item);
        }
        else if (typeof val === 'string') {
            headers.set(key, val);
        }
    }
    const hasNullBody = status === 101 || status === 204 || status === 205 || status === 304;
    const webBody = hasNullBody ? null : Readable.toWeb(res);
    return new Response(webBody, { status, statusText: res.statusMessage || '', headers });
}
/**
 * Drop-in `fetch`-compatible transport honoring corporate proxies (`HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`),
 * custom root CA bundles (`CAUSYNE_CA_BUNDLE`), and mTLS client certificates.
 */
export async function corporateFetch(input, init = {}, env = process.env) {
    const targetUrl = input instanceof URL
        ? input
        : typeof input === 'string'
            ? new URL(input)
            : new URL(input.url);
    const netCfg = resolveCorporateNetworkConfig(targetUrl, env);
    const needsCustomTransport = Boolean(netCfg.proxyUrl
        || netCfg.caPem
        || (netCfg.clientCertPem && netCfg.clientKeyPem));
    if (!needsCustomTransport) {
        return fetch(input, init);
    }
    const headers = normalizeInitHeaders(init.headers);
    const bodyBuf = await normalizeBodyBuffer(init.body);
    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
        headers['Content-Length'] = String(bodyBuf.length);
    }
    const method = (init.method || 'GET').toUpperCase();
    const signal = init.signal ?? null;
    const redirectMode = init.redirect || 'follow';
    const executeOnce = async () => {
        const combinedCa = buildCombinedCa(netCfg.caPem);
        const mtlsOpts = netCfg.clientCertPem && netCfg.clientKeyPem
            ? {
                cert: netCfg.clientCertPem,
                key: netCfg.clientKeyPem,
                ...(netCfg.clientKeyPassphrase ? { passphrase: netCfg.clientKeyPassphrase } : {})
            }
            : {};
        let req;
        if (netCfg.proxyUrl) {
            const proxy = new URL(netCfg.proxyUrl);
            if (targetUrl.protocol === 'https:') {
                const tlsSocket = await openProxyConnectTunnel(proxy, targetUrl, netCfg, signal);
                req = https.request({
                    host: targetUrl.hostname,
                    port: Number(targetUrl.port || 443),
                    path: `${targetUrl.pathname}${targetUrl.search}`,
                    method,
                    headers: { Host: targetUrl.host, ...headers },
                    createConnection: () => tlsSocket,
                    agent: false
                });
            }
            else {
                const proxyIsHttps = proxy.protocol === 'https:';
                const proxyHeaders = { Host: targetUrl.host, ...headers };
                if (proxy.username || proxy.password) {
                    const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
                    proxyHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(creds, 'utf8').toString('base64')}`;
                }
                const transport = proxyIsHttps ? https : http;
                req = transport.request({
                    host: proxy.hostname,
                    port: Number(proxy.port || (proxyIsHttps ? 443 : 80)),
                    path: targetUrl.toString(),
                    method,
                    headers: proxyHeaders,
                    ...(proxyIsHttps ? { rejectUnauthorized: true, ...(combinedCa ? { ca: combinedCa } : {}) } : {})
                });
            }
        }
        else if (targetUrl.protocol === 'https:') {
            req = https.request({
                host: targetUrl.hostname,
                port: Number(targetUrl.port || 443),
                path: `${targetUrl.pathname}${targetUrl.search}`,
                method,
                headers,
                rejectUnauthorized: true,
                ...(combinedCa ? { ca: combinedCa } : {}),
                ...mtlsOpts
            });
        }
        else {
            req = http.request({
                host: targetUrl.hostname,
                port: Number(targetUrl.port || 80),
                path: `${targetUrl.pathname}${targetUrl.search}`,
                method,
                headers
            });
        }
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                req.destroy();
                reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
                return;
            }
            const onAbort = () => {
                req.destroy();
                reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            req.once('response', (res) => {
                signal?.removeEventListener('abort', onAbort);
                const status = res.statusCode ?? 502;
                if (redirectMode === 'error' && status >= 300 && status < 400 && res.headers.location) {
                    res.resume();
                    reject(new Error('Refused HTTP redirect (redirect mode is error).'));
                    return;
                }
                resolve(nodeIncomingToWebResponse(res));
            });
            req.once('error', (err) => {
                signal?.removeEventListener('abort', onAbort);
                reject(err);
            });
            if (bodyBuf)
                req.write(bodyBuf);
            req.end();
        });
    };
    return executeOnce();
}

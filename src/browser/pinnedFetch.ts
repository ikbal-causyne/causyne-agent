/**
 * Causyne Agent — DNS-Rebinding-Immune Pinned HTTP/HTTPS Fetch
 *
 * Eliminates the classic TOCTOU DNS-rebinding window between validating a URL
 * via DNS lookup and opening a socket via `fetch()`. Uses Node's native
 * `http.request` / `https.request` with a custom `lookup` hook that resolves
 * through `resolveHostAddressesCached`, refuses the host if ANY returned IP
 * is private/reserved/loopback, and hands the exact validated IP directly to
 * `net.connect` while preserving TLS SNI and hostname verification.
 */

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { pipeline, Readable } from 'node:stream';
import zlib from 'node:zlib';
import type { LookupAddress, LookupOptions } from 'node:dns';
import type { IncomingMessage } from 'node:http';
import {
  isPrivateAddress,
  resolveHostAddressesCached
} from './urlPolicy.js';

export type AddressResolver = (hostname: string) => Promise<string[]>;
export type AddressBlockedPredicate = (address: string) => boolean;

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number
) => void;

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function makeAbortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
}

/**
 * Resolve and verify all IPv4/IPv6 addresses for `hostname`, rejecting if any
 * answer is private, loopback, link-local, or reserved.
 */
export async function resolvePinnedPublicAddresses(
  hostname: string,
  options: {
    resolveAddresses?: AddressResolver | undefined;
    isBlocked?: AddressBlockedPredicate | undefined;
  } = {}
): Promise<string[]> {
  const cleanHost = normalizeHost(hostname);
  const isBlocked = options.isBlocked ?? isPrivateAddress;
  if (!cleanHost) {
    throw new Error('Refusing empty host for public web request');
  }

  const literalFamily = net.isIP(cleanHost);
  if (literalFamily !== 0) {
    if (isBlocked(cleanHost)) {
      throw new Error(`Refusing private or reserved network address: ${cleanHost}`);
    }
    return [cleanHost];
  }

  const resolver = options.resolveAddresses ?? ((h: string) => resolveHostAddressesCached(h));
  const addresses = await resolver(cleanHost);
  if (!Array.isArray(addresses) || addresses.length === 0) {
    const err = new Error(`Could not resolve host: ${cleanHost}`) as NodeJS.ErrnoException;
    err.code = 'ENOTFOUND';
    throw err;
  }
  for (const addr of addresses) {
    if (isBlocked(addr)) {
      throw new Error(`Refusing host "${cleanHost}" resolving to private or reserved address`);
    }
  }
  return addresses;
}

/**
 * Returns a `net.connect`-compatible `lookup` callback that validates and pins
 * every socket connection to the exact IP address(es) checked against SSRF
 * policy in a single DNS resolution.
 */
export function createPinnedLookup(options: {
  resolveAddresses?: AddressResolver | undefined;
  isBlocked?: AddressBlockedPredicate | undefined;
} = {}): (hostname: string, opts: LookupOptions, callback: LookupCallback) => void {
  return (hostname: string, opts: LookupOptions, callback: LookupCallback): void => {
    resolvePinnedPublicAddresses(hostname, options).then(
      (addresses) => {
        const wanted = opts?.family === 4 || opts?.family === 6 ? opts.family : 0;
        const entries: LookupAddress[] = addresses
          .map((address) => ({ address, family: net.isIP(address) }))
          .filter((entry) => entry.family !== 0)
          .filter((entry) => wanted === 0 || entry.family === wanted);

        if (entries.length === 0) {
          const err = new Error(`No permitted IP address available for ${hostname}`) as NodeJS.ErrnoException;
          err.code = 'ENOTFOUND';
          callback(err, '', 0);
          return;
        }
        if (opts?.all) {
          callback(null, entries);
        } else {
          const first = entries[0]!;
          callback(null, first.address, first.family);
        }
      },
      (error: unknown) => {
        callback(error instanceof Error ? error : new Error(String(error)), '', 0);
      }
    );
  };
}

function decodeCompressedStream(response: IncomingMessage): Readable {
  const encoding = String(response.headers['content-encoding'] ?? '').trim().toLowerCase();
  const decoder = encoding === 'gzip' || encoding === 'x-gzip'
    ? zlib.createGunzip()
    : encoding === 'deflate'
      ? zlib.createInflate()
      : encoding === 'br'
        ? zlib.createBrotliDecompress()
        : null;
  if (!decoder) return response;
  return pipeline(response, decoder, () => {}) as unknown as Readable;
}

function toWebResponse(response: IncomingMessage): Response {
  const status = response.statusCode ?? 0;
  if (status < 100 || status > 599) {
    response.destroy();
    throw new Error(`Unexpected HTTP status ${status}`);
  }
  const headers = new Headers();
  const encoding = String(response.headers['content-encoding'] ?? '').trim().toLowerCase();
  const isDecoded = encoding === 'gzip' || encoding === 'x-gzip' || encoding === 'deflate' || encoding === 'br';

  for (const [name, value] of Object.entries(response.headers)) {
    if (value === undefined) continue;
    if (isDecoded && (name === 'content-encoding' || name === 'content-length')) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }

  if (NULL_BODY_STATUSES.has(status)) {
    response.resume();
    return new Response(null, {
      status,
      statusText: response.statusMessage ?? '',
      headers
    });
  }

  const webBody = Readable.toWeb(decodeCompressedStream(response)) as unknown as NonNullable<ConstructorParameters<typeof Response>[0]>;
  return new Response(webBody, {
    status,
    statusText: response.statusMessage ?? '',
    headers
  });
}

export interface PinnedFetchInit {
  method?: string | undefined;
  headers?: ConstructorParameters<typeof Headers>[0] | undefined;
  body?: string | Buffer | Uint8Array | null | undefined;
  signal?: AbortSignal | null | undefined;
  resolveAddresses?: AddressResolver | undefined;
  isBlocked?: AddressBlockedPredicate | undefined;
}

/**
 * Performs an HTTP/HTTPS request with `redirect: 'manual'` semantics while
 * pinning the socket connection to verified public IP addresses.
 */
export function pinnedHttpFetch(
  input: string | URL,
  init: PinnedFetchInit = {}
): Promise<Response> {
  const parsedUrl = input instanceof URL ? input : new URL(input);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return Promise.reject(new Error(`Unsupported protocol: ${parsedUrl.protocol}`));
  }

  const signal = init.signal ?? undefined;
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }

  const normalizedHeaders: Record<string, string> = {};
  if (init.headers) {
    const hdrs = new Headers(init.headers);
    hdrs.forEach((value, key) => {
      normalizedHeaders[key] = value;
    });
  }
  if (!Object.keys(normalizedHeaders).some((k) => k.toLowerCase() === 'accept-encoding')) {
    normalizedHeaders['accept-encoding'] = 'gzip, deflate, br';
  }

  const method = (init.method ?? 'GET').toUpperCase();
  const bodyBuf = init.body === undefined || init.body === null
    ? null
    : (typeof init.body === 'string' ? Buffer.from(init.body, 'utf8') : Buffer.from(init.body));

  if (bodyBuf && !Object.keys(normalizedHeaders).some((k) => k.toLowerCase() === 'content-length')) {
    normalizedHeaders['content-length'] = String(bodyBuf.byteLength);
  }

  const lookup = createPinnedLookup({
    resolveAddresses: init.resolveAddresses,
    isBlocked: init.isBlocked
  });

  const transport = parsedUrl.protocol === 'https:' ? https : http;

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const finishResolve = (res: Response): void => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      resolve(res);
    };
    const finishReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const req = transport.request(
      parsedUrl,
      {
        method,
        headers: normalizedHeaders,
        lookup: lookup as unknown as http.RequestOptions['lookup']
      },
      (res) => {
        try {
          finishResolve(toWebResponse(res));
        } catch (err) {
          finishReject(err);
        }
      }
    );

    const onAbort = (): void => {
      req.destroy(makeAbortError());
      finishReject(makeAbortError());
    };
    const cleanupSignal = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', finishReject);

    if (bodyBuf && method !== 'GET' && method !== 'HEAD') {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

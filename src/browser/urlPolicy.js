import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
const DNS_CACHE_MS = 5 * 60_000;
const DNS_LOOKUP_TIMEOUT_MS = 8_000;
const MAX_DNS_CACHE_ENTRIES = 512;
const hostCache = new Map();
const inflightLookups = new Map();
function isPrivateIpv4(address) {
    const parts = address.split('.').map(Number);
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255))
        return true;
    const [a = 0, b = 0, c = 0] = parts;
    return a === 0
        || a === 10
        || a === 127
        || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168)
        || (a === 192 && b === 0 && (c === 0 || c === 2))
        || (a === 192 && b === 88 && c === 99)
        || (a === 100 && b >= 64 && b <= 127)
        || (a === 198 && (b === 18 || b === 19))
        || (a === 198 && b === 51 && c === 100)
        || (a === 203 && b === 0 && c === 113)
        || a >= 224;
}
function isPrivateIpv6(address) {
    const normalized = address.toLowerCase().split('%')[0] ?? '';
    let canonical = normalized;
    try {
        canonical = new URL(`http://[${normalized}]/`).hostname.slice(1, -1);
    }
    catch {
        return true;
    }
    if (canonical === '::' || canonical === '::1')
        return true;
    if (canonical.startsWith('fc') || canonical.startsWith('fd') || canonical.startsWith('fe8')
        || canonical.startsWith('fe9') || canonical.startsWith('fea') || canonical.startsWith('feb')
        || canonical.startsWith('fec') || canonical.startsWith('fed') || canonical.startsWith('fee')
        || canonical.startsWith('fef') || canonical.startsWith('ff') || canonical.startsWith('2001:db8:')
        || canonical === '2001:db8::' || canonical.startsWith('64:ff9b:')
        || canonical.startsWith('2002:') || canonical.startsWith('2001:0:') || canonical === '2001::'
        || canonical.startsWith('2001::') || canonical.startsWith('100::') || canonical.startsWith('2001:2:'))
        return true;
    if (canonical.startsWith('::') && !canonical.startsWith('::ffff:')) {
        const tail = canonical.slice(2);
        if (isIP(tail) === 4 || /^[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(tail))
            return true;
    }
    if (normalized.startsWith('::ffff:')) {
        const mapped = normalized.slice('::ffff:'.length);
        return isIP(mapped) === 4 ? isPrivateIpv4(mapped) : true;
    }
    if (canonical.startsWith('::ffff:'))
        return true;
    return false;
}
export function isPrivateAddress(address) {
    const version = isIP(address);
    if (version === 4)
        return isPrivateIpv4(address);
    if (version === 6)
        return isPrivateIpv6(address);
    return true;
}
function blockedHostname(hostname) {
    const host = hostname.toLowerCase().replace(/\.$/, '');
    return host === 'localhost'
        || host.endsWith('.localhost')
        || host.endsWith('.local')
        || host.endsWith('.internal')
        || host === 'metadata.google.internal';
}
const defaultDnsLookup = (hostname) => lookup(hostname, { all: true, verbatim: true });
export async function resolveHostAddressesCached(hostname, options = {}) {
    const key = hostname.toLowerCase().replace(/\.$/, '');
    const cached = hostCache.get(key);
    if (cached && cached.expiresAt > Date.now())
        return cached.addresses;
    const existing = inflightLookups.get(key);
    if (existing)
        return existing;
    const lookupImpl = options.lookupImpl ?? defaultDnsLookup;
    const timeoutMs = Math.max(50, Math.min(30_000, options.timeoutMs ?? DNS_LOOKUP_TIMEOUT_MS));
    let pending;
    pending = (async () => {
        let timer = null;
        try {
            const results = await Promise.race([
                lookupImpl(key),
                new Promise((_resolve, reject) => {
                    timer = setTimeout(() => reject(new Error(`DNS lookup timed out for ${key}`)), timeoutMs);
                    timer.unref?.();
                })
            ]);
            const addresses = [...new Set(results.map(result => result.address))];
            const now = Date.now();
            for (const [entryKey, value] of hostCache) {
                if (value.expiresAt <= now)
                    hostCache.delete(entryKey);
            }
            hostCache.delete(key);
            while (hostCache.size >= MAX_DNS_CACHE_ENTRIES) {
                const oldest = hostCache.keys().next();
                if (oldest.done)
                    break;
                hostCache.delete(oldest.value);
            }
            hostCache.set(key, { expiresAt: now + DNS_CACHE_MS, addresses });
            return addresses;
        }
        finally {
            if (timer)
                clearTimeout(timer);
            if (pending && inflightLookups.get(key) === pending) {
                inflightLookups.delete(key);
            }
        }
    })();
    inflightLookups.set(key, pending);
    return pending;
}
async function resolvedAddresses(hostname) {
    return resolveHostAddressesCached(hostname);
}
export function isLoopbackHost(hostname) {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (host === 'localhost' || host.endsWith('.localhost'))
        return true;
    if (/^127(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}$/.test(host))
        return true;
    if (host === '::1' || host === '0:0:0:0:0:0:0:1')
        return true;
    return false;
}
export async function assertPublicWebUrl(value) {
    let url;
    try {
        url = new URL(value);
    }
    catch {
        throw new Error('URL must be absolute and valid');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('Only http and https URLs are allowed');
    }
    if (url.username || url.password)
        throw new Error('URLs containing credentials are not allowed');
    if (blockedHostname(url.hostname))
        throw new Error('Local and internal hostnames are not allowed');
    const literalHost = url.hostname.replace(/^\[|\]$/g, '');
    const literalVersion = isIP(literalHost);
    const addresses = literalVersion ? [literalHost] : await resolvedAddresses(url.hostname);
    if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
        throw new Error('Local, private, link-local, multicast, and reserved network addresses are not allowed');
    }
    return url;
}
export async function assertBrowserNavigableUrl(value) {
    let url;
    try {
        url = new URL(value);
    }
    catch {
        throw new Error('URL must be absolute and valid');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('Only http and https URLs are allowed');
    }
    if (url.username || url.password)
        throw new Error('URLs containing credentials are not allowed');
    if (isLoopbackHost(url.hostname)) {
        return url;
    }
    if (blockedHostname(url.hostname))
        throw new Error('Local and internal hostnames are not allowed');
    const literalHost = url.hostname.replace(/^\[|\]$/g, '');
    const literalVersion = isIP(literalHost);
    const addresses = literalVersion ? [literalHost] : await resolvedAddresses(url.hostname);
    if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
        throw new Error('Local, private, link-local, multicast, and reserved network addresses are not allowed');
    }
    return url;
}
export function clearUrlPolicyCache() {
    hostCache.clear();
    inflightLookups.clear();
}

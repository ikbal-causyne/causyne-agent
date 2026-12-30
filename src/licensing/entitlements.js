import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { causyneHome } from '../utils/paths.js';
import { LICENSE_API_BASE, LICENSE_ENFORCEMENT_ENABLED, MAX_ENTITLEMENT_RESPONSE_BYTES, isAllowedCheckoutHost, isValidLicensePlan } from './policy.js';
import { loadActiveEnterpriseLicense, loadValidOfflineGraceLease, saveOfflineGraceLease } from './enterpriseLicense.js';
import { redactProviderSecrets } from '../providers/byokHttp.js';
import { corporateFetch } from '../providers/corporateNetwork.js';
import { safeDisplay } from '../tui/text.js';
const TOKEN_FILE = 'installation-identity.json';
const USER_AGENT = 'Causyne-Agent/entitlements-v1';
const AUTH_TIMEOUT_MS = 10000;
const MAX_IDENTITY_BYTES = 64 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECOVERY_CODE_RE = /^CSYN-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const INVITE_CODE_RE = /^CSYN-INV-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const EMBEDDED_INVITE_CODE_RE = /CSYN-INV-[A-Z0-9]{4}-[A-Z0-9]{4}/i;
const EMBEDDED_RECOVERY_CODE_RE = /CSYN-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/i;
const SAFE_DEVICE_CODE_RE = /^[A-Za-z0-9_-]{16,128}$/;
export const DAILY_LIMIT_SUPPORT_MESSAGE = "You have used today's 6-hour free Causyne allowance (resets at 00:00 UTC). "
    + 'Upgrade to Causyne Pro for unlimited daily usage — your subscription directly supports '
    + 'an independent developer, ongoing maintenance, and making Causyne Agent better for the '
    + 'entire community. Thank you for considering an upgrade, and thank you for your trust and support.';
export class EntitlementAccessError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'EntitlementAccessError';
        this.code = code;
    }
}
function base64url(input) {
    return Buffer.from(input).toString('base64url');
}
function digest(input) {
    return base64url(crypto.createHash('sha256').update(input).digest());
}
function sign(text, privateKey) {
    return base64url(crypto.sign(null, Buffer.from(text), privateKey));
}
function requestText(method, pathname, timestamp, nonce, hash) {
    return ['CAUSYNE_API_V1', method.toUpperCase(), pathname, timestamp, nonce, hash].join('\n');
}
function registrationText(key, nonce) {
    return ['CAUSYNE_REGISTER_V1', key, nonce].join('\n');
}
function requireIdentityFields(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || typeof value.privateKeyPem !== 'string'
        || typeof value.publicKey !== 'string') {
        throw new EntitlementAccessError('IDENTITY_CORRUPT', 'The local Causyne installation identity is damaged. Contact support; do not delete it while recovering a paid license.');
    }
    const record = value;
    const privateKeyPem = record.privateKeyPem;
    const publicKey = record.publicKey;
    const installationId = record.installationId;
    let derived;
    try {
        const key = crypto.createPrivateKey(privateKeyPem);
        derived = base64url(crypto.createPublicKey(key).export({ type: 'spki', format: 'der' }));
    }
    catch {
        throw new EntitlementAccessError('IDENTITY_CORRUPT', 'Installation private key is unreadable or corrupted.');
    }
    if (derived !== publicKey) {
        throw new EntitlementAccessError('IDENTITY_CORRUPT', 'Installation public/private keys disagree.');
    }
    if (installationId && (typeof installationId !== 'string' || !UUID_RE.test(installationId))) {
        throw new EntitlementAccessError('IDENTITY_CORRUPT', 'Installation ID is invalid.');
    }
    return {
        version: typeof record.version === 'number' ? record.version : 1,
        publicKey,
        privateKeyPem,
        installationId: typeof installationId === 'string' ? installationId : null
    };
}
/** No hardware serials, MAC addresses, device fingerprint or email required. */
export function loadInstallationIdentity(stateRoot = causyneHome(), depth = 0) {
    if (typeof stateRoot !== 'string' || !stateRoot.trim() || stateRoot.includes('\0')) {
        throw new EntitlementAccessError('IDENTITY_CORRUPT', 'Invalid state directory for installation identity.');
    }
    const resolvedRoot = path.resolve(stateRoot);
    if (!fs.existsSync(resolvedRoot)) {
        fs.mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
    }
    else {
        const dirStat = fs.lstatSync(resolvedRoot);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            throw new EntitlementAccessError('IDENTITY_CORRUPT', 'Refusing symlink or non-directory state root.');
        }
    }
    if (process.platform !== 'win32') {
        try {
            fs.chmodSync(resolvedRoot, 0o700);
        }
        catch { /* ignore */ }
    }
    const file = path.join(resolvedRoot, TOKEN_FILE);
    try {
        const fileStat = fs.lstatSync(file);
        if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size > MAX_IDENTITY_BYTES) {
            throw new EntitlementAccessError('IDENTITY_CORRUPT', 'Installation identity file must be a regular non-symlink file.');
        }
        const value = requireIdentityFields(JSON.parse(fs.readFileSync(file, 'utf8')));
        return { ...value, file };
    }
    catch (error) {
        if (error instanceof EntitlementAccessError)
            throw error;
        const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
        if (code !== 'ENOENT')
            throw error;
    }
    const pair = crypto.generateKeyPairSync('ed25519');
    const privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicKey = base64url(pair.publicKey.export({ type: 'spki', format: 'der' }));
    const identity = { version: 1, publicKey, privateKeyPem, installationId: null };
    // Exclusive create prevents a second running CLI from replacing this identity.
    let fd;
    try {
        fd = fs.openSync(file, 'wx', 0o600);
        const buf = Buffer.from(JSON.stringify(identity), 'utf8');
        fs.writeSync(fd, buf, 0, buf.length);
        fs.fsyncSync(fd);
    }
    catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
        if (code === 'EEXIST' && depth < 3)
            return loadInstallationIdentity(resolvedRoot, depth + 1);
        throw error;
    }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
    }
    if (process.platform !== 'win32') {
        try {
            fs.chmodSync(file, 0o600);
        }
        catch { /* ignore */ }
    }
    return { ...identity, file };
}
function saveInstallationIdentity(identity) {
    const value = {
        version: 1,
        privateKeyPem: identity.privateKeyPem,
        publicKey: identity.publicKey,
        installationId: identity.installationId
    };
    const file = identity.file;
    try {
        const existing = fs.lstatSync(file);
        if (existing.isSymbolicLink() || !existing.isFile()) {
            throw new EntitlementAccessError('IDENTITY_CORRUPT', 'Refusing to overwrite symlink or non-regular identity file.');
        }
    }
    catch (err) {
        if (err instanceof EntitlementAccessError)
            throw err;
        const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
        if (code !== 'ENOENT')
            throw err;
    }
    const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const payload = Buffer.from(JSON.stringify(value), 'utf8');
    try {
        const fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        try {
            fs.writeSync(fd, payload, 0, payload.length);
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temp, file);
        if (process.platform !== 'win32') {
            try {
                fs.chmodSync(file, 0o600);
            }
            catch { /* Windows ACLs differ */ }
        }
    }
    finally {
        try {
            fs.unlinkSync(temp);
        }
        catch { /* rename removed it */ }
    }
}
export class EntitlementClient {
    apiBase;
    stateRoot;
    fetchFn;
    identity;
    registerPromise;
    constructor(options) {
        const safeOpts = options && typeof options === 'object' ? options : {};
        const apiBase = safeOpts.apiBase ?? LICENSE_API_BASE;
        const stateRoot = safeOpts.stateRoot ?? causyneHome();
        const fetchFn = safeOpts.fetchFn ?? corporateFetch;
        const url = new URL(apiBase);
        if (url.username || url.password) {
            throw new Error('Entitlement service URL must not embed credentials.');
        }
        const isLoopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]' || url.hostname === '::1';
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
            throw new Error('Entitlement service requires HTTPS.');
        }
        if (typeof fetchFn !== 'function') {
            throw new Error('Entitlement client requires a valid fetch implementation.');
        }
        this.apiBase = url.origin;
        this.stateRoot = stateRoot;
        this.fetchFn = fetchFn;
        this.identity = null;
        this.registerPromise = null;
    }
    async call(pathname, body, { register = false } = {}) {
        if (typeof pathname !== 'string'
            || !pathname.startsWith('/')
            || pathname.startsWith('//')
            || pathname.length > 256
            || pathname.includes('..')
            || /[\s\r\n\0]/.test(pathname)) {
            throw new EntitlementAccessError('INVALID_REQUEST', 'Invalid entitlement API path.');
        }
        const identity = this.identity ||= loadInstallationIdentity(this.stateRoot);
        const method = body === undefined ? 'GET' : 'POST';
        let raw = '';
        if (body !== undefined) {
            try {
                const serialized = JSON.stringify(body);
                if (typeof serialized !== 'string') {
                    throw new EntitlementAccessError('INVALID_REQUEST', 'Entitlement request payload is not JSON-serializable.');
                }
                raw = serialized;
            }
            catch (err) {
                if (err instanceof EntitlementAccessError)
                    throw err;
                throw new EntitlementAccessError('INVALID_REQUEST', 'Entitlement request payload is not JSON-serializable.');
            }
        }
        const headers = {
            'user-agent': USER_AGENT,
            'accept': 'application/json',
            'content-type': 'application/json'
        };
        if (!register) {
            if (!identity.installationId)
                await this.register();
            const timestamp = String(Math.floor(Date.now() / 1000));
            const nonce = crypto.randomBytes(24).toString('base64url');
            headers['x-causyne-installation'] = identity.installationId || '';
            headers['x-causyne-timestamp'] = timestamp;
            headers['x-causyne-nonce'] = nonce;
            headers['x-causyne-signature'] = sign(requestText(method, pathname, timestamp, nonce, digest(raw)), identity.privateKeyPem);
        }
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);
        timeout.unref?.();
        try {
            const response = await this.fetchFn(`${this.apiBase}${pathname}`, {
                method,
                headers,
                redirect: 'error',
                ...(body !== undefined ? { body: raw } : {}),
                signal: controller.signal
            });
            const declaredLength = Number(response.headers?.get?.('content-length') || '0');
            if (Number.isFinite(declaredLength) && declaredLength > MAX_ENTITLEMENT_RESPONSE_BYTES) {
                throw new EntitlementAccessError('SERVICE_ERROR', 'Entitlement service response exceeded size limit.');
            }
            let parsed = {};
            if (typeof response.text === 'function') {
                const rawText = await response.text().catch(() => '');
                if (Buffer.byteLength(rawText, 'utf8') > MAX_ENTITLEMENT_RESPONSE_BYTES) {
                    throw new EntitlementAccessError('SERVICE_ERROR', 'Entitlement service response exceeded size limit.');
                }
                if (rawText.trim()) {
                    try {
                        parsed = JSON.parse(rawText);
                    }
                    catch {
                        parsed = {};
                    }
                }
            }
            else {
                parsed = await response.json().catch(() => ({}));
            }
            if (!response.ok) {
                const errCode = typeof parsed?.error === 'string' && /^[A-Z0-9_]{1,64}$/i.test(parsed.error)
                    ? parsed.error
                    : 'SERVICE_ERROR';
                const errMessage = typeof parsed?.message === 'string' && parsed.message.trim()
                    ? safeDisplay(redactProviderSecrets(parsed.message)).slice(0, 400)
                    : `Entitlement service returned HTTP ${response.status}.`;
                throw new EntitlementAccessError(errCode, errMessage);
            }
            return parsed;
        }
        catch (error) {
            if (error instanceof EntitlementAccessError)
                throw error;
            throw new EntitlementAccessError('NETWORK_UNAVAILABLE', 'Cannot reach the Causyne licensing service. The current task is preserved; retry when connected.');
        }
        finally {
            clearTimeout(timeout);
        }
    }
    async register() {
        const identity = this.identity ||= loadInstallationIdentity(this.stateRoot);
        if (identity.installationId)
            return identity.installationId;
        if (this.registerPromise)
            return this.registerPromise;
        this.registerPromise = (async () => {
            const nonce = crypto.randomBytes(24).toString('base64url');
            const response = await this.call('/v1/installations', {
                publicKey: identity.publicKey,
                nonce,
                proof: sign(registrationText(identity.publicKey, nonce), identity.privateKeyPem)
            }, { register: true });
            if (typeof response?.installationId !== 'string' || !UUID_RE.test(response.installationId)) {
                throw new EntitlementAccessError('REGISTRATION_ERROR', 'Licensing service returned an invalid installation ID.');
            }
            const nextId = response.installationId;
            identity.installationId = nextId;
            saveInstallationIdentity(identity);
            return nextId;
        })().finally(() => {
            this.registerPromise = null;
        });
        return this.registerPromise;
    }
    async status() {
        const result = await this.call('/v1/status');
        if (!result || typeof result !== 'object' || Array.isArray(result)) {
            throw new EntitlementAccessError('SERVICE_ERROR', 'Entitlement service returned an invalid status payload.');
        }
        return result;
    }
    lease(requestId, sessionId) {
        if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128 || /[\r\n\0]/.test(requestId)) {
            throw new EntitlementAccessError('INVALID_REQUEST', 'Invalid lease request ID.');
        }
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 128 || /[\r\n\0]/.test(sessionId)) {
            throw new EntitlementAccessError('INVALID_REQUEST', 'Invalid lease session ID.');
        }
        return this.call('/v1/leases', { requestId, sessionId });
    }
    async checkout(plan) {
        if (!isValidLicensePlan(plan)) {
            throw new EntitlementAccessError('INVALID_PLAN', 'Unknown Causyne plan.');
        }
        const result = await this.call('/v1/checkout', { plan });
        if (typeof result?.url !== 'string' || !result.url.trim()) {
            throw new EntitlementAccessError('BAD_CHECKOUT_URL', 'Invalid checkout destination returned by server.');
        }
        let url;
        try {
            url = new URL(result.url);
        }
        catch {
            throw new EntitlementAccessError('BAD_CHECKOUT_URL', 'Invalid checkout destination returned by server.');
        }
        const host = url.hostname.toLowerCase();
        const allowedHost = isAllowedCheckoutHost(host);
        if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowedHost) {
            throw new EntitlementAccessError('BAD_CHECKOUT_URL', 'Invalid checkout destination returned by server.');
        }
        return result;
    }
    async recover(recoveryCode) {
        const normalized = typeof recoveryCode === 'string'
            ? recoveryCode.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '')
            : '';
        if (!RECOVERY_CODE_RE.test(normalized)) {
            throw new EntitlementAccessError('INVALID_RECOVERY_CODE', 'Recovery code must match CSYN-XXXX-XXXX-XXXX-XXXX.');
        }
        return this.call('/v1/recovery/claim', { recoveryCode: normalized });
    }
    async portal() {
        const result = await this.call('/v1/portal', {});
        if (typeof result?.url !== 'string' || !result.url.trim()) {
            throw new EntitlementAccessError('BAD_PORTAL_URL', 'Invalid billing portal URL returned by server.');
        }
        let url;
        try {
            url = new URL(result.url);
        }
        catch {
            throw new EntitlementAccessError('BAD_PORTAL_URL', 'Invalid billing portal URL returned by server.');
        }
        const host = url.hostname.toLowerCase();
        if (url.protocol !== 'https:' || url.username || url.password || url.port || !isAllowedCheckoutHost(host)) {
            throw new EntitlementAccessError('BAD_PORTAL_URL', 'Invalid billing portal URL returned by server.');
        }
        return result;
    }
    assertAllowedHttpsUrl(rawUrl, errorCode, errorMessage) {
        if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
            throw new EntitlementAccessError(errorCode, errorMessage);
        }
        let parsed;
        try {
            parsed = new URL(rawUrl);
        }
        catch {
            throw new EntitlementAccessError(errorCode, errorMessage);
        }
        if (parsed.protocol !== 'https:'
            || parsed.username
            || parsed.password
            || parsed.port
            || !isAllowedCheckoutHost(parsed.hostname.toLowerCase())) {
            throw new EntitlementAccessError(errorCode, errorMessage);
        }
        return parsed.toString();
    }
    sanitizeLabel(raw) {
        if (typeof raw !== 'string')
            return undefined;
        const clean = raw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 64);
        return clean || undefined;
    }
    async startDeviceLogin(deviceLabel) {
        const label = this.sanitizeLabel(deviceLabel) ?? this.sanitizeLabel(os.hostname()) ?? 'CLI Device';
        const result = await this.call('/v1/auth/device/start', { deviceLabel: label });
        if (typeof result?.deviceCode !== 'string' || !SAFE_DEVICE_CODE_RE.test(result.deviceCode)) {
            throw new EntitlementAccessError('SERVICE_ERROR', 'Licensing service returned an invalid device login code.');
        }
        this.assertAllowedHttpsUrl(result?.verificationUrl, 'BAD_VERIFICATION_URL', 'Invalid device verification URL returned by server.');
        return result;
    }
    async pollDeviceLogin(deviceCode) {
        const normalized = typeof deviceCode === 'string' ? deviceCode.trim() : '';
        if (!SAFE_DEVICE_CODE_RE.test(normalized)) {
            throw new EntitlementAccessError('INVALID_DEVICE_CODE', 'Invalid device login code.');
        }
        return this.call('/v1/auth/device/poll', { deviceCode: normalized });
    }
    async listDevices() {
        const result = await this.call('/v1/devices');
        if (!result || typeof result !== 'object' || !Array.isArray(result.devices)) {
            throw new EntitlementAccessError('SERVICE_ERROR', 'Licensing service returned an invalid device list.');
        }
        return result;
    }
    async revokeDevice(installationId) {
        const normalized = typeof installationId === 'string' ? installationId.trim() : '';
        if (!UUID_RE.test(normalized)) {
            throw new EntitlementAccessError('INVALID_INSTALLATION_ID', 'Valid installation ID (UUID) is required.');
        }
        return this.call('/v1/devices/revoke', { installationId: normalized });
    }
    async createInvite() {
        const result = await this.call('/v1/invites', {});
        if (typeof result?.inviteCode !== 'string' || !INVITE_CODE_RE.test(result.inviteCode)) {
            throw new EntitlementAccessError('SERVICE_ERROR', 'Licensing service returned an invalid team invite code.');
        }
        if (result.inviteUrl !== undefined) {
            this.assertAllowedHttpsUrl(result.inviteUrl, 'BAD_INVITE_URL', 'Invalid team invite URL returned by server.');
        }
        return result;
    }
    async joinInvite(inviteCode, deviceLabel) {
        const normalized = typeof inviteCode === 'string'
            ? inviteCode.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '')
            : '';
        if (!INVITE_CODE_RE.test(normalized)) {
            throw new EntitlementAccessError('INVALID_INVITE_CODE', 'Invite code must match CSYN-INV-XXXX-XXXX.');
        }
        const label = this.sanitizeLabel(deviceLabel);
        return this.call('/v1/invites/accept', {
            inviteCode: normalized,
            ...(label ? { deviceLabel: label } : {})
        });
    }
    /**
     * Smart activation helper: accepts either a CSYN-XXXX-XXXX-XXXX-XXXX license key
     * or a CSYN-INV-XXXX-XXXX team seat invite, even when pasted as part of a full CLI command.
     */
    async activate(rawInput, deviceLabel) {
        const text = typeof rawInput === 'string' ? rawInput.trim() : '';
        const inviteMatch = EMBEDDED_INVITE_CODE_RE.exec(text);
        if (inviteMatch) {
            return this.joinInvite(inviteMatch[0].toUpperCase(), deviceLabel);
        }
        const recoveryMatch = EMBEDDED_RECOVERY_CODE_RE.exec(text);
        if (recoveryMatch) {
            return this.recover(recoveryMatch[0].toUpperCase());
        }
        throw new EntitlementAccessError('INVALID_RECOVERY_CODE', 'Provide a license key (CSYN-XXXX-XXXX-XXXX-XXXX) or team invite (CSYN-INV-XXXX-XXXX).');
    }
}
/** Process-local gate. All AgentLoop instances in this process share one session. */
export class EntitlementGate {
    enabled;
    client;
    sessionId;
    activeRuns;
    pausedRuns;
    leaseUntil;
    leasePlan;
    blockedError;
    timer;
    pending;
    listeners;
    constructor(options) {
        const safeOpts = options && typeof options === 'object' ? options : {};
        this.enabled = typeof safeOpts.enabled === 'boolean' ? safeOpts.enabled : LICENSE_ENFORCEMENT_ENABLED;
        this.client = safeOpts.client ?? new EntitlementClient();
        this.sessionId = crypto.randomUUID();
        this.activeRuns = 0;
        this.pausedRuns = 0;
        this.leaseUntil = 0;
        this.leasePlan = null;
        this.blockedError = null;
        this.timer = null;
        this.pending = null;
        this.listeners = new Set();
    }
    async ensureLease() {
        if (!this.enabled)
            return { plan: 'development-disabled' };
        if (this.blockedError)
            throw this.blockedError;
        if (Date.now() + 500 < this.leaseUntil)
            return { plan: this.leasePlan };
        if (this.pending)
            return this.pending;
        this.pending = (async () => {
            const stateRoot = this.client instanceof EntitlementClient ? this.client.stateRoot : causyneHome();
            const enterprise = loadActiveEnterpriseLicense({ stateRoot });
            if (enterprise.found) {
                if (enterprise.valid && enterprise.license) {
                    const now = Date.now();
                    const expMs = Date.parse(enterprise.license.expiresAt);
                    this.leaseUntil = Math.min(expMs, now + 24 * 60 * 60 * 1000);
                    this.leasePlan = `enterprise:${enterprise.license.tier}`;
                    this.blockedError = null;
                    return {
                        plan: this.leasePlan,
                        orgId: enterprise.license.orgId,
                        orgName: enterprise.license.orgName,
                        seats: enterprise.license.seats,
                        offline: true,
                        expiresAt: enterprise.license.expiresAt
                    };
                }
                throw new EntitlementAccessError('INVALID_ENTERPRISE_LICENSE', enterprise.error || 'Installed enterprise license is invalid or expired.');
            }
            const requestId = crypto.randomUUID();
            try {
                const result = await this.client.lease(requestId, this.sessionId);
                if (!result || typeof result !== 'object' || Array.isArray(result)) {
                    throw new EntitlementAccessError('INVALID_LEASE', 'Licensing service returned an invalid lease payload.');
                }
                const now = Date.now();
                const rawExpiration = typeof result.expiresAt === 'string' ? Date.parse(result.expiresAt) : NaN;
                if (!Number.isFinite(rawExpiration) || rawExpiration <= now) {
                    throw new EntitlementAccessError('INVALID_LEASE', 'Licensing service returned an expired or invalid lease.');
                }
                const maxLeaseHorizon = now + 24 * 60 * 60 * 1000;
                this.leaseUntil = Math.min(rawExpiration, maxLeaseHorizon);
                this.leasePlan = typeof result.plan === 'string' ? result.plan : null;
                this.blockedError = null;
                if (this.client instanceof EntitlementClient && this.client.identity?.installationId && this.leasePlan) {
                    saveOfflineGraceLease({
                        stateRoot: this.client.stateRoot,
                        installationId: this.client.identity.installationId,
                        privateKeyPem: this.client.identity.privateKeyPem,
                        plan: this.leasePlan,
                        paidUntil: typeof result.paidUntil === 'string' ? result.paidUntil : null
                    });
                }
                return result;
            }
            catch (err) {
                if (err instanceof EntitlementAccessError
                    && err.code === 'NETWORK_UNAVAILABLE'
                    && this.client instanceof EntitlementClient) {
                    const identity = this.client.identity ||= loadInstallationIdentity(this.client.stateRoot);
                    const grace = loadValidOfflineGraceLease({
                        stateRoot: this.client.stateRoot,
                        installationId: identity.installationId,
                        publicKeyBase64Url: identity.publicKey
                    });
                    if (grace) {
                        const now = Date.now();
                        this.leaseUntil = Math.min(Date.parse(grace.graceUntil), now + 15 * 60 * 1000);
                        this.leasePlan = grace.plan;
                        this.blockedError = null;
                        return {
                            plan: grace.plan,
                            offlineGrace: true,
                            expiresAt: grace.graceUntil,
                            paidUntil: grace.paidUntil
                        };
                    }
                }
                throw err;
            }
        })().finally(() => {
            this.pending = null;
        });
        return this.pending;
    }
    async begin(onBlocked) {
        if (!this.enabled)
            return;
        await this.ensureLease();
        this.activeRuns++;
        if (typeof onBlocked === 'function') {
            this.listeners.add(onBlocked);
        }
        if (this.activeRuns === 1 && !this.timer) {
            // In-process only while tasks run. No daemon or remotely accessible port.
            this.timer = setInterval(() => {
                if (this.pausedRuns >= this.activeRuns || Date.now() < this.leaseUntil)
                    return;
                void this.ensureLease().catch((error) => {
                    this.blockedError = error;
                    for (const listener of this.listeners) {
                        try {
                            listener(error);
                        }
                        catch { /* do not crash current tool */ }
                    }
                });
            }, 1000);
            this.timer.unref?.();
        }
    }
    pause() {
        if (this.enabled)
            this.pausedRuns = Math.min(this.activeRuns, this.pausedRuns + 1);
    }
    resume() {
        if (this.enabled)
            this.pausedRuns = Math.max(0, this.pausedRuns - 1);
    }
    async beforeStep() {
        if (!this.enabled)
            return;
        await this.ensureLease();
    }
    dispose() {
        this.activeRuns = 0;
        this.pausedRuns = 0;
        this.listeners.clear();
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
    end(onBlocked) {
        if (!this.enabled)
            return;
        if (typeof onBlocked === 'function')
            this.listeners.delete(onBlocked);
        this.activeRuns = Math.max(0, this.activeRuns - 1);
        this.pausedRuns = Math.min(this.pausedRuns, this.activeRuns);
        if (this.activeRuns === 0) {
            if (this.timer) {
                clearInterval(this.timer);
                this.timer = null;
            }
            this.listeners.clear();
        }
    }
}
let processGate;
export function getProcessEntitlementGate() {
    return processGate ||= new EntitlementGate();
}
export async function runDeviceLoginCommand(deviceLabel) {
    const client = new EntitlementClient();
    const started = await client.startDeviceLogin(deviceLabel);
    console.log(`Device login code : ${safeDisplay(started.userCode)}`);
    console.log(`Approve in browser: ${safeDisplay(started.verificationUrl)}`);
    console.log('Waiting for browser approval (press Ctrl+C to cancel)...');
    const intervalMs = Math.max(2000, Math.min(15000, Number(started.intervalSeconds || 3) * 1000));
    const deadlineMs = Date.parse(String(started.expiresAt || '')) || (Date.now() + 10 * 60 * 1000);
    while (Date.now() < deadlineMs) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        const poll = await client.pollDeviceLogin(started.deviceCode);
        if (poll?.status === 'approved') {
            console.log(`Device activated: ${safeDisplay(poll.plan ?? 'pro')} (paid through ${safeDisplay(poll.paidUntil ?? 'active')})`);
            return;
        }
    }
    throw new EntitlementAccessError('DEVICE_CODE_EXPIRED', 'Device login code expired. Run `causyne login` again.');
}
export async function runLicenseCommand(action = 'status', plan = '') {
    const normalizedAction = typeof action === 'string' ? action.trim().toLowerCase() : 'status';
    const normalizedPlan = typeof plan === 'string' ? plan.trim() : '';
    if (/[\r\n\0]/.test(normalizedPlan)) {
        throw new EntitlementAccessError('INVALID_PLAN', 'Unknown Causyne plan.');
    }
    const client = new EntitlementClient();
    if (normalizedAction === 'plans') {
        console.log('Causyne plans:');
        console.log('  Starter  : starter_monthly ($9/mo, 2 machines), starter_annual ($90/yr, 2 machines)');
        console.log('  Pro      : monthly ($12/mo, 5 machines), annual ($99/yr, 5 machines), two_month_pass ($22), two_year_pass ($179)');
        console.log('  Advanced : advanced_monthly ($29/mo, 5 machines), advanced_annual ($290/yr, 5 machines)');
        console.log('  Enterprise: Signed offline/air-gapped license files supported via enterprise.lic');
        console.log('Free tier includes 6 hours/day of active agent execution (resets 00:00 UTC).');
        console.log('Paid access covers Causyne software only and does not include third-party LLM inference.');
        return;
    }
    if (normalizedAction === 'status') {
        const enterprise = loadActiveEnterpriseLicense();
        if (enterprise.found) {
            if (enterprise.valid && enterprise.license) {
                console.log(`Causyne software entitlement: enterprise (${safeDisplay(enterprise.license.tier)})`);
                console.log(`Organization : ${safeDisplay(enterprise.license.orgName)} (${safeDisplay(enterprise.license.orgId)})`);
                console.log(`Licensed seats: ${enterprise.license.seats}`);
                console.log(`Valid through : ${safeDisplay(enterprise.license.expiresAt)}`);
                console.log(`License file  : ${safeDisplay(enterprise.sourcePath || '')}`);
                return;
            }
            console.log(`Enterprise license error (${safeDisplay(enterprise.sourcePath || '')}): ${safeDisplay(enterprise.error || 'invalid')}`);
        }
        const data = await client.status();
        console.log(`Causyne software entitlement: ${safeDisplay(data.entitlement ?? 'unknown')}`);
        if (data.paidUntil) {
            console.log(`Paid through: ${safeDisplay(data.paidUntil)}`);
            if (typeof data.recoveryCode === 'string' && data.recoveryCode.trim()) {
                console.log(`Recovery code (save for other devices): ${safeDisplay(data.recoveryCode)}`);
            }
        }
        else {
            const remSec = typeof data.remainingSeconds === 'number' && Number.isFinite(data.remainingSeconds) && data.remainingSeconds > 0
                ? data.remainingSeconds
                : 0;
            const daySec = typeof data.dailySeconds === 'number' && Number.isFinite(data.dailySeconds) && data.dailySeconds > 0
                ? data.dailySeconds
                : 0;
            console.log(`Free allowance remaining: ${Math.floor(remSec / 60)} of ${Math.floor(daySec / 60)} minutes`);
            console.log(`UTC reset: ${safeDisplay(data.resetsAt ?? 'unknown')}`);
            if (remSec === 0) {
                console.log(safeDisplay(typeof data.upgradeMessage === 'string' ? data.upgradeMessage : DAILY_LIMIT_SUPPORT_MESSAGE));
            }
        }
        console.log('Model-provider inference has separate limits and costs.');
        return;
    }
    if (normalizedAction === 'buy') {
        const result = await client.checkout(normalizedPlan);
        console.log(`Checkout: ${safeDisplay(result.url)}`);
        console.log('Your entitlement activates only after the provider confirms payment.');
        return;
    }
    if (normalizedAction === 'login') {
        await runDeviceLoginCommand(normalizedPlan || undefined);
        return;
    }
    if (normalizedAction === 'activate') {
        const result = await client.activate(normalizedPlan);
        console.log(`License activated: ${safeDisplay(result.plan ?? 'pro')} (paid through ${safeDisplay(result.paidUntil ?? 'active')})`);
        return;
    }
    if (normalizedAction === 'recover') {
        const result = await client.recover(normalizedPlan);
        console.log(`License linked: ${safeDisplay(result.plan ?? 'pro')} (paid through ${safeDisplay(result.paidUntil ?? 'active')})`);
        return;
    }
    if (normalizedAction === 'devices') {
        const result = await client.listDevices();
        console.log(`Linked devices (${result.usedDevices}/${result.maxDevices}) on ${safeDisplay(result.plan ?? 'free')}:`);
        for (const dev of result.devices) {
            const marker = dev.isCurrent ? ' (this device)' : '';
            console.log(`  - ${safeDisplay(dev.installationId)}  ${safeDisplay(dev.deviceLabel || 'CLI Device')}${marker}`);
        }
        return;
    }
    if (normalizedAction === 'revoke') {
        const result = await client.revokeDevice(normalizedPlan);
        console.log(`Device revoked: ${safeDisplay(result.revokedInstallationId)} (${result.usedDevices}/${result.maxDevices} slots in use)`);
        return;
    }
    if (normalizedAction === 'invite') {
        const result = await client.createInvite();
        console.log(`Team invite code: ${safeDisplay(result.inviteCode)}`);
        if (result.inviteUrl)
            console.log(`Activation URL  : ${safeDisplay(result.inviteUrl)}`);
        console.log(`Expires at      : ${safeDisplay(result.expiresAt ?? '72h')}`);
        return;
    }
    if (normalizedAction === 'join') {
        const result = await client.joinInvite(normalizedPlan);
        console.log(`Joined team license: ${safeDisplay(result.plan ?? 'pro')} (paid through ${safeDisplay(result.paidUntil ?? 'active')})`);
        return;
    }
    if (normalizedAction === 'portal') {
        const result = await client.portal();
        console.log(`Billing portal: ${safeDisplay(result.url)}`);
        return;
    }
    throw new EntitlementAccessError('UNKNOWN_COMMAND', 'Use: causyne license status | plans | buy <plan> | login | activate <key> | recover <code> | devices | revoke <id> | invite | join <code> | portal.');
}

/**
 * Manifest-driven locator and HTTPS + SHA-256 verified auto-provisioner for
 * Causyne Game (official separate AI Game Studio workspace).
 *
 * Mirrors the security guarantees of `src/engines/installer.ts`:
 * - Explicit consent gate (`confirm: true`) before downloading/extracting.
 * - Public HTTPS-only downloads (or `file://` for explicitly supplied local manifests).
 * - Strict byte limits, redirect hop caps, SHA-256 verification before extraction.
 * - Atomic versioned installs under `~/.causyne/game/versions/<version>/` + `current.json`.
 * - Zero shell interpolation and zero hidden background daemons.
 */
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertPublicWebUrl } from '../browser/urlPolicy.js';
import { causyneHome, resolveUserPath } from '../utils/paths.js';
const execFileAsync = promisify(execFile);
const MANIFEST_LIMIT = 1024 * 1024;
const ARCHIVE_LIMIT = 512 * 1024 * 1024;
const DEFAULT_GAME_MANIFEST = 'https://github.com/ikbal-causyne/causyne-game/releases/latest/download/causyne-game.json';
export function defaultGameManifestUrl() {
    const override = process.env['CAUSYNE_GAME_MANIFEST'];
    return override && override.trim() ? override.trim() : DEFAULT_GAME_MANIFEST;
}
export function gameInstallRoot() {
    return path.join(causyneHome(), 'game');
}
export function gameDataDir() {
    const override = process.env['CAUSYNE_GAME_DATA_DIR'];
    if (override && override.trim())
        return resolveUserPath(override);
    return path.join(causyneHome(), 'game-data');
}
function validVersion(value) {
    // Version strings become directory names on every supported platform.
    return /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(value)
        && !value.endsWith('.')
        && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}
function matchesReleaseVersion(packageVersion, releaseVersion) {
    // A manifest may use a channel label instead of a package version.
    // Compare actual versioned releases, allowing the conventional v tag prefix.
    const semver = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
    if (!semver.test(releaseVersion))
        return true;
    return Boolean(packageVersion && packageVersion.replace(/^v(?=\d)/, '') === releaseVersion.replace(/^v(?=\d)/, ''));
}
function packageRootDir() {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return path.resolve(here, '..', '..');
}
function readPackageVersionSync(pkgPath) {
    try {
        const raw = JSON.parse(fsSync.readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
            return null;
        const version = raw.version;
        return typeof version === 'string' && version.trim() ? version.trim() : undefined;
    }
    catch {
        return null;
    }
}
function candidateStat(file) {
    try {
        return fsSync.statSync(file, { throwIfNoEntry: false });
    }
    catch {
        return undefined;
    }
}
function inspectCandidateDir(dir, source) {
    if (!dir || dir.includes('\0'))
        return null;
    const resolved = path.resolve(dir);
    const serverEntry = path.join(resolved, 'server.ts');
    const packageJson = path.join(resolved, 'package.json');
    try {
        if (!fsSync.statSync(resolved).isDirectory())
            return null;
        if (!fsSync.statSync(serverEntry).isFile())
            return null;
        if (!fsSync.statSync(packageJson).isFile())
            return null;
    }
    catch {
        return null;
    }
    const hasStudioBuild = candidateStat(path.join(resolved, 'studio', 'build', 'index.html'))?.isFile() === true
        || candidateStat(path.join(resolved, 'build', 'index.html'))?.isFile() === true;
    const hasNodeModules = candidateStat(path.join(resolved, 'node_modules'))?.isDirectory() === true;
    const version = readPackageVersionSync(packageJson);
    if (version === null)
        return null;
    return {
        dir: resolved,
        serverEntry,
        packageJson,
        source,
        ...(version ? { version } : {}),
        hasStudioBuild,
        hasNodeModules
    };
}
function readManagedCurrentPointer(root = gameInstallRoot()) {
    const pointerFile = path.join(root, 'current.json');
    try {
        const parsed = JSON.parse(fsSync.readFileSync(pointerFile, 'utf8').replace(/^\uFEFF/, ''));
        if (parsed.product !== undefined && parsed.product !== 'causyne-game')
            return null;
        if (typeof parsed.version !== 'string' || !validVersion(parsed.version))
            return null;
        const versionsRoot = path.resolve(root, 'versions');
        const target = path.resolve(versionsRoot, parsed.version);
        const relative = path.relative(versionsRoot, target);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
            return null;
        const sha256 = typeof parsed.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(parsed.sha256)
            ? parsed.sha256.toLowerCase()
            : undefined;
        const installedAt = typeof parsed.installedAt === 'string' ? parsed.installedAt : undefined;
        const revision = sha256 || installedAt ? JSON.stringify([sha256 ?? '', installedAt ?? '']) : undefined;
        return { version: parsed.version, dir: target, ...(sha256 ? { sha256 } : {}), ...(revision ? { revision } : {}) };
    }
    catch {
        return null;
    }
}
export function snapshotGameStudioLocation() {
    const envDir = process.env['CAUSYNE_GAME_DIR'];
    return { envDir: envDir?.trim() ? resolveUserPath(envDir) : undefined, managedRoot: gameInstallRoot() };
}
/**
 * Locate an installed Causyne Game workspace in priority order:
 * 1. Explicit `--dir` argument
 * 2. `CAUSYNE_GAME_DIR` environment override
 * 3. Managed installation under `~/.causyne/game/current.json`
 * 4. Sibling workspace checkout (`../causyne-game`)
 */
export function locateGameStudio(explicitDir, location = snapshotGameStudioLocation()) {
    if (explicitDir && explicitDir.trim()) {
        return inspectCandidateDir(resolveUserPath(explicitDir), 'explicit');
    }
    const envDir = location.envDir;
    if (envDir) {
        const found = inspectCandidateDir(envDir, 'env');
        if (found)
            return found;
    }
    const managed = readManagedCurrentPointer(location.managedRoot);
    if (managed) {
        const found = inspectCandidateDir(managed.dir, 'managed');
        if (found && matchesReleaseVersion(found.version, managed.version))
            return { ...found, ...(managed.revision ? { installRevision: managed.revision } : {}) };
    }
    const sibling = path.resolve(packageRootDir(), '..', 'causyne-game');
    return inspectCandidateDir(sibling, 'sibling');
}
function timeoutSignal(timeoutMs, signal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
async function fetchHttpsBounded(initialUrl, headers, limit, timeoutMs, signal, expectedSize) {
    const downloadSignal = timeoutSignal(timeoutMs, signal);
    let current = initialUrl;
    for (let hops = 0; hops < 6; hops++) {
        downloadSignal.throwIfAborted();
        const verified = await assertPublicWebUrl(current);
        downloadSignal.throwIfAborted();
        if (verified.protocol !== 'https:')
            throw new Error('Causyne Game download must remain on HTTPS');
        const response = await fetch(verified.href, {
            redirect: 'manual',
            headers,
            signal: downloadSignal
        });
        if (downloadSignal.aborted) {
            await response.body?.cancel().catch(() => { });
            downloadSignal.throwIfAborted();
        }
        if ([301, 302, 303, 307, 308].includes(response.status)) {
            const loc = response.headers.get('location');
            await response.body?.cancel().catch(() => { });
            if (!loc)
                throw new Error(`Causyne Game download redirect missing Location header (HTTP ${response.status})`);
            current = new URL(loc, verified).href;
            continue;
        }
        if (!response.ok) {
            await response.body?.cancel().catch(() => { });
            throw new Error(`Request failed with HTTP ${response.status}`);
        }
        if (response.status === 206 || response.headers.has('content-range')) {
            await response.body?.cancel().catch(() => { });
            throw new Error('Causyne Game download returned a partial response');
        }
        const declared = Number(response.headers.get('content-length') || 0);
        const encoding = response.headers.get('content-encoding');
        if (expectedSize !== undefined && declared > 0 && (!encoding || encoding.toLowerCase() === 'identity') && declared !== expectedSize) {
            await response.body?.cancel().catch(() => { });
            throw new Error('Causyne Game archive size does not match the manifest');
        }
        if (Number.isFinite(declared) && declared > limit) {
            await response.body?.cancel().catch(() => { });
            throw new Error(`Response exceeds maximum allowed size (${limit} bytes)`);
        }
        if (!response.body) {
            const ab = await response.arrayBuffer();
            if (expectedSize !== undefined && ab.byteLength !== expectedSize)
                throw new Error('Causyne Game archive size does not match the manifest');
            if (ab.byteLength > limit)
                throw new Error(`Response exceeds maximum allowed size (${limit} bytes)`);
            return { buffer: Buffer.from(ab), finalUrl: verified.href };
        }
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                if (value) {
                    total += value.byteLength;
                    if (expectedSize !== undefined && total > expectedSize) {
                        await reader.cancel().catch(() => { });
                        throw new Error('Causyne Game archive size does not match the manifest');
                    }
                    if (total > limit) {
                        await reader.cancel().catch(() => { });
                        throw new Error(`Response exceeds maximum allowed size (${limit} bytes)`);
                    }
                    chunks.push(Buffer.from(value));
                }
            }
        }
        finally {
            reader.releaseLock();
        }
        return { buffer: Buffer.concat(chunks, total), finalUrl: verified.href };
    }
    throw new Error('Causyne Game download exceeded maximum redirect hops');
}
function isManifestUrl(location) {
    return /^(?:https?|file):/i.test(location) || /^[a-z][a-z0-9+.-]+:\/\//i.test(location);
}
async function readManifestLocation(location, signal) {
    if (isManifestUrl(location) && !/^(?:https|file):/i.test(location))
        throw new Error('Causyne Game manifest must use HTTPS or a local file');
    if (/^https:/i.test(location)) {
        const { buffer, finalUrl } = await fetchHttpsBounded(location, { accept: 'application/json', 'user-agent': 'Causyne-Agent' }, MANIFEST_LIMIT, 20_000, signal);
        return { text: buffer.toString('utf8'), base: finalUrl };
    }
    const file = /^file:/i.test(location) ? fileURLToPath(location) : resolveUserPath(location);
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MANIFEST_LIMIT)
        throw new Error('Manifest is missing or larger than 1 MB');
    const bytes = await fs.readFile(file, { ...(signal ? { signal } : {}) });
    if (bytes.byteLength > MANIFEST_LIMIT)
        throw new Error('Manifest is larger than 1 MB');
    const text = bytes.toString('utf8');
    return { text, base: pathToFileURL(file).href };
}
async function parseGameManifest(location, signal) {
    const { text, base } = await readManifestLocation(location, signal);
    let parsed;
    try {
        parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    }
    catch {
        throw new Error('Causyne Game manifest is not valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Causyne Game manifest must be a JSON object');
    }
    const rec = parsed;
    if (rec.schema !== 1)
        throw new Error('Unsupported Causyne Game manifest schema');
    if (rec.product !== 'causyne-game')
        throw new Error('Manifest product must be "causyne-game"');
    if (typeof rec.version !== 'string' || !validVersion(rec.version)) {
        throw new Error('Invalid Causyne Game release version');
    }
    if (rec.license !== undefined && (typeof rec.license !== 'string' || rec.license.length > 200)) {
        throw new Error('Invalid Causyne Game release license');
    }
    if (!rec.archive || typeof rec.archive !== 'object' || Array.isArray(rec.archive)) {
        throw new Error('Causyne Game manifest has no archive descriptor');
    }
    const arch = rec.archive;
    if (typeof arch.url !== 'string' || !arch.url.trim())
        throw new Error('Causyne Game archive has no URL');
    if (typeof arch.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(arch.sha256)) {
        throw new Error('Causyne Game archive has no valid SHA-256 digest');
    }
    if (arch.size !== undefined && (!Number.isInteger(arch.size) || arch.size < 1 || arch.size > ARCHIVE_LIMIT)) {
        throw new Error('Causyne Game archive size is invalid');
    }
    if (arch.format !== undefined && arch.format !== 'tar.gz') {
        throw new Error('Unsupported Causyne Game archive format (expected tar.gz)');
    }
    resolveArchiveUrl(arch.url.trim(), base);
    return {
        manifest: {
            schema: 1,
            product: 'causyne-game',
            version: rec.version,
            ...(typeof rec.license === 'string' ? { license: rec.license } : {}),
            archive: {
                url: arch.url.trim(),
                sha256: arch.sha256.toLowerCase(),
                ...(typeof arch.size === 'number' ? { size: arch.size } : {}),
                format: 'tar.gz'
            }
        },
        base
    };
}
function resolveArchiveUrl(url, base) {
    let resolved;
    try {
        resolved = new URL(url, base).href;
    }
    catch {
        throw new Error('Causyne Game archive URL is invalid');
    }
    const protocol = new URL(resolved).protocol;
    const localManifest = base.startsWith('file:');
    if (protocol !== 'https:' && !(localManifest && protocol === 'file:')) {
        throw new Error('Causyne Game archive must use HTTPS, or a local file URL from a local manifest');
    }
    return resolved;
}
async function readArchiveBytes(url, base, signal, expectedSize) {
    const resolved = resolveArchiveUrl(url, base);
    if (new URL(resolved).protocol === 'file:') {
        const file = fileURLToPath(resolved);
        const stat = await fs.stat(file);
        if (!stat.isFile() || stat.size > ARCHIVE_LIMIT)
            throw new Error('Causyne Game archive is missing or too large');
        if (expectedSize !== undefined && stat.size !== expectedSize) {
            throw new Error('Causyne Game archive size does not match the manifest');
        }
        const buffer = await fs.readFile(file, { ...(signal ? { signal } : {}) });
        if (buffer.byteLength > ARCHIVE_LIMIT)
            throw new Error('Causyne Game archive is too large');
        return buffer;
    }
    const { buffer } = await fetchHttpsBounded(resolved, { accept: 'application/octet-stream', 'user-agent': 'Causyne-Agent' }, ARCHIVE_LIMIT, 600_000, signal, expectedSize);
    return buffer;
}
function resolveTarExecutable() {
    if (process.platform === 'win32') {
        const sysRoot = process.env['SystemRoot'] || 'C:\\Windows';
        const winTar = path.join(sysRoot, 'System32', 'tar.exe');
        if (fsSync.existsSync(winTar))
            return winTar;
    }
    return 'tar';
}
async function verifyTarSafety(archivePath, signal) {
    const { stdout } = await execFileAsync(resolveTarExecutable(), ['-tzf', path.basename(archivePath)], {
        cwd: path.dirname(archivePath),
        signal,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true
    });
    const entries = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (entries.length === 0)
        throw new Error('Causyne Game archive is empty');
    for (const entry of entries) {
        if (entry.startsWith('/') || entry.startsWith('\\') || /^[a-zA-Z]:/.test(entry)) {
            throw new Error(`Refusing archive with absolute path entry: ${entry}`);
        }
        const normalized = path.posix.normalize(entry.replace(/\\/g, '/'));
        if (normalized === '..' || normalized.startsWith('../')) {
            throw new Error(`Refusing archive with path traversal entry: ${entry}`);
        }
    }
}
async function resolveExtractedRoot(stageDir) {
    const direct = inspectCandidateDir(stageDir, 'managed');
    if (direct?.hasNodeModules && direct.hasStudioBuild)
        return stageDir;
    const children = await fs.readdir(stageDir, { withFileTypes: true });
    const candidates = children
        .filter((item) => item.isDirectory())
        .map((item) => inspectCandidateDir(path.join(stageDir, item.name), 'managed'))
        .filter((candidate) => candidate !== null);
    const runnable = candidates.filter((candidate) => candidate.hasNodeModules && candidate.hasStudioBuild);
    if (runnable.length === 1 && runnable[0])
        return runnable[0].dir;
    if (runnable.length > 1)
        throw new Error('Extracted archive contains multiple Causyne Game runtime directories');
    if (direct || candidates.length > 0)
        throw new Error('Causyne Game archive is missing runtime dependencies or the studio build');
    throw new Error('Extracted archive does not contain a valid Causyne Game runtime (missing server.ts or package.json)');
}
async function assertNoEscapingSymlinks(rootDir) {
    const realRoot = await fs.realpath(rootDir);
    const stack = [realRoot];
    while (stack.length > 0) {
        const current = stack.pop();
        const entries = await fs.readdir(current, { withFileTypes: true });
        for (const entry of entries) {
            const full = path.join(current, entry.name);
            if (entry.isSymbolicLink()) {
                const target = await fs.realpath(full);
                const rel = path.relative(realRoot, target);
                if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
                    throw new Error(`Refusing archive with symlink escaping install root: ${entry.name}`);
                }
            }
            else if (entry.isDirectory()) {
                stack.push(full);
            }
        }
    }
}
/**
 * Download, SHA-256 verify, and atomically install Causyne Game into `~/.causyne/game/`.
 */
export function installGameStudio(options) {
    const request = { ...options, manifestUrl: options.manifestUrl?.trim() || defaultGameManifestUrl() };
    const manifestLocation = isManifestUrl(request.manifestUrl) ? request.manifestUrl : resolveUserPath(request.manifestUrl);
    const root = gameInstallRoot();
    const signal = request.signal;
    let cancelQueued;
    const result = installQueue.then(() => {
        if (cancelQueued)
            signal?.removeEventListener('abort', cancelQueued);
        return installGameStudioOnce(request, manifestLocation, root);
    });
    installQueue = result.then(() => { }, () => { });
    if (!signal)
        return result;
    // A cancellation while queued must not wait for an unrelated download.
    // The queue still drains the aborted request without starting its install.
    return new Promise((resolve, reject) => {
        cancelQueued = () => {
            const reason = signal.reason;
            resolve({
                success: false,
                manifestUrl: request.manifestUrl,
                error: reason instanceof Error ? reason.message : String(reason ?? 'Installation cancelled')
            });
        };
        signal.addEventListener('abort', cancelQueued, { once: true });
        if (signal.aborted)
            cancelQueued();
        void result.then(resolve, reject);
    });
}
let installQueue = Promise.resolve();
async function installGameStudioOnce(options, manifestLocation, root) {
    const manifestUrl = options.manifestUrl?.trim() || defaultGameManifestUrl();
    const baseResult = { success: false, manifestUrl };
    try {
        options.signal?.throwIfAborted();
        const { manifest, base } = await parseGameManifest(manifestLocation, options.signal);
        options.signal?.throwIfAborted();
        const targetDir = path.join(root, 'versions', manifest.version);
        const current = readManagedCurrentPointer(root);
        const installed = current?.version === manifest.version && current.sha256 === manifest.archive.sha256
            ? inspectCandidateDir(targetDir, 'managed')
            : null;
        if (installed?.hasNodeModules && installed.hasStudioBuild && matchesReleaseVersion(installed.version, manifest.version)) {
            return {
                ...baseResult,
                success: true,
                installed: true,
                alreadyInstalled: true,
                version: manifest.version,
                ...(manifest.license ? { license: manifest.license } : {}),
                ...(manifest.archive.size ? { size: manifest.archive.size } : {}),
                path: targetDir
            };
        }
        const details = {
            ...baseResult,
            version: manifest.version,
            ...(manifest.license ? { license: manifest.license } : {}),
            ...(manifest.archive.size ? { size: manifest.archive.size } : {})
        };
        if (options.confirm !== true) {
            return { ...details, requiresConsent: true };
        }
        const bytes = await readArchiveBytes(manifest.archive.url, base, options.signal, manifest.archive.size);
        options.signal?.throwIfAborted();
        if (manifest.archive.size !== undefined && bytes.length !== manifest.archive.size) {
            throw new Error('Causyne Game archive size does not match the manifest');
        }
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (digest.toLowerCase() !== manifest.archive.sha256.toLowerCase()) {
            throw new Error('Causyne Game archive SHA-256 does not match the manifest');
        }
        const versionsDir = path.join(root, 'versions');
        await fs.mkdir(versionsDir, { recursive: true, mode: 0o700 });
        const stageRoot = await fs.mkdtemp(path.join(versionsDir, `.stage-${manifest.version}-`));
        const archivePath = path.join(stageRoot, 'bundle.tar.gz');
        const extractDir = path.join(stageRoot, 'extract');
        try {
            await fs.mkdir(extractDir, { mode: 0o700 });
            await fs.writeFile(archivePath, bytes, { mode: 0o600, ...(options.signal ? { signal: options.signal } : {}) });
            await verifyTarSafety(archivePath, options.signal);
            await execFileAsync(resolveTarExecutable(), ['-xzf', path.basename(archivePath), '-C', path.basename(extractDir)], {
                cwd: stageRoot,
                signal: options.signal,
                maxBuffer: 16 * 1024 * 1024,
                windowsHide: true
            });
            await assertNoEscapingSymlinks(extractDir);
            const validRoot = await resolveExtractedRoot(extractDir);
            // The selected runtime must remain self-contained after it is moved.
            if (validRoot !== extractDir)
                await assertNoEscapingSymlinks(validRoot);
            const candidate = inspectCandidateDir(validRoot, 'managed');
            if (!candidate?.hasNodeModules || !candidate.hasStudioBuild) {
                throw new Error('Causyne Game archive is missing runtime dependencies or the studio build');
            }
            if (!matchesReleaseVersion(candidate.version, manifest.version)) {
                throw new Error('Causyne Game runtime package version does not match the release manifest');
            }
            options.signal?.throwIfAborted();
            // Keep the prior runtime until the replacement and its pointer both commit.
            const backup = path.join(versionsDir, `.backup-${manifest.version}-${randomUUID()}`);
            const pointerFile = path.join(root, 'current.json');
            const pointerTmp = `${pointerFile}.tmp-${randomUUID()}`;
            let movedPrevious = false;
            let movedReplacement = false;
            try {
                try {
                    await fs.rename(targetDir, backup);
                    movedPrevious = true;
                }
                catch (error) {
                    if (error.code !== 'ENOENT')
                        throw error;
                }
                await fs.rename(validRoot, targetDir);
                movedReplacement = true;
                await fs.writeFile(pointerTmp, JSON.stringify({
                    product: 'causyne-game',
                    version: manifest.version,
                    sha256: manifest.archive.sha256,
                    installedAt: new Date().toISOString()
                }, null, 2), { mode: 0o600 });
                options.signal?.throwIfAborted();
                await fs.rename(pointerTmp, pointerFile);
            }
            catch (error) {
                try {
                    if (movedReplacement)
                        await fs.rm(targetDir, { recursive: true, force: true });
                    if (movedPrevious)
                        await fs.rename(backup, targetDir);
                }
                catch (rollbackError) {
                    const detail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
                    throw new Error(`Causyne Game installation failed and rollback was incomplete: ${detail}${movedPrevious ? `. Previous runtime retained at ${backup}` : ''}`, { cause: error });
                }
                throw error;
            }
            finally {
                await fs.rm(pointerTmp, { force: true }).catch(() => { });
            }
            if (movedPrevious)
                await fs.rm(backup, { recursive: true, force: true }).catch(() => { });
        }
        finally {
            await fs.rm(stageRoot, { recursive: true, force: true }).catch(() => { });
        }
        return {
            ...details,
            success: true,
            installed: true,
            alreadyInstalled: false,
            path: targetDir
        };
    }
    catch (error) {
        return {
            ...baseResult,
            error: error instanceof Error ? error.message : String(error)
        };
    }
}

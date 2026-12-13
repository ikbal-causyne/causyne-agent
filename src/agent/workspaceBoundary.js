/**
 * Resolve the nearest existing ancestor before checking workspace containment.
 *
 * `path.resolve()` only removes lexical `..`; it does not follow symlinks. An
 * allowed path like `<workspace>/linked/outside.txt` might actually write to an
 * unrelated directory. This helper follows every *existing* path component,
 * including symlinked directory ancestors, before evaluating the boundary.
 *
 * The final path is permitted to be absent (needed for fs_write / mkdir).
 * A dangling symlink, inaccessible ancestor, or symlink cycle is denied.
 * This protects the central path policy; it is not an OS sandbox and cannot
 * eliminate TOCTOU races if an external actor retargets a link during I/O.
 */
import fs from 'node:fs';
import path from 'node:path';
function errorCode(value) {
    return typeof value === 'object' && value !== null && 'code' in value
        ? String(value.code) : undefined;
}
export function stripWindowsExtendedPrefix(value) {
    if (value.startsWith('\\\\?\\UNC\\')) {
        return `\\\\${value.slice(8)}`;
    }
    if (value.startsWith('\\\\?\\')) {
        return value.slice(4);
    }
    return value;
}
export function normalizePathForCompare(value, platform = process.platform) {
    const stripped = stripWindowsExtendedPrefix(value);
    return platform === 'win32' ? stripped.toLowerCase() : stripped;
}
export function realpathNative(target) {
    const resolver = typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native
        : fs.realpathSync;
    return stripWindowsExtendedPrefix(resolver(target));
}
export function isSamePhysicalPath(first, second, platform = process.platform) {
    return normalizePathForCompare(first, platform) === normalizePathForCompare(second, platform);
}
export function physicalPath(target) {
    if (typeof target !== 'string' || target.length === 0)
        return null;
    let candidate = path.resolve(stripWindowsExtendedPrefix(target));
    const missing = [];
    for (let depth = 0; depth < 1024; depth++) {
        try {
            fs.lstatSync(candidate); // lstat also sees dangling symlinks.
        }
        catch (error) {
            if (errorCode(error) !== 'ENOENT')
                return null;
            const parent = path.dirname(candidate);
            if (parent === candidate)
                return null;
            missing.unshift(path.basename(candidate));
            candidate = parent;
            continue;
        }
        try {
            const resolved = realpathNative(candidate);
            return path.resolve(resolved, ...missing);
        }
        catch {
            return null; // dangling link, inaccessible target, or symlink loop
        }
    }
    return null;
}
function normalizeCompare(value) {
    return normalizePathForCompare(value);
}
export function isWithinPhysicalPath(child, parent) {
    const relative = path.relative(normalizeCompare(parent), normalizeCompare(child));
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}
/** The current Sandbox OS hard-deny list, applied to physical paths as well. */
export function isProtectedPhysicalPath(target) {
    if (process.platform === 'darwin') {
        if (isWithinPhysicalPath(target, '/private/var/folders') || isWithinPhysicalPath(target, '/private/var/tmp') || isWithinPhysicalPath(target, '/tmp')) {
            return false;
        }
    }
    const winSystemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
    const winProgramFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const winProgramFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const winProgramData = process.env.ProgramData || 'C:\\ProgramData';
    const blocked = process.platform === 'win32'
        ? [
            'C:\\Windows',
            'C:\\Program Files',
            'C:\\Program Files (x86)',
            'C:\\ProgramData',
            winSystemRoot,
            winProgramFiles,
            winProgramFilesX86,
            winProgramData
        ]
        : ['/etc', '/private/etc', '/usr/bin', '/usr/sbin', '/sbin', '/bin', '/System', '/private/var'];
    return blocked.some(root => isWithinPhysicalPath(target, root));
}
export function isPhysicalPathAllowed(target, workspaces, grantAllAccess = false) {
    const realTarget = physicalPath(target);
    if (!realTarget || isProtectedPhysicalPath(path.resolve(target)) || isProtectedPhysicalPath(realTarget)) {
        return false;
    }
    if (grantAllAccess)
        return true;
    return workspaces.some(root => {
        const realRoot = physicalPath(root);
        return realRoot !== null && isWithinPhysicalPath(realTarget, realRoot);
    });
}
/**
 * Normalize a relative path, in-workspace absolute path, Windows backslash path,
 * or file:// URI into a canonical POSIX workspace-relative path (e.g. "games/tetris.html").
 * Returns null if the candidate escapes workspaceRoot, points to a protected OS path,
 * or resolves to workspaceRoot itself.
 */
export function toWorkspaceRelativePath(rawPath, workspaceRoot, baseDir) {
    if (typeof rawPath !== 'string' || typeof workspaceRoot !== 'string')
        return null;
    if (!workspaceRoot.trim() || rawPath.includes('\0'))
        return null;
    let cleaned = rawPath.trim().replace(/^["'`]+|["'`]+$/g, '');
    if (!cleaned || cleaned.length > 1024)
        return null;
    if (/^https?:\/\//i.test(cleaned))
        return null;
    // Strip actual control newlines if present (never strip literal backslash-n for Windows paths).
    const realNl = cleaned.search(/[\r\n]/);
    if (realNl >= 0)
        cleaned = cleaned.slice(0, realNl).trim();
    if (!cleaned)
        return null;
    if (cleaned.toLowerCase().startsWith('file://')) {
        cleaned = cleaned.slice('file://'.length);
        const hashIdx = cleaned.indexOf('#');
        if (hashIdx >= 0)
            cleaned = cleaned.slice(0, hashIdx);
        const queryIdx = cleaned.indexOf('?');
        if (queryIdx >= 0)
            cleaned = cleaned.slice(0, queryIdx);
        try {
            cleaned = decodeURIComponent(cleaned);
        }
        catch {
            // Keep raw decoded text if percent-encoding is malformed.
        }
        if (/^\/[A-Za-z]:[\\/]/.test(cleaned)) {
            cleaned = cleaned.slice(1);
        }
    }
    else {
        const lineAnchor = cleaned.match(/^(.+?\.[a-zA-Z0-9]{1,8})#L\d+(?:-L?\d+)?$/);
        if (lineAnchor?.[1])
            cleaned = lineAnchor[1];
    }
    cleaned = stripWindowsExtendedPrefix(cleaned).trim();
    if (!cleaned || cleaned === '.' || cleaned === '/')
        return null;
    const isWinAbs = /^[A-Za-z]:[\\/]/.test(cleaned) || cleaned.startsWith('\\\\');
    if (!isWinAbs && process.platform !== 'win32' && cleaned.includes('\\')) {
        cleaned = cleaned.replace(/\\/g, '/');
    }
    const realRoot = physicalPath(workspaceRoot);
    if (!realRoot)
        return null;
    let candidate;
    if (path.isAbsolute(cleaned) || isWinAbs) {
        candidate = path.resolve(cleaned);
    }
    else if (baseDir && path.isAbsolute(baseDir)) {
        candidate = path.resolve(baseDir, cleaned);
    }
    else {
        candidate = path.resolve(realRoot, cleaned);
    }
    const realTarget = physicalPath(candidate);
    if (!realTarget || isProtectedPhysicalPath(candidate) || isProtectedPhysicalPath(realTarget)) {
        return null;
    }
    if (!isWithinPhysicalPath(realTarget, realRoot)) {
        return null;
    }
    const relCmp = path.relative(normalizePathForCompare(realRoot), normalizePathForCompare(realTarget));
    if (!relCmp || relCmp === '.' || relCmp === '..' || relCmp.startsWith(`..${path.sep}`) || path.isAbsolute(relCmp)) {
        return null;
    }
    const casedRel = realTarget.slice(realTarget.length - relCmp.length);
    const posixRel = casedRel.split(/[\\/]+/).filter(Boolean).join('/');
    return posixRel || null;
}

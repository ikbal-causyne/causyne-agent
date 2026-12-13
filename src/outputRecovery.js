import fs from 'node:fs';
import path from 'node:path';
import { isSamePhysicalPath, isWithinPhysicalPath, normalizePathForCompare, realpathNative } from './agent/workspaceBoundary.js';
import { causyneHome } from './utils/paths.js';
function normalizePathKey(filePath) {
    return normalizePathForCompare(path.resolve(filePath));
}
const RECOVERY_READ_TOOLS = new Set(['fs_read', 'code_search_ripgrep', 'fs_search']);
/** Read or search only an exact output file already attached to this session's history. */
export function isOutputRecoveryRead(tool, target, knownPaths) {
    if (!RECOVERY_READ_TOOLS.has(tool) || typeof target !== 'string')
        return false;
    const targetKey = normalizePathKey(target);
    const isKnown = Array.from(knownPaths).some(known => normalizePathKey(known) === targetKey);
    if (!isKnown)
        return false;
    try {
        const resolved = path.resolve(target);
        const stat = fs.lstatSync(resolved);
        if (!stat.isFile() || stat.isSymbolicLink())
            return false;
        const real = realpathNative(resolved);
        return ['outputs', 'tool-output'].some(directory => {
            const root = path.join(causyneHome(), directory);
            if (!fs.existsSync(root))
                return false;
            const realRoot = realpathNative(root);
            return !isSamePhysicalPath(real, realRoot) && isWithinPhysicalPath(real, realRoot);
        });
    }
    catch {
        return false;
    }
}

/**
 * Causyne Agent — Persistent Racy-Clean Disk Symbol-Index Cache
 *
 * Persists parsed per-file symbols and imports for `buildRepoMap()` under
 * `~/.causyne/cache/repo-map/<sha256(root)>.json` (mode 0600, atomic rename).
 *
 * Invariants:
 *  - Skips storing files modified within `RACY_WINDOW_MS` (2,000 ms) so rapid
 *    edits within one filesystem mtime tick never persist stale fingerprints.
 *  - Caps total cache footprint at 20 repositories and 200 MB via LRU pruning.
 *  - Fails open silently on any filesystem error (cache misses simply re-parse).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { causyneHome } from '../utils/paths.js';
import type { RepoMapSymbol } from './repoMap.js';

export const REPO_MAP_CACHE_VERSION = 'causyne-repomap-v1';
export const RACY_WINDOW_MS = 2_000;
export const MAX_CACHED_PROJECTS = 20;
export const MAX_CACHE_DIR_BYTES = 200 * 1024 * 1024;

const CACHE_FILE_RE = /^[0-9a-f]{32}\.json$/;

export interface DiskRepoMapEntry {
  readonly fingerprint: string;
  readonly language: string;
  readonly symbols: RepoMapSymbol[];
  readonly imports: string[];
}

interface DiskRepoMapPayload {
  version: string;
  workspaceRoot: string;
  entries: Record<string, DiskRepoMapEntry>;
}

export function defaultRepoMapCacheDir(): string {
  return path.join(causyneHome(), 'cache', 'repo-map');
}

export function buildFileFingerprint(stat: Pick<fs.Stats, 'size' | 'mtimeMs' | 'ctimeMs'>): string {
  return `${stat.size}:${Math.trunc(stat.mtimeMs)}:${Math.trunc(stat.ctimeMs)}`;
}

export function isFingerprintStorable(mtimeMs: number, nowMs = Date.now()): boolean {
  return nowMs - mtimeMs >= RACY_WINDOW_MS;
}

function cacheFilePathForRoot(cacheDir: string, workspaceRoot: string): string {
  const digest = crypto.createHash('sha256').update(path.resolve(workspaceRoot)).digest('hex').slice(0, 32);
  return path.join(cacheDir, `${digest}.json`);
}

function isValidSymbolArray(raw: unknown): raw is RepoMapSymbol[] {
  if (!Array.isArray(raw)) return false;
  for (const item of raw) {
    if (!item || typeof item !== 'object') return false;
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== 'string' || typeof rec.kind !== 'string' || typeof rec.line !== 'number') {
      return false;
    }
  }
  return true;
}

export function loadRepoMapDiskCache(
  workspaceRoot: string,
  cacheDir: string = defaultRepoMapCacheDir()
): Map<string, DiskRepoMapEntry> {
  const map = new Map<string, DiskRepoMapEntry>();
  const filePath = cacheFilePathForRoot(cacheDir, workspaceRoot);
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024) {
      return map;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map;
    const payload = parsed as Partial<DiskRepoMapPayload>;
    if (payload.version !== REPO_MAP_CACHE_VERSION) return map;
    if (payload.workspaceRoot !== path.resolve(workspaceRoot)) return map;
    if (!payload.entries || typeof payload.entries !== 'object' || Array.isArray(payload.entries)) return map;

    for (const [relPath, entry] of Object.entries(payload.entries)) {
      if (!entry || typeof entry !== 'object') continue;
      if (
        typeof entry.fingerprint === 'string'
        && typeof entry.language === 'string'
        && isValidSymbolArray(entry.symbols)
        && Array.isArray(entry.imports)
        && entry.imports.every((i) => typeof i === 'string')
      ) {
        map.set(relPath, entry);
      }
    }
  } catch {
    return map;
  }
  return map;
}

function pruneRepoMapCacheDir(cacheDir: string, protectFile: string): void {
  try {
    const dirEntries = fs.readdirSync(cacheDir, { withFileTypes: true });
    const files: Array<{ absPath: string; mtimeMs: number; size: number }> = [];
    for (const entry of dirEntries) {
      if (!entry.isFile() || !CACHE_FILE_RE.test(entry.name)) continue;
      const absPath = path.join(cacheDir, entry.name);
      try {
        const st = fs.lstatSync(absPath);
        if (st.isFile() && !st.isSymbolicLink()) {
          files.push({ absPath, mtimeMs: st.mtimeMs, size: st.size });
        }
      } catch {
        // ignore vanished file
      }
    }

    // Sort newest first
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let totalBytes = 0;
    let kept = 0;
    for (const file of files) {
      const isProtected = file.absPath === protectFile;
      if (isProtected || (kept < MAX_CACHED_PROJECTS && totalBytes + file.size <= MAX_CACHE_DIR_BYTES)) {
        kept++;
        totalBytes += file.size;
      } else {
        try {
          fs.unlinkSync(file.absPath);
        } catch {
          // ignore concurrent unlink
        }
      }
    }
  } catch {
    // non-fatal housekeeping
  }
}

export function saveRepoMapDiskCache(
  workspaceRoot: string,
  entries: Map<string, DiskRepoMapEntry>,
  cacheDir: string = defaultRepoMapCacheDir()
): void {
  if (entries.size === 0) return;
  const resolvedRoot = path.resolve(workspaceRoot);
  const filePath = cacheFilePathForRoot(cacheDir, resolvedRoot);
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const serializedEntries: Record<string, DiskRepoMapEntry> = {};
    for (const [relPath, entry] of entries.entries()) {
      serializedEntries[relPath] = entry;
    }
    const payload: DiskRepoMapPayload = {
      version: REPO_MAP_CACHE_VERSION,
      workspaceRoot: resolvedRoot,
      entries: serializedEntries
    };
    fs.writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    pruneRepoMapCacheDir(cacheDir, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
  }
}

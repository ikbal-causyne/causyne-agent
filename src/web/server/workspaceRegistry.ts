import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { physicalPath } from '../../agent/workspaceBoundary.js';

export interface WorkspaceEntry {
  readonly id: string;
  readonly name: string;
  readonly root: string;
  readonly isDefault: boolean;
}

const SAFE_PROJECT_ID_RE = /^proj_[a-f0-9]{12}$/;

export function computeWorkspaceProjectId(canonicalRoot: string): string {
  const digest = crypto.createHash('sha256').update(canonicalRoot).digest('hex').slice(0, 12);
  return `proj_${digest}`;
}

/**
 * Allowlisted multi-workspace registry mapping opaque `projectId` identifiers to canonical
 * realpath directories. Prevents remote/mobile clients from supplying arbitrary filesystem paths.
 */
export class WorkspaceRegistry {
  public readonly defaultProjectId: string;
  public readonly defaultWorkspaceRoot: string;
  private readonly byId = new Map<string, WorkspaceEntry>();

  constructor(primaryWorkspaceRoot: string, extraAllowedRoots: readonly string[] = []) {
    const resolvedPrimary = physicalPath(primaryWorkspaceRoot);
    if (!resolvedPrimary || !fs.existsSync(resolvedPrimary) || !fs.statSync(resolvedPrimary).isDirectory()) {
      throw new Error(`Invalid primary workspace root: ${primaryWorkspaceRoot}`);
    }
    this.defaultWorkspaceRoot = resolvedPrimary;
    this.defaultProjectId = computeWorkspaceProjectId(resolvedPrimary);
    this.byId.set(this.defaultProjectId, {
      id: this.defaultProjectId,
      name: path.basename(resolvedPrimary) || resolvedPrimary,
      root: resolvedPrimary,
      isDefault: true
    });

    for (const raw of extraAllowedRoots) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      this.registerWorkspace(raw);
    }
  }

  public registerWorkspace(rawDir: string): WorkspaceEntry | null {
    const resolved = physicalPath(rawDir);
    if (!resolved) return null;
    try {
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return null;
    } catch {
      return null;
    }
    const id = computeWorkspaceProjectId(resolved);
    const existing = this.byId.get(id);
    if (existing) return existing;
    const entry: WorkspaceEntry = {
      id,
      name: path.basename(resolved) || resolved,
      root: resolved,
      isDefault: false
    };
    this.byId.set(id, entry);
    return entry;
  }

  public listWorkspaces(): WorkspaceEntry[] {
    return [...this.byId.values()];
  }

  public resolveWorkspaceRoot(projectId?: string | null): string | null {
    if (!projectId || !projectId.trim()) return this.defaultWorkspaceRoot;
    const clean = projectId.trim();
    if (!SAFE_PROJECT_ID_RE.test(clean)) return null;
    return this.byId.get(clean)?.root ?? null;
  }

  public getWorkspaceEntry(projectId?: string | null): WorkspaceEntry | null {
    if (!projectId || !projectId.trim()) {
      return this.byId.get(this.defaultProjectId) ?? null;
    }
    const clean = projectId.trim();
    if (!SAFE_PROJECT_ID_RE.test(clean)) return null;
    return this.byId.get(clean) ?? null;
  }
}

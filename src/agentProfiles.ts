import fs from 'node:fs';
import path from 'node:path';
import { causyneHome } from './utils/paths.js';

const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TOOL_NAME = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/;
const MAX_PROFILES = 64;
const MAX_PROFILE_BYTES = 24 * 1024;
const MAX_INSTRUCTIONS = 16 * 1024;
const MAX_TOOLS = 64;

export type AgentRouteClass = 'primary' | 'utility';

export interface AgentProfile {
  schemaVersion: 1;
  name: string;
  description: string;
  instructions: string;
  toolScope: string[];
  maxSteps: number;
  maxTokens: number;
  routeClass?: AgentRouteClass | undefined;
  path: string;
}

export const BUILTIN_SPECIALIST_PROFILES: Readonly<Record<string, AgentProfile>> = Object.freeze({
  explore: {
    schemaVersion: 1,
    name: 'explore',
    description: 'Read-only codebase exploration specialist routed to the utility model.',
    instructions: 'Locate relevant files, definitions, callers, and configuration quickly using read-only tools. Return exact file paths, line numbers, and concise verified facts.',
    toolScope: ['fs_read', 'fs_list', 'fs_find', 'fs_search', 'code_search_ripgrep', 'code_search_ast', 'code_repo_map', 'code_lsp'],
    maxSteps: 18,
    maxTokens: 40_000,
    routeClass: 'utility',
    path: 'builtin://explore'
  },
  review: {
    schemaVersion: 1,
    name: 'review',
    description: 'Read-only code review and security/correctness audit specialist.',
    instructions: 'Audit modified or target code for logic bugs, edge cases, type issues, and security vulnerabilities. Cite exact file paths and line numbers; do not modify files.',
    toolScope: ['fs_read', 'fs_list', 'fs_find', 'fs_search', 'code_search_ripgrep', 'code_search_ast', 'code_lsp', 'gitOp'],
    maxSteps: 20,
    maxTokens: 50_000,
    routeClass: 'utility',
    path: 'builtin://review'
  },
  research: {
    schemaVersion: 1,
    name: 'research',
    description: 'Read-only workspace and public documentation research specialist.',
    instructions: 'Gather verified facts from workspace files and documentation. Distinguish verified evidence from assumptions and return a concise structured summary.',
    toolScope: ['fs_read', 'fs_list', 'fs_find', 'fs_search', 'web_search', 'web_fetch'],
    maxSteps: 20,
    maxTokens: 50_000,
    routeClass: 'utility',
    path: 'builtin://research'
  }
});

export function resolveBuiltinSpecialistProfile(name: unknown): AgentProfile | null {
  const key = String(name ?? '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(BUILTIN_SPECIALIST_PROFILES, key)
    ? (BUILTIN_SPECIALIST_PROFILES[key] ?? null)
    : null;
}

export type AgentProfileResult =
  | { ok: true; profile: AgentProfile }
  | { ok: false; error: string };

export function agentProfilesRoot(): string {
  return path.join(causyneHome(), 'agents');
}

function cleanLine(value: unknown, maximum: number): string {
  return String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maximum);
}

function cleanInstructions(value: unknown): string {
  return String(value ?? '')
    // Preserve newlines and tabs while excluding prompt-control bytes.
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim();
}

function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number): number | null {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value)) return null;
  return Math.max(minimum, Math.min(Number(value), maximum));
}

function parseProfile(file: string, expectedName: string): AgentProfileResult {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return { ok: false, error: 'profile must be a regular file' };
    if (stat.size > MAX_PROFILE_BYTES) return { ok: false, error: `profile exceeds ${MAX_PROFILE_BYTES / 1024} KB` };
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'profile must be a JSON object' };
    }
    const value = raw as Record<string, unknown>;
    if (value.schemaVersion !== 1) return { ok: false, error: 'schemaVersion must be 1' };
    if (value.name !== expectedName || !PROFILE_ID.test(expectedName)) {
      return { ok: false, error: 'profile name must match its lowercase file name' };
    }
    const description = cleanLine(value.description, 400);
    if (!description) return { ok: false, error: 'description is required' };
    const instructions = cleanInstructions(value.instructions);
    if (!instructions) return { ok: false, error: 'instructions are required' };
    if (Buffer.byteLength(instructions, 'utf8') > MAX_INSTRUCTIONS) {
      return { ok: false, error: `instructions exceed ${MAX_INSTRUCTIONS / 1024} KB` };
    }
    if (!Array.isArray(value.toolScope) || value.toolScope.length === 0 || value.toolScope.length > MAX_TOOLS) {
      return { ok: false, error: `toolScope must contain 1-${MAX_TOOLS} tool names` };
    }
    const toolScope: string[] = [];
    for (const rawTool of value.toolScope) {
      if (typeof rawTool !== 'string' || !TOOL_NAME.test(rawTool)) {
        return { ok: false, error: `invalid tool name ${JSON.stringify(rawTool)}` };
      }
      const normalized = rawTool.replace(/\./g, '_');
      if (!toolScope.includes(normalized)) toolScope.push(normalized);
    }
    const maxSteps = boundedInteger(value.maxSteps, 25, 1, 100);
    if (maxSteps === null) return { ok: false, error: 'maxSteps must be an integer' };
    const maxTokens = boundedInteger(value.maxTokens, 50_000, 1_000, 200_000);
    if (maxTokens === null) return { ok: false, error: 'maxTokens must be an integer' };
    const routeClass: AgentRouteClass | undefined =
      value.routeClass === 'utility' || value.routeClass === 'primary'
        ? value.routeClass
        : undefined;

    return {
      ok: true,
      profile: {
        schemaVersion: 1,
        name: expectedName,
        description,
        instructions,
        toolScope,
        maxSteps,
        maxTokens,
        ...(routeClass ? { routeClass } : {}),
        path: file
      }
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message };
  }
}

export function loadAgentProfile(name: unknown): AgentProfileResult {
  const id = String(name ?? '');
  if (!PROFILE_ID.test(id)) return { ok: false, error: 'invalid profile name' };
  return parseProfile(path.join(agentProfilesRoot(), `${id}.json`), id);
}

export function listAgentProfiles(): { profiles: AgentProfile[]; problems: string[] } {
  const profiles: AgentProfile[] = [];
  const problems: string[] = [];
  const root = agentProfilesRoot();
  try {
    if (!fs.existsSync(root)) return { profiles, problems };
    const entries = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.name.endsWith('.json') && !entry.name.startsWith('.'))
      .slice(0, MAX_PROFILES + 1);
    if (entries.length > MAX_PROFILES) problems.push(`only the first ${MAX_PROFILES} profiles were inspected`);
    for (const entry of entries.slice(0, MAX_PROFILES)) {
      const name = entry.name.slice(0, -5);
      if (!entry.isFile() || !PROFILE_ID.test(name)) {
        problems.push(`${entry.name}: invalid profile file`);
        continue;
      }
      const loaded = parseProfile(path.join(root, entry.name), name);
      if (loaded.ok) profiles.push(loaded.profile);
      else problems.push(`${entry.name}: ${loaded.error}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    problems.push(`could not read profiles: ${message}`);
  }
  return { profiles, problems };
}

export { MAX_PROFILES, MAX_PROFILE_BYTES, MAX_INSTRUCTIONS, MAX_TOOLS };

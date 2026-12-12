/**
 * Causyne Agent — Remote Access Role & Boundary Authorization Policy
 *
 * Enforces strict least-privilege authorization on every inbound HTTP and ACP
 * request arriving over an authenticated Noise_IK remote tunnel.
 *
 * Security invariants:
 *   1. Local credential vaults, API keys, raw Chrome CDP sockets, host process
 *      shutdown, and installer/updater endpoints are PERMANENTLY blocked over
 *      all remote roles (including `owner`).
 *   2. Viewer role is strictly read-only.
 *   3. Operator role can converse, cancel, steer, fork, undo, and settle
 *      approvals/decisions, but cannot delete sessions or mutate host config.
 *   4. Owner role adds session deletion, model/mode switching, and push
 *      callback management for its own paired device.
 */

export type RemoteDeviceRole = 'owner' | 'operator' | 'viewer';
export const DEFAULT_REMOTE_ROLE: RemoteDeviceRole = 'operator';

export interface RemoteAuthDecision {
  readonly allowed: boolean;
  readonly status?: number;
  readonly reason?: string;
}

const HARD_BLOCKED_HTTP_PREFIXES = [
  '/api/vault',
  '/api/keys',
  '/api/settings/keys',
  '/api/providers/credentials',
  '/api/browser/cdp',
  '/api/debug/cdp',
  '/api/command',
  '/api/terminal',
  '/api/gui/shutdown',
  '/api/shutdown',
  '/api/server/shutdown',
  '/api/update'
] as const;

const VIEWER_HTTP_PATTERNS: ReadonlyArray<{ method: string; test: (pathname: string) => boolean }> = [
  { method: 'GET', test: (p) => p === '/api/v2/info' || p === '/api/info' || p === '/api/health' },
  { method: 'GET', test: (p) => p === '/api/v2/workspaces' || p === '/api/v2/events' },
  { method: 'GET', test: (p) => p === '/api/sessions' || /^\/api\/sessions\/[A-Za-z0-9_-]+$/.test(p) },
  { method: 'GET', test: (p) => /^\/api\/sessions\/[A-Za-z0-9_-]+\/(?:stream|approvals|diff|changes)$/.test(p) },
  { method: 'GET', test: (p) => p === '/api/files' || p === '/api/file' || p === '/api/workspace/files' },
  { method: 'GET', test: (p) => p === '/api/git/status' || p === '/api/git/diff' || p === '/api/changes' },
  { method: 'GET', test: (p) => p === '/api/models' || p === '/api/status' || p === '/api/usage' }
];

const OPERATOR_HTTP_PATTERNS: ReadonlyArray<{ method: string; test: (pathname: string) => boolean }> = [
  { method: 'POST', test: (p) => p === '/api/chat' || p === '/api/stop' || p === '/api/abort' || p === '/api/cancel' },
  { method: 'POST', test: (p) => p === '/api/approve' || p === '/api/approval' || p === '/api/decision' },
  { method: 'POST', test: (p) => p === '/api/sessions' },
  { method: 'POST', test: (p) => /^\/api\/sessions\/[A-Za-z0-9_-]+\/(?:fork|undo|rewind|rename)$/.test(p) },
  { method: 'DELETE', test: (p) => /^\/api\/sessions\/[A-Za-z0-9_-]+\/approvals$/.test(p) }
];

const OWNER_HTTP_PATTERNS: ReadonlyArray<{ method: string; test: (pathname: string) => boolean }> = [
  { method: 'DELETE', test: (p) => /^\/api\/sessions\/[A-Za-z0-9_-]+$/.test(p) },
  { method: 'POST', test: (p) => p === '/api/model' || p === '/api/mode' },
  { method: 'PATCH', test: (p) => /^\/api\/sessions\/[A-Za-z0-9_-]+$/.test(p) }
];

const VIEWER_ACP_METHODS = new Set([
  'initialize',
  'authenticate',
  'session/list',
  'session/load',
  'session/resume'
]);

const OPERATOR_ACP_METHODS = new Set([
  ...VIEWER_ACP_METHODS,
  'session/new',
  'session/prompt',
  'session/cancel',
  'session/fork',
  'session/close',
  '_session/steering'
]);

const OWNER_ACP_METHODS = new Set([
  ...OPERATOR_ACP_METHODS,
  'session/delete',
  'session/set_mode',
  'session/set_model',
  'session/set_config_option'
]);

function normalizePathname(rawPath: string): string {
  if (/[\s\x00-\x1f\x7f#]/.test(rawPath)) return '';
  const pathname = rawPath.split('?', 1)[0];
  return pathname && /^\/[A-Za-z0-9_/-]+$/.test(pathname) && !pathname.includes('//') ? pathname : '';
}

export function isValidRemoteRole(value: unknown): value is RemoteDeviceRole {
  return value === 'owner' || value === 'operator' || value === 'viewer';
}

export function authorizeRemoteHttp(role: RemoteDeviceRole, rawMethod: string, rawPath: string): RemoteAuthDecision {
  if (!isValidRemoteRole(role)) return { allowed: false, status: 403, reason: 'Invalid remote role' };
  const method = String(rawMethod || '').trim().toUpperCase();
  const pathname = normalizePathname(rawPath);
  if (!pathname) {
    return { allowed: false, status: 400, reason: 'Invalid request path' };
  }

  const lower = pathname.toLowerCase();
  for (const blocked of HARD_BLOCKED_HTTP_PREFIXES) {
    if (lower === blocked || lower.startsWith(`${blocked}/`)) {
      return {
        allowed: false,
        status: 403,
        reason: `Endpoint ${pathname} is strictly restricted to local host access`
      };
    }
  }

  const matchList = (patterns: ReadonlyArray<{ method: string; test: (p: string) => boolean }>): boolean =>
    patterns.some((entry) => entry.method === method && entry.test(pathname));

  if (matchList(VIEWER_HTTP_PATTERNS)) {
    return { allowed: true };
  }
  if (role === 'viewer') {
    return { allowed: false, status: 403, reason: 'Viewer role is read-only' };
  }
  if (matchList(OPERATOR_HTTP_PATTERNS)) {
    return { allowed: true };
  }
  if (role === 'operator') {
    return { allowed: false, status: 403, reason: 'Operator role cannot access owner-only endpoints' };
  }
  if (matchList(OWNER_HTTP_PATTERNS)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    status: 403,
    reason: `Endpoint ${method} ${pathname} is not in the remote allowlist`
  };
}

export function scopeRemoteEventPath(role: RemoteDeviceRole, path: string): string | null {
  if (!isValidRemoteRole(role)) return null;
  if (path.split('?', 1)[0] !== '/api/v2/events') return path;
  const url = new URL(path, 'http://127.0.0.1');
  const allowed = ['session', 'approval', 'workspace'];
  const scopeParam = url.searchParams.get('scopes');
  const scopes = scopeParam ? scopeParam.split(',').map((s) => s.trim().toLowerCase()) : allowed;
  if (!scopes.every((scope) => allowed.includes(scope))) return null;
  url.searchParams.set('scopes', [...new Set(scopes)].join(','));
  return `${url.pathname}${url.search}`;
}

export function authorizeRemoteAcp(role: RemoteDeviceRole, method: string): RemoteAuthDecision {
  if (!isValidRemoteRole(role)) return { allowed: false, status: 403, reason: 'Invalid remote role' };
  const cleanMethod = String(method || '').trim();
  if (!cleanMethod) {
    return { allowed: false, status: 400, reason: 'Missing ACP method' };
  }
  if (role === 'viewer') {
    return VIEWER_ACP_METHODS.has(cleanMethod)
      ? { allowed: true }
      : { allowed: false, status: 403, reason: `ACP method "${cleanMethod}" requires operator or owner role` };
  }
  if (role === 'operator') {
    return OPERATOR_ACP_METHODS.has(cleanMethod)
      ? { allowed: true }
      : { allowed: false, status: 403, reason: `ACP method "${cleanMethod}" requires owner role` };
  }
  return OWNER_ACP_METHODS.has(cleanMethod)
    ? { allowed: true }
    : { allowed: false, status: 403, reason: `ACP method "${cleanMethod}" is not permitted over remote transport` };
}

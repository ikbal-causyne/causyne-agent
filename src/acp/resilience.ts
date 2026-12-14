/**
 * Causyne Agent — Fleet-Wide ACP Resilience, Failure Classification & Recovery
 *
 * Provides structured failure taxonomy, cycle-safe cause-chain extraction,
 * bounded jittered exponential backoff, and compact partial-turn action
 * checkpointing across all ACP peer agents (OpenCode, Cursor, Claude Code,
 * Codex, Gemini CLI, Qwen, Copilot, Kimi, Goose, Hermes, Antigravity).
 */

import { redactProviderSecrets } from '../providers/byokHttp.js';
import type { ChatResponseAction } from '../providers/base.js';

export type AcpFailureCategory =
  | 'transport'
  | 'stream_closed'
  | 'timeout'
  | 'server'
  | 'rate_limit'
  | 'quota'
  | 'auth'
  | 'context_overflow'
  | 'invalid_request'
  | 'oversize'
  | 'aborted'
  | 'unknown';

export interface AcpFailureClassification {
  readonly category: AcpFailureCategory;
  readonly transient: boolean;
  readonly detail: string;
  readonly retryAfterMs?: number;
}

export interface AcpActionCheckpointSummary {
  readonly completed: string[];
  readonly unfinished: string[];
}

export interface AcpBackoffOptions {
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterRatio?: number;
  readonly retryAfterMs?: number;
  readonly random?: () => number;
}

const TRANSIENT_NODE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ERR_STREAM_PREMATURE_CLOSE'
]);

const DEFAULT_INITIAL_DELAY_MS = 600;
const DEFAULT_MAX_DELAY_MS = 12_000;
const DEFAULT_JITTER_RATIO = 0.1;
const MIN_RETRY_AFTER_MS = 250;
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * Render an error and its nested `cause` / `AggregateError` chain safely
 * without risking circular recursion or throwing accessors, then redact secrets.
 */
export function formatErrorChain(value: unknown, maxChars = 2000): string {
  const active = new Set<unknown>();
  const render = (current: unknown, depth: number): string => {
    if (depth > 8) return '...';
    if (active.has(current)) return '<circular cause>';
    if (typeof current === 'string') return current;
    if (current === null || current === undefined) return '';
    if (typeof current !== 'object') return String(current);
    active.add(current);
    try {
      if (!(current instanceof Error)) {
        const desc = Object.getOwnPropertyDescriptor(current, 'message');
        if (desc && 'value' in desc && typeof desc.value === 'string' && desc.value.trim()) {
          return desc.value;
        }
        return String(current);
      }
      const message = current.message ? current.message : current.name;
      let members = '';
      if (current instanceof AggregateError && Array.isArray(current.errors) && current.errors.length > 0) {
        members = ` [${current.errors.slice(0, 4).map((e) => render(e, depth + 1)).filter(Boolean).join('; ')}]`;
      }
      const causeVal = (current as { cause?: unknown }).cause;
      const causeText = causeVal !== undefined && causeVal !== null ? render(causeVal, depth + 1) : '';
      const causePart = causeText && causeText !== message && !message.includes(causeText)
        ? `: ${causeText}`
        : '';
      return `${message}${members}${causePart}`;
    } catch {
      return '<unrenderable error>';
    } finally {
      active.delete(current);
    }
  };
  return redactProviderSecrets(render(value, 0)).slice(0, maxChars).trim();
}

export function isAcpQuotaDetail(detail: string): boolean {
  const lower = detail.toLowerCase();
  return (
    lower.includes('free usage limit')
    || lower.includes('subscribe to opencode')
    || lower.includes('opencode.ai/go')
    || lower.includes('insufficient_quota')
    || lower.includes('insufficient quota')
    || lower.includes('credit balance is too low')
    || lower.includes('quota exceeded')
    || lower.includes('quota exhausted')
    || lower.includes('usage limit reached')
    || lower.includes('usage limit exceeded')
    || lower.includes('out of credits')
    || lower.includes('out of budget')
    || lower.includes('balance exhausted')
    || lower.includes('balance depleted')
    || lower.includes('credits exhausted')
  );
}

export function isAcpContextOverflowDetail(detail: string): boolean {
  const lower = detail.toLowerCase();
  return (
    lower.includes('context_length_exceeded')
    || lower.includes('context length exceeded')
    || lower.includes('context_window_exceeded')
    || lower.includes('context window exceeded')
    || lower.includes('maximum context length')
    || lower.includes('max context length')
    || lower.includes('maximum context window')
    || lower.includes('prompt is too long')
    || lower.includes('input is too long')
    || lower.includes('too long for this model')
    || lower.includes('too large for this model')
    || lower.includes('exceeds the context window')
    || lower.includes('exceeds context length')
    || lower.includes('too many tokens')
    || lower.includes('request too large')
    || lower.includes('payload too large')
  );
}

export function isAcpAuthDetail(detail: string, numericCode?: number): boolean {
  const lower = detail.toLowerCase();
  if (
    lower.includes('invalid api key')
    || lower.includes('invalid_api_key')
    || lower.includes('authentication failed')
    || lower.includes('authentication required')
    || lower.includes('auth required')
    || lower.includes('not logged in')
    || lower.includes('login required')
    || lower.includes('please run login')
    || lower.includes('token invalid')
    || lower.includes('invalid token')
    || lower.includes('expired token')
    || lower.includes('account_sign_in_required')
    || lower.includes('account_token_invalid')
    || lower.includes('http 401')
    || lower.includes('status 401')
    || lower.includes('401 unauthorized')
    || lower.includes('http 403')
    || lower.includes('status 403')
    || lower.includes('403 forbidden')
  ) {
    return true;
  }
  if (numericCode === -32000 && (
    lower.includes('auth')
    || lower.includes('sign in')
    || lower.includes('signin')
    || lower.includes('login')
    || lower.includes('log in')
    || lower.includes('credential')
  )) return true;
  if (lower.includes('unauthorized') && (
    lower.includes('api')
    || lower.includes('key')
    || lower.includes('token')
    || lower.includes('account')
    || lower.includes('session')
    || lower.includes('bearer')
    || lower.includes('credential')
  )) {
    return true;
  }
  return false;
}

export function extractRetryAfterMs(error: unknown, detail: string): number | undefined {
  if (error && typeof error === 'object') {
    const raw = (error as { retryAfterMs?: unknown }).retryAfterMs;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(raw)));
    }
  }
  const match = detail.match(/(?:retry[- ]?after|try again in|wait)\s*:?\s*(\d{1,3})\s*(ms|milliseconds?|s|sec|secs|seconds?)\b/i);
  if (match && match[1] && match[2]) {
    const amount = Number(match[1]);
    if (Number.isFinite(amount) && amount > 0) {
      const unit = match[2].toLowerCase();
      const ms = unit.startsWith('m') ? amount : amount * 1000;
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(ms)));
    }
  }
  return undefined;
}

function readErrorCode(error: unknown): { strCode: string; numCode?: number; status?: number } {
  if (!error || typeof error !== 'object') return { strCode: '' };
  const rec = error as {
    code?: unknown;
    status?: unknown;
    cause?: { code?: unknown; errno?: unknown; status?: unknown };
  };
  const rawCode = rec.code;
  const causeCode = rec.cause?.code ?? rec.cause?.errno;
  const strCode = typeof rawCode === 'string'
    ? rawCode
    : (typeof causeCode === 'string' ? causeCode : '');
  const numCode = typeof rawCode === 'number' && Number.isFinite(rawCode) ? rawCode : undefined;
  const rawStatus = rec.status ?? rec.cause?.status;
  const status = typeof rawStatus === 'number' && Number.isFinite(rawStatus)
    ? rawStatus
    : (typeof rawStatus === 'string' && /^[1-5]\d{2}$/.test(rawStatus) ? Number(rawStatus) : undefined);
  return {
    strCode,
    ...(numCode !== undefined ? { numCode } : {}),
    ...(status !== undefined ? { status } : {})
  };
}

/**
 * Classify an ACP peer or transport failure into a canonical category and
 * determine whether bounded checkpoint-guided recovery is safe to attempt.
 */
export function classifyAcpFailure(error: unknown): AcpFailureClassification {
  const detail = formatErrorChain(error);
  const lower = detail.toLowerCase();
  const { strCode, numCode, status } = readErrorCode(error);

  if (error instanceof Error && error.name === 'AbortError') {
    return { category: 'aborted', transient: false, detail };
  }
  if (isAcpQuotaDetail(detail) || strCode === 'insufficient_quota') {
    return { category: 'quota', transient: false, detail };
  }
  if (status === 401 || status === 403 || isAcpAuthDetail(detail, numCode)) {
    return { category: 'auth', transient: false, detail };
  }
  if (status === 413 || strCode === 'context_length_exceeded' || isAcpContextOverflowDetail(detail)) {
    return { category: 'context_overflow', transient: false, detail };
  }
  if (
    lower.includes('exceeded the maximum supported turn size')
    || lower.includes('output frame exceeded maximum size')
    || lower.includes('exceeds maximum readable size')
    || lower.includes('exceeds maximum writable size')
  ) {
    return { category: 'oversize', transient: false, detail };
  }
  if (
    status === 400
    || status === 404
    || status === 422
    || numCode === -32600
    || numCode === -32601
    || numCode === -32602
    || lower.includes('unknown provider')
    || lower.includes('model not found')
    || lower.includes('unsupported protocol version')
    || lower.includes('malformed agent capabilities')
    || lower.includes('invalid prompt stop reason')
    || lower.includes('invalid params')
    || lower.includes('method not found')
    || lower.includes('bad request')
  ) {
    return { category: 'invalid_request', transient: false, detail };
  }

  const retryAfterMs = extractRetryAfterMs(error, detail);
  const withRetryAfter = (category: AcpFailureCategory, transient: boolean): AcpFailureClassification => ({
    category,
    transient,
    detail,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
  });

  if (
    status === 429
    || status === 529
    || lower.includes('rate limit')
    || lower.includes('rate_limit')
    || lower.includes('too many requests')
    || lower.includes('overloaded')
    || lower.includes('http 429')
    || lower.includes('status 429')
    || lower.includes('temporarily overloaded')
  ) {
    return withRetryAfter('rate_limit', true);
  }

  if (
    strCode === 'ECONNRESET'
    || strCode === 'EPIPE'
    || strCode === 'UND_ERR_SOCKET'
    || strCode === 'ERR_STREAM_PREMATURE_CLOSE'
    || lower.includes('socket connection was closed')
    || lower.includes('socket hang up')
    || lower.includes('premature close')
    || lower.includes('stream closed')
    || lower.includes('stream terminated')
    || lower.includes('other side closed')
    || lower.includes('connection reset')
    || lower.includes('connection lost')
    || lower.includes('connection closed')
    || lower.includes('broken pipe')
    || lower.includes('econnreset')
    || lower.includes('epipe')
    || lower.includes('und_err_socket')
    || lower.includes('unexpected end of json')
    || lower.includes('terminated')
  ) {
    return withRetryAfter('stream_closed', true);
  }

  if (
    (error instanceof Error && error.name === 'TimeoutError')
    || status === 408
    || status === 504
    || strCode === 'ETIMEDOUT'
    || strCode === 'UND_ERR_CONNECT_TIMEOUT'
    || strCode === 'UND_ERR_HEADERS_TIMEOUT'
    || strCode === 'UND_ERR_BODY_TIMEOUT'
    || lower.includes('timed out')
    || lower.includes('timeout')
    || lower.includes('stalled')
    || lower.includes('gateway timeout')
    || lower.includes('etimedout')
  ) {
    return withRetryAfter('timeout', true);
  }

  if (
    (status !== undefined && status >= 500 && status <= 599)
    || lower.includes('bad gateway')
    || lower.includes('service unavailable')
    || lower.includes('internal server error')
    || lower.includes('temporarily unavailable')
    || lower.includes('upstream error')
    || /\bhttp\s*5(?:0[0234]|2[0-9])\b/i.test(detail)
    || /\bstatus(?:\s+code)?\s*[:=]?\s*5(?:0[0234]|2[0-9])\b/i.test(detail)
  ) {
    return withRetryAfter('server', true);
  }

  if (
    TRANSIENT_NODE_CODES.has(strCode)
    || lower.includes('ai_apicallerror')
    || lower.includes('ai_retryerror')
    || lower.includes('cannot connect to api')
    || lower.includes('fetch failed')
    || lower.includes('econnrefused')
    || lower.includes('enotfound')
    || lower.includes('eai_again')
    || lower.includes('enetunreach')
    || lower.includes('ehostunreach')
    || lower.includes('network error')
    || lower.includes('agent process exited')
    || lower.includes('agent process failed')
    || lower.includes('transport disconnected')
    || lower.includes('acp transport closed')
    || lower.includes('acp frame transport is closed')
    || lower.includes('peer closed transport')
  ) {
    return withRetryAfter('transport', true);
  }

  return { category: 'unknown', transient: false, detail };
}

/**
 * Bounded exponential backoff with symmetric jitter (default +-10%), honoring
 * provider `retryAfterMs` hints when present and within configured bounds.
 */
export function computeAcpRetryDelayMs(attempt: number, options: AcpBackoffOptions = {}): number {
  const initialDelayMs = typeof options.initialDelayMs === 'number' && Number.isFinite(options.initialDelayMs) && options.initialDelayMs > 0
    ? options.initialDelayMs
    : DEFAULT_INITIAL_DELAY_MS;
  const maxDelayMs = typeof options.maxDelayMs === 'number' && Number.isFinite(options.maxDelayMs) && options.maxDelayMs >= initialDelayMs
    ? options.maxDelayMs
    : Math.max(initialDelayMs, DEFAULT_MAX_DELAY_MS);
  const jitterRatio = typeof options.jitterRatio === 'number' && Number.isFinite(options.jitterRatio)
    ? Math.max(0, Math.min(1, options.jitterRatio))
    : DEFAULT_JITTER_RATIO;
  const random = options.random ?? Math.random;

  if (
    typeof options.retryAfterMs === 'number'
    && Number.isFinite(options.retryAfterMs)
    && options.retryAfterMs > 0
    && options.retryAfterMs <= maxDelayMs
  ) {
    return Math.round(options.retryAfterMs);
  }

  const safeAttempt = Math.max(1, Math.floor(attempt));
  const exponent = Math.min(safeAttempt - 1, 16);
  const exponential = Math.min(initialDelayMs * (2 ** exponent), maxDelayMs);
  const jitterMultiplier = 1 - jitterRatio + (2 * jitterRatio * Math.max(0, Math.min(1, random())));
  return Math.max(1, Math.round(Math.min(exponential * jitterMultiplier, maxDelayMs)));
}

/**
 * Produce compact, redacted, deduplicated action summaries from an interrupted
 * ACP turn so continuation checkpoints tell the peer exactly what already landed
 * on disk without replaying mutations.
 */
export function summarizeAcpTurnActions(
  actions: Iterable<ChatResponseAction>,
  maxCompleted = 20,
  maxUnfinished = 10
): AcpActionCheckpointSummary {
  const completed: string[] = [];
  const unfinished: string[] = [];
  const seenCompleted = new Set<string>();
  const seenUnfinished = new Set<string>();

  for (const action of actions) {
    if (!action || typeof action !== 'object') continue;
    const rawDetail = typeof action.detail === 'string' && action.detail.trim()
      ? action.detail.trim()
      : (typeof action.parameters?.path === 'string' ? action.parameters.path.trim() : '');
    const cleanDetail = redactProviderSecrets(rawDetail).replace(/\s+/g, ' ').slice(0, 140);
    const label = cleanDetail ? `${action.name} ${cleanDetail}` : action.name;
    if (action.status === 'completed') {
      if (!seenCompleted.has(label) && completed.length < maxCompleted) {
        seenCompleted.add(label);
        completed.push(label);
      }
    } else if (!seenUnfinished.has(label) && unfinished.length < maxUnfinished) {
      seenUnfinished.add(label);
      unfinished.push(`${label} (${action.status})`);
    }
  }
  return { completed, unfinished };
}

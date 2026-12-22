/**
 * Causyne Agent — Adaptive BYOK Reasoning-Dialect Compatibility Layer
 *
 * OpenAI-compatible gateways differ sharply in which reasoning fields they
 * accept:
 *  - Some endpoints reject `reasoning_effort` (HTTP 400/422).
 *  - Strict schema validators (e.g. Groq and some hosted proxies) reject
 *    replayed `reasoning_content` / `reasoning_details` fields on historical
 *    assistant messages during multi-turn tool loops.
 *
 * This module remembers rejected fields per `(endpoint, model)` for the
 * running process, pre-strips known-incompatible fields, and constructs a
 * single-shot retry payload on HTTP 400/422 without weakening DeepSeek or
 * OpenRouter multi-turn reasoning preservation.
 */

const effortRejectedKeys = new Set<string>();
const replayRejectedKeys = new Set<string>();

const KNOWN_REPLAY_REJECTING_HOSTS = new Set([
  'api.groq.com'
]);

const EFFORT_REJECTION_RE = /(?:reasoning_effort|\breasoning\b|\beffort\b|unrecognized|unknown field|extra inputs|not permitted|unsupported parameter|not supported|does not support|invalid value|must be one of)/i;
const REPLAY_FIELD_RE = /\breasoning_(?:content|details)\b/i;
const REPLAY_SCHEMA_REFUSAL_RE = /(?:unsupported|unexpected|not (?:allowed|permitted|supported)|unrecogni[sz]ed|unknown|extra inputs|additional properties)/i;

function compatKey(endpoint: string, model: string): string {
  return `${String(endpoint || '').trim().toLowerCase()}|${String(model || '').trim().toLowerCase()}`;
}

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function clearByokReasoningCompatCache(): void {
  effortRejectedKeys.clear();
  replayRejectedKeys.clear();
}

export function shouldOmitReasoningEffort(endpoint: string, model: string): boolean {
  return effortRejectedKeys.has(compatKey(endpoint, model));
}

export function shouldOmitReasoningReplay(endpoint: string, model: string): boolean {
  if (KNOWN_REPLAY_REJECTING_HOSTS.has(hostOf(endpoint))) return true;
  return replayRejectedKeys.has(compatKey(endpoint, model));
}

export function stripReasoningReplayFromMessages(messages: unknown[]): {
  messages: unknown[];
  changed: boolean;
} {
  let changed = false;
  const next = messages.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const msg = raw as Record<string, unknown>;
    if (msg.role !== 'assistant') return raw;
    if (!('reasoning_content' in msg) && !('reasoning_details' in msg)) return raw;
    changed = true;
    const { reasoning_content: _rc, reasoning_details: _rd, ...rest } = msg;
    return rest;
  });
  return { messages: changed ? next : messages, changed };
}

export interface ReasoningCompatRetryPlan {
  readonly kind: 'strip_reasoning_effort' | 'strip_reasoning_replay';
  readonly nextPayload: Record<string, unknown>;
}

/**
 * Inspects an HTTP 400/422 error from an OpenAI-compatible gateway and builds
 * a one-shot retry payload if the error rejected `reasoning_effort` or
 * replayed `reasoning_content`/`reasoning_details`.
 */
export function buildReasoningCompatRetryPayload(params: {
  endpoint: string;
  model: string;
  payload: Record<string, unknown>;
  status: number;
  errorMessage: string;
}): ReasoningCompatRetryPlan | null {
  const { endpoint, model, payload, status, errorMessage } = params;
  if (status !== 400 && status !== 422) return null;
  const boundedErr = String(errorMessage || '').slice(0, 16_384);
  const key = compatKey(endpoint, model);

  // 1. Check replayed reasoning_content / reasoning_details schema refusal first
  //    (never strip if error says the field is *required*, e.g. DeepSeek thinking mode).
  if (
    Array.isArray(payload.messages)
    && REPLAY_FIELD_RE.test(boundedErr)
    && REPLAY_SCHEMA_REFUSAL_RE.test(boundedErr)
  ) {
    const stripped = stripReasoningReplayFromMessages(payload.messages);
    if (stripped.changed) {
      replayRejectedKeys.add(key);
      return {
        kind: 'strip_reasoning_replay',
        nextPayload: {
          ...payload,
          messages: stripped.messages
        }
      };
    }
  }

  // 2. Check reasoning_effort parameter rejection
  if ('reasoning_effort' in payload && EFFORT_REJECTION_RE.test(boundedErr)) {
    effortRejectedKeys.add(key);
    const nextPayload = { ...payload };
    delete nextPayload.reasoning_effort;
    return {
      kind: 'strip_reasoning_effort',
      nextPayload
    };
  }

  return null;
}

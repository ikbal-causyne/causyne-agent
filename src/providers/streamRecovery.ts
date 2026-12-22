/**
 * Causyne Agent — Silent Stream-Cut, Reasoning-Only & Empty-Reply Recovery
 *
 * Classifies stream endings that would otherwise silently terminate a turn
 * with no visible output or tool calls:
 *  1. `stream-interrupted`: stream ended with no `finish_reason` or an
 *     unrecognized `unknown` finish reason with zero token usage metadata.
 *  2. `output-limit`: stream emitted reasoning only (zero text, zero tool
 *     calls) due to hitting output token ceiling or stopping after thinking.
 *  3. `empty-final-reply`: root completion returned zero tool calls and zero
 *     visible text (after stripping `<think>` blocks) -> bounded single nudge.
 */

import { stripInlineThinkBlocksLinear } from './thinkTagStream.js';

export const MAX_CONSECUTIVE_STREAM_RECOVERIES = 3;

export type StreamRecoveryKind = 'stream-interrupted' | 'output-limit';

export interface StreamRecoveryDirective {
  readonly kind: StreamRecoveryKind;
  readonly promptNotice: string;
  readonly userSummary: string;
}

export interface StreamEndClassificationInput {
  readonly aborted: boolean;
  readonly finishReason?: string | null | undefined;
  readonly hasUsage: boolean;
  readonly receivedReasoning: boolean;
  readonly yieldedText: boolean;
  readonly yieldedToolCalls: boolean;
}

const STREAM_INTERRUPTED_DIRECTIVE: StreamRecoveryDirective = {
  kind: 'stream-interrupted',
  promptNotice:
    'The previous model response ended without a completion signal, so its output may be incomplete. Continue from where it stopped or redo the step cleanly.',
  userSummary:
    'Model stream ended without a completion signal; auto-continuing.'
};

const OUTPUT_LIMIT_REASONING_DIRECTIVE: StreamRecoveryDirective = {
  kind: 'output-limit',
  promptNotice:
    'The previous response spent its output budget on reasoning without producing visible text or tool calls. Think more concisely and emit the answer or required tool calls directly.',
  userSummary:
    'Model hit output limit during reasoning without visible output; retrying with concise guidance.'
};

const REASONING_ONLY_STOP_DIRECTIVE: StreamRecoveryDirective = {
  kind: 'output-limit',
  promptNotice:
    'The previous response stopped right after reasoning without producing an answer or tool call. Continue this step directly with your visible response or tool calls.',
  userSummary:
    'Model stopped after reasoning without visible output; auto-continuing.'
};

/**
 * Classifies whether a completed model stream ended in a silent, recoverable
 * incomplete state. User cancellations (`aborted: true`) never trigger recovery.
 */
export function classifyStreamEndRecovery(
  input: StreamEndClassificationInput
): StreamRecoveryDirective | null {
  if (input.aborted) return null;

  const normalizedReason = typeof input.finishReason === 'string'
    ? input.finishReason.trim().toLowerCase()
    : '';

  // Stream ended without any finish_reason or with unknown + no usage metadata
  if (!normalizedReason || (normalizedReason === 'unknown' && !input.hasUsage)) {
    // Only treat as an interrupted stream if no complete tool calls were produced
    // and no finish signal arrived.
    if (!input.yieldedToolCalls) {
      return STREAM_INTERRUPTED_DIRECTIVE;
    }
  }

  if (input.yieldedText || input.yieldedToolCalls) return null;

  if (normalizedReason === 'length' || normalizedReason === 'max_tokens') {
    return OUTPUT_LIMIT_REASONING_DIRECTIVE;
  }

  if (input.receivedReasoning) {
    return REASONING_ONLY_STOP_DIRECTIVE;
  }

  return null;
}

export const EMPTY_FINAL_REPLY_NUDGE_MESSAGE =
  'Your previous response had no visible text for the user. Provide a clear final answer summarizing what was done or found, or call a tool if work remains unfinished.';

/**
 * Returns true when a root step is about to end with neither tool calls nor
 * visible answer text, and has not already been nudged once this user turn.
 */
export function shouldNudgeEmptyFinalReply(params: {
  hasToolCalls: boolean;
  responseText: string;
  alreadyNudgedThisTurn: boolean;
  hasExternalActions?: boolean | undefined;
}): boolean {
  if (params.alreadyNudgedThisTurn) return false;
  if (params.hasToolCalls || params.hasExternalActions) return false;
  const visible = stripInlineThinkBlocksLinear(params.responseText || '').trim();
  return visible.length === 0;
}

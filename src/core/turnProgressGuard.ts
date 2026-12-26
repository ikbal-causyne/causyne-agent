/**
 * Causyne Agent — Turn-Progress, Varied File-Edit Loop & Plan Continuation Guards
 *
 * Complements `StallGuardController` (which catches identical consecutive calls
 * and short cycles) with four broader runtime invariants:
 *  1. Single-response tool-call ceiling (`MAX_TOOL_CALLS_PER_RESPONSE = 100`)
 *     preventing degenerate single-turn tool fan-outs from exhausting context.
 *  2. 40-step zero-progress circuit breaker across non-identical tool calls
 *     using SHA-256 outcome fingerprinting (bookkeeping tools excluded).
 *  3. Varied rejected file-edit loop detector targeting the same file set
 *     (nudge at 3 identical / 6 varied; stop at 6 identical / 12 varied).
 *  4. Bounded unfinished-plan continuation nudge when a root turn tries to
 *     conclude mid-execution while completed + remaining plan steps exist.
 */

import { createHash } from 'node:crypto';
import { isFileMutatingTool } from '../tools/truncatedWriteGuard.js';
import { extractPatchTargetPaths } from '../tools/applyPatch.js';

export const MAX_TOOL_CALLS_PER_RESPONSE = 100;
export const NO_PROGRESS_STOP_THRESHOLD = 40;

export const FILE_EDIT_IDENTICAL_NUDGE = 3;
export const FILE_EDIT_IDENTICAL_STOP = 6;
export const FILE_EDIT_VARIED_NUDGE = 6;
export const FILE_EDIT_VARIED_STOP = 12;

export const MAX_UNFINISHED_PLAN_NUDGES = 2;

const BOOKKEEPING_TOOLS: ReadonlySet<string> = new Set([
  'update_plan',
  'request_decision',
  'memory_write'
]);

const EXTRA_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  'fs_delete',
  'fs_move'
]);

export interface StepToolOutcome {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly resultText: string;
  readonly failed: boolean;
}

export type TurnProgressDecision =
  | { readonly action: 'continue' }
  | { readonly action: 'nudge'; readonly reason: 'file_edit_loop'; readonly message: string }
  | { readonly action: 'stop'; readonly reason: 'no_progress' | 'file_edit_loop'; readonly message: string };

function stableTargetPath(args: Record<string, unknown>): string {
  const raw = args.path ?? args.file_path ?? args.target ?? '';
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (typeof args.patch === 'string' && args.patch.trim()) {
    const targets = extractPatchTargetPaths(args.patch).paths;
    if (targets.length > 0) return [...targets].sort().join(',');
  }
  return '';
}

function editStepSignature(outcomes: readonly StepToolOutcome[]): {
  isPureRejectedEditStep: boolean;
  targetSetKey: string;
  exactCallKey: string;
} {
  if (outcomes.length === 0) {
    return { isPureRejectedEditStep: false, targetSetKey: '', exactCallKey: '' };
  }
  const targets: string[] = [];
  const exacts: string[] = [];
  for (const item of outcomes) {
    if (!isFileMutatingTool(item.toolName) || !item.failed) {
      return { isPureRejectedEditStep: false, targetSetKey: '', exactCallKey: '' };
    }
    const target = stableTargetPath(item.args) || item.toolName;
    targets.push(target);
    exacts.push(`${item.toolName}:${JSON.stringify(item.args)}`);
  }
  targets.sort();
  exacts.sort();
  return {
    isPureRejectedEditStep: true,
    targetSetKey: targets.join('|'),
    exactCallKey: exacts.join('|')
  };
}

function normalizeVolatileOutcomeText(raw: string): string {
  return raw
    .slice(0, 8192)
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<ts>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds)\b/gi, '<dur>')
    .replace(/\bpid[=:\s]+\d+\b/gi, 'pid=<pid>');
}

export class TurnProgressGuard {
  private readonly seenOutcomes = new Set<string>();
  private readonly failedEditCountByTarget = new Map<string, number>();
  private stepsWithoutProgress = 0;
  private identicalEditStreak = 0;
  private lastIdenticalEditKey = '';
  private variedEditStreak = 0;
  private lastVariedTargetSet = '';

  public resetForUserTurn(): void {
    this.stepsWithoutProgress = 0;
    this.identicalEditStreak = 0;
    this.lastIdenticalEditKey = '';
    this.variedEditStreak = 0;
    this.lastVariedTargetSet = '';
    this.failedEditCountByTarget.clear();
  }

  public get noProgressStreak(): number {
    return this.stepsWithoutProgress;
  }

  public recordStep(outcomes: readonly StepToolOutcome[]): TurnProgressDecision {
    let progressed = false;
    let hadAcceptedMutation = false;
    let interleavedStopTarget = '';
    let interleavedNudgeTarget = '';

    for (const item of outcomes) {
      const isMutation = isFileMutatingTool(item.toolName) || EXTRA_MUTATION_TOOLS.has(item.toolName);
      if (isMutation) {
        const target = stableTargetPath(item.args) || item.toolName;
        if (!item.failed) {
          progressed = true;
          hadAcceptedMutation = true;
          this.failedEditCountByTarget.delete(target);
        } else {
          const nextFailCount = (this.failedEditCountByTarget.get(target) ?? 0) + 1;
          this.failedEditCountByTarget.set(target, nextFailCount);
          if (nextFailCount >= FILE_EDIT_VARIED_STOP) interleavedStopTarget = target;
          else if (nextFailCount === FILE_EDIT_VARIED_NUDGE) interleavedNudgeTarget = target;
        }
        continue;
      }
      if (BOOKKEEPING_TOOLS.has(item.toolName)) continue;

      const digest = createHash('sha256')
        .update(item.toolName)
        .update('\0')
        .update(JSON.stringify(item.args))
        .update('\0')
        .update(normalizeVolatileOutcomeText(item.resultText))
        .digest('base64');
      if (!this.seenOutcomes.has(digest)) {
        this.seenOutcomes.add(digest);
        progressed = true;
      }
    }

    if (hadAcceptedMutation) {
      this.identicalEditStreak = 0;
      this.lastIdenticalEditKey = '';
      this.variedEditStreak = 0;
      this.lastVariedTargetSet = '';
    } else {
      const editInfo = editStepSignature(outcomes);
      if (editInfo.isPureRejectedEditStep) {
        if (editInfo.exactCallKey === this.lastIdenticalEditKey) {
          this.identicalEditStreak += 1;
        } else {
          this.lastIdenticalEditKey = editInfo.exactCallKey;
          this.identicalEditStreak = 1;
        }

        if (editInfo.targetSetKey === this.lastVariedTargetSet) {
          this.variedEditStreak += 1;
        } else {
          this.lastVariedTargetSet = editInfo.targetSetKey;
          this.variedEditStreak = 1;
        }

        if (this.identicalEditStreak >= FILE_EDIT_IDENTICAL_STOP) {
          return {
            action: 'stop',
            reason: 'file_edit_loop',
            message:
              'Stopped turn because the same rejected file edit was repeated 6 times without changing disk state. Inspect the current file or switch approach and continue.'
          };
        }
        if (this.variedEditStreak >= FILE_EDIT_VARIED_STOP || interleavedStopTarget) {
          return {
            action: 'stop',
            reason: 'file_edit_loop',
            message:
              'Stopped turn after 12 consecutive rejected file edits to the same file without landing a valid change. Inspect the file state and try a different strategy.'
          };
        }
        if (this.identicalEditStreak === FILE_EDIT_IDENTICAL_NUDGE) {
          return {
            action: 'nudge',
            reason: 'file_edit_loop',
            message:
              '[EDIT LOOP RECOVERY] You repeatedly sent the exact same file edit and every attempt was rejected. Read the target file with `fs_read` to inspect its current content before making a different edit, or explain the blocker clearly.'
          };
        }
        if (this.variedEditStreak === FILE_EDIT_VARIED_NUDGE || interleavedNudgeTarget) {
          return {
            action: 'nudge',
            reason: 'file_edit_loop',
            message:
              '[EDIT LOOP RECOVERY] Your last several edits to this file were all rejected and left disk state unchanged. Read the exact target lines with `fs_read` before attempting another edit, or report the blocker.'
          };
        }
      } else {
        this.identicalEditStreak = 0;
        this.lastIdenticalEditKey = '';
        this.variedEditStreak = 0;
        this.lastVariedTargetSet = '';
        if (interleavedStopTarget) {
          return {
            action: 'stop',
            reason: 'file_edit_loop',
            message:
              `Stopped turn after ${FILE_EDIT_VARIED_STOP} rejected edits to ${interleavedStopTarget} without landing a valid change. Inspect the file state and try a different strategy.`
          };
        }
        if (interleavedNudgeTarget) {
          return {
            action: 'nudge',
            reason: 'file_edit_loop',
            message:
              `[EDIT LOOP RECOVERY] Multiple edits to ${interleavedNudgeTarget} have been rejected without changing disk state. Re-read the exact target lines and change approach, or report the blocker.`
          };
        }
      }
    }

    this.stepsWithoutProgress = progressed ? 0 : this.stepsWithoutProgress + 1;
    if (this.stepsWithoutProgress >= NO_PROGRESS_STOP_THRESHOLD) {
      return {
        action: 'stop',
        reason: 'no_progress',
        message: `Stopped after ${NO_PROGRESS_STOP_THRESHOLD} consecutive steps changed no files and produced no new tool results. The task is unfinished — provide updated direction or switch model to continue.`
      };
    }

    return { action: 'continue' };
  }
}

export interface PlanItemLike {
  readonly step?: string | undefined;
  readonly text?: string | undefined;
  readonly content?: string | undefined;
  readonly status?: string | undefined;
  readonly completed?: boolean | undefined;
}

export interface UnfinishedPlanNudgeState {
  nudges: number;
  lastPlanKey: string;
}

/**
 * Checks whether a root turn attempting to conclude still has unfinished steps
 * in an active plan that already made partial progress. Stops immediately if
 * the plan did not advance since the previous nudge or once the cap is hit.
 */
export function evaluateUnfinishedPlanNudge(
  plan: readonly PlanItemLike[] | undefined,
  state: UnfinishedPlanNudgeState
): { action: 'nudge'; message: string; openCount: number } | { action: 'end' } {
  if (!Array.isArray(plan) || plan.length < 2) return { action: 'end' };

  const completedCount = plan.filter((s) => s.status === 'completed' || s.completed === true).length;
  const openItems = plan.filter((s) => s.status !== 'completed' && s.completed !== true);
  if (completedCount === 0 || openItems.length === 0) return { action: 'end' };

  const planKey = plan
    .map((s) => `${String(s.step || s.text || s.content || '').slice(0, 80)}:${s.status === 'completed' || s.completed === true ? '1' : '0'}`)
    .join('|');

  if (state.nudges >= MAX_UNFINISHED_PLAN_NUDGES) return { action: 'end' };
  if (state.nudges > 0 && state.lastPlanKey === planKey) return { action: 'end' };

  state.nudges += 1;
  state.lastPlanKey = planKey;

  const preview = openItems
    .slice(0, 3)
    .map((s) => String(s.step || s.text || s.content || 'remaining step').trim().slice(0, 100))
    .join('; ');
  const more = openItems.length > 3 ? ` (+${openItems.length - 3} more)` : '';

  return {
    action: 'nudge',
    openCount: openItems.length,
    message:
      `[PLAN CONTINUATION] Your active plan still has ${openItems.length} unfinished step${openItems.length === 1 ? '' : 's'} (${preview}${more}). `
      + 'Continue executing the remaining steps now, or explicitly tell the user what is blocking completion before ending the turn.'
  };
}

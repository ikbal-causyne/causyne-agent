/**
 * @file src/memory/actrRanker.ts
 * ACT-R Cognitive Base-Level Activation Ranking for Causyne Episodic Memory.
 *
 * Ranks observations using Anderson's ACT-R power-law decay and reinforcement formula:
 *   score = ln(1 + t_created^(-d) + alpha * sum(t_reinforce^(-d)))
 *
 * Preserves a recency head of `ceil(count / 4)` so brand-new observations remain
 * at the top of the context while repeatedly reinforced architectural decisions
 * and bugfixes from older sessions climb into the active budget.
 *
 * Authorship: Strict TypeScript (Causyne Agent).
 */

import type { EpisodicObservation } from './episodicTypes.js';

export interface ActrStrengthConfig {
  /** Power-law decay exponent `d` (default: 0.5, standard ACT-R). */
  readonly decay?: number | undefined;
  /** Weight `alpha` applied to each reinforcement event (default: 0.5). */
  readonly reinforcementAlpha?: number | undefined;
  /** Time scale in milliseconds (default: 3,600,000 ms = 1 hour). */
  readonly timeUnitMs?: number | undefined;
  /** Floor in time units to avoid singularity at t = 0 (default: 0.05). */
  readonly minTimeUnits?: number | undefined;
}

const DEFAULT_DECAY = 0.5;
const DEFAULT_ALPHA = 0.5;
const DEFAULT_TIME_UNIT_MS = 3_600_000;
const DEFAULT_MIN_TIME_UNITS = 0.05;

/**
 * Compute the ACT-R base-level activation strength for an observation.
 */
export function computeObservationStrength(
  createdAtEpochMs: number,
  reinforcedAtEpochsMs: readonly number[],
  nowMs: number = Date.now(),
  config: ActrStrengthConfig = {}
): number {
  const decay = config.decay !== undefined && Number.isFinite(config.decay) && config.decay >= 0 ? config.decay : DEFAULT_DECAY;
  const alpha = config.reinforcementAlpha !== undefined && Number.isFinite(config.reinforcementAlpha) && config.reinforcementAlpha >= 0 ? config.reinforcementAlpha : DEFAULT_ALPHA;
  const timeUnitMs = config.timeUnitMs !== undefined && Number.isFinite(config.timeUnitMs) && config.timeUnitMs > 0 ? config.timeUnitMs : DEFAULT_TIME_UNIT_MS;
  const minUnits = config.minTimeUnits !== undefined && Number.isFinite(config.minTimeUnits) && config.minTimeUnits > 0 ? config.minTimeUnits : DEFAULT_MIN_TIME_UNITS;

  nowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const ageUnits = Math.max(minUnits, (nowMs - createdAtEpochMs) / timeUnitMs);
  let sumPower = Number.isFinite(createdAtEpochMs) ? Math.pow(ageUnits, -decay) : 0;

  for (const rEpoch of reinforcedAtEpochsMs) {
    if (!Number.isFinite(rEpoch)) continue;
    const rAgeUnits = Math.max(minUnits, (nowMs - rEpoch) / timeUnitMs);
    sumPower += alpha * Math.pow(rAgeUnits, -decay);
  }

  return Math.log(1 + sumPower);
}

/**
 * Rank a candidate pool of observations (expected in DESC created_at_epoch order,
 * or sorted internally) down to `count` items using ACT-R strength with recency head.
 *
 * The newest `ceil(count / 4)` items are pinned as the recency head so immediate
 * session continuity is never displaced. The remaining `count - headCount` slots
 * are filled from the rest of the pool ranked by ACT-R activation score (ties broken
 * by newer createdAtEpochMs).
 */
export function rankObservationsByStrength(
  pool: readonly EpisodicObservation[],
  count: number,
  nowMs: number = Date.now(),
  config: ActrStrengthConfig = {}
): EpisodicObservation[] {
  count = Number.isFinite(count) ? Math.floor(count) : 0;
  if (count <= 0 || pool.length === 0) return [];

  const recency = (value: number): number => Number.isFinite(value) ? value : -Infinity;
  const sortedByRecency = [...pool].sort((a, b) => {
    if (recency(b.createdAtEpochMs) !== recency(a.createdAtEpochMs)) {
      return recency(b.createdAtEpochMs) - recency(a.createdAtEpochMs);
    }
    return b.id - a.id;
  });

  if (sortedByRecency.length <= count) {
    return sortedByRecency;
  }

  const headCount = Math.min(sortedByRecency.length, Math.ceil(count / 4));
  const head = sortedByRecency.slice(0, headCount);
  const tailBudget = Math.max(0, count - head.length);
  if (tailBudget === 0) {
    return head;
  }

  const tailCandidates = sortedByRecency.slice(headCount);
  const scored = tailCandidates.map((obs) => ({
    obs,
    score: computeObservationStrength(obs.createdAtEpochMs, obs.reinforcedAtEpochsMs, nowMs, config)
  }));

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (recency(b.obs.createdAtEpochMs) !== recency(a.obs.createdAtEpochMs)) {
      return recency(b.obs.createdAtEpochMs) - recency(a.obs.createdAtEpochMs);
    }
    return b.obs.id - a.obs.id;
  });

  const selectedTail = scored.slice(0, tailBudget).map((item) => item.obs);
  return [...head, ...selectedTail];
}


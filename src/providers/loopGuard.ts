/**
 * @file src/providers/loopGuard.ts
 * Causyne Agent — Sliding-Window Loop Guard & Context Overflow Detector
 *
 * Causyne native sliding-window turn protection and context-overflow classification.
 * Protects against conversational bounce-back, self-sustaining loops, and
 * accurately detects context overflow without false positives from auth tokens.
 *
 * Authorship: Strict TypeScript (Causyne Agent).
 */

export interface LoopGuardConfig {
  maxEvents: number;       // Default: 15 events
  windowMs: number;        // Default: 120,000 ms (2 minutes)
  cooldownMs: number;      // Default: 300,000 ms (5 minutes)
}

export interface LoopGuardCheckResult {
  allowed: boolean;
  waitSeconds?: number;
  reason?: string;
}

const CONTEXT_OVERFLOW_PHRASES: readonly string[] = [
  'request entity too large',
  'prompt is too long',
  'too many tokens',
  'context length exceeded',
  'context_length_exceeded',
  'maximum context length',
  'input is too long',
  'token limit exceeded',
  'exceeds model context window',
  'context window is full',
  'prompt token count exceeds',
  'string too long for context',
  'payload too large',
  'exceeds the maximum number of tokens',
  'maximum prompt length',
  'input token count exceeds'
];

export class CausyneLoopGuard {
  private timestamps: number[] = [];
  private inCooldownUntil = 0;
  private readonly config: LoopGuardConfig;

  constructor(customConfig?: Partial<LoopGuardConfig>) {
    const positiveInt = (val: unknown, fallback: number): number =>
      typeof val === 'number' && Number.isFinite(val) && val >= 1 ? Math.floor(val) : fallback;
    this.config = {
      maxEvents: positiveInt(customConfig?.maxEvents, 15),
      windowMs: positiveInt(customConfig?.windowMs, 120_000),
      cooldownMs: positiveInt(customConfig?.cooldownMs, 300_000)
    };
  }

  public recordAction(): LoopGuardCheckResult {
    const now = Date.now();
    if (now < this.inCooldownUntil) {
      const waitSeconds = Math.ceil((this.inCooldownUntil - now) / 1000);
      return {
        allowed: false,
        waitSeconds,
        reason: `LoopGuard cooldown active. Rate limit exceeded; wait ${waitSeconds}s before retrying.`
      };
    }

    // Prune events outside the sliding window
    this.timestamps = this.timestamps.filter(t => now - t <= this.config.windowMs);
    this.timestamps.push(now);

    if (this.timestamps.length > this.config.maxEvents) {
      this.inCooldownUntil = now + this.config.cooldownMs;
      const waitSeconds = Math.ceil(this.config.cooldownMs / 1000);
      return {
        allowed: false,
        waitSeconds,
        reason: `LoopGuard threshold tripped: ${this.timestamps.length} actions within ${Math.round(this.config.windowMs / 1000)}s window. Cooldown enforced for ${waitSeconds}s.`
      };
    }

    return { allowed: true };
  }

  public reset(): void {
    this.timestamps = [];
    this.inCooldownUntil = 0;
  }

  public getStatus(): { activeEvents: number; inCooldown: boolean; remainingCooldownMs: number } {
    const now = Date.now();
    const active = this.timestamps.filter(t => now - t <= this.config.windowMs).length;
    const remaining = Math.max(0, this.inCooldownUntil - now);
    return {
      activeEvents: active,
      inCooldown: remaining > 0,
      remainingCooldownMs: remaining
    };
  }
}

/**
 * Accurately classifies provider context overflow errors from stderr / error messages
 * without false positives from API authentication tokens or general 400 Bad Requests.
 */
export function isContextOverflowError(errorMessage: unknown): boolean {
  if (!errorMessage || typeof errorMessage !== 'string') return false;
  const normalized = errorMessage.toLowerCase();
  return CONTEXT_OVERFLOW_PHRASES.some(phrase => normalized.includes(phrase));
}

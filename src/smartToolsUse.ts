/**
 * @file src/smartToolsUse.ts
 * SmartToolsUse & LazyPlaybook Engine.
 *
 * Provides intent-based tool preloading and lazy playbook disclosure.
 * Other capabilities remain discoverable through tool_search.
 *
 * Authorship: Strict TypeScript (Causyne Agent).
 */

import { PACK_PLAYBOOKS, isReverseEngineeringIntent, isWebIntent } from './toolPacks.js';
import {
  isMutatingToolCall,
  isPureSkillOrCapabilityLookup,
  redactSkillAndQueryLiterals
} from './decisionPolicy.js';
import type { ToolDecision } from './decideTools.js';

export type ExecutionPhase = 'inspection' | 'synthesis' | 'execution' | 'verification';

export interface ToolPhaseSnapshot {
  phase: ExecutionPhase;
  consecutiveInspections: number;
  mutationAttempted: boolean;
  verificationObserved: boolean;
}

const INSPECTION_TOOLS = new Set([
  'fs_read', 'fs_list', 'fs_find', 'fs_search', 'grep_search', 'code_searcher', 'code_search_ripgrep',
  'code_repo_map', 'code_lsp', 'codebase_search', 'web_search', 'web_fetch', 'browser_snapshot',
  'browser_get_dom', 'view_image', 'pdf_read', 'dir_list',
  'read', 'read_file', 'view_file', 'viewfile', 'cat', 'glob', 'grep', 'search', 'list_dir', 'ls'
]);
const VERIFICATION_TOOLS = new Set([
  'screenshot', 'vision_inspect_ui', 'browser_console', 'ax_snapshot'
]);

function isInspection(toolName: string, args: Record<string, unknown>): boolean {
  if (INSPECTION_TOOLS.has(toolName)) return true;
  if (!['sysRun', 'bash', 'terminal', 'execute', 'sh', 'zsh'].includes(toolName)) return false;
  return /^\s*(?:pwd|ls|find|rg|grep|cat|sed|head|tail|git\s+(?:status|diff|log|show)|npm\s+(?:view|audit))\b/i
    .test(String(args.command ?? args.cmd ?? ''));
}

function isVerification(toolName: string, args: Record<string, unknown>): boolean {
  if (VERIFICATION_TOOLS.has(toolName)) return true;
  if (toolName === 'browser_act') {
    const actions = Array.isArray(args.actions) ? args.actions : [args];
    return actions.some((item: unknown) => item !== null && typeof item === 'object'
      && ['preview', 'screenshot', 'inspect', 'snapshot'].includes(String((item as Record<string, unknown>).action ?? (item as Record<string, unknown>).type ?? '')));
  }
  if (!['sysRun', 'bash', 'terminal', 'execute', 'sh', 'zsh'].includes(toolName)) return false;
  return /^\s*(?:npm\s+(?:test|run\s+(?:test|typecheck|build))|node\s+--check|pytest|cargo\s+test|go\s+test|python(?:3)?\s+-m\s+unittest|vitest|jest|playwright|cypress)\b/i
    .test(String(args.command ?? args.cmd ?? ''));
}

/**
 * Bound each inspection batch to two calls, then yield to a synthesis step.
 * Further evidence remains available after that planning boundary, so long
 * research tasks do not deadlock. Exact repeated calls also use StallGuard.
 */
export class SmartToolsGovernor {
  private phase: ExecutionPhase = 'inspection';
  private consecutiveInspections = 0;
  private mutationAttempted = false;
  private verificationObserved = false;
  private nudgeIssued = false;
  private readonly batchLimit: number;

  constructor(batchLimit = 2) {
    this.batchLimit = Math.max(1, batchLimit);
  }

  get inspectionCapacity(): number { return Math.max(0, this.batchLimit - this.consecutiveInspections); }

  beginModelStep(): void {
    // A synthesis checkpoint yields to the planner; it does not prohibit
    // additional evidence on research or long engineering tasks forever.
    if (this.phase === 'synthesis') {
      this.phase = 'inspection';
      this.consecutiveInspections = 0;
      this.nudgeIssued = false;
    }
  }

  interceptAction(toolName: string, args: Record<string, unknown>): { allowed: boolean; reason?: string } {
    if (!isInspection(toolName, args) || isVerification(toolName, args)) return { allowed: true };
    if (this.consecutiveInspections < this.batchLimit) return { allowed: true };
    this.phase = 'synthesis';
    return { allowed: false, reason: `Inspection batch complete (${this.batchLimit} actions). Synthesize the observations before another batch. `
      + 'Continue with a targeted edit or verification when evidence is sufficient; further research remains available in the next planning step.' };
  }

  reset(): void {
    this.phase = 'inspection';
    this.consecutiveInspections = 0;
    this.mutationAttempted = false;
    this.verificationObserved = false;
    this.nudgeIssued = false;
  }

  snapshot(): ToolPhaseSnapshot {
    return {
      phase: this.phase,
      consecutiveInspections: this.consecutiveInspections,
      mutationAttempted: this.mutationAttempted,
      verificationObserved: this.verificationObserved
    };
  }

  observe(toolName: string, args: Record<string, unknown>, result: unknown): string | null {
    if (isVerification(toolName, args)) {
      this.phase = 'verification';
      this.consecutiveInspections = 0;
      if (result !== null && typeof result === 'object'
        && (result as Record<string, unknown>).success === true) {
        this.verificationObserved = true;
      }
      return null;
    }
    if (isMutatingToolCall(toolName, args)) {
      this.phase = 'execution';
      this.mutationAttempted = true;
      this.consecutiveInspections = 0;
      this.nudgeIssued = false;
      return null;
    }
    if (!isInspection(toolName, args)) return null;
    this.consecutiveInspections++;
    this.phase = this.consecutiveInspections >= this.batchLimit ? 'synthesis' : 'inspection';
    if (this.consecutiveInspections === this.batchLimit && !this.nudgeIssued) {
      this.nudgeIssued = true;
      return 'Inspection batch complete. Synthesize what is known and choose the next useful step. Continue inspecting if the task still needs evidence; avoid repeating unchanged probes.';
    }
    return null;
  }
}

export interface SmartToolsScopeResult {
  readonly toolScope: Set<string> | null;
  readonly archetype: string;
  readonly suppressedPacks: readonly string[];
  readonly reason?: string;
}

export interface LazyPlaybookResult {
  readonly fullPlaybooks: string;
  readonly microAnnouncements: string;
  readonly activePlaybookDomains: string[];
  readonly tokenSavingsEstimate: number;
}

// ---------------------------------------------------------------------------
// Intent Matchers & Negative Filters
// ---------------------------------------------------------------------------

// Personalization / desktop actions (setting wallpaper, changing desktop background)
const DESKTOP_PERSONALIZATION_PATTERN =
  /\b(desktop (picture|wallpaper|background|image)|set wallpaper|change wallpaper)\b/i;

// Pure web search / live browser & marketplace lookup without UI/frontend construction
const PURE_WEB_SEARCH_PATTERN =
  /\b(search(ing)? (the )?web|web search|look up online|find on google|brows(e|ing) (the )?web|in (the )?browser|di browser)\b/i;

const LIVE_MARKETPLACE_OR_BROWSE_PATTERN =
  /\b(shopee|shoppe|tokopedia|lazada|bukalapak|blibli|amazon|ebay|aliexpress|traveloka|tiket\.com|skyscanner|agoda|airbnb|booking\.com|expedia)\b/i;

function isLiveWebResearchOrBrowseIntent(text: string, taskShape?: unknown): boolean {
  if (PURE_WEB_SEARCH_PATTERN.test(text)) return true;
  const shapeArchetype = (taskShape && typeof taskShape === 'object' && 'archetype' in taskShape)
    ? String((taskShape as { archetype?: unknown }).archetype || '')
    : '';
  if (shapeArchetype === 'browse') return true;
  if (LIVE_MARKETPLACE_OR_BROWSE_PATTERN.test(text)) return true;
  if (
    /\b(?:carikan|cariin|tolong\s+cari|find\s+me|look\s+for|compare\s+prices?)\b/i.test(text)
    && /\b(?:harga|ongkir|produk|handphone|hp\b|laptop|tiket|pesawat|hotel|flight|price|deal|cheapest|link(?:nya)?)\b/i.test(text)
  ) {
    return true;
  }
  return false;
}

const WEB_CONSTRUCTION_EXCLUSION =
  /\b(build|create|make|design|develop|scaffold|code|program|css|html|tailwind|component|frontend|front-end|landing page|website|webpage|dashboard)\b/i;

// System admin / process & terminal operations
const SYSTEM_ADMIN_PATTERN =
  /\b(kill process|kill port|check port|port \d+|lsof|ps aux|terminate process|zip folder|unzip file|extract archive|compress folder)\b/i;

// Simple file management operations (reading small notes, listing/deleting/moving files)
const SIMPLE_FILE_OP_PATTERN =
  /\b(list (the )?files|show files|count files|rename file(s)?|delete file(s)?|move file(s)?|clean (up )?folder|read (the )?(?:note|file)|summarize (?:its )?content)\b/i;

// Media generation intent (explicit creation of 3D, video, audio, or synthesized speech)
const EXPLICIT_MEDIA_GENERATION_PATTERN =
  /\b(blender|3d model|render 3d|render frame|render animation|da vinci|resolve|photoshop|premiere|after\s*effects|illustrator|indesign|media\s*encoder|uxp|audio synth|synthesizer|text to speech|tts|voiceover|dubbing)\b|\.(blend\d*|psd|prproj|aep|ai|indd|ccx)\b/i;

function matchesOrdered(text: string, first: RegExp, second: RegExp): boolean {
  const m = first.exec(text);
  return m !== null && second.test(text.slice(m.index + m[0].length));
}

// Explicit web engineering intent (linear-time two-phase match to avoid polynomial ReDoS)
const WEB_VERB_RE = /\b(?:build|create|make|design|develop|implement|redesign|buat\w*)\b/i;
const WEB_TARGET_RE = /(?:\b(?:web|website|webpage|webapp|landing page|dashboard|ui|frontend|webgl|canvas|cad view|cad viewer|cad style view|3d view|3d viewer|3d configurator|3d visualizer)\b|(?:threejs|three\.js|thre\.?js|3js|babylon\.?js|pixi\.js|d3\.js|p5\.js|chart\.js)\b)/i;
const EXPLICIT_WEB_ENGINEERING_PATTERN = {
  test(text: string): boolean {
    return matchesOrdered(text, WEB_VERB_RE, WEB_TARGET_RE);
  }
};

// Explicit game development intent
const GAME_STANDALONE_RE = /(?:\b(?:game|gamedev|godot|unity|unreal|platformer|rpg|arcade|simulator|simulation|simulasi|interactive)\b|\b3d\s*(?:game|app|simulator|simulation|scene|city|world|view|body|human|anatomy|model|mesh|character|rendering|visualization|experience|space|environment)\b|\bin 3d\b|[-_]3d\b|\b3d[-_]|\b(?:threejs|three\.js|webgl|canvas3d|babylonjs)\b)/i;
const GAME_VERB_RE = /\b(?:build|create|make|design|develop|scaffold|render|animate|code|program|buat\w*|bikin\w*)/i;
const GAME_TARGET_RE = /(?:game|simulation|simulator|simulasi|interactive|3d|three\.?js|threejs|webgl|canvas3d|babylonjs|godot|unity|unreal|platformer|rpg|arcade)\b/i;
const EXPLICIT_GAME_DEV_PATTERN = {
  test(text: string): boolean {
    return GAME_STANDALONE_RE.test(text) || matchesOrdered(text, GAME_VERB_RE, GAME_TARGET_RE);
  }
};

// Explicit reverse engineering and binary analysis intent is defined in toolPacks.ts (isReverseEngineeringIntent).

// Explicit software and systems engineering intent (backend, APIs, refactoring, algorithms, testing, architecture, CLI tools, Android/mobile)
const SWE_STANDALONE_RE = /\b(?:python|rust|golang|c\+\+|cpp|java|kotlin|swift|csharp|typescript|javascript|ruby|php|sql|bash|shell|docker|k8s|kubernetes|gradle|compose|android|apk|aab)\b/i;
const SWE_VERB_RE = /\b(?:build|create|code|program|develop|refactor|debug|fix|implement|test|optimize|write|add|modify|migrate|architect|architecture|engineer|benchmark|profile|audit|scaffold|bump|export)\b/i;
const SWE_TARGET_RE = /\b(?:api|backend|service|microservice|server|database|schema|endpoint|controller|auth|test|spec|algorithm|function|module|class|feature|script|pipeline|codebase|repo|repository|bug|issue|engine|tool|cli|library|sdk|migration|handler|worker|queue|stream|app|application|compose|jetpack|android|gradle|package|apk|aab|bundle|version)\b/i;
const EXPLICIT_SOFTWARE_ENGINEERING_PATTERN = {
  test(text: string): boolean {
    return SWE_STANDALONE_RE.test(text) || matchesOrdered(text, SWE_VERB_RE, SWE_TARGET_RE);
  }
};

/**
 * Select tools to preload based on prompt intent. This is never an allowlist:
 * tool_search can add capabilities as the task develops.
 */
export function determineToolScope(
  prompt: string,
  _taskShape?: unknown
): SmartToolsScopeResult {
  const text = (prompt || '').trim();
  if (!text) {
    return { toolScope: null, archetype: 'empty', suppressedPacks: [] };
  }

  // 0. Pure skill inspection, skill catalog inquiry, or tool_search capability lookup
  if (isPureSkillOrCapabilityLookup(text)) {
    const tools = new Set([
      'fs_read_skill',
      'tool_search',
      'fs_read',
      'fs_list',
      'update_plan'
    ]);
    return {
      toolScope: tools,
      archetype: 'skill_lookup',
      suppressedPacks: ['media', 'game', 'web', 'system', 'advanced', 'reverse_engineering'],
      reason: 'Skill reading or capability lookup uses direct skill access and bounded tool_search; suppresses creative, web, game, system, and binary packs.'
    };
  }

  const effectiveText = redactSkillAndQueryLiterals(text);

  // 1. Reverse engineering & binary analysis intent
  if (isReverseEngineeringIntent(effectiveText)) {
    const tools = new Set([
      'reverse_engineering',
      'fs_read',
      'fs_write',
      'fs_edit',
      'fs_list',
      'fs_search',
      'sysRun',
      'view_image',
      'update_plan',
      'tool_search'
    ]);
    return {
      toolScope: tools,
      archetype: 'reverse_engineering',
      suppressedPacks: ['media', 'game', 'web'],
      reason: 'Reverse engineering intent prioritizes binary triage, decompilation, filesystem exploration, and terminal verification; suppresses creative packs.'
    };
  }

  // 2. Desktop personalization (e.g. wallpaper / desktop background)
  if (DESKTOP_PERSONALIZATION_PATTERN.test(effectiveText)) {
    const tools = new Set([
      'sysRun',
      'web_search',
      'web_fetch',
      'fs_read',
      'fs_write',
      'fs_list',
      'update_plan',
      'tool_search'
    ]);
    return {
      toolScope: tools,
      archetype: 'desktop_personalization',
      suppressedPacks: ['media', 'web', 'game', 'advanced', 'system'],
      reason: 'Start with search and system execution; discover desktop or browser tools if direct execution is unsuitable.'
    };
  }

  // 2. Pure web research & live browsing (searching/browsing online information without web app construction)
  if (
    isLiveWebResearchOrBrowseIntent(effectiveText, _taskShape)
    && !WEB_CONSTRUCTION_EXCLUSION.test(effectiveText)
    && !EXPLICIT_SOFTWARE_ENGINEERING_PATTERN.test(effectiveText)
  ) {
    const tools = new Set([
      'web_search',
      'web_fetch',
      'browser_act',
      'sysRun',
      'fs_read',
      'fs_write',
      'update_plan',
      'tool_search'
    ]);
    return {
      toolScope: tools,
      archetype: 'web_research_only',
      suppressedPacks: ['media', 'game', 'web', 'advanced'],
      reason: 'Pure information retrieval and live browsing preload web_search, web_fetch, and browser_act; suppresses UI forge and creative packs.'
    };
  }

  // 3. System process or archive administration
  if (SYSTEM_ADMIN_PATTERN.test(effectiveText)) {
    const tools = new Set([
      'sysRun',
      'proc_term',
      'process_list',
      'archive',
      'fs_read',
      'fs_list',
      'update_plan',
      'tool_search'
    ]);
    return {
      toolScope: tools,
      archetype: 'system_admin',
      suppressedPacks: ['media', 'game', 'web'],
      reason: 'System administration uses process and archive utilities; suppresses creative packs.'
    };
  }

  // 4. Simple local file manipulation
  if (SIMPLE_FILE_OP_PATTERN.test(effectiveText) && !EXPLICIT_WEB_ENGINEERING_PATTERN.test(effectiveText) && !EXPLICIT_GAME_DEV_PATTERN.test(effectiveText) && !EXPLICIT_SOFTWARE_ENGINEERING_PATTERN.test(effectiveText)) {
    const tools = new Set([
      'fs_read',
      'fs_write',
      'fs_edit',
      'apply_patch',
      'fs_list',
      'fs_search',
      'sysRun',
      'update_plan',
      'tool_search'
    ]);
    return {
      toolScope: tools,
      archetype: 'simple_file_op',
      suppressedPacks: ['media', 'game', 'web', 'advanced'],
      reason: 'Simple filesystem operation; suppresses external domain packs.'
    };
  }

  // 5. Web engineering intent (websites, web applications, landing pages, Three.js web scenes)
  if (EXPLICIT_WEB_ENGINEERING_PATTERN.test(effectiveText)) {
    const tools = new Set([
      'fs_write',
      'fs_edit',
      'apply_patch',
      'fs_read',
      'fs_list',
      'sysRun',
      'browser_act',
      'screenshot',
      'vision_inspect_ui',
      'update_plan',
      'tool_search'
    ]);
    return {
      toolScope: tools,
      archetype: 'web_engineering',
      suppressedPacks: ['media', 'game', 'advanced', 'system'],
      reason: 'Web engineering intent focuses on filesystem authoring, terminal execution, and browser verification; suppresses unrelated media and game packs.'
    };
  }

  // 6. Media / 3D generation & creative audio intent
  if (EXPLICIT_MEDIA_GENERATION_PATTERN.test(effectiveText)) {
    const tools = new Set([
      'blender_act',
      'creative_apps',
      'execute_procedural_media',
      'fs_read',
      'fs_write',
      'sysRun',
      'view_image',
      'update_plan',
      'tool_search'
    ]);
    return {
      toolScope: tools,
      archetype: 'media_3d_generation',
      suppressedPacks: ['web', 'game', 'advanced', 'system'],
      reason: 'Media generation intent prioritizes 3D studio, procedural media, and image inspection; suppresses web and game packs.'
    };
  }

  // 7. Game development and interactive simulation intent (simulators, 3D worlds, games)
  if (EXPLICIT_GAME_DEV_PATTERN.test(effectiveText)) {
    const tools = new Set([
      'creative_apps',
      'fs_write',
      'fs_edit',
      'apply_patch',
      'fs_read',
      'fs_list',
      'sysRun',
      'browser_act',
      'screenshot',
      'vision_inspect_ui',
      'update_plan',
      'tool_search'
    ]);
    return {
      toolScope: tools,
      archetype: 'game_development',
      suppressedPacks: ['media', 'advanced', 'system'],
      reason: 'Game development and simulation intent focuses on game code, assets, terminal execution, and browser/screen verification.'
    };
  }

  // 8. Software and systems engineering intent (backend, APIs, refactoring, algorithms, testing, architecture, CLI tools)
  if (EXPLICIT_SOFTWARE_ENGINEERING_PATTERN.test(effectiveText)) {
    const tools = new Set([
      'fs_write',
      'fs_edit',
      'apply_patch',
      'fs_read',
      'fs_list',
      'fs_search',
      'code_search_ripgrep',
      'code_repo_map',
      'code_lsp',
      'sysRun',
      'update_plan',
      'tool_search'
    ]);
    if (isWebIntent(effectiveText)) {
      tools.add('browser_act');
      tools.add('screenshot');
      tools.add('vision_inspect_ui');
    }
    return {
      toolScope: tools,
      archetype: 'software_engineering',
      suppressedPacks: ['media', 'game'],
      reason: 'Software engineering intent focuses on code authoring, atomic multi-file patching, search, terminal execution, and verification; suppresses creative media and game packs.'
    };
  }

  // Default: unconstrained (standard progressive disclosure and packs apply)
  return {
    toolScope: null,
    archetype: 'generalist',
    suppressedPacks: []
  };
}

/**
 * Filter out packs that have been explicitly suppressed for a given prompt intent.
 */
export function filterSuppressedPacks(
  candidatePacks: Iterable<string>,
  prompt: string
): Set<string> {
  const result = new Set<string>();
  const scopeResult = determineToolScope(prompt);
  const suppressed = new Set(scopeResult.suppressedPacks);

  for (const pack of candidatePacks) {
    if (!suppressed.has(pack)) {
      result.add(pack);
    }
  }

  return result;
}

/**
 * Resolve lazy playbooks. Discloses full multi-page mandates only when tools from that
 * domain have been actively invoked or explicitly demanded. Otherwise generates micro-indicators.
 */
export function resolveLazyPlaybooks(
  unlockedPacks: Iterable<string>,
  observedTools: Iterable<string> = [],
  prompt = ''
): LazyPlaybookResult {
  const packs = new Set(unlockedPacks);
  const tools = new Set(observedTools);
  const text = redactSkillAndQueryLiterals(prompt || '');

  const activePlaybooks: string[] = [];
  const microAnnouncements: string[] = [];
  const activeDomains: string[] = [];
  let tokenSavings = 0;

  // 1. Web Domain
  const webExplicitDemand = EXPLICIT_WEB_ENGINEERING_PATTERN.test(text)
    || (isWebIntent(text) && WEB_CONSTRUCTION_EXCLUSION.test(text));
  if (packs.has('web') || webExplicitDemand || tools.has('ui_forge') || tools.has('astryx_oracle')) {
    const webToolInvoked =
      tools.has('ui_forge') ||
      tools.has('browser_act') ||
      tools.has('vision_inspect_ui') ||
      tools.has('screenshot') ||
      tools.has('astryx_oracle');

    if ((webToolInvoked || webExplicitDemand) && PACK_PLAYBOOKS.web) {
      activePlaybooks.push(PACK_PLAYBOOKS.web);
      activeDomains.push('web');
    } else {
      microAnnouncements.push('- web: browser automation & UI forge available on demand via tool_search.');
      tokenSavings += Math.round((PACK_PLAYBOOKS.web?.length || 0) / 4);
    }
  }

  // 2. Media Domain
  if (packs.has('media')) {
    const mediaToolInvoked =
      tools.has('blender_act') ||
      tools.has('creative_apps') ||
      tools.has('native_engine') ||
      tools.has('execute_procedural_media') ||
      tools.has('generate_media_via_api') ||
      tools.has('open_source_tool_provisioner');
    const mediaExplicitDemand = EXPLICIT_MEDIA_GENERATION_PATTERN.test(text);

    if ((mediaToolInvoked || mediaExplicitDemand) && PACK_PLAYBOOKS.media) {
      activePlaybooks.push(PACK_PLAYBOOKS.media);
      activeDomains.push('media');
    } else {
      microAnnouncements.push('- media: 3D Blender, audio synthesis & creative engines available on demand via tool_search.');
      tokenSavings += Math.round((PACK_PLAYBOOKS.media?.length || 0) / 4);
    }
  }

  // 3. Game Domain
  if (packs.has('game')) {
    const gameToolInvoked =
      tools.has('godot_act') ||
      tools.has('game_build_html5') ||
      tools.has('game_scene_build') ||
      tools.has('game_asset_harvest');
    const gameExplicitDemand = EXPLICIT_GAME_DEV_PATTERN.test(text);

    if ((gameToolInvoked || gameExplicitDemand) && PACK_PLAYBOOKS.game) {
      activePlaybooks.push(PACK_PLAYBOOKS.game);
      activeDomains.push('game');
    } else {
      microAnnouncements.push('- game: Godot 2D/3D & HTML5 game development cascade available on demand via tool_search.');
      tokenSavings += Math.round((PACK_PLAYBOOKS.game?.length || 0) / 4);
    }
  }

  return {
    fullPlaybooks: activePlaybooks.join('\n\n'),
    microAnnouncements: microAnnouncements.join('\n'),
    activePlaybookDomains: activeDomains,
    tokenSavingsEstimate: tokenSavings
  };
}

// ---------------------------------------------------------------------------
// Pipeline stage 3: refine a decideTools decision before it is saved.
//
//   user intent -> ToolsList -> decideTools -> SmartTools -> saveTools -> AgentLoop
// ---------------------------------------------------------------------------

/** What the loop must do before it may mutate: nothing, plan, or ask the user. */
export type ToolRoute = 'direct' | 'plan' | 'decision';

export interface SmartToolsContext {
  /** True when the task is complex enough to require an implementation plan. */
  readonly planRequired?: boolean | undefined;
  /** True when the task crosses a durable choice the user must make. */
  readonly decisionRequired?: boolean | undefined;
  readonly admittedTools?: ReadonlySet<string> | undefined;
  readonly admittedPacks?: ReadonlySet<string> | undefined;
}

export interface RefinedToolDecision {
  readonly source: ToolDecision['source'];
  readonly tools: string[];
  readonly packs: string[];
  /** Tools held back this step to protect the context window; the next decision sees them again. */
  readonly deferred: string[];
  readonly route: ToolRoute;
  readonly reasons: string[];
}

/** A mid-task decision may load at most this many schemas at once. */
export const MAX_ADMIT_PER_STEP = 8;

/**
 * The smart part: admit only the delta, bound what one step may load, and say
 * what the loop owes before it changes anything. A task the user must decide
 * or plan first keeps the tool for that step reachable, so the checkpoint can
 * never be demanded of a model that was not given the means to meet it.
 */
export function refineToolDecision(decision: ToolDecision, context: SmartToolsContext): RefinedToolDecision {
  const admittedTools = context.admittedTools ?? new Set<string>();
  const admittedPacks = context.admittedPacks ?? new Set<string>();
  const fresh = decision.tools.filter((name) => !admittedTools.has(name));
  const packs = decision.packs.filter((name) => !admittedPacks.has(name));
  const reasons = [...decision.reasons];

  let tools = fresh;
  let deferred: string[] = [];
  if (decision.source !== 'intent' && fresh.length > MAX_ADMIT_PER_STEP) {
    tools = fresh.slice(0, MAX_ADMIT_PER_STEP);
    deferred = fresh.slice(MAX_ADMIT_PER_STEP);
    reasons.push(`deferred ${deferred.length} to protect context`);
  }

  const route: ToolRoute = context.decisionRequired ? 'decision' : context.planRequired ? 'plan' : 'direct';
  if (decision.source === 'intent') {
    const needed = route === 'decision' ? 'request_decision' : route === 'plan' ? 'update_plan' : '';
    if (needed && !admittedTools.has(needed) && !tools.includes(needed)) tools = [...tools, needed];
  }

  return { source: decision.source, tools, packs, deferred, route, reasons };
}

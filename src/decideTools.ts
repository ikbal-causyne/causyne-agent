/**
 * @file src/decideTools.ts
 * decideTools — stage 2 of the tool pipeline.
 *
 *   user intent -> ToolsList -> decideTools -> SmartTools -> saveTools -> AgentLoop
 *
 * Decides WHICH listed tools a task needs. It never loads anything and never
 * runs a model: it is a pure function over the intent, the task shape and the
 * ToolsList, so it costs no tokens and is identical on every provider.
 *
 * It is entered again whenever the work changes shape — the model asks for a
 * tool, an implementation plan is accepted, verification needs evidence, or a
 * failure demands a different route — and always from the same list.
 *
 * Authorship: Strict TypeScript (Causyne Agent).
 */

import { determineToolScope, filterSuppressedPacks } from './smartToolsUse.js';
import { routePacks, packForTool, PACK_NAMES } from './toolPacks.js';
import type { PackName, WorkspaceRoutingContext } from './toolPacks.js';
import { packsFromShape } from './taskShape.js';
import type { TaskShape } from './types/contracts.js';
import type { ToolListEntry } from './toolsList.js';
import { buildToolsList } from './toolsList.js';

export type DecisionSource = 'intent' | 'request' | 'plan' | 'verification' | 'recovery';

export interface DecideToolsInput {
  readonly source: DecisionSource;
  readonly list: readonly ToolListEntry[];
  /** The user's order. Required for `intent`. */
  readonly prompt?: string;
  readonly taskShape?: TaskShape | null;
  readonly workspace?: WorkspaceRoutingContext | null;
  /**
   * Tool names the model asked for, by calling or searching. The caller has
   * already resolved them against the live registry, so a plugin or MCP tool
   * beyond the list's bounded custom section is still honoured.
   */
  readonly requested?: readonly string[];
  /** Whole packs the model asked for with `tool_search`. */
  readonly requestedPacks?: readonly string[];
  /** Plan step text, a verification need, or a failure summary to scan for needs. */
  readonly text?: string;
  /** A previously successful route for a similar task. */
  readonly cachedTools?: readonly string[];
}

export interface ToolDecision {
  readonly source: DecisionSource;
  /** Individual tools to admit. */
  readonly tools: string[];
  /** Whole packs to admit; only `intent` ever asks for a pack. */
  readonly packs: PackName[];
  readonly archetype: string;
  readonly suppressedPacks: readonly string[];
  readonly reasons: string[];
}

/** A single decision from free text never admits more than this many tools. */
export const MAX_TEXT_TOOLS = 8;

/** A Three.js, WebGL, canvas or Python game needs no engine pack. */
export function isDirectGameTask(text: string): boolean {
  return /\b(three?\.?js|3js|webgl|canvas|html5|pygame)\b/i.test(text)
    && !/\b(godot|unity|unreal|full engine)\b/i.test(text);
}

interface Trigger {
  readonly pattern: RegExp;
  readonly tools: readonly string[];
  readonly why: string;
}

/**
 * What a plan step, a verification need or a failure implies. Every name here
 * is checked against the ToolsList before use, so a stale entry is inert.
 */
const TRIGGERS: readonly Trigger[] = [
  { pattern: /\b(fs_read_skill|fs_read_skil|read_skill|skill_id|skills?)\b/i,
    tools: ['fs_read_skill'], why: 'skill inspection' },
  { pattern: /\b(preview|screenshot|visual(?:ly)?|rendered? (?:page|output|ui)|browser|snapshot|look at (?:the )?(?:ui|page|screen))\b/i,
    tools: ['browser_act', 'screenshot', 'view_image'], why: 'rendered output must be looked at' },
  { pattern: /\b(vision|ocr|inspect (?:the )?(?:ui|screen))\b/i, tools: ['vision_inspect_ui'], why: 'screen inspection' },
  { pattern: /\b(blender(?:_act)?|3d\b|mesh|render (?:frame|animation|model)?)\b/i, tools: ['blender_act', 'view_image'], why: '3D work' },
  { pattern: /\b(pdf|docx?|document|proposal|screenplay|shot ?list|report)\b/i, tools: ['document_forge', 'pdf_read'], why: 'document production' },
  { pattern: /\b(image|illustration|logo|poster|thumbnail|music|song|voice|tts|narration|video)\b/i,
    tools: ['generate_media_via_api', 'execute_procedural_media'], why: 'media generation' },
  { pattern: /\b(kill|terminate|port \d+|processes?)\b/i, tools: ['process_list', 'proc_term'], why: 'process control' },
  { pattern: /\b(zip|unzip|archive|extract|tarball)\b/i, tools: ['archive'], why: 'archive handling' },
  { pattern: /\b(sub-?agents?|in parallel|delegate)\b/i, tools: ['agent_subagent_orchestrate'], why: 'delegation' },
  { pattern: /\b(symbols?|definitions?|ast|outline|fold)\b/i, tools: ['code_list_symbols', 'code_search_ast', 'code_lsp', 'memory_recall'], why: 'structural code search' },
  { pattern: /\b(lsp|language server|diagnostics?|go to definition|references?|hover|type error)\b/i, tools: ['code_lsp'], why: 'LSP semantic code intelligence' },
  { pattern: /\b(worktree|isolated branch|parallel edit|merge branch)\b/i, tools: ['git_worktree', 'gitOp'], why: 'isolated git worktree' },
  { pattern: /\b(apply_patch|multi-?file patch|patch files|refactor across)\b/i, tools: ['apply_patch', 'MultiEdit'], why: 'transactional multi-file patching' },
  { pattern: /\b(repo map|architecture map|codebase map|dependency graph|map the repo)\b/i, tools: ['code_repo_map'], why: 'repository architecture map' },
  { pattern: /\b(background task|dev server|watch mode|long-running task|task_bg)\b/i, tools: ['task_bg', 'sysRunBg'], why: 'managed background task' },
  { pattern: /\b(past session|previous session|episodic|remember|recall|history|earlier fix|memory_recall|memory_write)\b/i, tools: ['memory_recall', 'memory_write'], why: 'episodic memory recall' },
  { pattern: /\b(syntax|compile|typecheck|lint)\b/i, tools: ['code_verify_syntax', 'code_lsp'], why: 'static check' },
  { pattern: /\b(godot|\.tscn|gdscript)\b/i, tools: ['godot_act', 'game_scene_build', 'creative_apps'], why: 'Godot work' },
  { pattern: /\b(photoshop|premiere|after[- ]?effects|illustrator|indesign|media[- ]?encoder|uxp|unreal|ue5|unity|\.psd\b|\.prproj\b|\.aep\b|\.uproject\b)\b/i,
    tools: ['creative_apps'], why: 'native Adobe & game engine bridge' },
  { pattern: /\b(clipboard)\b/i, tools: ['clipboard'], why: 'clipboard' },
  { pattern: /\b(gui|desktop app|accessibility|click (?:the )?button)\b/i, tools: ['ax_snapshot', 'desktop_act'], why: 'GUI control' },
  { pattern: /\b(commit|branch|merge|rebase)\b/i, tools: ['gitOp'], why: 'version control' },
  { pattern: /\b(search the web|look up|latest version|official docs?|documentation)\b/i, tools: ['web_search', 'web_fetch'], why: 'external facts' },
  { pattern: /\b(ask the user|decide between|which (?:option|approach))\b/i, tools: ['request_decision'], why: 'user decision' },
  { pattern: /\b(hardware|gpu|disk space|ram)\b/i, tools: ['check_system_specs'], why: 'hardware check' }
];

function listed(list?: readonly ToolListEntry[]): Map<string, string> {
  const entries = Array.isArray(list) ? list : buildToolsList();
  const byLower = new Map<string, string>();
  for (const entry of entries) byLower.set(entry.name.toLowerCase(), entry.name);
  return byLower;
}

function unique(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

/** Match free text against the triggers, restricted to tools that are actually listed. */
export function toolsForText(text: string, list?: readonly ToolListEntry[]): { tools: string[]; reasons: string[] } {
  const known = listed(list);
  const tools: string[] = [];
  const reasons: string[] = [];
  for (const trigger of TRIGGERS) {
    if (!trigger.pattern.test(text)) continue;
    const present = trigger.tools.filter((name) => known.has(name.toLowerCase()));
    if (present.length === 0) continue;
    for (const name of present) if (!tools.includes(name)) tools.push(name);
    reasons.push(trigger.why);
    if (tools.length >= MAX_TEXT_TOOLS) break;
  }
  return { tools: tools.slice(0, MAX_TEXT_TOOLS), reasons };
}

export function decideTools(input: DecideToolsInput): ToolDecision {
  const known = listed(input.list);
  const reasons: string[] = [];
  const tools: string[] = [];
  const packs: PackName[] = [];
  let archetype = 'generalist';
  let suppressedPacks: readonly string[] = [];

  // Names the model asked for are honoured; a listed name is canonicalised.
  for (const raw of input.requested ?? []) {
    const name = String(raw ?? '').trim();
    if (!name) continue;
    const canonical = known.get(name.toLowerCase());
    if (canonical) tools.push(canonical);
  }
  if (tools.length > 0) reasons.push(`requested: ${tools.join(', ')}`);

  const validPacks = new Set<string>(PACK_NAMES);
  for (const pack of input.requestedPacks ?? []) {
    if (validPacks.has(pack)) packs.push(pack as PackName);
  }

  const effectiveSource = input.source ?? (input.prompt ? 'intent' : 'request');
  if (effectiveSource === 'intent') {
    const prompt = input.prompt ?? '';
    const scope = determineToolScope(prompt, input.taskShape);
    archetype = scope.archetype;
    suppressedPacks = scope.suppressedPacks;
    if (scope.toolScope) {
      for (const name of scope.toolScope) {
        const canonical = known.get(name.toLowerCase());
        if (canonical) tools.push(canonical);
      }
      reasons.push(`scope ${scope.archetype}`);
    }
    if (input.taskShape?.archetype === 'browse') {
      for (const name of ['browser_act', 'web_search', 'web_fetch']) {
        const canonical = known.get(name.toLowerCase());
        if (canonical && !tools.includes(canonical)) tools.push(canonical);
      }
    }
    const scored = packsFromShape(input.taskShape ?? null);
    const fallback = routePacks(prompt, input.workspace ?? null);
    const candidates = filterSuppressedPacks([...scored, ...fallback], prompt);
    for (const pack of candidates) {
      if (!validPacks.has(pack)) continue;
      if (pack === 'game' && isDirectGameTask(prompt)) continue;
      packs.push(pack as PackName);
    }
    if (packs.length > 0) reasons.push(`suggested domains ${packs.join(', ')}`);
    for (const name of input.cachedTools ?? []) {
      const canonical = known.get(name.toLowerCase());
      if (!canonical) continue;
      tools.push(canonical);
      // A cached route admits IDs only, never an entire domain or permissions.
    }
    if ((input.cachedTools?.length ?? 0) > 0) reasons.push('proven route');
    if (/\b(memory_recall|memory_write|episodic|past session|previous session|symbol outline|folded? symbol)\b/i.test(prompt)) {
      const intentMemory = toolsForText(prompt, input.list);
      for (const name of intentMemory.tools) tools.push(name);
      for (const why of intentMemory.reasons) reasons.push(why);
    }
    if (/\b(?:fs_read_skill|fs_read_skil|read_skill|skill_id)\b|\b(?:read|load|open|show|get|inspect|fetch|view|check|use|using|apply|follow)\s+(?:the\s+|this\s+|that\s+|a\s+|existing\s+|compiled\s+)?skills?\b|\b(?:what|which|list|available)\s+(?:all\s+|the\s+)?skills?\b/i.test(prompt)) {
      const skillTool = known.get('fs_read_skill');
      if (skillTool) {
        tools.push(skillTool);
        reasons.push('skill inspection');
      }
    }
  }

  if (input.text) {
    const found = toolsForText(input.text, input.list);
    for (const name of found.tools) tools.push(name);
    for (const why of found.reasons) reasons.push(why);
  }

  return {
    source: input.source,
    tools: unique(tools),
    packs: unique(packs) as PackName[],
    archetype,
    suppressedPacks,
    reasons
  };
}

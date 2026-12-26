import { isCoreTool, packForTool } from './toolPacks.js';
import { refineToolDecision } from './smartToolsUse.js';
import type { SmartToolsContext, RefinedToolDecision } from './smartToolsUse.js';
import type { ToolDecision } from './decideTools.js';

/** Schema selection is a context optimization, never an authorization mechanism. */
export const DISCOVERY_CONTROLS = ['tool_search', 'update_plan', 'request_decision'] as const;

export class SmartTools {
  private readonly schemaOrder: string[] = [];

  refine(decision: ToolDecision, context: SmartToolsContext): RefinedToolDecision {
    // An explicit selection must not silently discard tools beyond a fixed cap.
    const refined = refineToolDecision(decision, context);
    const admittedTools = context.admittedTools ?? new Set<string>();
    return decision.source === 'request'
      ? { ...refined, tools: decision.tools.filter((name) => !admittedTools.has(name)), deferred: [] }
      : refined;
  }

  schemas<T extends { name: string }>(eligible: readonly T[], selected: ReadonlySet<string>,
    packs: ReadonlySet<string>, grantAll = false): T[] {
    const definitions = new Map(eligible.map((definition) => [definition.name, definition]));
    const requested = new Set<string>(DISCOVERY_CONTROLS);
    for (const name of selected) requested.add(name);
    for (const definition of eligible) {
      const pack = packForTool(definition.name);
      if (grantAll || (pack && packs.has(pack))) requested.add(definition.name);
    }
    for (const name of requested) {
      if (definitions.has(name) && !this.schemaOrder.includes(name)) this.schemaOrder.push(name);
    }
    // Revalidate on every turn and partition core tools ahead of non-core tools
    // (preserving append-only order within each partition) so coreToolCount slicing
    // never silently defers core tools such as sysRun or fs_list.
    const active = this.schemaOrder.filter((name) => requested.has(name) && definitions.has(name));
    const coreOrdered: T[] = [];
    const extraOrdered: T[] = [];
    for (const name of active) {
      const def = definitions.get(name)!;
      if (isCoreTool(name)) coreOrdered.push(def);
      else extraOrdered.push(def);
    }
    return [...coreOrdered, ...extraOrdered];
  }
}

export const STUDIO_LAYOUT_KEY = 'causyne/web/studioLayout/v2';
export const VALID_STATIC_STUDIO_TABS = new Set(['start', 'files', 'canvas', 'terminal', 'browser', 'diff', 'cli']);
export const FILE_TAB_PREFIX = 'file:';
const MIN_SPLIT_PANE_WIDTH_PX = 280;
const MIN_SPLIT_FRACTION = 0.2;
const MAX_SPLIT_FRACTION = 0.8;

export interface StudioLayoutState {
  openTabs: string[];
  primaryTab: string;
  splitActive: boolean;
  secondaryTab: string;
  splitRatio: number;
}

export function makeFileTabId(relPath: string): string {
  const cleaned = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  return cleaned ? `${FILE_TAB_PREFIX}${cleaned}` : 'canvas';
}

export function isFileTabId(tab: unknown): tab is string {
  return typeof tab === 'string' && tab.startsWith(FILE_TAB_PREFIX) && tab.length > FILE_TAB_PREFIX.length;
}

export function filePathFromTabId(tab: string): string | null {
  return isFileTabId(tab) ? tab.slice(FILE_TAB_PREFIX.length) : null;
}

export function paneHostKind(tab: string): string {
  return isFileTabId(tab) ? 'canvas' : tab;
}

export function isValidStudioTab(tab: unknown): tab is string {
  if (typeof tab !== 'string' || !tab) return false;
  if (VALID_STATIC_STUDIO_TABS.has(tab)) return true;
  if (isFileTabId(tab)) {
    const rel = tab.slice(FILE_TAB_PREFIX.length);
    return rel.length > 0
      && rel.length <= 512
      && !rel.includes('\0')
      && !rel.startsWith('/') && !rel.startsWith('\\')
      && !/^[A-Za-z]:/.test(rel)
      && !rel.split(/[\\/]/).includes('..');
  }
  return false;
}

export function clampSplitRatio(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(MIN_SPLIT_FRACTION, Math.min(MAX_SPLIT_FRACTION, n));
}

export function canCoexistInSplit(tabA: string, tabB: string): boolean {
  if (!isValidStudioTab(tabA) || !isValidStudioTab(tabB)) return false;
  return paneHostKind(tabA) !== paneHostKind(tabB);
}

export function pickDistinctSecondaryTab(
  primaryTab: string,
  preferred?: string,
  openTabs: readonly string[] = []
): string {
  if (preferred && isValidStudioTab(preferred) && canCoexistInSplit(primaryTab, preferred)) {
    return preferred;
  }
  for (const open of openTabs) {
    if (open !== 'start' && canCoexistInSplit(primaryTab, open)) return open;
  }
  const fallbacks = ['terminal', 'browser', 'files', 'canvas', 'diff', 'cli', 'start'];
  for (const candidate of fallbacks) {
    if (canCoexistInSplit(primaryTab, candidate)) return candidate;
  }
  return 'terminal';
}

export function halvesFitWidth(containerWidthPx: number): boolean {
  return Number.isFinite(containerWidthPx) && containerWidthPx >= MIN_SPLIT_PANE_WIDTH_PX * 2;
}

export function toggleExpandedPathSet(expanded: Set<string>, dirPath: string): boolean {
  if (expanded.has(dirPath)) {
    expanded.delete(dirPath);
    return false;
  }
  expanded.add(dirPath);
  return true;
}

export function normalizeOpenTabs(
  rawTabs: unknown,
  primaryTab: string,
  splitActive: boolean,
  secondaryTab: string
): string[] {
    primaryTab = isValidStudioTab(primaryTab) ? primaryTab : 'start';
  const out: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rawTabs)) {
    for (const item of rawTabs) {
      if (isValidStudioTab(item) && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  if (!seen.has(primaryTab)) {
    seen.add(primaryTab);
    out.push(primaryTab);
  }
  if (splitActive && isValidStudioTab(secondaryTab) && canCoexistInSplit(primaryTab, secondaryTab) && !seen.has(secondaryTab)) {
    seen.add(secondaryTab);
    out.push(secondaryTab);
  }
  return out.length > 0 ? out : ['start'];
}

export function loadPersistedStudioLayout(): StudioLayoutState {
  const defaults: StudioLayoutState = {
    openTabs: ['start'],
    primaryTab: 'start',
    splitActive: false,
    secondaryTab: 'terminal',
    splitRatio: 0.5
  };
  try {
    const raw = window.localStorage.getItem(STUDIO_LAYOUT_KEY)
      || window.localStorage.getItem('causyne/web/studioLayout/v1');
    if (!raw) return defaults;
    const rawParsed: unknown = JSON.parse(raw);
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) return defaults;
    const parsed = rawParsed as Partial<StudioLayoutState>;
    const primaryTab = isValidStudioTab(parsed.primaryTab) ? parsed.primaryTab : defaults.primaryTab;
    const splitActive = parsed.splitActive === true;
    const openSeed = Array.isArray(parsed.openTabs)
      ? parsed.openTabs.filter((t): t is string => isValidStudioTab(t))
      : [];
    const secondaryTab = pickDistinctSecondaryTab(primaryTab, parsed.secondaryTab, openSeed);
    const openTabs = normalizeOpenTabs(openSeed, primaryTab, splitActive, secondaryTab);
    return {
      openTabs,
      primaryTab,
      splitActive: splitActive && canCoexistInSplit(primaryTab, secondaryTab),
      secondaryTab,
      splitRatio: clampSplitRatio(parsed.splitRatio)
    };
  } catch {
    return defaults;
  }
}

export function persistStudioLayout(layout: StudioLayoutState): void {
  try {
    window.localStorage.setItem(STUDIO_LAYOUT_KEY, JSON.stringify({
      openTabs: layout.openTabs,
      primaryTab: layout.primaryTab,
      splitActive: layout.splitActive,
      secondaryTab: layout.secondaryTab,
      splitRatio: clampSplitRatio(layout.splitRatio)
    }));
  } catch {
    // Ignore storage unavailability
  }
}

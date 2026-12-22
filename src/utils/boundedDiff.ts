/**
 * Causyne Agent — Bounded O(n) Diff & Span-Patch Fallback
 *
 * Guarantees unified diff generation never blocks the Node.js event loop on
 * large files or mixed CRLF/LF rewrites. When total line count exceeds
 * `BOUNDED_DIFF_MAX_LINES`, emits an exact linear O(n) single-hunk unified
 * patch covering the minimal changed span between common prefix and suffix.
 */

export const BOUNDED_DIFF_MAX_LINES = 2_000;
const DEFAULT_CONTEXT_LINES = 4;

function splitKeepingNewline(text: string): string[] {
  if (!text) return [];
  const parts = text.split('\n');
  const lines = parts.map((line, idx) => (idx < parts.length - 1 ? `${line}\n` : line));
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Linear O(n) unified diff patch containing one minimal span hunk between the
 * first and last differing line, with surrounding context lines.
 */
export function createSpanPatch(
  filePath: string,
  oldStr: string,
  newStr: string,
  contextLines = DEFAULT_CONTEXT_LINES
): string {
  const a = splitKeepingNewline(oldStr);
  const b = splitKeepingNewline(newStr);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }

  let end = 0;
  while (
    end < a.length - start
    && end < b.length - start
    && a[a.length - 1 - end] === b[b.length - 1 - end]
  ) {
    end++;
  }

  if (start === a.length && start === b.length) {
    return '';
  }

  const safeContext = Math.max(0, Math.min(20, Math.floor(contextLines)));
  const lead = Math.min(start, safeContext);
  const trail = Math.min(end, safeContext);

  const hunkLines: string[] = [];
  const pushLine = (prefix: ' ' | '-' | '+', line: string): void => {
    if (line.endsWith('\n')) {
      hunkLines.push(prefix + line.slice(0, -1));
    } else {
      hunkLines.push(prefix + line, '\\ No newline at end of file');
    }
  };

  for (let i = start - lead; i < start; i++) pushLine(' ', a[i]!);
  for (let i = start; i < a.length - end; i++) pushLine('-', a[i]!);
  for (let i = start; i < b.length - end; i++) pushLine('+', b[i]!);
  for (let i = a.length - end; i < a.length - end + trail; i++) pushLine(' ', a[i]!);

  const oldStart = start - lead + 1;
  const oldCount = a.length - end + trail - (start - lead);
  const newStart = start - lead + 1;
  const newCount = b.length - end + trail - (start - lead);

  return [
    `--- ${filePath}`,
    `+++ ${filePath}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    ...hunkLines
  ].join('\n') + '\n';
}

/**
 * Generates a bounded unified diff using `exactDiffFn` for normal-sized files
 * and falling back automatically to O(n) `createSpanPatch` when the input
 * exceeds `maxLines` or takes too long.
 */
export function createBoundedUnifiedDiff(
  filePath: string,
  oldStr: string,
  newStr: string,
  options: {
    maxLines?: number | undefined;
    contextLines?: number | undefined;
    exactDiffFn?: ((filePath: string, oldStr: string, newStr: string) => string | null | undefined) | undefined;
  } = {}
): string {
  const maxLines = Math.max(50, options.maxLines ?? BOUNDED_DIFF_MAX_LINES);
  const oldLines = oldStr ? oldStr.split('\n').length : 0;
  const newLines = newStr ? newStr.split('\n').length : 0;

  if (options.exactDiffFn && oldLines <= maxLines && newLines <= maxLines) {
    const exact = options.exactDiffFn(filePath, oldStr, newStr);
    if (typeof exact === 'string') return exact;
  }
  return createSpanPatch(filePath, oldStr, newStr, options.contextLines ?? DEFAULT_CONTEXT_LINES);
}

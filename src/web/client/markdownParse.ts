export type MdBlockKind =
  | 'code'
  | 'heading'
  | 'hr'
  | 'blockquote'
  | 'table'
  | 'list'
  | 'paragraph';

export interface MdListItem {
  readonly text: string;
  readonly checked: boolean | null;
  readonly children: readonly ParsedMdBlock[];
}

export interface ParsedMdBlockBase {
  readonly kind: MdBlockKind;
  readonly key: string;
  readonly raw: string;
}

export interface MdCodeBlock extends ParsedMdBlockBase {
  readonly kind: 'code';
  readonly lang: string;
  readonly code: string;
  readonly closed: boolean;
}

export interface MdHeadingBlock extends ParsedMdBlockBase {
  readonly kind: 'heading';
  readonly level: number;
  readonly text: string;
}

export interface MdHrBlock extends ParsedMdBlockBase {
  readonly kind: 'hr';
}

export interface MdBlockquoteBlock extends ParsedMdBlockBase {
  readonly kind: 'blockquote';
  readonly lines: readonly string[];
}

export interface MdTableBlock extends ParsedMdBlockBase {
  readonly kind: 'table';
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

export interface MdListBlock extends ParsedMdBlockBase {
  readonly kind: 'list';
  readonly ordered: boolean;
  readonly start: number;
  readonly items: readonly MdListItem[];
}

export interface MdParagraphBlock extends ParsedMdBlockBase {
  readonly kind: 'paragraph';
  readonly segments: readonly string[];
}

export type ParsedMdBlock =
  | MdCodeBlock
  | MdHeadingBlock
  | MdHrBlock
  | MdBlockquoteBlock
  | MdTableBlock
  | MdListBlock
  | MdParagraphBlock;

export interface ParsedMarkdownLink {
  readonly label: string;
  readonly href: string;
  readonly endIndex: number;
  readonly pending: boolean;
}

/**
 * Linear-time CommonMark-compatible link parser at `text[start] === '['`.
 * Correctly handles balanced parentheses inside file/URL destinations
 * (e.g. `file:///.../Guitar%20(Melody).wav` or folder names like `Song (Stems)/...`),
 * `<...>` angle-bracketed destinations, escaped delimiters, and live streaming pending links.
 */
export function parseMarkdownLinkAt(text: string, start: number, streaming = false): ParsedMarkdownLink | null {
  if (text[start] !== '[') return null;
  const len = text.length;

  let i = start + 1;
  let bracketDepth = 0;
  let labelEnd = -1;
  while (i < len) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') return null;
    if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      if (bracketDepth === 0) {
        labelEnd = i;
        break;
      }
      bracketDepth -= 1;
    }
    i += 1;
  }
  if (labelEnd <= start + 1 || text[labelEnd + 1] !== '(') return null;

  const label = text.slice(start + 1, labelEnd);
  let hrefStart = labelEnd + 2;
  while (hrefStart < len && (text[hrefStart] === ' ' || text[hrefStart] === '\t')) hrefStart += 1;

  if (hrefStart < len && text[hrefStart] === '<') {
    let j = hrefStart + 1;
    while (j < len) {
      const ch = text[j]!;
      if (ch === '\\' && j + 1 < len) {
        j += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r') return null;
      if (ch === '>') {
        const href = text.slice(hrefStart + 1, j).trim();
        let closeIdx = j + 1;
        while (closeIdx < len && (text[closeIdx] === ' ' || text[closeIdx] === '\t')) closeIdx += 1;
        if (closeIdx < len && text[closeIdx] === ')') {
          return { label, href, endIndex: closeIdx, pending: false };
        }
        return null;
      }
      j += 1;
    }
    if (streaming) {
      return { label, href: text.slice(hrefStart + 1), endIndex: len - 1, pending: true };
    }
    return null;
  }

  let j = hrefStart;
  let parenDepth = 0;
  let closeIdx = -1;
  while (j < len) {
    const ch = text[j]!;
    if (ch === '\\' && j + 1 < len) {
      j += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') break;
    if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      if (parenDepth === 0) {
        closeIdx = j;
        break;
      }
      parenDepth -= 1;
    }
    j += 1;
  }

  if (closeIdx > hrefStart) {
    const rawHref = text.slice(hrefStart, closeIdx).trim();
    const href = rawHref.replace(/\\([()\\])/g, '$1');
    return { label, href, endIndex: closeIdx, pending: false };
  }

  if (streaming && j === len) {
    const pendingHref = text.slice(hrefStart);
    const looksLikeFileOrUrl = pendingHref === ''
      || /^(?:https?:|file:|\/|\.{1,2}\/|[a-zA-Z0-9._/%()~+\s-]*$)/.test(pendingHref);
    if (looksLikeFileOrUrl) {
      return { label, href: pendingHref, endIndex: len - 1, pending: true };
    }
  }
  return null;
}

export function toSafeExternalHref(raw: string): string | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const normalized = parsed.href;
  if (!normalized.startsWith('https://') && !normalized.startsWith('http://')) return null;
  try {
    return encodeURI(decodeURI(normalized));
  } catch {
    return encodeURI(normalized);
  }
}

export function parseTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((c) => c.trim());
}

export function isTableDivider(line: string): boolean {
  if (!line.includes('|') || !line.includes('-')) return false;
  const cells = parseTableRow(line);
  if (cells.length === 0) return false;
  for (const c of cells) {
    if (!/^:?-{2,}:?$/.test(c)) return false;
  }
  return true;
}

function countLeadingSpaces(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === ' ') n += 1;
  return n;
}

function parseFenceOpen(line: string): { marker: '`' | '~'; count: number; lang: string } | null {
  const indent = countLeadingSpaces(line);
  if (indent > 3) return null;
  const rest = line.slice(indent);
  const first = rest[0];
  if (first !== '`' && first !== '~') return null;
  let count = 0;
  while (count < rest.length && rest[count] === first) count += 1;
  if (count < 3) return null;
  const info = rest.slice(count).trim();
  if (first === '`' && info.includes('`')) return null;
  const lang = info.split(/\s+/)[0] || '';
  return { marker: first, count, lang };
}

function isFenceClose(line: string, marker: '`' | '~', minCount: number): boolean {
  const indent = countLeadingSpaces(line);
  if (indent > 3) return false;
  const rest = line.slice(indent);
  let count = 0;
  while (count < rest.length && rest[count] === marker) count += 1;
  if (count < minCount) return false;
  return rest.slice(count).trim().length === 0;
}

function parseHeadingLine(line: string): { level: number; text: string } | null {
  const indent = countLeadingSpaces(line);
  if (indent > 3) return null;
  const rest = line.slice(indent);
  let level = 0;
  while (level < rest.length && rest[level] === '#') level += 1;
  if (level < 1 || level > 6) return null;
  const after = rest[level];
  if (after !== ' ' && after !== '\t') return null;
  const text = rest.slice(level + 1).trim().replace(/\s+#+\s*$/, '');
  return { level, text };
}

function isHrLine(line: string): boolean {
  const indent = countLeadingSpaces(line);
  if (indent > 3) return false;
  const trimmed = line.slice(indent).trim();
  if (trimmed.length < 3) return false;
  const ch = trimmed[0];
  if (ch !== '-' && ch !== '*' && ch !== '_') return false;
  let count = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const c = trimmed[i];
    if (c === ch) count += 1;
    else if (c !== ' ' && c !== '\t') return false;
  }
  return count >= 3;
}

interface ParsedListPrefix {
  indent: number;
  ordered: boolean;
  markerChar: string;
  start: number;
  content: string;
  checked: boolean | null;
}

function parseListPrefix(line: string): ParsedListPrefix | null {
  const indent = countLeadingSpaces(line);
  const rest = line.slice(indent);
  if (!rest) return null;

  let afterMarker = -1;
  let ordered = false;
  let markerChar = '';
  let start = 1;

  const first = rest[0];
  if (first === '-' || first === '*' || first === '+' || first === '•' || first === '‣' || first === '◦') {
    const next = rest[1];
    if (next === ' ' || next === '\t') {
      afterMarker = 2;
      markerChar = first;
    }
  } else if (first && first >= '0' && first <= '9') {
    let digits = 0;
    while (digits < rest.length && digits < 9 && rest[digits]! >= '0' && rest[digits]! <= '9') {
      digits += 1;
    }
    const delim = rest[digits];
    const space = rest[digits + 1];
    if (digits > 0 && (delim === '.' || delim === ')') && (space === ' ' || space === '\t')) {
      ordered = true;
      markerChar = delim;
      const parsedStart = Number.parseInt(rest.slice(0, digits), 10);
      start = Number.isNaN(parsedStart) ? 1 : parsedStart;
      afterMarker = digits + 2;
    }
  }

  if (afterMarker < 0) return null;
  let content = rest.slice(afterMarker).trimStart();
  let checked: boolean | null = null;
  if (/^\[(?: |x|X)\](?:\s+|$)/.test(content)) {
    checked = content[1] === 'x' || content[1] === 'X';
    content = content.slice(3).trimStart();
  }
  return { indent, ordered, markerChar, start, content, checked };
}

function parseBlockquoteLine(line: string): string | null {
  const indent = countLeadingSpaces(line);
  if (indent > 3) return null;
  const rest = line.slice(indent);
  if (rest === '>') return '';
  if (rest.startsWith('> ') || rest.startsWith('>\t')) return rest.slice(2);
  return null;
}

function isBlockStartLine(line: string, nextLine?: string): boolean {
  if (!line.trim()) return true;
  if (parseFenceOpen(line)) return true;
  if (parseHeadingLine(line)) return true;
  if (isHrLine(line)) return true;
  if (parseBlockquoteLine(line) !== null) return true;
  if (parseListPrefix(line)) return true;
  if (line.includes('|') && nextLine !== undefined && isTableDivider(nextLine)) return true;
  return false;
}

function isStructuredLeadLine(line: string): boolean {
  const trimmed = line.trimStart();
  if (!trimmed) return false;
  if (trimmed.startsWith('**')) {
    const closeIdx = trimmed.indexOf('**', 2);
    if (closeIdx > 2 && closeIdx <= 84) {
      const after = trimmed.slice(closeIdx + 2).trimStart();
      if (
        after.startsWith('—')
        || after.startsWith('–')
        || after.startsWith('-')
        || after.startsWith(':')
        || trimmed.endsWith(':')
      ) {
        return true;
      }
    }
  }
  return false;
}

function joinParagraphLinesToSegments(paraLines: readonly string[]): string[] {
  const segments: string[] = [];
  let current = '';
  for (let i = 0; i < paraLines.length; i += 1) {
    let rawLine = paraLines[i] ?? '';
    const hasHardBreak = rawLine.endsWith('  ') || rawLine.endsWith('\\');
    if (hasHardBreak) {
      rawLine = rawLine.endsWith('\\') ? rawLine.slice(0, -1).trimEnd() : rawLine.trimEnd();
    }
    if (!current) {
      current = rawLine;
    } else if (isStructuredLeadLine(rawLine)) {
      segments.push(current);
      current = rawLine.trimStart();
    } else {
      current += ` ${rawLine.trimStart()}`;
    }
    if (hasHardBreak && i < paraLines.length - 1) {
      segments.push(current);
      current = '';
    }
  }
  if (current || segments.length === 0) segments.push(current);
  return segments;
}

function parseListBlock(
  lines: readonly string[],
  lineOffsets: readonly number[],
  startIdx: number
): { block: MdListBlock; nextIdx: number } {
  const firstMeta = parseListPrefix(lines[startIdx] ?? '')!;
  const baseIndent = firstMeta.indent;
  const ordered = firstMeta.ordered;
  const markerChar = firstMeta.markerChar;
  const startNum = firstMeta.start;
  const items: MdListItem[] = [];
  const rawLines: string[] = [];

  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      const next = lines[i + 1];
      const nextMeta = next !== undefined ? parseListPrefix(next) : null;
      if (
        nextMeta
        && nextMeta.indent >= baseIndent
        && (nextMeta.indent > baseIndent || (nextMeta.ordered === ordered && nextMeta.markerChar === markerChar))
      ) {
        rawLines.push(line);
        i += 1;
        continue;
      }
      break;
    }

    const meta = parseListPrefix(line);
    if (!meta || meta.indent !== baseIndent || meta.ordered !== ordered || meta.markerChar !== markerChar) {
      break;
    }

    rawLines.push(line);
    const textParts: string[] = [meta.content];
    const nestedLines: string[] = [];
    i += 1;

    while (i < lines.length) {
      const cont = lines[i] ?? '';
      if (!cont.trim()) {
        const afterBlank = lines[i + 1];
        const afterMeta = afterBlank !== undefined ? parseListPrefix(afterBlank) : null;
        if (afterBlank !== undefined && countLeadingSpaces(afterBlank) > baseIndent) {
          rawLines.push(cont);
          if (nestedLines.length > 0 || (afterMeta && afterMeta.indent > baseIndent)) {
            nestedLines.push('');
          }
          i += 1;
          continue;
        }
        break;
      }
      if (parseFenceOpen(cont) || parseHeadingLine(cont) || isHrLine(cont)) break;
      const contMeta = parseListPrefix(cont);
      if (contMeta) {
        if (contMeta.indent > baseIndent) {
          rawLines.push(cont);
          nestedLines.push(cont.slice(Math.min(cont.length, baseIndent + 2)));
          i += 1;
          continue;
        }
        break;
      }
      if (countLeadingSpaces(cont) > baseIndent) {
        rawLines.push(cont);
        if (nestedLines.length > 0) nestedLines.push(cont.slice(Math.min(cont.length, baseIndent + 2)));
        else textParts.push(cont.trim());
        i += 1;
        continue;
      }
      break;
    }

    const children = nestedLines.length > 0 ? parseMarkdownBlocks(nestedLines.join('\n')) : [];
    items.push({
      text: textParts.filter(Boolean).join(' '),
      checked: meta.checked,
      children
    });
  }

  const startOffset = lineOffsets[startIdx] ?? 0;
  return {
    block: {
      kind: 'list',
      key: `list:${startOffset}`,
      raw: rawLines.join('\n'),
      ordered,
      start: startNum,
      items
    },
    nextIdx: i
  };
}

export function parseMarkdownBlocks(source: string): ParsedMdBlock[] {
  const normalized = String(source || '').replace(/\r\n/g, '\n');
  if (!normalized) return [];
  const lines = normalized.split('\n');
  const lineOffsets: number[] = [];
  let runningOffset = 0;
  for (const ln of lines) {
    lineOffsets.push(runningOffset);
    runningOffset += ln.length + 1;
  }

  const blocks: ParsedMdBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const startOffset = lineOffsets[i] ?? 0;

    const fence = parseFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      const rawLines: string[] = [line];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        rawLines.push(cur);
        if (isFenceClose(cur, fence.marker, fence.count)) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(cur);
        i += 1;
      }
      blocks.push({
        kind: 'code',
        key: `code:${startOffset}`,
        raw: rawLines.join('\n'),
        lang: fence.lang,
        code: codeLines.join('\n'),
        closed
      });
      continue;
    }

    const heading = parseHeadingLine(line);
    if (heading) {
      blocks.push({
        kind: 'heading',
        key: `h:${startOffset}`,
        raw: line,
        level: heading.level,
        text: heading.text
      });
      i += 1;
      continue;
    }

    if (isHrLine(line)) {
      blocks.push({
        kind: 'hr',
        key: `hr:${startOffset}`,
        raw: line
      });
      i += 1;
      continue;
    }

    if (parseBlockquoteLine(line) !== null) {
      const quoteLines: string[] = [];
      const rawLines: string[] = [];
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        const parsed = parseBlockquoteLine(cur);
        if (parsed === null) break;
        rawLines.push(cur);
        quoteLines.push(parsed);
        i += 1;
      }
      blocks.push({
        kind: 'blockquote',
        key: `quote:${startOffset}`,
        raw: rawLines.join('\n'),
        lines: quoteLines
      });
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1] ?? '')) {
      const headers = parseTableRow(line);
      const rawLines: string[] = [line, lines[i + 1] ?? ''];
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && (lines[i] ?? '').includes('|') && (lines[i] ?? '').trim()) {
        const rowLine = lines[i] ?? '';
        rawLines.push(rowLine);
        rows.push(parseTableRow(rowLine));
        i += 1;
      }
      blocks.push({
        kind: 'table',
        key: `table:${startOffset}`,
        raw: rawLines.join('\n'),
        headers,
        rows
      });
      continue;
    }

    if (parseListPrefix(line)) {
      const parsedList = parseListBlock(lines, lineOffsets, i);
      blocks.push(parsedList.block);
      i = parsedList.nextIdx;
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? '';
      if (isBlockStartLine(cur, lines[i + 1])) break;
      paraLines.push(cur);
      i += 1;
    }
    const rawPara = paraLines.join('\n');
    blocks.push({
      kind: 'paragraph',
      key: `p:${startOffset}`,
      raw: rawPara,
      segments: joinParagraphLinesToSegments(paraLines)
    });
  }

  return blocks;
}

export function isWordBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[a-zA-Z0-9_]/.test(ch);
}

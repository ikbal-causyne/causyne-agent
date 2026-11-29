// Adapted from camofox-browser's MIT-licensed snapshot windowing design.
// Copyright (c) 2025 Jo, Inc. See docs/THIRD_PARTY_NOTICES.md.

export const MAX_SNAPSHOT_CHARS = 80_000;
export const SNAPSHOT_TAIL_CHARS = 5_000;

export interface SnapshotWindow {
  text: string;
  truncated: boolean;
  totalChars: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
}

function codePointBoundary(text: string, index: number): number {
  const previous = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  return previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? index - 1 : index;
}

export function windowSnapshot(snapshot: string, requestedOffset = 0): SnapshotWindow {
  const text = String(snapshot ?? '');
  const totalChars = text.length;
  if (totalChars <= MAX_SNAPSHOT_CHARS) {
    return { text, truncated: false, totalChars, offset: 0, hasMore: false, nextOffset: null };
  }

  const contentBudget = MAX_SNAPSHOT_CHARS - SNAPSHOT_TAIL_CHARS - 240;
  const maximumOffset = codePointBoundary(text, Math.max(0, totalChars - SNAPSHOT_TAIL_CHARS));
  const offset = codePointBoundary(text, Math.min(Math.max(0, Number.isFinite(requestedOffset) ? Math.floor(requestedOffset) : 0), maximumOffset));
  const chunkEnd = codePointBoundary(text, Math.min(offset + contentBudget, maximumOffset));
  const hasMore = chunkEnd < maximumOffset;
  const tail = text.slice(maximumOffset);
  const marker = hasMore
    ? `\n[Snapshot truncated at character ${chunkEnd} of ${totalChars}. Request offset ${chunkEnd} for the next window.]\n`
    : '\n';
  return {
    text: text.slice(offset, chunkEnd) + marker + tail,
    truncated: true,
    totalChars,
    offset,
    hasMore,
    nextOffset: hasMore ? chunkEnd : null
  };
}

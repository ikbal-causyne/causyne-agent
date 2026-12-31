import path from 'node:path';

export const MAX_MEDIA_STREAM_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB (streamed via fs.createReadStream, zero full-file RAM buffer)

export type ServerMediaKind = 'audio' | 'video' | 'image' | 'pdf' | 'other';

export const AUDIO_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.aac': 'audio/aac',
  '.weba': 'audio/webm',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.caf': 'audio/x-caf',
  '.wma': 'audio/x-ms-wma',
  '.mid': 'audio/midi',
  '.midi': 'audio/midi'
};

export const VIDEO_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.3gp': 'video/3gpp',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv'
};

export const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml'
};

export function normalizeExtension(filePathOrExt: string): string {
  const raw = String(filePathOrExt || '').trim();
  if (!raw) return '';
  if (raw.startsWith('.') && !raw.includes('/') && !raw.includes('\\')) {
    return raw.toLowerCase();
  }
  return path.extname(raw).toLowerCase();
}

export function isAudioExtension(filePathOrExt: string): boolean {
  return Object.prototype.hasOwnProperty.call(AUDIO_MIME_BY_EXT, normalizeExtension(filePathOrExt));
}

export function isVideoExtension(filePathOrExt: string): boolean {
  return Object.prototype.hasOwnProperty.call(VIDEO_MIME_BY_EXT, normalizeExtension(filePathOrExt));
}

export function isStreamableMediaExtension(filePathOrExt: string): boolean {
  const ext = normalizeExtension(filePathOrExt);
  return Object.prototype.hasOwnProperty.call(AUDIO_MIME_BY_EXT, ext)
    || Object.prototype.hasOwnProperty.call(VIDEO_MIME_BY_EXT, ext);
}

export function classifyServerMediaKind(filePath: string): ServerMediaKind {
  const ext = normalizeExtension(filePath);
  if (Object.prototype.hasOwnProperty.call(AUDIO_MIME_BY_EXT, ext)) return 'audio';
  if (Object.prototype.hasOwnProperty.call(VIDEO_MIME_BY_EXT, ext)) return 'video';
  if (Object.prototype.hasOwnProperty.call(IMAGE_MIME_BY_EXT, ext)) return 'image';
  if (ext === '.pdf') return 'pdf';
  return 'other';
}

export function inferMediaMimeType(filePathOrExt: string): string | null {
  const ext = normalizeExtension(filePathOrExt);
  if (Object.prototype.hasOwnProperty.call(AUDIO_MIME_BY_EXT, ext)) return AUDIO_MIME_BY_EXT[ext]!;
  if (Object.prototype.hasOwnProperty.call(VIDEO_MIME_BY_EXT, ext)) return VIDEO_MIME_BY_EXT[ext]!;
  if (Object.prototype.hasOwnProperty.call(IMAGE_MIME_BY_EXT, ext)) return IMAGE_MIME_BY_EXT[ext]!;
  if (ext === '.pdf') return 'application/pdf';
  return null;
}

export type ByteRangeParseResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'unsatisfiable' }
  | { readonly kind: 'valid'; readonly start: number; readonly end: number; readonly length: number };

function isAsciiDigits(value: string): boolean {
  if (!value || value.length > 16) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

/**
 * RFC 9110 §14.1.2 single byte-range parser (linear, ReDoS-free).
 * Handles Safari's mandatory `Range: bytes=0-1` probe, open-ended `bytes=N-`,
 * suffix `bytes=-N`, and bounded `bytes=start-end` requests.
 * Multi-range requests (comma-separated) return `{ kind: 'none' }` so the server
 * cleanly falls back to a full 200 stream per RFC 9110 §14.2.
 */
export function parseByteRangeHeader(
  rawHeader: string | readonly string[] | undefined,
  fileSize: number
): ByteRangeParseResult {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) return { kind: 'unsatisfiable' };
  const raw = Array.isArray(rawHeader) ? rawHeader.find((v) => typeof v === 'string' && v.trim()) : rawHeader;
  if (typeof raw !== 'string') return { kind: 'none' };
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'none' };
  if (trimmed.length > 128) return { kind: 'unsatisfiable' };

  const eqIdx = trimmed.indexOf('=');
  if (eqIdx <= 0) return { kind: 'none' };
  const unit = trimmed.slice(0, eqIdx).trim().toLowerCase();
  if (unit !== 'bytes') return { kind: 'none' };

  const spec = trimmed.slice(eqIdx + 1).trim();
  if (!spec) return { kind: 'unsatisfiable' };
  if (spec.includes(',')) return { kind: 'none' };

  const dashIdx = spec.indexOf('-');
  if (dashIdx < 0 || spec.indexOf('-', dashIdx + 1) >= 0) {
    return { kind: 'unsatisfiable' };
  }

  if (fileSize === 0) return { kind: 'unsatisfiable' };

  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (!startStr && !endStr) return { kind: 'unsatisfiable' };

  // Suffix byte-range: bytes=-N
  if (!startStr) {
    if (!isAsciiDigits(endStr)) return { kind: 'unsatisfiable' };
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, fileSize - suffix);
    const end = fileSize - 1;
    return { kind: 'valid', start, end, length: end - start + 1 };
  }

  if (!isAsciiDigits(startStr)) return { kind: 'unsatisfiable' };
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= fileSize) {
    return { kind: 'unsatisfiable' };
  }

  // Open-ended byte-range: bytes=N-
  if (!endStr) {
    const end = fileSize - 1;
    return { kind: 'valid', start, end, length: end - start + 1 };
  }

  // Bounded byte-range: bytes=start-end
  if (!isAsciiDigits(endStr)) return { kind: 'unsatisfiable' };
  const parsedEnd = Number(endStr);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
    return { kind: 'unsatisfiable' };
  }
  const end = Math.min(parsedEnd, fileSize - 1);
  return { kind: 'valid', start, end, length: end - start + 1 };
}

export function buildContentDisposition(disposition: 'inline' | 'attachment', rawBasename: string): string {
  const base = path.basename(String(rawBasename || 'file')).replace(/[\r\n\0]/g, '').trim() || 'file';
  let asciiSafe = '';
  for (let i = 0; i < base.length; i += 1) {
    const code = base.charCodeAt(i);
    const ch = base[i]!;
    if (code >= 0x20 && code <= 0x7e && ch !== '"' && ch !== '\\' && ch !== ';') {
      asciiSafe += ch;
    } else {
      asciiSafe += '_';
    }
  }
  asciiSafe = asciiSafe.trim() || 'file';
  const encodedUtf8 = encodeURIComponent(base).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${asciiSafe}"; filename*=UTF-8''${encodedUtf8}`;
}

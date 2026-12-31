import { execFile, execFileSync } from 'node:child_process';
import type fs from 'node:fs';
import { promisify } from 'node:util';
import {
  classifyServerMediaKind,
  inferMediaMimeType,
  type ServerMediaKind
} from './mediaTypes.js';

const execFileAsync = promisify(execFile);

export interface MediaFileMetadata {
  readonly probed: boolean;
  readonly kind: ServerMediaKind;
  readonly mimeType: string;
  readonly size: number;
  readonly durationSec?: number;
  readonly bitrateKbps?: number;
  readonly container?: string;
  readonly audioCodec?: string;
  readonly sampleRateHz?: number;
  readonly channels?: number;
  readonly channelLayout?: string;
  readonly bitsPerSample?: number;
  readonly videoCodec?: string;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly hasAudio?: boolean;
}

interface FfprobeStream {
  readonly codec_type?: string;
  readonly codec_name?: string;
  readonly sample_rate?: string;
  readonly channels?: number;
  readonly channel_layout?: string;
  readonly bits_per_sample?: number;
  readonly bits_per_raw_sample?: string;
  readonly width?: number;
  readonly height?: number;
  readonly avg_frame_rate?: string;
  readonly r_frame_rate?: string;
  readonly bit_rate?: string;
}

interface FfprobePayload {
  readonly format?: {
    readonly format_name?: string;
    readonly duration?: string;
    readonly bit_rate?: string;
  };
  readonly streams?: readonly FfprobeStream[];
}

const MAX_PROBE_CACHE = 128;
const probeCache = new Map<string, MediaFileMetadata>();
let cachedHasFfprobe: boolean | null = null;

export function hasFfprobeAvailable(): boolean {
  if (cachedHasFfprobe !== null) return cachedHasFfprobe;
  try {
    execFileSync('ffprobe', ['-version'], {
      timeout: 1500,
      stdio: 'ignore',
      windowsHide: true
    });
    cachedHasFfprobe = true;
  } catch {
    cachedHasFfprobe = false;
  }
  return cachedHasFfprobe;
}

function parsePositiveNumber(raw: unknown): number | undefined {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function parseFfprobeFrameRate(raw: string | undefined): number | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx < 0) {
    const val = Number(trimmed);
    return Number.isFinite(val) && val > 0 && val <= 1000 ? Math.round(val * 100) / 100 : undefined;
  }
  const num = Number(trimmed.slice(0, slashIdx));
  const den = Number(trimmed.slice(slashIdx + 1));
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return undefined;
  const fps = num / den;
  return fps > 0 && fps <= 1000 ? Math.round(fps * 100) / 100 : undefined;
}

export function extractFfprobeMetadata(
  payload: FfprobePayload,
  absPath: string,
  size: number
): MediaFileMetadata {
  const kind = classifyServerMediaKind(absPath);
  const mimeType = inferMediaMimeType(absPath) || 'application/octet-stream';
  const streams = Array.isArray(payload.streams) ? payload.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  const durationSec = parsePositiveNumber(payload.format?.duration);
  const rawBitrate = parsePositiveNumber(payload.format?.bit_rate)
    ?? parsePositiveNumber(audioStream?.bit_rate)
    ?? parsePositiveNumber(videoStream?.bit_rate);
  const bitrateKbps = rawBitrate ? Math.round(rawBitrate / 1000) : undefined;
  const container = typeof payload.format?.format_name === 'string' && payload.format.format_name.trim()
    ? payload.format.format_name.split(',')[0]?.trim().toUpperCase()
    : undefined;

  const sampleRateHz = parsePositiveNumber(audioStream?.sample_rate);
  const channels = parsePositiveNumber(audioStream?.channels);
  const bitsPerSample = parsePositiveNumber(audioStream?.bits_per_sample)
    ?? parsePositiveNumber(audioStream?.bits_per_raw_sample);
  const width = parsePositiveNumber(videoStream?.width);
  const height = parsePositiveNumber(videoStream?.height);
  const fps = parseFfprobeFrameRate(videoStream?.avg_frame_rate)
    ?? parseFfprobeFrameRate(videoStream?.r_frame_rate);

  return {
    probed: true,
    kind,
    mimeType,
    size,
    ...(durationSec !== undefined ? { durationSec: Math.round(durationSec * 100) / 100 } : {}),
    ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
    ...(container ? { container } : {}),
    ...(audioStream?.codec_name ? { audioCodec: audioStream.codec_name.toUpperCase() } : {}),
    ...(sampleRateHz !== undefined ? { sampleRateHz: Math.round(sampleRateHz) } : {}),
    ...(channels !== undefined ? { channels: Math.round(channels) } : {}),
    ...(audioStream?.channel_layout ? { channelLayout: audioStream.channel_layout } : {}),
    ...(bitsPerSample !== undefined ? { bitsPerSample: Math.round(bitsPerSample) } : {}),
    ...(videoStream?.codec_name ? { videoCodec: videoStream.codec_name.toUpperCase() } : {}),
    ...(width !== undefined ? { width: Math.round(width) } : {}),
    ...(height !== undefined ? { height: Math.round(height) } : {}),
    ...(fps !== undefined ? { fps } : {}),
    ...(kind === 'video' ? { hasAudio: Boolean(audioStream) } : {})
  };
}

export async function probeMediaFileMetadata(
  absPath: string,
  stat: Pick<fs.Stats, 'size' | 'mtimeMs'>
): Promise<MediaFileMetadata> {
  const kind = classifyServerMediaKind(absPath);
  const mimeType = inferMediaMimeType(absPath) || 'application/octet-stream';
  const cacheKey = `${absPath}|${stat.size}|${Math.trunc(stat.mtimeMs)}`;
  const cached = probeCache.get(cacheKey);
  if (cached) return cached;

  if (!hasFfprobeAvailable()) {
    return { probed: false, kind, mimeType, size: stat.size };
  }

  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', '--', absPath],
      {
        timeout: 4000,
        maxBuffer: 512 * 1024,
        windowsHide: true
      }
    );
    const parsed = JSON.parse(stdout || '{}') as FfprobePayload;
    const meta = extractFfprobeMetadata(parsed, absPath, stat.size);
    if (probeCache.size >= MAX_PROBE_CACHE) {
      const oldest = probeCache.keys().next().value;
      if (oldest) probeCache.delete(oldest);
    }
    probeCache.set(cacheKey, meta);
    return meta;
  } catch {
    return { probed: false, kind, mimeType, size: stat.size };
  }
}

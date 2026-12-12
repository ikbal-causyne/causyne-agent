/**
 * Causyne Agent — Ephemeral 256-Bit Single-Use QR Pairing Manager
 *
 * Security invariants:
 *   - 256-bit cryptographically random pairing token (32 bytes base64url).
 *   - Memory-only (never written to disk), 5-minute default TTL (hard cap 10m).
 *   - Synchronous single-use consumption BEFORE any async work, eliminating
 *     TOCTOU replay races when two devices scan the same QR simultaneously.
 *   - Pairing URI embeds the host X25519 public key so Noise_IK pins the host
 *     identity on the very first packet (zero trust-on-first-use MITM window).
 */

import crypto from 'node:crypto';
import { renderUnicodeCompact } from 'uqr';
import { computeKeyFingerprint, computePairingSasCode, constantTimeEqualStrings } from './crypto.js';
import { DEFAULT_REMOTE_ROLE, isValidRemoteRole, type RemoteDeviceRole } from './remotePolicy.js';
import { safeDisplay } from '../tui/text.js';

export const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;
export const MAX_PAIRING_TTL_MS = 10 * 60 * 1000;
const MAX_ACTIVE_PAIRINGS = 8;

export interface PairingTicket {
  readonly token: string;
  readonly role: RemoteDeviceRole;
  readonly allowedWorkspaces: string[];
  readonly relayUrl?: string | undefined;
  readonly lanUrl?: string | undefined;
  readonly hostPublicKeyBase64: string;
  readonly hostFingerprint: string;
  readonly hostName: string;
  readonly sasCode: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly uri: string;
}

export interface PairingUriPayload {
  readonly v: 1;
  readonly h: string;
  readonly t: string;
  readonly n: string;
  readonly e: number;
  readonly r?: string | undefined;
  readonly c?: string | undefined;
  readonly l?: string | undefined;
}

export interface CreatePairingOptions {
  hostPublicKey: Buffer;
  hostName: string;
  role?: RemoteDeviceRole | undefined;
  allowedWorkspaces?: string[] | undefined;
  relayUrl?: string | undefined;
  relayChannelId?: string | undefined;
  lanUrl?: string | undefined;
  ttlMs?: number | undefined;
}

export function encodePairingUri(payload: PairingUriPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `causyne://pair/v1?p=${encoded}`;
}

export function decodePairingUri(uri: string): PairingUriPayload | null {
  try {
    const trimmed = uri.trim();
    if (!trimmed.startsWith('causyne://pair/v1?')) return null;
    const query = trimmed.slice('causyne://pair/v1?'.length);
    const params = new URLSearchParams(query);
    const raw = params.get('p');
    if (!raw || raw.length > 2048) return null;
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<PairingUriPayload>;
    if (
      !parsed
      || parsed.v !== 1
      || typeof parsed.h !== 'string'
      || typeof parsed.t !== 'string'
      || typeof parsed.n !== 'string'
      || typeof parsed.e !== 'number'
      || !Number.isFinite(parsed.e)
    ) {
      return null;
    }
    if (Buffer.from(parsed.h, 'base64').length !== 32) return null;
    if (Buffer.from(parsed.t, 'base64url').length !== 32) return null;
    if (parsed.c !== undefined && (typeof parsed.c !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.c))) return null;
    return {
      v: 1,
      h: parsed.h,
      t: parsed.t,
      n: parsed.n,
      e: parsed.e,
      ...(typeof parsed.r === 'string' && parsed.r ? { r: parsed.r } : {}),
      ...(parsed.c ? { c: parsed.c } : {}),
      ...(typeof parsed.l === 'string' && parsed.l ? { l: parsed.l } : {})
    };
  } catch {
    return null;
  }
}

export class PairingManager {
  private readonly tickets = new Map<string, PairingTicket>();

  private pruneExpired(now = Date.now()): void {
    for (const [token, ticket] of this.tickets.entries()) {
      if (ticket.expiresAtMs <= now) {
        this.tickets.delete(token);
      }
    }
  }

  createTicket(options: CreatePairingOptions): PairingTicket {
    const { role = DEFAULT_REMOTE_ROLE } = options;
    if (!isValidRemoteRole(role)) throw new Error('Invalid remote role');
    if (options.hostPublicKey.length !== 32) {
      throw new Error('Host public key must be 32 bytes');
    }
    const now = Date.now();
    this.pruneExpired(now);

    while (this.tickets.size >= MAX_ACTIVE_PAIRINGS) {
      const oldest = this.tickets.keys().next().value;
      if (oldest !== undefined) this.tickets.delete(oldest);
      else break;
    }

    const ttlMs = typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? Math.max(15_000, Math.min(MAX_PAIRING_TTL_MS, Math.round(options.ttlMs)))
      : DEFAULT_PAIRING_TTL_MS;

    const token = crypto.randomBytes(32).toString('base64url');
    const hostPublicKeyBase64 = options.hostPublicKey.toString('base64');
    const hostFingerprint = computeKeyFingerprint(options.hostPublicKey);
    const sasCode = computePairingSasCode(options.hostPublicKey, token);
    const expiresAtMs = now + ttlMs;

    const payload: PairingUriPayload = {
      v: 1,
      h: hostPublicKeyBase64,
      t: token,
      n: options.hostName.slice(0, 64),
      e: Math.floor(expiresAtMs / 1000),
      ...(options.relayUrl ? { r: options.relayUrl } : {}),
      ...(options.relayChannelId ? { c: options.relayChannelId } : {}),
      ...(options.lanUrl ? { l: options.lanUrl } : {})
    };

    const ticket: PairingTicket = {
      token,
      role,
      allowedWorkspaces: Array.isArray(options.allowedWorkspaces) ? [...options.allowedWorkspaces] : [],
      relayUrl: options.relayUrl,
      lanUrl: options.lanUrl,
      hostPublicKeyBase64,
      hostFingerprint,
      hostName: options.hostName,
      sasCode,
      createdAtMs: now,
      expiresAtMs,
      uri: encodePairingUri(payload)
    };
    this.tickets.set(token, ticket);
    return ticket;
  }

  /**
   * Synchronously verifies and consumes a single-use pairing token in constant
   * time. Returns the consumed ticket once; any second attempt returns null.
   */
  consumeTicket(candidateToken: string, now = Date.now()): PairingTicket | null {
    this.pruneExpired(now);
    if (typeof candidateToken !== 'string' || !candidateToken) return null;
    let matchedKey: string | null = null;
    for (const key of this.tickets.keys()) {
      if (constantTimeEqualStrings(key, candidateToken)) {
        matchedKey = key;
        break;
      }
    }
    if (!matchedKey) return null;
    const ticket = this.tickets.get(matchedKey) ?? null;
    this.tickets.delete(matchedKey);
    if (!ticket || ticket.expiresAtMs <= now) return null;
    return ticket;
  }

  activeCount(): number {
    this.pruneExpired();
    return this.tickets.size;
  }

  clearAll(): void {
    this.tickets.clear();
  }
}

/**
 * Format a clean terminal pairing card (never logs private keys).
 */
export function formatPairingDisplay(ticket: PairingTicket, terminalColumns = 0): string {
  const ttlSec = Math.max(0, Math.round((ticket.expiresAtMs - Date.now()) / 1000));
  const lines = [
    'Causyne Remote Pairing (Single-Use, Zero-Knowledge)',
    `Host:        ${safeDisplay(ticket.hostName)}`,
    `Fingerprint: ${ticket.hostFingerprint}`,
    `Verify SAS:  ${ticket.sasCode}`,
    `Role:        ${ticket.role}`,
    `Expires in:  ${ttlSec}s`,
    ...(ticket.lanUrl ? [`LAN URL:     ${safeDisplay(ticket.lanUrl)}`] : []),
    ...(ticket.relayUrl ? [`Relay URL:   ${safeDisplay(ticket.relayUrl)}`] : []),
    '',
    'Pairing URI (paste in Causyne Agent Android):',
    ticket.uri
  ];
  if (terminalColumns > 0) {
    const qr = renderUnicodeCompact(ticket.uri, { border: 4 });
    if (qr.split('\n', 1)[0]!.length <= terminalColumns) {
      lines.push('', 'Scan in Causyne Agent Android:', `\u001b[97;40m${qr}\u001b[0m`);
    }
  }
  return lines.join('\n');
}

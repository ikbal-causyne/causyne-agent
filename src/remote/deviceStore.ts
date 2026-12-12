/**
 * Causyne Agent — Remote Host Identity & Paired Device Store
 *
 * Persists the host X25519 static keypair and authorized paired mobile devices
 * under `~/.causyne/remote/` with strict 0o600 permissions and atomic renames.
 *
 * Never stores or transmits `~/.causyne/vault` provider API keys.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { causyneHome } from '../utils/paths.js';
import { atomicRenameSync } from '../infra/atomicWriter.js';
import {
  computeKeyFingerprint,
  deserializeKeyPair,
  generateX25519KeyPair,
  serializeKeyPair,
  type SerializedX25519KeyPair,
  type X25519KeyPair
} from './crypto.js';
import { isValidRemoteRole, type RemoteDeviceRole } from './remotePolicy.js';

export interface HostIdentityRecord {
  readonly version: 1;
  readonly hostId: string;
  readonly hostName: string;
  readonly createdAt: string;
  readonly keyPair: SerializedX25519KeyPair;
  readonly fingerprint: string;
}

export interface HostIdentity {
  readonly hostId: string;
  readonly hostName: string;
  readonly createdAt: string;
  readonly keyPair: X25519KeyPair;
  readonly fingerprint: string;
}

export interface PairedDeviceRecord {
  readonly deviceId: string;
  readonly name: string;
  readonly publicKeyBase64: string;
  readonly fingerprint: string;
  readonly role: RemoteDeviceRole;
  readonly channelId: string;
  readonly allowedWorkspaces: string[];
  readonly pairedAt: string;
  lastSeenAt: string;
  pushCallbackUrl?: string | undefined;
  pushKeyBase64?: string | undefined;
  revokedAt?: string | undefined;
}

interface DeviceStoreFile {
  version: 1;
  devices: PairedDeviceRecord[];
}

const MAX_PAIRED_DEVICES = 32;

function sanitizeDeviceName(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'Mobile Device').slice(0, 80);
}

function writeFileAtomic0600(targetPath: string, data: string): void {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${targetPath}.tmp_${process.pid}_${crypto.randomBytes(6).toString('hex')}`;
  try {
    const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    try {
      fs.writeFileSync(fd, data, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    atomicRenameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup errors
    }
    throw err;
  }
}

export class RemoteDeviceStore {
  private readonly dir: string;
  private readonly identityPath: string;
  private readonly devicesPath: string;

  constructor(baseDir?: string) {
    this.dir = baseDir ? path.resolve(baseDir) : path.join(causyneHome(), 'remote');
    this.identityPath = path.join(this.dir, 'host-identity.json');
    this.devicesPath = path.join(this.dir, 'paired-devices.json');
  }

  get storageDir(): string {
    return this.dir;
  }

  watchDevices(onChange: () => void): () => void {
    const listener = (): void => onChange();
    fs.watchFile(this.devicesPath, { persistent: false, interval: 250 }, listener);
    return () => fs.unwatchFile(this.devicesPath, listener);
  }

  getOrCreateHostIdentity(): HostIdentity {
    if (fs.existsSync(this.identityPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.identityPath, 'utf8')) as Partial<HostIdentityRecord>;
        if (
          parsed
          && parsed.version === 1
          && typeof parsed.hostId === 'string'
          && typeof parsed.hostName === 'string'
          && typeof parsed.createdAt === 'string'
          && parsed.keyPair
          && typeof parsed.keyPair.publicKeyBase64 === 'string'
          && typeof parsed.keyPair.privateKeyBase64 === 'string'
        ) {
          const keyPair = deserializeKeyPair(parsed.keyPair);
          return {
            hostId: parsed.hostId,
            hostName: parsed.hostName,
            createdAt: parsed.createdAt,
            keyPair,
            fingerprint: computeKeyFingerprint(keyPair.publicKey)
          };
        }
      } catch {
        // Corrupt identity file falls through to regeneration
      }
    }

    const keyPair = generateX25519KeyPair();
    const fingerprint = computeKeyFingerprint(keyPair.publicKey);
    const record: HostIdentityRecord = {
      version: 1,
      hostId: `host_${crypto.randomBytes(8).toString('hex')}`,
      hostName: sanitizeDeviceName(os.hostname() || 'Causyne Host'),
      createdAt: new Date().toISOString(),
      keyPair: serializeKeyPair(keyPair),
      fingerprint
    };
    writeFileAtomic0600(this.identityPath, `${JSON.stringify(record, null, 2)}\n`);
    return {
      hostId: record.hostId,
      hostName: record.hostName,
      createdAt: record.createdAt,
      keyPair,
      fingerprint
    };
  }

  private readStore(): DeviceStoreFile {
    if (!fs.existsSync(this.devicesPath)) {
      return { version: 1, devices: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.devicesPath, 'utf8')) as Partial<DeviceStoreFile>;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.devices)) {
        return { version: 1, devices: [] };
      }
      const valid: PairedDeviceRecord[] = [];
      for (const raw of parsed.devices) {
        if (!raw || typeof raw !== 'object') continue;
        const rec = raw as Partial<PairedDeviceRecord>;
        if (
          typeof rec.deviceId !== 'string'
          || !rec.deviceId.trim()
          || typeof rec.publicKeyBase64 !== 'string'
          || typeof rec.channelId !== 'string'
          || !isValidRemoteRole(rec.role)
        ) {
          continue;
        }
        const pubBuf = Buffer.from(rec.publicKeyBase64, 'base64');
        if (pubBuf.length !== 32) continue;
        valid.push({
          deviceId: rec.deviceId,
          name: sanitizeDeviceName(rec.name),
          publicKeyBase64: rec.publicKeyBase64,
          fingerprint: computeKeyFingerprint(pubBuf),
          role: rec.role,
          channelId: rec.channelId,
          allowedWorkspaces: Array.isArray(rec.allowedWorkspaces)
            ? rec.allowedWorkspaces.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
            : [],
          pairedAt: typeof rec.pairedAt === 'string' ? rec.pairedAt : new Date().toISOString(),
          lastSeenAt: typeof rec.lastSeenAt === 'string' ? rec.lastSeenAt : new Date().toISOString(),
          ...(typeof rec.pushCallbackUrl === 'string' && rec.pushCallbackUrl ? { pushCallbackUrl: rec.pushCallbackUrl } : {}),
          ...(typeof rec.pushKeyBase64 === 'string' && rec.pushKeyBase64 ? { pushKeyBase64: rec.pushKeyBase64 } : {}),
          ...(typeof rec.revokedAt === 'string' && rec.revokedAt ? { revokedAt: rec.revokedAt } : {})
        });
      }
      return { version: 1, devices: valid };
    } catch {
      return { version: 1, devices: [] };
    }
  }

  private writeStore(store: DeviceStoreFile): void {
    writeFileAtomic0600(this.devicesPath, `${JSON.stringify(store, null, 2)}\n`);
  }

  listDevices(includeRevoked = true): PairedDeviceRecord[] {
    const devices = this.readStore().devices;
    return includeRevoked ? devices : devices.filter((d) => !d.revokedAt);
  }

  getDevice(deviceId: string): PairedDeviceRecord | null {
    return this.readStore().devices.find((d) => d.deviceId === deviceId) ?? null;
  }

  findActiveDeviceByPublicKey(publicKey: Buffer): PairedDeviceRecord | null {
    if (publicKey.length !== 32) return null;
    const devices = this.readStore().devices;
    for (const device of devices) {
      if (device.revokedAt) continue;
      const storedBuf = Buffer.from(device.publicKeyBase64, 'base64');
      if (storedBuf.length === 32 && crypto.timingSafeEqual(storedBuf, publicKey)) {
        return device;
      }
    }
    return null;
  }

  registerDevice(input: {
    name: string;
    publicKey: Buffer;
    role: RemoteDeviceRole;
    allowedWorkspaces?: string[];
    pushCallbackUrl?: string;
    pushKeyBase64?: string;
  }): PairedDeviceRecord {
    if (!isValidRemoteRole(input.role)) throw new Error('Invalid remote role');
    if (input.publicKey.length !== 32) {
      throw new Error('Device public key must be 32 bytes');
    }
    const store = this.readStore();
    const activeCount = store.devices.filter((d) => !d.revokedAt).length;
    const existingIdx = store.devices.findIndex((d) => {
      const buf = Buffer.from(d.publicKeyBase64, 'base64');
      return buf.length === 32 && crypto.timingSafeEqual(buf, input.publicKey);
    });
    if ((existingIdx < 0 || store.devices[existingIdx]?.revokedAt) && activeCount >= MAX_PAIRED_DEVICES) {
      throw new Error(`Maximum paired devices (${MAX_PAIRED_DEVICES}) reached; revoke an old device first`);
    }

    const now = new Date().toISOString();
    const record: PairedDeviceRecord = {
      deviceId: existingIdx >= 0 ? store.devices[existingIdx]!.deviceId : `dev_${crypto.randomBytes(8).toString('hex')}`,
      name: sanitizeDeviceName(input.name),
      publicKeyBase64: input.publicKey.toString('base64'),
      fingerprint: computeKeyFingerprint(input.publicKey),
      role: input.role,
      channelId: crypto.randomBytes(32).toString('hex'),
      allowedWorkspaces: Array.isArray(input.allowedWorkspaces) ? [...input.allowedWorkspaces] : [],
      pairedAt: now,
      lastSeenAt: now,
      ...(input.pushCallbackUrl ? { pushCallbackUrl: input.pushCallbackUrl } : {}),
      ...(input.pushKeyBase64 ? { pushKeyBase64: input.pushKeyBase64 } : {})
    };

    if (existingIdx >= 0) {
      store.devices[existingIdx] = record;
    } else {
      store.devices.push(record);
    }
    this.writeStore(store);
    return record;
  }

  touchDevice(deviceId: string): void {
    const store = this.readStore();
    const device = store.devices.find((d) => d.deviceId === deviceId && !d.revokedAt);
    if (!device) return;
    device.lastSeenAt = new Date().toISOString();
    this.writeStore(store);
  }

  updateDevicePush(deviceId: string, pushCallbackUrl: string | null, pushKeyBase64?: string | null): boolean {
    const store = this.readStore();
    const device = store.devices.find((d) => d.deviceId === deviceId && !d.revokedAt);
    if (!device) return false;
    if (pushCallbackUrl === null) {
      delete device.pushCallbackUrl;
      delete device.pushKeyBase64;
    } else {
      device.pushCallbackUrl = pushCallbackUrl;
      if (pushKeyBase64) {
        device.pushKeyBase64 = pushKeyBase64;
      }
    }
    device.lastSeenAt = new Date().toISOString();
    this.writeStore(store);
    return true;
  }

  revokeDevice(deviceId: string): boolean {
    const store = this.readStore();
    const device = store.devices.find((d) => d.deviceId === deviceId && !d.revokedAt);
    if (!device) return false;
    device.revokedAt = new Date().toISOString();
    delete device.pushCallbackUrl;
    delete device.pushKeyBase64;
    this.writeStore(store);
    return true;
  }

  revokeAllDevices(): number {
    const store = this.readStore();
    let count = 0;
    const now = new Date().toISOString();
    for (const device of store.devices) {
      if (!device.revokedAt) {
        device.revokedAt = now;
        delete device.pushCallbackUrl;
        delete device.pushKeyBase64;
        count++;
      }
    }
    if (count > 0) this.writeStore(store);
    return count;
  }
}

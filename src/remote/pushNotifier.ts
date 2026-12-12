/**
 * Causyne Agent — Zero-Knowledge E2EE Push Notification Sender
 *
 * Encrypts notification payloads locally using each paired device's AES-256-GCM
 * push key before POSTing `{ box, silent }` to the device's dynamically
 * supplied stateless push callback URL (e.g. `https://notify.causyne.com/v1/notify/<sealed>`).
 *
 * Security & privacy invariants:
 *   - Causyne CLI NEVER holds Firebase service account keys or FCM tokens.
 *   - Callback URLs are validated strictly against SSRF (HTTPS only, except
 *     loopback for local test/dev harnesses).
 *   - HTTP 410 Gone clears the dead registration automatically.
 *   - Vault API keys, secrets, and raw source code are NEVER sent in pushes.
 */

import { sealPushBox } from './crypto.js';
import type { PairedDeviceRecord, RemoteDeviceStore } from './deviceStore.js';
import type { SkybridgeEventEnvelope } from '../web/server/eventBus.js';

export type RemotePushEventType =
  | 'approval_required'
  | 'decision_required'
  | 'turn_completed'
  | 'turn_failed'
  | 'silent_sync';

export interface RemotePushPayload {
  readonly type: RemotePushEventType;
  readonly sessionId: string;
  readonly title: string;
  readonly summary: string;
  readonly approvalId?: string | undefined;
  readonly tool?: string | undefined;
  readonly workspaceName?: string | undefined;
  readonly silent?: boolean | undefined;
}

export interface PushDispatchResult {
  readonly deviceId: string;
  readonly status: 'sent' | 'gone' | 'skipped' | 'failed';
  readonly reason?: string | undefined;
}

export type PushFetchFn = (url: string, init: RequestInit) => Promise<Response>;

const MAX_TITLE_CHARS = 120;
const MAX_SUMMARY_CHARS = 280;
const PUSH_TIMEOUT_MS = 8_000;

export function remotePushForEvent({ scope, id, event }: Pick<SkybridgeEventEnvelope, 'scope' | 'id' | 'event'>): RemotePushPayload | null {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
  const base = { sessionId: id, title: 'Causyne Agent' };
  // Review requests are also published on the session stream. Dispatch once.
  if (scope === 'approval' && (event.type === 'approval_request' || event.type === 'decision_request')) {
    return {
      ...base,
      type: event.type === 'decision_request' ? 'decision_required' : 'approval_required',
      summary: 'A desktop turn needs your attention.'
    };
  }
  if (scope === 'session' && event.type === 'done') {
    return { ...base, type: 'turn_completed', summary: 'A desktop turn completed.' };
  }
  if (scope === 'session' && event.type === 'error') {
    return { ...base, type: 'turn_failed', summary: 'A desktop turn ended with an error.' };
  }
  return null;
}

function isLoopbackHost(host: string): boolean {
  const bare = (host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host).toLowerCase();
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1';
}

export function validatePushCallbackUrl(rawUrl: string, allowLoopbackHttp = false): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 1500) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  // Only the sealed route is chosen by the phone. The data relay is configured separately.
  if (parsed.username || parsed.password || parsed.origin + parsed.pathname !== rawUrl) return null;
  if (!/^\/v1\/notify\/[A-Za-z0-9_-]{16,1024}$/.test(parsed.pathname)) return null;
  if (parsed.origin === 'https://notify.causyne.com') return parsed.href;
  if (allowLoopbackHttp && isLoopbackHost(parsed.hostname)
    && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) return parsed.href;
  return null;
}

export class RemotePushNotifier {
  private readonly store: RemoteDeviceStore;
  private readonly fetchFn: PushFetchFn;
  private readonly allowLoopbackHttp: boolean;

  constructor(options: {
    store: RemoteDeviceStore;
    fetchFn?: PushFetchFn;
    allowLoopbackHttp?: boolean;
  }) {
    this.store = options.store;
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.allowLoopbackHttp = Boolean(options.allowLoopbackHttp);
  }

  private isCurrentRegistration(device: PairedDeviceRecord): boolean {
    const active = this.store.getDevice(device.deviceId);
    return !!active && !active.revokedAt && active.channelId === device.channelId
      && active.pushCallbackUrl === device.pushCallbackUrl && active.pushKeyBase64 === device.pushKeyBase64;
  }

  async notifyDevice(device: PairedDeviceRecord, event: RemotePushPayload): Promise<PushDispatchResult> {
    if (device.revokedAt || !device.pushCallbackUrl || !device.pushKeyBase64 || !this.isCurrentRegistration(device)) {
      return { deviceId: device.deviceId, status: 'skipped', reason: 'Push not configured for device' };
    }
    const validUrl = validatePushCallbackUrl(device.pushCallbackUrl, this.allowLoopbackHttp);
    if (!validUrl) {
      return { deviceId: device.deviceId, status: 'skipped', reason: 'Invalid or blocked push callback URL' };
    }
    const pushKey = Buffer.from(device.pushKeyBase64, 'base64');
    if (pushKey.length !== 32) {
      return { deviceId: device.deviceId, status: 'skipped', reason: 'Invalid device push key length' };
    }

    const sanitizedPayload: Record<string, unknown> = {
      v: 1,
      type: event.type,
      sessionId: String(event.sessionId || '').slice(0, 128),
      title: String(event.title || 'Causyne Agent').slice(0, MAX_TITLE_CHARS),
      summary: String(event.summary || '').slice(0, MAX_SUMMARY_CHARS),
      ts: Date.now(),
      ...(event.approvalId ? { approvalId: event.approvalId.slice(0, 128) } : {}),
      ...(event.tool ? { tool: event.tool.slice(0, 80) } : {}),
      ...(event.workspaceName ? { workspaceName: event.workspaceName.slice(0, 80) } : {})
    };

    let box: string;
    try {
      box = sealPushBox(pushKey, sanitizedPayload);
    } catch (err: unknown) {
      return {
        deviceId: device.deviceId,
        status: 'failed',
        reason: err instanceof Error ? err.message : 'Failed to encrypt push payload'
      };
    }

    const body = JSON.stringify({
      box,
      ...(event.silent === true ? { silent: true } : {})
    });

    try {
      const response = await this.fetchFn(validUrl, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
        headers: {
          'content-type': 'application/json'
        },
        body
      });
      if (response.status === 200 || response.status === 202) {
        await response.body?.cancel().catch(() => {});
        return { deviceId: device.deviceId, status: 'sent' };
      }
      if (response.status === 410) {
        await response.body?.cancel().catch(() => {});
        if (this.isCurrentRegistration(device)) this.store.updateDevicePush(device.deviceId, null, null);
        return { deviceId: device.deviceId, status: 'gone', reason: 'Device push token expired or unregistered' };
      }
      await response.body?.cancel().catch(() => {});
      return { deviceId: device.deviceId, status: 'failed', reason: `Push relay returned HTTP ${response.status}` };
    } catch (err: unknown) {
      return {
        deviceId: device.deviceId,
        status: 'failed',
        reason: err instanceof Error ? err.message : 'Push relay network error'
      };
    }
  }

  async notifyAllActive(
    event: RemotePushPayload,
    options: { excludeDeviceIds?: ReadonlySet<string> } = {}
  ): Promise<PushDispatchResult[]> {
    const devices = this.store.listDevices(false);
    const results: PushDispatchResult[] = [];
    for (const device of devices) {
      if (options.excludeDeviceIds?.has(device.deviceId)) {
        results.push({ deviceId: device.deviceId, status: 'skipped', reason: 'Device actively connected' });
        continue;
      }
      if (!device.pushCallbackUrl || !device.pushKeyBase64) continue;
      results.push(await this.notifyDevice(device, event));
    }
    return results;
  }
}

/**
 * Causyne Agent — Foreground Opt-In `causyne remote` CLI Handler
 *
 * Subcommands:
 *   causyne remote start [--workspace <dir>] [--relay-url <url>] [--no-relay] [--lan-host <ip>] [--lan-port <port>] [--role <role>]
 *   causyne remote pair  [--role <owner|operator|viewer>] [--relay-url <url>] [--ttl <seconds>]
 *   causyne remote devices [--json]
 *   causyne remote revoke <deviceId | --all>
 *   causyne remote status [--json]
 *
 * Security & transparency guarantees:
 *   - Runs strictly in the foreground when explicitly started by the user.
 *   - Never installs a launchd/systemd/Windows background daemon or auto-start hook.
 *   - Never prints private keys or ~/.causyne/vault API keys.
 */
import fs from 'node:fs';
import path from 'node:path';
import { RemoteDeviceStore } from './deviceStore.js';
import { formatPairingDisplay } from './pairing.js';
import { DEFAULT_REMOTE_ROLE, isValidRemoteRole } from './remotePolicy.js';
import { DEFAULT_RELAY_URL } from './relayClient.js';
import { CausyneRemoteGateway } from './remoteGateway.js';
import { remotePushForEvent } from './pushNotifier.js';
import { safeDisplay } from '../tui/text.js';
export const REMOTE_COMPANION_ENABLED = false;
export const REMOTE_HOLD_NOTICE = 'Causyne Remote Access and the Android companion are currently disabled while on hold. '
    + 'All local CLI, TUI, Web Studio, and ACP features remain active.';
export async function runRemoteCliCommand(action, arg, options = {}) {
    if (!REMOTE_COMPANION_ENABLED && options.allowDisabledForTest !== true) {
        return { ok: false, output: REMOTE_HOLD_NOTICE };
    }
    const cmd = (action || 'status').trim().toLowerCase();
    const { role = DEFAULT_REMOTE_ROLE } = options;
    if (!isValidRemoteRole(role)) {
        return { ok: false, output: 'Invalid remote role. Use owner, operator, or viewer.' };
    }
    const store = new RemoteDeviceStore(options.stateDir);
    const identity = store.getOrCreateHostIdentity();
    if (cmd === 'status') {
        const active = store.listDevices(false);
        const revoked = store.listDevices(true).filter((d) => Boolean(d.revokedAt));
        const payload = {
            hostId: identity.hostId,
            hostName: identity.hostName,
            fingerprint: identity.fingerprint,
            activeDevices: active.length,
            revokedDevices: revoked.length,
            defaultRelayUrl: DEFAULT_RELAY_URL,
            mode: 'foreground-opt-in'
        };
        if (options.json) {
            return { ok: true, output: JSON.stringify(payload, null, 2) };
        }
        return {
            ok: true,
            output: [
                'Causyne Remote Access Status',
                `Host:            ${safeDisplay(payload.hostName)} (${safeDisplay(payload.hostId)})`,
                `Fingerprint:     ${payload.fingerprint}`,
                `Paired devices:  ${payload.activeDevices} active, ${payload.revokedDevices} revoked`,
                `Default relay:   ${payload.defaultRelayUrl}`,
                'Launch mode:     Foreground opt-in (`causyne remote start`)'
            ].join('\n')
        };
    }
    if (cmd === 'devices') {
        const devices = store.listDevices(true);
        if (options.json) {
            const summaries = devices.map((device) => ({
                deviceId: device.deviceId,
                name: device.name,
                role: device.role,
                fingerprint: device.fingerprint,
                pairedAt: device.pairedAt,
                lastSeenAt: device.lastSeenAt,
                ...(device.revokedAt ? { revokedAt: device.revokedAt } : {}),
                pushEnabled: Boolean(device.pushCallbackUrl && device.pushKeyBase64)
            }));
            return { ok: true, output: JSON.stringify({ devices: summaries }, null, 2) };
        }
        if (devices.length === 0) {
            return { ok: true, output: 'No paired mobile devices. Run `causyne remote start` to pair a device.' };
        }
        const rows = devices.map((d) => {
            const state = d.revokedAt ? `REVOKED (${d.revokedAt})` : 'ACTIVE';
            const push = d.pushCallbackUrl ? 'push:on' : 'push:off';
            return safeDisplay(`- ${d.deviceId} | ${d.name} | role=${d.role} | ${state} | ${push} | fp=${d.fingerprint}`);
        });
        return { ok: true, output: ['Paired Causyne Remote Devices:', ...rows].join('\n') };
    }
    if (cmd === 'revoke') {
        if (options.all || arg === '--all') {
            const count = store.revokeAllDevices();
            return { ok: true, output: `Revoked ${count} paired device(s).` };
        }
        const target = (arg || '').trim();
        if (!/^dev_[a-f0-9]{16}$/.test(target)) {
            return { ok: false, output: 'Usage: causyne remote revoke <deviceId | --all>' };
        }
        const ok = store.revokeDevice(target);
        return ok
            ? { ok: true, output: `Revoked device ${target}.` }
            : { ok: false, output: `No active device found with id "${target}".` };
    }
    if (cmd === 'start' || cmd === 'pair') {
        const rawWorkspace = options.workspace ? path.resolve(options.workspace) : process.cwd();
        const workspace = fs.existsSync(rawWorkspace) ? fs.realpathSync(rawWorkspace) : rawWorkspace;
        const relayUrl = options.noRelay ? undefined : (options.relayUrl || DEFAULT_RELAY_URL);
        const lanBindHost = options.lanHost || '0.0.0.0';
        const { startSkybridgeServer } = await import('../web/skybridgeServer.js');
        let gateway;
        let pendingPushEvents = 0;
        const bridge = await startSkybridgeServer({
            workspaceRoot: workspace,
            onEvent(envelope) {
                if (!gateway || pendingPushEvents >= 8)
                    return;
                const notification = remotePushForEvent(envelope);
                if (!notification)
                    return;
                pendingPushEvents++;
                void gateway.notifyOfflineDevices(notification)
                    .catch(() => { }).finally(() => { pendingPushEvents--; });
            }
        });
        try {
            gateway = new CausyneRemoteGateway({
                allowedWorkspaces: [bridge.workspaceRoot],
                skybridgeWorkspace: bridge.workspaceRoot,
                skybridgePort: bridge.port,
                skybridgeToken: bridge.token,
                deviceStore: store,
                lanBindHost,
                lanPort: options.lanPort ?? 0,
                enableLan: true,
                relayUrl,
                enableRelay: !options.noRelay,
                agentVersion: options.version,
                onDevicePaired: (device) => {
                    process.stdout.write(`\n${safeDisplay(`[remote] Paired device "${device.name}" (${device.deviceId}, role=${device.role})`)}\n`);
                },
                onDeviceConnected: (device) => {
                    process.stdout.write(`${safeDisplay(`[remote] Connected: ${device.name} (${device.deviceId})`)}\n`);
                },
                onDeviceDisconnected: (deviceId) => {
                    process.stdout.write(`${safeDisplay(`[remote] Disconnected: ${deviceId}`)}\n`);
                }
            });
            await gateway.start();
            const ticket = gateway.createPairingTicket({
                role,
                ttlMs: options.ttlSeconds ? options.ttlSeconds * 1000 : undefined
            });
            if (!ticket.lanUrl && !ticket.relayUrl) {
                return { ok: false, output: 'No pairing route is available for this listener. Select a reachable address with --lan-host.' };
            }
            const terminalColumns = process.stdout.isTTY && !process.env.NO_COLOR ? process.stdout.columns : 0;
            process.stdout.write(`\n${formatPairingDisplay(ticket, terminalColumns)}\n\n`);
            process.stdout.write(`Workspace: ${safeDisplay(bridge.workspaceRoot)}\n`);
            process.stdout.write('Listening in foreground. Press Ctrl+C to stop remote access cleanly.\n');
            await new Promise((resolve) => {
                const shutdown = () => {
                    process.off('SIGINT', shutdown);
                    process.off('SIGTERM', shutdown);
                    resolve();
                };
                process.on('SIGINT', shutdown);
                process.on('SIGTERM', shutdown);
            });
        }
        finally {
            try {
                await gateway?.close();
            }
            finally {
                await bridge.close();
            }
        }
        return { ok: true, output: 'Causyne Remote Access stopped cleanly.' };
    }
    return {
        ok: false,
        output: 'Unknown remote subcommand. Use: causyne remote [start|pair|devices|revoke|status]'
    };
}

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { isPhysicalPathAllowed, physicalPath } from '../../agent/workspaceBoundary.js';
import { isIgnoredByCausyneIgnore } from '../../ignoreRules.js';
import { hasFfprobeAvailable } from './mediaProbe.js';

const execFileAsync = promisify(execFile);

export type HostFileManagerKind = 'finder' | 'explorer' | 'file-manager' | null;

export interface HostDesktopCapabilities {
  readonly platform: NodeJS.Platform;
  readonly isWsl: boolean;
  readonly canOpenNative: boolean;
  readonly fileManager: HostFileManagerKind;
  readonly fileManagerLabel: string;
  readonly supportsTrash: boolean;
  readonly hasFfprobe: boolean;
}

export interface RegisteredOpenWithApp {
  readonly id: string;
  readonly name: string;
  readonly isDefault?: boolean;
  readonly launchTarget: string;
}

export interface NativeCommandSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsHide: boolean;
  readonly acceptExitCodes: readonly number[];
  readonly envExtra?: Readonly<Record<string, string>>;
}

const WINDOWS_RESERVED_BASENAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com0', 'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt0', 'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9'
]);

const DANGEROUS_LAUNCH_EXTS = new Set([
  '.app', '.command', '.tool', '.pkg', '.workflow', '.scptd', '.action', '.osax',
  '.exe', '.msi', '.msp', '.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.scr', '.pif', '.lnk', '.cpl', '.msc', '.reg',
  '.desktop', '.sh', '.bash', '.zsh', '.fish', '.csh', '.ksh', '.run', '.appimage'
]);

const CLSID_SUFFIX_RE = /\.\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i;
const SECRET_ENV_KEY_RE = /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|PRIVATE)(?:$|_)/i;

let cachedWslLinuxCheck: boolean | null = null;

function isRunningUnderWsl(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  if (platform !== 'linux') return false;
  if (Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP)) return true;
  if (env !== process.env) return false;
  if (cachedWslLinuxCheck !== null) return cachedWslLinuxCheck;
  try {
    const release = os.release().toLowerCase();
    cachedWslLinuxCheck = release.includes('microsoft') || release.includes('wsl');
  } catch {
    cachedWslLinuxCheck = false;
  }
  return cachedWslLinuxCheck;
}

export function detectHostDesktopCapabilities(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): HostDesktopCapabilities {
  const isWsl = isRunningUnderWsl(platform, env);
  const isSshHeadlessLinux = platform === 'linux' && !isWsl && !env.DISPLAY && !env.WAYLAND_DISPLAY;
  const canOpenNative = platform === 'darwin' || platform === 'win32' || isWsl || !isSshHeadlessLinux;

  let fileManager: HostFileManagerKind = null;
  let fileManagerLabel = 'File Manager';
  if (platform === 'darwin') {
    fileManager = 'finder';
    fileManagerLabel = 'Finder';
  } else if (platform === 'win32' || isWsl) {
    fileManager = 'explorer';
    fileManagerLabel = 'File Explorer';
  } else if (canOpenNative) {
    fileManager = 'file-manager';
    fileManagerLabel = 'Containing Folder';
  }

  const supportsTrash = platform === 'darwin' || platform === 'win32' || isWsl || canOpenNative;
  return {
    platform,
    isWsl,
    canOpenNative,
    fileManager,
    fileManagerLabel,
    supportsTrash,
    hasFfprobe: hasFfprobeAvailable()
  };
}

export function hasControlOrBidiChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f
      || (code >= 0x7f && code <= 0x9f)
      || (code >= 0x202a && code <= 0x202e)
      || (code >= 0x2066 && code <= 0x2069)
      || code === 0xfeff
    ) {
      return true;
    }
  }
  return false;
}

export function isWindowsReservedName(name: string): boolean {
  const trimmed = name.trim().replace(/[. ]+$/, '').toLowerCase();
  const dotIdx = trimmed.indexOf('.');
  const stem = dotIdx >= 0 ? trimmed.slice(0, dotIdx) : trimmed;
  return WINDOWS_RESERVED_BASENAMES.has(stem);
}

export function validateWorkspaceEntryName(rawName: string): { ok: true; name: string } | { ok: false; error: string } {
  const name = String(rawName || '').trim();
  if (!name) return { ok: false, error: 'Name cannot be empty.' };
  if (name.length > 240) return { ok: false, error: 'Name is too long.' };
  if (name === '.' || name === '..') return { ok: false, error: 'Invalid entry name.' };
  if (name.includes('/') || name.includes('\\') || name.includes(':')) {
    return { ok: false, error: 'Name cannot contain path separators or colons.' };
  }
  if (hasControlOrBidiChars(name)) {
    return { ok: false, error: 'Name contains forbidden control or directional characters.' };
  }
  if (isWindowsReservedName(name) || CLSID_SUFFIX_RE.test(name)) {
    return { ok: false, error: 'Name uses a reserved OS identifier.' };
  }
  return { ok: true, name };
}

export function validateNativeTargetPath(absPath: string): { ok: true } | { ok: false; error: string } {
  if (!absPath || hasControlOrBidiChars(absPath)) {
    return { ok: false, error: 'Path contains invalid control or directional characters.' };
  }
  if (absPath.startsWith('\\\\') || absPath.startsWith('//') || absPath.startsWith('\\??\\')) {
    return { ok: false, error: 'UNC and device namespace paths are not permitted.' };
  }
  const colonIdx = absPath.indexOf(':');
  if (colonIdx >= 0) {
    const isDrivePrefix = colonIdx === 1 && /^[A-Za-z]:[\\/]/.test(absPath);
    if (!isDrivePrefix || absPath.indexOf(':', colonIdx + 1) >= 0) {
      return { ok: false, error: 'Alternate data streams and URI schemes are not permitted.' };
    }
  }
  const segments = absPath.split(/[\\/]/).filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;
    if (seg === '..' || isWindowsReservedName(seg) || CLSID_SUFFIX_RE.test(seg)) {
      return { ok: false, error: 'Path segment uses a reserved or unsafe OS identifier.' };
    }
  }
  return { ok: true };
}

export function isDangerousExternalLaunchTarget(absPath: string): boolean {
  const base = path.basename(absPath).toLowerCase();
  if (CLSID_SUFFIX_RE.test(base)) return true;
  const ext = path.extname(base);
  return Boolean(ext && DANGEROUS_LAUNCH_EXTS.has(ext));
}

export function assertVerifiedWorkspaceTarget(
  workspaceRoot: string,
  relPath: string
): { ok: true; absPath: string; stat: fs.Stats } | { ok: false; status: number; error: string } {
  const cleaned = String(relPath || '').trim();
  if (!cleaned || hasControlOrBidiChars(cleaned)) {
    return { ok: false, status: 400, error: 'Invalid workspace path.' };
  }
  const resolved = path.resolve(workspaceRoot, cleaned);
  const physRoot = physicalPath(workspaceRoot);
  if (!physRoot || !isPhysicalPathAllowed(resolved, [physRoot], false)) {
    return { ok: false, status: 403, error: 'Path is outside the locked workspace boundary.' };
  }
  if (isIgnoredByCausyneIgnore(resolved, workspaceRoot, false)) {
    return { ok: false, status: 403, error: 'Path is blocked by .causyneignore.' };
  }
  const pathCheck = validateNativeTargetPath(resolved);
  if (!pathCheck.ok) {
    return { ok: false, status: 403, error: pathCheck.error };
  }
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      return { ok: false, status: 403, error: 'Symlinks cannot be opened or revealed externally.' };
    }
    if (!stat.isFile() && !stat.isDirectory()) {
      return { ok: false, status: 403, error: 'Only regular files and directories are supported.' };
    }
    return { ok: true, absPath: resolved, stat };
  } catch {
    return { ok: false, status: 404, error: 'Workspace target does not exist.' };
  }
}

/**
 * Windows `explorer.exe` splits argv on `,` and `=`, and rejects percent-encoded non-ASCII
 * bytes inside `file://` URIs. Build a safe file URI with non-ASCII UTF-8 restored and
 * `,` / `=` percent-encoded so paths with commas, equals, spaces, or Unicode work reliably.
 */
export function buildExplorerSafeTarget(winAbsPath: string): string {
  const normalized = winAbsPath.replace(/\//g, '\\');
  const href = pathToFileURL(normalized, { windows: true }).href;
  const restoredUtf8 = href.replace(/(?:%[89A-F][0-9A-F])+/gi, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq;
    }
  });
  return restoredUtf8.replace(/,/g, '%2C').replace(/=/g, '%3D');
}

export function buildRevealCommandSpecs(
  absPath: string,
  isDirectory: boolean,
  platform: NodeJS.Platform,
  options: { isWsl?: boolean; winPathOverride?: string } = {}
): readonly NativeCommandSpec[] {
  if (platform === 'darwin') {
    return [{
      command: '/usr/bin/open',
      args: ['-R', '--', absPath],
      windowsHide: false,
      acceptExitCodes: [0]
    }];
  }
  if (platform === 'win32' || options.isWsl) {
    const targetWinPath = options.winPathOverride || absPath;
    const encoded = buildExplorerSafeTarget(targetWinPath);
    return [{
      command: 'explorer.exe',
      args: isDirectory ? [encoded] : ['/select,', encoded],
      windowsHide: false,
      acceptExitCodes: [0, 1]
    }];
  }
  const fileUrl = pathToFileURL(absPath, { windows: false }).href;
  const parentDir = isDirectory ? absPath : path.posix.dirname(absPath);
  return [
    {
      command: 'dbus-send',
      args: [
        '--session',
        '--dest=org.freedesktop.FileManager1',
        '--type=method_call',
        '/org/freedesktop/FileManager1',
        'org.freedesktop.FileManager1.ShowItems',
        `array:string:${fileUrl}`,
        'string:'
      ],
      windowsHide: true,
      acceptExitCodes: [0]
    },
    {
      command: 'xdg-open',
      args: [parentDir],
      windowsHide: true,
      acceptExitCodes: [0]
    }
  ];
}

export function buildOpenDefaultCommandSpec(
  absPath: string,
  platform: NodeJS.Platform,
  options: { isWsl?: boolean; winPathOverride?: string } = {}
): NativeCommandSpec {
  if (platform === 'darwin') {
    return {
      command: '/usr/bin/open',
      args: ['--', absPath],
      windowsHide: false,
      acceptExitCodes: [0]
    };
  }
  if (platform === 'win32' || options.isWsl) {
    const targetWinPath = options.winPathOverride || absPath;
    return {
      command: 'explorer.exe',
      args: [buildExplorerSafeTarget(targetWinPath)],
      windowsHide: false,
      acceptExitCodes: [0, 1]
    };
  }
  return {
    command: 'xdg-open',
    args: [absPath],
    windowsHide: true,
    acceptExitCodes: [0]
  };
}

export function buildTrashCommandSpecs(
  absPath: string,
  isDirectory: boolean,
  platform: NodeJS.Platform,
  options: { isWsl?: boolean; winPathOverride?: string } = {}
): readonly NativeCommandSpec[] {
  if (platform === 'darwin') {
    return [{
      command: '/usr/bin/osascript',
      args: [
        '-e', 'on run argv',
        '-e', 'set targetPath to item 1 of argv',
        '-e', 'tell application "Finder" to delete (POSIX file targetPath as alias)',
        '-e', 'end run',
        '--',
        absPath
      ],
      windowsHide: true,
      acceptExitCodes: [0]
    }];
  }
  if (platform === 'win32' || options.isWsl) {
    const targetWinPath = options.winPathOverride || absPath;
    const encodedPath = Buffer.from(targetWinPath, 'utf8').toString('base64');
    const method = isDirectory ? 'DeleteDirectory' : 'DeleteFile';
    const psScript = [
      'Add-Type -AssemblyName Microsoft.VisualBasic;',
      '$p = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CAUSYNE_TRASH_PATH_B64));',
      `[Microsoft.VisualBasic.FileIO.FileSystem]::${method}($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)`
    ].join(' ');
    const psBin = options.isWsl ? 'powershell.exe' : 'powershell.exe';
    return [{
      command: psBin,
      args: ['-NoProfile', '-NonInteractive', '-Command', psScript],
      windowsHide: true,
      acceptExitCodes: [0],
      envExtra: { CAUSYNE_TRASH_PATH_B64: encodedPath }
    }];
  }
  return [
    {
      command: 'gio',
      args: ['trash', '--', absPath],
      windowsHide: true,
      acceptExitCodes: [0]
    },
    {
      command: 'trash-put',
      args: ['--', absPath],
      windowsHide: true,
      acceptExitCodes: [0]
    }
  ];
}

export function buildSanitizedExternalEnv(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.toUpperCase() === 'ELECTRON_RUN_AS_NODE') continue;
    if (SECRET_ENV_KEY_RE.test(k)) continue;
    out[k] = v;
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      out[k] = v;
    }
  }
  return out;
}

async function execNativeCommandSpec(spec: NativeCommandSpec, timeoutMs = 8000): Promise<void> {
  try {
    await execFileAsync(spec.command, [...spec.args], {
      timeout: timeoutMs,
      windowsHide: spec.windowsHide,
      env: buildSanitizedExternalEnv(spec.envExtra)
    });
  } catch (err: unknown) {
    const code = typeof err === 'object' && err !== null && 'code' in err
      ? (err as { code?: unknown }).code
      : undefined;
    if (typeof code === 'number' && spec.acceptExitCodes.includes(code)) {
      return;
    }
    throw err;
  }
}

async function translateWslToWindowsPath(absPath: string): Promise<string> {
  const { stdout } = await execFileAsync('wslpath', ['-w', absPath], {
    timeout: 3000,
    windowsHide: true
  });
  const winPath = stdout.trim();
  if (!winPath) throw new Error('Failed to translate WSL path.');
  return winPath;
}

export async function revealWorkspaceTargetInOS(
  absPath: string,
  isDirectory: boolean
): Promise<{ ok: true } | { ok: false; error: string }> {
  const caps = detectHostDesktopCapabilities();
  if (!caps.canOpenNative) {
    return { ok: false, error: 'Native file manager is unavailable in this headless environment.' };
  }
  try {
    const winPathOverride = caps.isWsl ? await translateWslToWindowsPath(absPath) : undefined;
    const specs = buildRevealCommandSpecs(absPath, isDirectory, caps.platform, {
      isWsl: caps.isWsl,
      ...(winPathOverride ? { winPathOverride } : {})
    });
    let lastErr: unknown = null;
    for (const spec of specs) {
      try {
        await execNativeCommandSpec(spec);
        return { ok: true };
      } catch (err) {
        lastErr = err;
      }
    }
    return {
      ok: false,
      error: lastErr instanceof Error ? lastErr.message : 'Unable to reveal target in file manager.'
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Unable to reveal target.' };
  }
}

export async function openWorkspaceTargetInDefaultApp(
  absPath: string,
  isDirectory: boolean
): Promise<{ ok: true } | { ok: false; status?: number; error: string }> {
  // Enforce executable-launch security policy before checking host GUI availability.
  if (!isDirectory && isDangerousExternalLaunchTarget(absPath)) {
    return {
      ok: false,
      status: 403,
      error: 'Executable scripts and application bundles cannot be launched directly. Reveal in file manager or run in terminal instead.'
    };
  }
  const caps = detectHostDesktopCapabilities();
  if (!caps.canOpenNative) {
    return { ok: false, status: 400, error: 'Native desktop applications are unavailable in this headless environment.' };
  }
  try {
    const winPathOverride = caps.isWsl ? await translateWslToWindowsPath(absPath) : undefined;
    const spec = buildOpenDefaultCommandSpec(absPath, caps.platform, {
      isWsl: caps.isWsl,
      ...(winPathOverride ? { winPathOverride } : {})
    });
    await execNativeCommandSpec(spec);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Unable to open file in default application.' };
  }
}

interface OpenWithCacheEntry {
  readonly expiresAt: number;
  readonly apps: readonly RegisteredOpenWithApp[];
}

const openWithCache = new Map<string, OpenWithCacheEntry>();
const OPEN_WITH_CACHE_TTL_MS = 30_000;

async function queryMacOsOpenWithApps(absPath: string): Promise<readonly RegisteredOpenWithApp[]> {
  const jxa = [
    'ObjC.import("AppKit");',
    'ObjC.import("Foundation");',
    'function run(argv) {',
    '  var target = argv[0];',
    '  if (!target) return "[]";',
    '  var ws = $.NSWorkspace.sharedWorkspace;',
    '  var url = $.NSURL.fileURLWithPath(target);',
    '  var defUrl = ws.URLForApplicationToOpenURL(url);',
    '  var defPath = defUrl ? ObjC.unwrap(defUrl.path) : "";',
    '  var urls = ws.URLsForApplicationsToOpenURL(url);',
    '  var out = [];',
    '  var seen = {};',
    '  var count = urls ? urls.count : 0;',
    '  for (var i = 0; i < count && out.length < 16; i++) {',
    '    var appUrl = urls.objectAtIndex(i);',
    '    var appPath = ObjC.unwrap(appUrl.path);',
    '    if (!appPath || seen[appPath]) continue;',
    '    var bundle = $.NSBundle.bundleWithURL(appUrl);',
    '    var info = bundle ? bundle.infoDictionary : null;',
    '    var bid = bundle && bundle.bundleIdentifier ? ObjC.unwrap(bundle.bundleIdentifier) : appPath;',
    '    var disp = info && info.objectForKey("CFBundleDisplayName") ? ObjC.unwrap(info.objectForKey("CFBundleDisplayName")) : "";',
    '    var name = disp || (info && info.objectForKey("CFBundleName") ? ObjC.unwrap(info.objectForKey("CFBundleName")) : "");',
    '    if (!name) name = appPath.split("/").pop().replace(/\\.app$/i, "");',
    '    var dedupeKey = bid + "::" + name;',
    '    if (seen[dedupeKey]) continue;',
    '    seen[appPath] = true; seen[dedupeKey] = true;',
    '    out.push({ id: bid, name: name, launchTarget: appPath, isDefault: appPath === defPath });',
    '  }',
    '  out.sort(function(a, b) { if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1; return a.name.localeCompare(b.name); });',
    '  return JSON.stringify(out);',
    '}'
  ].join('\n');

  const { stdout } = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa, '--', absPath], {
    timeout: 2500,
    maxBuffer: 256 * 1024,
    windowsHide: true,
    env: buildSanitizedExternalEnv()
  });
  const parsed = JSON.parse(stdout || '[]') as unknown;
  if (!Array.isArray(parsed)) return [];
  const valid: RegisteredOpenWithApp[] = [];
  for (const row of parsed) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    const name = typeof r.name === 'string' ? r.name.trim() : '';
    const launchTarget = typeof r.launchTarget === 'string' ? r.launchTarget.trim() : '';
    if (!id || !name || !launchTarget || !launchTarget.startsWith('/') || hasControlOrBidiChars(launchTarget)) continue;
    valid.push({ id, name, launchTarget, isDefault: Boolean(r.isDefault) });
  }
  return valid;
}

function readDesktopEntryDisplayName(desktopPath: string): string | null {
  try {
    const text = fs.readFileSync(desktopPath, 'utf8');
    let inDesktopEntry = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) {
        inDesktopEntry = line === '[Desktop Entry]';
        continue;
      }
      if (inDesktopEntry && line.startsWith('Name=')) {
        const name = line.slice(5).trim();
        if (name) return name;
      }
    }
  } catch {
    // ignore unreadable desktop file
  }
  return null;
}

function findDesktopEntryFile(desktopId: string): string | null {
  if (!desktopId || desktopId.includes('/') || desktopId.includes('\\') || desktopId.includes('..') || !desktopId.endsWith('.desktop')) {
    return null;
  }
  const dirs = [
    path.join(os.homedir(), '.local', 'share', 'applications'),
    '/usr/local/share/applications',
    '/usr/share/applications'
  ];
  for (const dir of dirs) {
    const candidate = path.join(dir, desktopId);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

async function queryLinuxOpenWithApps(absPath: string): Promise<readonly RegisteredOpenWithApp[]> {
  try {
    const env = buildSanitizedExternalEnv({ LC_ALL: 'C' });
    const infoOut = await execFileAsync('gio', ['info', '-a', 'standard::content-type', '--', absPath], {
      timeout: 1500,
      env
    });
    let mime = '';
    for (const line of infoOut.stdout.split(/\r?\n/)) {
      const idx = line.indexOf('standard::content-type:');
      if (idx >= 0) {
        mime = line.slice(idx + 'standard::content-type:'.length).trim();
        break;
      }
    }
    if (!mime) return [];
    const mimeOut = await execFileAsync('gio', ['mime', mime], { timeout: 1500, env });
    const desktopIds: string[] = [];
    for (const rawLine of mimeOut.stdout.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      const match = trimmed.match(/([A-Za-z0-9._-]+\.desktop)$/);
      if (match?.[1] && !desktopIds.includes(match[1])) {
        desktopIds.push(match[1]);
      }
    }
    const apps: RegisteredOpenWithApp[] = [];
    for (let i = 0; i < desktopIds.length && apps.length < 12; i += 1) {
      const id = desktopIds[i]!;
      const desktopFile = findDesktopEntryFile(id);
      if (!desktopFile) continue;
      const name = readDesktopEntryDisplayName(desktopFile) || id.replace(/\.desktop$/i, '');
      apps.push({ id, name, launchTarget: desktopFile, isDefault: i === 0 });
    }
    return apps;
  } catch {
    return [];
  }
}

export async function listOpenWithApplications(absPath: string): Promise<readonly RegisteredOpenWithApp[]> {
  const caps = detectHostDesktopCapabilities();
  if (!caps.canOpenNative || isDangerousExternalLaunchTarget(absPath)) return [];

  const ext = path.extname(absPath).toLowerCase() || '__noext__';
  const cacheKey = `${caps.platform}:${ext}`;
  const now = Date.now();
  const cached = openWithCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.apps;
  }

  let apps: readonly RegisteredOpenWithApp[] = [];
  try {
    if (caps.platform === 'darwin') {
      apps = await queryMacOsOpenWithApps(absPath);
    } else if (caps.platform === 'linux' && !caps.isWsl) {
      apps = await queryLinuxOpenWithApps(absPath);
    } else {
      apps = [{ id: '__default__', name: 'Default Application', isDefault: true, launchTarget: '__default__' }];
    }
  } catch {
    apps = [];
  }

  if (openWithCache.size >= 64) {
    const first = openWithCache.keys().next().value;
    if (first) openWithCache.delete(first);
  }
  openWithCache.set(cacheKey, { expiresAt: now + OPEN_WITH_CACHE_TTL_MS, apps });
  return apps;
}

export async function openWorkspaceTargetWithApp(
  absPath: string,
  isDirectory: boolean,
  requestedAppId: string
): Promise<{ ok: true } | { ok: false; status?: number; error: string }> {
  const appId = String(requestedAppId || '').trim();
  if (!appId || hasControlOrBidiChars(appId)) {
    return { ok: false, status: 400, error: 'Invalid application identifier.' };
  }
  if (!isDirectory && isDangerousExternalLaunchTarget(absPath)) {
    return { ok: false, status: 403, error: 'Executable files cannot be launched directly.' };
  }
  if (appId === '__default__') {
    return openWorkspaceTargetInDefaultApp(absPath, isDirectory);
  }
  const allowlist = await listOpenWithApplications(absPath);
  const chosen = allowlist.find((a) => a.id === appId);
  if (!chosen) {
    return { ok: false, status: 403, error: 'Selected application is not in the OS allowlist for this file.' };
  }

  const caps = detectHostDesktopCapabilities();
  try {
    if (caps.platform === 'darwin') {
      await execNativeCommandSpec({
        command: '/usr/bin/open',
        args: ['-a', chosen.launchTarget, '--', absPath],
        windowsHide: false,
        acceptExitCodes: [0]
      });
      return { ok: true };
    }
    if (caps.platform === 'linux' && !caps.isWsl) {
      await execNativeCommandSpec({
        command: 'gio',
        args: ['launch', chosen.launchTarget, absPath],
        windowsHide: true,
        acceptExitCodes: [0]
      });
      return { ok: true };
    }
    return openWorkspaceTargetInDefaultApp(absPath, isDirectory);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Unable to launch selected application.' };
  }
}

export async function moveWorkspaceTargetToTrash(
  absPath: string,
  isDirectory: boolean
): Promise<{ ok: true; trashed: boolean } | { ok: false; error: string }> {
  const caps = detectHostDesktopCapabilities();
  if (!caps.supportsTrash) {
    return { ok: false, error: 'OS Trash is unavailable in this environment.' };
  }
  try {
    const winPathOverride = caps.isWsl ? await translateWslToWindowsPath(absPath) : undefined;
    const specs = buildTrashCommandSpecs(absPath, isDirectory, caps.platform, {
      isWsl: caps.isWsl,
      ...(winPathOverride ? { winPathOverride } : {})
    });
    let lastErr: unknown = null;
    for (const spec of specs) {
      try {
        await execNativeCommandSpec(spec, 12_000);
        return { ok: true, trashed: true };
      } catch (err) {
        lastErr = err;
      }
    }
    return {
      ok: false,
      error: lastErr instanceof Error ? lastErr.message : 'Unable to move target to Trash.'
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Unable to move target to Trash.' };
  }
}

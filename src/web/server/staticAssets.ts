import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

interface StaticAssetEntry {
  readonly filePath: string;
  readonly contentType: string;
  readonly cachedContent: Buffer | null;
  readonly etag: string | null;
}

function buildStaticAssetEntry(filePath: string, contentType: string): StaticAssetEntry {
  const liveDevMode = process.env.CAUSYNE_DEV_LIVE_ASSETS === '1';
  if (liveDevMode) {
    return { filePath, contentType, cachedContent: null, etag: null };
  }
  try {
    const buf = fs.readFileSync(filePath);
    const hash = crypto.createHash('sha256').update(buf).digest('base64url').slice(0, 16);
    return { filePath, contentType, cachedContent: buf, etag: `"${hash}"` };
  } catch {
    return { filePath, contentType, cachedContent: null, etag: null };
  }
}

export const SKYBRIDGE_STYLESHEET_URLS: readonly string[] = [
  '/assets/vendor/xterm.css',
  '/assets/styles/tokens.css',
  '/assets/styles/shell.css',
  '/assets/styles/thread.css',
  '/assets/styles/agent.css',
  '/assets/styles/uiSurface.css',
  '/assets/styles/composer.css',
  '/assets/styles/studio.css',
  '/assets/styles/overlays.css'
];

export const SKYBRIDGE_VENDOR_SCRIPT_URLS: readonly string[] = [
  '/assets/vendor/xterm.js',
  '/assets/vendor/addon-fit.js'
];

export const SKYBRIDGE_CLIENT_MODULE_FILES: readonly string[] = [
  'types.js',
  'dom.js',
  'state.js',
  'validators.js',
  'markdownParse.js',
  'markdown.js',
  'streamSmoother.js',
  'uiSurface/types.js',
  'uiSurface/store.js',
  'uiSurface/renderer.js',
  'uiSurface/catalog.js',
  'decisionCard.js',
  'inlineComments.js',
  'customSelect.js',
  'turnView.js',
  'studioLayout.js',
  'studioShell.js',
  'studioStart.js',
  'fileIcons.js',
  'osShortcuts.js',
  'mediaPlayer.js',
  'fileContextMenu.js',
  'codeHighlight.js',
  'fileTreePanel.js',
  'documentPreview.js',
  'filesAndCanvas.js',
  'diffPanel.js',
  'browserPanel.js',
  'terminalTheme.js',
  'terminalPanel.js',
  'cliPanel.js',
  'gameLauncherUi.js',
  'modelPicker.js',
  'permissionPresetsUi.js',
  'settingsModal.js',
  'sessions.js',
  'chatStream.js',
  'composer.js',
  'main.js'
];

const STATIC_ASSET_MAP: ReadonlyMap<string, StaticAssetEntry> = (() => {
  const map = new Map<string, StaticAssetEntry>();
  const req = createRequire(import.meta.url);
  const vendorEntries: ReadonlyArray<readonly [string, string, string]> = [
    ['/assets/vendor/xterm.css', '@xterm/xterm/css/xterm.css', 'text/css; charset=utf-8'],
    ['/assets/vendor/xterm.js', '@xterm/xterm/lib/xterm.js', 'text/javascript; charset=utf-8'],
    ['/assets/vendor/addon-fit.js', '@xterm/addon-fit/lib/addon-fit.js', 'text/javascript; charset=utf-8']
  ];
  for (const [route, pkgSpecifier, contentType] of vendorEntries) {
    try {
      map.set(route, buildStaticAssetEntry(req.resolve(pkgSpecifier), contentType));
    } catch {
      // Vendor asset unavailable in minimal test install; handled cleanly with 404.
    }
  }

  const styleFiles = [
    'tokens.css',
    'shell.css',
    'thread.css',
    'agent.css',
    'uiSurface.css',
    'composer.css',
    'studio.css',
    'overlays.css'
  ] as const;

  for (const name of styleFiles) {
    map.set(
      `/assets/styles/${name}`,
      buildStaticAssetEntry(fileURLToPath(new URL(`../styles/${name}`, import.meta.url)), 'text/css; charset=utf-8')
    );
  }

  for (const name of SKYBRIDGE_CLIENT_MODULE_FILES) {
    map.set(
      `/assets/client/${name}`,
      buildStaticAssetEntry(fileURLToPath(new URL(`../client/${name}`, import.meta.url)), 'text/javascript; charset=utf-8')
    );
  }

  return map;
})();

export function serveStaticAsset(pathname: string, res: http.ServerResponse): boolean {
  const entry = STATIC_ASSET_MAP.get(pathname);
  if (!entry) return false;
  try {
    // Serve startup-snapshotted buffers so in-place `causyne update` never causes
    // split-brain half-old/half-new client ES modules (404s -> frozen UI).
    const content = entry.cachedContent ?? fs.readFileSync(entry.filePath);
    res.statusCode = 200;
    res.setHeader('Content-Type', entry.contentType);
    res.setHeader('Cache-Control', 'no-cache');
    if (entry.etag) res.setHeader('ETag', entry.etag);
    res.end(content);
    return true;
  } catch {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'Static asset unavailable.' }));
    return true;
  }
}

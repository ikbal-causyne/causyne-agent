import { escapeHtmlAttr, getCausyneFaviconSvg } from './ui/brandMark.js';
import { renderSidebarHtml } from './ui/sidebarTemplate.js';
import { renderWorkspaceHtml } from './ui/workspaceTemplate.js';
import { renderStudioHtml } from './ui/studioTemplate.js';
import { renderModalsHtml } from './ui/modalsTemplate.js';
import { SKYBRIDGE_STYLESHEET_URLS, SKYBRIDGE_VENDOR_SCRIPT_URLS } from './server/staticAssets.js';
export { getCausyneFaviconSvg };
export function renderSkybridgeHtml(options) {
    const nonce = escapeHtmlAttr(options.cspNonce);
    const titleWs = escapeHtmlAttr(options.workspaceName || 'Workspace');
    const ver = escapeHtmlAttr(options.version || '0.0.0');
    const styleLinks = SKYBRIDGE_STYLESHEET_URLS
        .map((href) => `<link rel="stylesheet" href="${href}">`)
        .join('\n');
    const vendorScripts = SKYBRIDGE_VENDOR_SCRIPT_URLS
        .map((src) => `<script nonce="${nonce}" src="${src}"></script>`)
        .join('\n');
    return [
        '<!DOCTYPE html>',
        '<html lang="en" data-theme="dark">',
        '<head>',
        '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        `<title>Causyne · ${titleWs}</title>`,
        '<link rel="icon" type="image/svg+xml" href="/favicon.svg">',
        styleLinks,
        '</head>',
        '<body>',
        '<div id="aria-status" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>',
        '<div id="aria-alert" class="sr-only" role="alert" aria-live="assertive" aria-atomic="true"></div>',
        '<div id="app" class="app">',
        renderSidebarHtml(titleWs, ver),
        renderWorkspaceHtml(),
        renderStudioHtml(),
        '</div>',
        renderModalsHtml(),
        vendorScripts,
        `<script type="module" nonce="${nonce}" src="/assets/client/main.js"></script>`,
        `<script nonce="${nonce}">(function(){`
            + `var shown=false;`
            + `function showBootErr(reason){`
            + `if(shown||window.__causyneStudioBooted)return;shown=true;`
            + `var bar=document.createElement('div');`
            + `bar.id='causyne-boot-error-banner';`
            + `bar.setAttribute('role','alert');`
            + `bar.style.cssText='position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:9999;max-width:min(560px,calc(100vw - 24px));padding:10px 14px;border-radius:10px;border:1px solid rgba(239,68,68,0.55);background:#1b1212;color:#fca5a5;font:500 13px/1.4 system-ui,-apple-system,sans-serif;display:flex;align-items:center;gap:12px;box-shadow:0 12px 32px rgba(0,0,0,0.45);';`
            + `var msg=document.createElement('span');`
            + `msg.textContent='Causyne Web Studio failed to initialize ('+reason+'). Restart \"causyne gui\" or reload this page.';`
            + `var btn=document.createElement('button');`
            + `btn.type='button';btn.textContent='Reload';`
            + `btn.style.cssText='flex:0 0 auto;padding:5px 10px;border-radius:7px;border:1px solid rgba(255,255,255,0.2);background:#2d1a1a;color:#fff;font:500 12px system-ui,sans-serif;cursor:pointer;';`
            + `btn.addEventListener('click',function(){window.location.reload();});`
            + `bar.appendChild(msg);bar.appendChild(btn);`
            + `(document.body||document.documentElement).appendChild(bar);`
            + `}`
            + `var mod=document.querySelector('script[type="module"][src="/assets/client/main.js"]');`
            + `if(mod)mod.addEventListener('error',function(){showBootErr('missing or mismatched client asset');});`
            + `window.setTimeout(function(){if(!window.__causyneStudioBooted)showBootErr('client script did not boot');},6000);`
            + `})();</script>`,
        '</body>',
        '</html>'
    ].join('\n');
}

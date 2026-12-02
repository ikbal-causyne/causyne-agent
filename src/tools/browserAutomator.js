import { BrowserBatchError, BrowserCapabilityError, causyneBrowser, getSupportedSearchMacros } from '../browser/causyneBrowser.js';
const SUPPORTED_ACTION_TYPES = [
    'newTab', 'new_tab',
    'switchTab', 'switch_tab',
    'listTabs', 'list_tabs',
    'closeTab', 'close_tab',
    'search',
    'goto', 'open', 'navigate', 'preview',
    'snapshot', 'scrape',
    'readPage', 'read_page',
    'inspect',
    'console',
    'network',
    'evaluate',
    'click', 'clickIndex',
    'type', 'typeIndex', 'fill',
    'selectOption', 'select',
    'keyPress', 'press',
    'hover',
    'scroll',
    'wait',
    'viewport',
    'back', 'forward', 'reload', 'refresh',
    'extract', 'links', 'images',
    'upload', 'download', 'screenshot'
];
function normalizeActions(args) {
    if (!args || typeof args !== 'object')
        return [];
    if (Array.isArray(args.actions)) {
        return args.actions.map(item => {
            if (item && typeof item === 'object' && !('type' in item) && typeof item.action === 'string') {
                const { action, ...rest } = item;
                return { ...rest, type: action };
            }
            return item;
        });
    }
    const singleType = typeof args.type === 'string'
        ? args.type
        : typeof args.action === 'string'
            ? args.action
            : null;
    if (singleType) {
        const { action: _action, ...rest } = args;
        return [{ ...rest, type: singleType }];
    }
    return [];
}
export const browserAct = {
    schema: {
        name: 'browser.act',
        description: `Use the dedicated Causyne Browser for search, public navigation, and preview of a workspace HTML file (type preview, filePath), accessible snapshots, interaction, extraction, and workspace-scoped screenshots. For web searches, prefer action type "search" with query instead of manually opening google.com or duckduckgo.com search URLs. If a site presents a human verification gate (CAPTCHA), stop retrying search engines and ask the user to complete verification in the Browser panel. Preview uses an internal browser-only origin, not a user-openable URL. Use a real local server when the user needs an interactive URL. Use preview followed by snapshot and screenshot to check a local web page; a saved screenshot alone is not visual inspection by the model.`,
        parameters: {
            type: 'object',
            properties: {
                actions: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 40,
                    items: {
                        type: 'object',
                        properties: {
                            type: {
                                type: 'string',
                                enum: SUPPORTED_ACTION_TYPES
                            },
                            tabId: { type: 'string', description: 'Tab id returned by newTab or listTabs.' },
                            url: { type: 'string', description: 'Public http(s) URL or @macro_search shorthand for goto/newTab.' },
                            macro: { type: 'string', description: 'Search macro such as @google_search, @youtube_search, @wikipedia_search, @reddit_search, @amazon_search.' },
                            query: { type: 'string', description: 'Search query for search action or search macro.' },
                            ref: { type: 'string', description: 'Current accessibility ref, for example e12 or @e12.' },
                            index: { type: 'number', description: 'Legacy numeric form of an accessibility ref.' },
                            selector: { type: 'string', description: 'CSS selector when a current accessibility ref is unavailable.' },
                            x: { type: 'number', description: 'Viewport X coordinate in pixels for coordinate click or hover.' },
                            y: { type: 'number', description: 'Viewport Y coordinate in pixels for coordinate click or hover.' },
                            button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button for coordinate click.' },
                            text: { type: 'string' },
                            value: { type: 'string' },
                            option: { type: 'string', description: 'Option value or visible label for selectOption/select.' },
                            key: { type: 'string', description: 'Keyboard key or chord (e.g. Enter, Escape, Control+a, Meta+k).' },
                            mode: { type: 'string', enum: ['fill', 'keyboard'], description: 'Typing mode for type/fill action.' },
                            delay: { type: 'number', description: 'Per-character delay in ms when mode is keyboard.' },
                            submit: { type: 'boolean', description: 'Press Enter after typing text.' },
                            pressEnter: { type: 'boolean', description: 'Alias for submit: press Enter after typing text.' },
                            doubleClick: { type: 'boolean', description: 'Perform a double click instead of a single click.' },
                            direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
                            amount: { type: 'number' },
                            offset: { type: 'number', description: 'Character offset for a paged accessibility snapshot or links pagination.' },
                            limit: { type: 'number', description: 'Maximum number of links, images, console, or network entries to return.' },
                            maxChars: { type: 'number', description: 'Maximum visible text characters for read_page (500-24000).' },
                            includeSnapshot: { type: 'boolean', description: 'Include accessibility tree refs in read_page (default true).' },
                            errorsOnly: { type: 'boolean', description: 'Only return errors/warnings for console or failed/4xx/5xx for network.' },
                            expression: { type: 'string', description: 'JavaScript expression for evaluate action.' },
                            styles: { type: 'array', items: { type: 'string' }, description: 'Computed CSS property names for inspect action.' },
                            inline: { type: 'boolean', description: 'For screenshot: capture inline image pixels directly for visual inspection without requiring outputFile.' },
                            timeout: { type: 'number', description: 'Wait timeout in milliseconds for wait action.' },
                            waitForNetwork: { type: 'boolean', description: 'Wait for networkidle during wait action.' },
                            dismissConsent: { type: 'boolean', description: 'Automatically dismiss common cookie/consent banners.' },
                            width: { type: 'number', description: 'Viewport width in pixels (100-4000) for viewport action.' },
                            height: { type: 'number', description: 'Viewport height in pixels (100-4000) for viewport action.' },
                            schema: {
                                type: 'object',
                                description: 'Deterministic JSON Schema with x-ref annotations for extract action.'
                            },
                            filePath: {
                                oneOf: [
                                    { type: 'string' },
                                    { type: 'array', items: { type: 'string' } }
                                ],
                                description: 'Workspace-relative HTML path for preview, or file path(s) for upload.'
                            },
                            outputFile: { type: 'string', description: 'Download or screenshot destination inside the selected workspace.' },
                            fullPage: { type: 'boolean', description: 'Capture the complete page for a screenshot instead of the visible viewport.' }
                        },
                        required: ['type'],
                        additionalProperties: false
                    }
                }
            },
            required: ['actions'],
            additionalProperties: false
        }
    },
    async execute(args, sandbox) {
        try {
            const workspace = sandbox?.parentLoop?.workspaceRoot ?? sandbox?.workspaceRoot ?? sandbox?.workspacePaths?.[0] ?? process.cwd();
            const actions = normalizeActions(args);
            const results = await causyneBrowser({ workspace }).run(actions, { workspace });
            let inlineImage = null;
            const sanitized = results.map((entry) => {
                if (entry && typeof entry.imageBase64 === 'string' && entry.imageBase64) {
                    inlineImage = {
                        base64: entry.imageBase64,
                        mimeType: entry.mimeType || 'image/jpeg',
                        filename: entry.url ? `browser-${entry.tabId || 'active'}.${entry.mimeType === 'image/png' ? 'png' : 'jpg'}` : 'browser-viewport.jpg'
                    };
                    const { imageBase64: _img, ...rest } = entry;
                    return rest;
                }
                return entry;
            });
            const textOutput = JSON.stringify(sanitized, null, 2);
            if (inlineImage) {
                const img = inlineImage;
                return {
                    success: true,
                    _is_image_marker: true,
                    base64: img.base64,
                    mimeType: img.mimeType,
                    filename: img.filename,
                    output: textOutput,
                    data: sanitized
                };
            }
            return { success: true, output: textOutput, data: sanitized };
        }
        catch (error) {
            if (error instanceof BrowserBatchError) {
                return {
                    success: false,
                    error: error.message,
                    code: 'BROWSER_BATCH_PARTIAL_FAILURE',
                    failedActionIndex: error.failedActionIndex,
                    failedActionType: error.failedActionType,
                    completedActions: error.completedActions,
                    output: JSON.stringify(error.completedActions, null, 2),
                    retryGuidance: 'Do not repeat the completed browser actions. Inspect current page state and resume from the failed operation.'
                };
            }
            if (error instanceof BrowserCapabilityError) {
                return { success: false, error: error.message, requiresConsent: error.requiresConsent };
            }
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    }
};

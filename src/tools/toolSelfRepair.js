/**
 * Causyne Agent — Universal Tool Self-Repair & Healing Buffer (toolsSelfRepair)
 *
 * Intercepts, sanitizes, heals, and type-coerces LLM tool calls at runtime.
 * Automatically recovers from malformed JSON, unescaped newlines, trailing
 * commas, single quotes, parameter name hallucinations, and type mismatches
 * without degrading tool functionality or throwing unhandled errors.
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { decodeFreeFormArguments } from './toolScanner.js';
import { classifyBrowserNavigationInput } from '../browser/causyneBrowser.js';
import { extractPathFromPartialJson, formatTruncatedToolCallError, isFileMutatingTool, isTruncatedJsonPrefix } from './truncatedWriteGuard.js';
/**
 * Universal tool name alias dictionary. Maps hallucinations from OpenAI,
 * Anthropic, DeepSeek, Qwen, Ollama, etc. to Causyne Agent canonical tool names.
 */
export const TOOL_NAME_ALIASES = {
    // Core filesystem
    read_file: 'fs_read',
    readFile: 'fs_read',
    view_file: 'fs_read',
    cat: 'fs_read',
    write_file: 'fs_write',
    writeFile: 'fs_write',
    write_to_file: 'fs_write',
    create_file: 'fs_write',
    edit_file: 'fs_edit',
    editFile: 'fs_edit',
    replace_file_content: 'fs_edit',
    modify_file: 'fs_edit',
    delete_file: 'fs_delete',
    deleteFile: 'fs_delete',
    remove_file: 'fs_delete',
    rm: 'fs_delete',
    list_dir: 'fs_list',
    listDir: 'fs_list',
    list_files: 'fs_list',
    listFiles: 'fs_list',
    list_directory: 'fs_list',
    ls: 'fs_list',
    find_files: 'fs_find',
    findFiles: 'fs_find',
    find_file: 'fs_find',
    glob: 'fs_find',
    search_files: 'fs_search',
    grep: 'fs_search',
    grep_search: 'fs_search',
    move_file: 'fs_move',
    moveFile: 'fs_move',
    rename_file: 'fs_move',
    mv: 'fs_move',
    patch: 'MultiEdit',
    patch_file: 'apply_patch',
    applyPatch: 'apply_patch',
    apply_diff: 'apply_patch',
    multi_edit: 'MultiEdit',
    multiedit: 'MultiEdit',
    diff_edit: 'MultiEdit',
    // Execution & shell
    sys_run: 'sysRun',
    sysrun: 'sysRun',
    run_command: 'sysRun',
    runCommand: 'sysRun',
    bash: 'sysRun',
    sh: 'sysRun',
    terminal: 'sysRun',
    exec_command: 'sysRun',
    execute_command: 'sysRun',
    shell: 'sysRun',
    sys_run_bg: 'sysRunBg',
    sysrunbg: 'sysRunBg',
    sysRun_bg: 'sysRunBg',
    run_bg: 'sysRunBg',
    run_background: 'sysRunBg',
    background_run: 'sysRunBg',
    git_op: 'gitOp',
    gitop: 'gitOp',
    git: 'gitOp',
    gitExec: 'gitOp',
    procTerm: 'proc_term',
    persistent_shell: 'terminal_persistent_shell',
    terminal_shell: 'terminal_persistent_shell',
    // Web & search
    search_web: 'web_search',
    searchWeb: 'web_search',
    google_search: 'web_search',
    search_internet: 'web_search',
    fetch_url: 'web_fetch',
    fetchUrl: 'web_fetch',
    read_url: 'web_fetch',
    read_url_content: 'web_fetch',
    http_get: 'web_fetch',
    browserAutomator: 'browser_act',
    browser_automator: 'browser_act',
    browser: 'browser_act',
    causyne_browser: 'browser_act',
    camofox: 'browser_act',
    camoufox: 'browser_act',
    // Specialized engines & capabilities
    nativeEngine: 'native_engine',
    'native-engine': 'native_engine',
    creativeApps: 'creative_apps',
    'creative-apps': 'creative_apps',
    astryxOracle: 'astryx_oracle',
    pdfRead: 'pdf_read',
    codeVerifySyntax: 'code_verify_syntax',
    codeListSymbols: 'code_list_symbols',
    codeSearchAst: 'code_search_ast',
    codeSearcher: 'code_search_ripgrep',
    blenderAutomator: 'blender_act',
    blender_automator: 'blender_act',
    blender: 'blender_act',
    blender_act: 'blender_act',
    blender_batch: 'blender_act',
    blender_render: 'blender_act',
    blenderAct: 'blender_act',
    render_3d: 'blender_act',
    viewImage: 'view_image',
    view_image: 'view_image',
    show_image: 'view_image',
    inspect_image: 'view_image',
    open_image: 'view_image',
    resolveAutomator: 'resolve_act',
    palmierAutomator: 'palmier_act',
    godotAutomator: 'godot_act',
    visionInspector: 'vision_inspect_ui',
    vision_inspector: 'vision_inspect_ui',
    vision_inspect: 'vision_inspect_ui',
    computerUse: 'computer_use',
    uiForge: 'ui_forge',
    documentForge: 'document_forge',
    documentForgeTool: 'document_forge',
    peerAgent: 'peer_agent_delegate',
    peer_agent: 'peer_agent_delegate',
    openSourceToolProvisioner: 'open_source_tool_provisioner',
    open_source_tool: 'open_source_tool_provisioner',
    subagent: 'agent_subagent_orchestrate',
    subagent_orchestrator: 'agent_subagent_orchestrate',
    spawn_subagent: 'agent_subagent_orchestrate',
    agent_orchestrator: 'agent_subagent_orchestrate',
    printer_status: 'printer_get_status',
    printer_list: 'printer_list_printers',
    create_skill: 'skill_create',
    read_skill: 'fs_read_skill',
    read_skil: 'fs_read_skill',
    fs_read_skil: 'fs_read_skill',
    skill_read: 'fs_read_skill',
    skill_read_native: 'fs_read_skill',
    readNativeSkill: 'fs_read_skill',
    read_native_skill: 'fs_read_skill',
    load_skill: 'fs_read_skill',
    get_skill: 'fs_read_skill',
    skill: 'fs_read_skill',
    take_screenshot: 'screenshot',
    capture_screenshot: 'screenshot',
    open_file: 'desktop_open',
    open_desktop: 'desktop_open',
    TodoWrite: 'update_plan',
    manage_local_ai_dependencies: 'manage_local_dependencies',
    tool_deferred_mcp_search: 'tool_search'
};
function stripDelimiters(str) {
    return String(str || '').toLowerCase().replace(/[-_.]/g, '');
}
const DELIMITER_FREE_TOOL_INDEX = {};
for (const [alias, canonical] of Object.entries(TOOL_NAME_ALIASES)) {
    DELIMITER_FREE_TOOL_INDEX[stripDelimiters(alias)] = canonical;
    DELIMITER_FREE_TOOL_INDEX[stripDelimiters(canonical)] = canonical;
}
/**
 * Resolve any raw tool name (including hallucinated or camelCased names) to its canonical tool name.
 */
export function canonicalizeToolName(rawName) {
    const normalized = String(rawName || '').replace(/\./g, '_');
    if (Object.hasOwn(TOOL_NAME_ALIASES, normalized) && TOOL_NAME_ALIASES[normalized]) {
        return TOOL_NAME_ALIASES[normalized];
    }
    const stripped = stripDelimiters(rawName);
    if (Object.hasOwn(DELIMITER_FREE_TOOL_INDEX, stripped) && DELIMITER_FREE_TOOL_INDEX[stripped]) {
        return DELIMITER_FREE_TOOL_INDEX[stripped];
    }
    return normalized;
}
/**
 * Universal parameter alias dictionary mapping common LLM hallucinated
 * parameter names to their canonical schema counterparts.
 */
const PARAMETER_ALIASES = {
    path: [
        'filepath', 'file_path', 'filePath', 'targetFile', 'target_file',
        'fileName', 'file_name', 'file', 'target', 'dir', 'folder',
        'src_path', 'source_file', 'target_path', 'directory', 'searchPath', 'root'
    ],
    searchPath: [
        'path', 'dir', 'directory', 'root', 'folder'
    ],
    skill_id: [
        'id', 'name', 'skill', 'skillId', 'skillName'
    ],
    file_path: [
        'path', 'filepath', 'filePath', 'targetFile', 'target_file',
        'fileName', 'file_name', 'file', 'target'
    ],
    filePath: [
        'path', 'file_path', 'filepath', 'targetFile', 'target_file',
        'fileName', 'file_name', 'file', 'target'
    ],
    targetFile: [
        'path', 'filePath', 'file_path', 'filepath', 'target_file',
        'fileName', 'file_name', 'file', 'target'
    ],
    patch: [
        'diff', 'patchText', 'patch_text', 'unified_diff', 'input', 'content'
    ],
    command: [
        'cmd', 'bash', 'sh', 'script', 'shell', 'exec',
        'terminalCommand', 'run', 'instruction'
    ],
    query: [
        'q', 'search', 'term', 'pattern', 'regex', 'search_term',
        'searchQuery', 'find', 'prompt'
    ],
    pattern: [
        'query', 'q', 'search', 'regex', 'term', 'filter'
    ],
    content: [
        'contents', 'data', 'text', 'body', 'code', 'payload', 'input'
    ],
    destination: [
        'dest', 'to', 'targetPath', 'destPath', 'destination_path', 'target_path'
    ],
    source: [
        'src', 'from', 'sourcePath', 'source_path', 'source_file'
    ],
    action: [
        'act', 'operation', 'op', 'mode', 'method'
    ],
    message: [
        'msg', 'prompt', 'text', 'note'
    ],
    reason: [
        'why', 'justification', 'details', 'explanation'
    ],
    filter: [
        'pattern', 'glob', 'regex', 'matching'
    ],
    cwd: [
        'dir', 'directory', 'workdir', 'working_dir', 'workingDir', 'workingDirectory', 'path', 'folder'
    ],
    outputFile: [
        'output', 'out', 'output_file', 'destination', 'dest', 'target_file', 'file_path', 'file', 'target'
    ],
    options: [
        'opts', 'config', 'settings', 'params'
    ],
    timeout: [
        'timeoutMs', 'timeout_ms', 'timeoutSec', 'timeout_seconds', 'duration', 'timeout_s', 'time_limit'
    ],
    url: [
        'link', 'href', 'endpoint', 'uri', 'target_url'
    ]
};
/**
 * Attempt to repair and parse potentially malformed JSON argument strings.
 */
export function repairJsonArguments(rawInput, options) {
    const repairs = [];
    // 1. If already an object, return as-is
    if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
        return {
            args: { ...rawInput },
            repaired: false,
            repairs: []
        };
    }
    if (typeof rawInput !== 'string') {
        return {
            args: {},
            repaired: false,
            repairs: []
        };
    }
    let text = rawInput.trim();
    if (text === '' || text === '{}') {
        return {
            args: {},
            repaired: false,
            repairs: []
        };
    }
    // 2. Fast path: native parse
    try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return { args: parsed, repaired: false, repairs: [] };
        }
        if (Array.isArray(parsed)) {
            return { args: { items: parsed }, repaired: true, repairs: ['Wrapped array payload into items property'] };
        }
    }
    catch {
        // Proceed to healing pipeline
    }
    let healed = text;
    // 3. Strip Markdown code fences: ```json ... ``` or ``` ... ```
    if (healed.includes('```')) {
        const fenceMatch = healed.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
        if (fenceMatch && fenceMatch[1]) {
            healed = fenceMatch[1].trim();
            repairs.push('Stripped markdown code fence block');
        }
    }
    // 4. Extract first balanced JSON object if surrounded by conversational filler
    if (!healed.startsWith('{')) {
        const startIdx = healed.indexOf('{');
        const endIdx = healed.lastIndexOf('}');
        if (startIdx !== -1 && endIdx > startIdx) {
            healed = healed.slice(startIdx, endIdx + 1).trim();
            repairs.push('Extracted JSON object substring from conversational output');
        }
    }
    // 5. Native parse retry after stripping markdown/filler
    try {
        const parsed = JSON.parse(healed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return { args: parsed, repaired: true, repairs };
        }
        if (Array.isArray(parsed)) {
            return { args: { items: parsed }, repaired: true, repairs: [...repairs, 'Wrapped array payload into items'] };
        }
    }
    catch {
        // Proceed to syntax healing
    }
    // 6. Fix unescaped control characters & newlines inside strings
    healed = sanitizeUnescapedStringLiterals(healed);
    // 7. Remove trailing commas before } or ]
    const trailingCommaFixed = healed.replace(/,\s*([}\]])/g, '$1');
    if (trailingCommaFixed !== healed) {
        healed = trailingCommaFixed;
        repairs.push('Removed trailing commas');
    }
    // 8. Convert single-quoted keys/values to double-quoted keys/values
    if (healed.includes("'")) {
        const doubleQuoted = convertSingleQuotesToJson(healed);
        if (doubleQuoted !== healed) {
            healed = doubleQuoted;
            repairs.push('Converted single quotes to valid JSON double quotes');
        }
    }
    // 9. Refuse truncated JSON on file-mutating tools instead of writing half-finished files;
    //    balance braces/brackets only when truncation recovery is explicitly permitted.
    if (options?.allowTruncatedBalance === false && isTruncatedJsonPrefix(healed)) {
        return {
            args: {},
            repaired: false,
            repairs,
            error: formatTruncatedToolCallError(options.toolName || 'tool', extractPathFromPartialJson(healed))
        };
    }
    healed = balanceTruncatedJson(healed, repairs);
    // 10. Final parse attempt
    try {
        const parsed = JSON.parse(healed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return { args: parsed, repaired: true, repairs };
        }
        if (Array.isArray(parsed)) {
            return { args: { items: parsed }, repaired: true, repairs: [...repairs, 'Wrapped array payload into items'] };
        }
    }
    catch (err) {
        const trimmed = trimExtraneousTrailingJsonTokens(healed);
        if (trimmed !== healed) {
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    return { args: parsed, repaired: true, repairs: [...repairs, 'Trimmed extraneous trailing tokens'] };
                }
                if (Array.isArray(parsed)) {
                    return { args: { items: parsed }, repaired: true, repairs: [...repairs, 'Wrapped array payload into items'] };
                }
            }
            catch {
                // Fall through to error
            }
        }
        const errorMsg = err instanceof Error ? err.message : String(err);
        return {
            args: {},
            repaired: false,
            repairs,
            error: `JSON parse recovery failed: ${errorMsg}`
        };
    }
    return { args: {}, repaired: false, repairs };
}
/**
 * Trim extraneous trailing braces, brackets, or tokens after the root JSON object/array closes.
 */
function trimExtraneousTrailingJsonTokens(input) {
    const str = input.trim();
    if (!str.startsWith('{') && !str.startsWith('['))
        return input;
    let depth = 0;
    let inString = false;
    let escapeNext = false;
    for (let i = 0; i < str.length; i++) {
        const char = str[i] ?? '';
        if (escapeNext) {
            escapeNext = false;
            continue;
        }
        if (char === '\\') {
            escapeNext = true;
            continue;
        }
        if (char === '"') {
            inString = !inString;
            continue;
        }
        if (inString)
            continue;
        if (char === '{' || char === '[') {
            depth++;
        }
        else if (char === '}' || char === ']') {
            depth--;
            if (depth === 0) {
                return str.slice(0, i + 1);
            }
        }
    }
    return input;
}
/**
 * Handle unescaped newlines/tabs and invalid backslash escapes inside string literals without breaking valid JSON escapes.
 */
function sanitizeUnescapedStringLiterals(input) {
    let result = '';
    let inString = false;
    let escapeNext = false;
    const validEscapes = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u']);
    for (let i = 0; i < input.length; i++) {
        const char = input[i] ?? '';
        if (escapeNext) {
            if (validEscapes.has(char)) {
                result += '\\' + char;
            }
            else {
                result += '\\\\' + char;
            }
            escapeNext = false;
            continue;
        }
        if (char === '\\') {
            escapeNext = true;
            continue;
        }
        if (char === '"') {
            inString = !inString;
            result += char;
            continue;
        }
        if (inString) {
            if (char === '\n') {
                result += '\\n';
                continue;
            }
            if (char === '\r') {
                result += '\\r';
                continue;
            }
            if (char === '\t') {
                result += '\\t';
                continue;
            }
            const code = char.charCodeAt(0);
            if (code < 0x20) {
                result += `\\u${code.toString(16).padStart(4, '0')}`;
                continue;
            }
        }
        result += char;
    }
    if (escapeNext) {
        result += '\\\\';
    }
    return result;
}
/**
 * Convert single-quoted JSON keys/values to valid double-quoted JSON without
 * mutating single quotes that already reside inside double-quoted strings.
 */
function convertSingleQuotesToJson(input) {
    let out = '';
    let i = 0;
    let inDouble = false;
    while (i < input.length) {
        const ch = input[i];
        if (inDouble) {
            if (ch === '\\' && i + 1 < input.length) {
                out += ch + input[i + 1];
                i += 2;
                continue;
            }
            if (ch === '"')
                inDouble = false;
            out += ch;
            i++;
            continue;
        }
        if (ch === '"') {
            inDouble = true;
            out += ch;
            i++;
            continue;
        }
        if (ch === "'") {
            let j = i + 1;
            let inner = '';
            let closed = false;
            while (j < input.length) {
                const c = input[j];
                if (c === '\\' && j + 1 < input.length) {
                    const next = input[j + 1];
                    if (next === "'") {
                        inner += "'";
                    }
                    else {
                        inner += '\\' + next;
                    }
                    j += 2;
                    continue;
                }
                if (c === "'") {
                    closed = true;
                    j++;
                    break;
                }
                if (c === '"') {
                    inner += '\\"';
                }
                else {
                    inner += c;
                }
                j++;
            }
            if (closed) {
                out += `"${inner}"`;
                i = j;
                continue;
            }
        }
        out += ch;
        i++;
    }
    return out;
}
/**
 * Balance unmatched brackets/braces if the LLM output was truncated.
 */
function balanceTruncatedJson(input, repairs) {
    let str = input.trim();
    const stack = [];
    let inString = false;
    let escapeNext = false;
    for (let i = 0; i < str.length; i++) {
        const char = str[i] ?? '';
        if (escapeNext) {
            escapeNext = false;
            continue;
        }
        if (char === '\\') {
            escapeNext = true;
            continue;
        }
        if (char === '"') {
            inString = !inString;
            continue;
        }
        if (inString)
            continue;
        if (char === '{' || char === '[') {
            stack.push(char);
        }
        else if (char === '}') {
            if (stack.length > 0 && stack[stack.length - 1] === '{') {
                stack.pop();
            }
        }
        else if (char === ']') {
            if (stack.length > 0 && stack[stack.length - 1] === '[') {
                stack.pop();
            }
        }
    }
    // If a string was left open, close it
    if (inString) {
        str += '"';
        repairs.push('Closed unclosed string literal');
    }
    // Balance remaining open brackets/braces in reverse order
    if (stack.length > 0) {
        while (stack.length > 0) {
            const open = stack.pop();
            if (open === '{')
                str += '}';
            if (open === '[')
                str += ']';
        }
        repairs.push('Balanced unclosed braces/brackets on truncated JSON');
    }
    return str;
}
/**
 * Map hallucinated parameter aliases to the canonical parameter names expected by the tool schema,
 * with deep structural healing for complex tools (fs_edit, MultiEdit, native_engine, creative_apps).
 */
export function resolveParameterAliases(toolName, args, schema) {
    const repairs = [];
    const modified = { ...args };
    const canonicalName = canonicalizeToolName(toolName);
    // 0. Parse stringified JSON arrays early so item-level alias normalization can run on them
    for (const arrayField of ['edits', 'actions', 'steps']) {
        const rawVal = modified[arrayField];
        if (typeof rawVal === 'string') {
            const trimmedVal = rawVal.trim();
            if (trimmedVal.startsWith('[') && trimmedVal.endsWith(']')) {
                try {
                    const parsedArr = JSON.parse(trimmedVal);
                    if (Array.isArray(parsedArr)) {
                        modified[arrayField] = parsedArr;
                        repairs.push(`Parsed stringified JSON array '${arrayField}' before alias resolution`);
                    }
                }
                catch {
                    // Leave for downstream type coercion/validation
                }
            }
        }
    }
    // 1. Specialized structural healing: fs_edit vs MultiEdit
    const EDIT_SEARCH_ALIASES = ['old_string', 'oldText', 'find', 'search', 'targetContent', 'before'];
    const EDIT_REPLACE_ALIASES = ['new_string', 'newText', 'replace', 'replacement', 'after'];
    if (canonicalName === 'fs_edit') {
        const hasTopSearch = modified.searchContent !== undefined
            || EDIT_SEARCH_ALIASES.some((k) => modified[k] !== undefined);
        // If edits is missing, synthesize from top-level fields
        if (!modified.edits && hasTopSearch) {
            const search = (modified.searchContent
                ?? modified.old_string ?? modified.oldText ?? modified.find
                ?? modified.search ?? modified.targetContent ?? modified.before ?? '');
            const replace = (modified.replaceContent
                ?? modified.new_string ?? modified.newText ?? modified.replace
                ?? modified.replacement ?? modified.after ?? '');
            modified.edits = [{ searchContent: search, replaceContent: replace }];
            delete modified.searchContent;
            delete modified.replaceContent;
            for (const k of EDIT_SEARCH_ALIASES)
                delete modified[k];
            for (const k of EDIT_REPLACE_ALIASES)
                delete modified[k];
            repairs.push("Synthesized 'edits' array from top-level edit parameters for 'fs_edit'");
        }
        else if (Array.isArray(modified.edits)) {
            modified.edits = modified.edits.map((item) => {
                if (!item || typeof item !== 'object')
                    return item;
                const normalizedItem = { ...item };
                if (normalizedItem.searchContent === undefined) {
                    for (const k of EDIT_SEARCH_ALIASES) {
                        if (normalizedItem[k] !== undefined) {
                            normalizedItem.searchContent = normalizedItem[k];
                            delete normalizedItem[k];
                            break;
                        }
                    }
                }
                else {
                    for (const k of EDIT_SEARCH_ALIASES)
                        delete normalizedItem[k];
                }
                if (normalizedItem.replaceContent === undefined) {
                    for (const k of EDIT_REPLACE_ALIASES) {
                        if (normalizedItem[k] !== undefined) {
                            normalizedItem.replaceContent = normalizedItem[k];
                            delete normalizedItem[k];
                            break;
                        }
                    }
                }
                else {
                    for (const k of EDIT_REPLACE_ALIASES)
                        delete normalizedItem[k];
                }
                return normalizedItem;
            });
        }
    }
    else if (canonicalName === 'MultiEdit') {
        const hasTopSearch = modified.old_string !== undefined
            || modified.searchContent !== undefined
            || EDIT_SEARCH_ALIASES.some((k) => modified[k] !== undefined);
        if (!modified.edits && hasTopSearch) {
            const search = (modified.old_string ?? modified.searchContent ?? modified.oldText
                ?? modified.find ?? modified.search ?? modified.targetContent ?? modified.before ?? '');
            const replace = (modified.new_string ?? modified.replaceContent ?? modified.newText
                ?? modified.replace ?? modified.replacement ?? modified.after ?? '');
            modified.edits = [{ old_string: search, new_string: replace }];
            delete modified.searchContent;
            delete modified.replaceContent;
            for (const k of EDIT_SEARCH_ALIASES)
                delete modified[k];
            for (const k of EDIT_REPLACE_ALIASES)
                delete modified[k];
            repairs.push("Synthesized 'edits' array from top-level edit parameters for 'MultiEdit'");
        }
        else if (Array.isArray(modified.edits)) {
            modified.edits = modified.edits.map((item) => {
                if (!item || typeof item !== 'object')
                    return item;
                const normalizedItem = { ...item };
                const multiSearchAliases = ['searchContent', 'oldText', 'find', 'search', 'targetContent', 'before'];
                const multiReplaceAliases = ['replaceContent', 'newText', 'replace', 'replacement', 'after'];
                if (normalizedItem.old_string === undefined) {
                    for (const k of multiSearchAliases) {
                        if (normalizedItem[k] !== undefined) {
                            normalizedItem.old_string = normalizedItem[k];
                            delete normalizedItem[k];
                            break;
                        }
                    }
                }
                else {
                    for (const k of multiSearchAliases)
                        delete normalizedItem[k];
                }
                if (normalizedItem.new_string === undefined) {
                    for (const k of multiReplaceAliases) {
                        if (normalizedItem[k] !== undefined) {
                            normalizedItem.new_string = normalizedItem[k];
                            delete normalizedItem[k];
                            break;
                        }
                    }
                }
                else {
                    for (const k of multiReplaceAliases)
                        delete normalizedItem[k];
                }
                return normalizedItem;
            });
        }
    }
    else if (canonicalName === 'memory_write') {
        if (!modified.fact && modified.creativePattern && typeof modified.creativePattern === 'object') {
            const cp = modified.creativePattern;
            const project = cp.project || 'project';
            const approach = cp.designApproach ? ` ${cp.designApproach}` : '';
            const palette = cp.colorPalette ? ` with ${cp.colorPalette}` : '';
            const fonts = cp.fonts ? ` (${cp.fonts})` : '';
            modified.fact = `Creative pattern for ${project}:${approach}${palette}${fonts}`.trim();
            repairs.push("Synthesized required fact from creativePattern for 'memory_write'");
        }
    }
    else if (canonicalName === 'native_engine') {
        if (Array.isArray(modified.steps)) {
            modified.steps = modified.steps.map((item) => {
                if (!item || typeof item !== 'object')
                    return item;
                const norm = { ...item };
                if (!norm.id && (norm.name || norm.action || norm.command || norm.task)) {
                    norm.id = norm.name || norm.action || norm.command || norm.task;
                }
                if (!norm.params && (norm.args || norm.arguments || norm.options || norm.data)) {
                    norm.params = norm.args || norm.arguments || norm.options || norm.data;
                }
                return norm;
            });
        }
    }
    else if (canonicalName === 'creative_apps') {
        if (Array.isArray(modified.actions)) {
            modified.actions = modified.actions.map((item) => {
                if (!item || typeof item !== 'object')
                    return item;
                const norm = { ...item };
                if (!norm.action && (norm.command || norm.name || norm.operation)) {
                    norm.action = norm.command || norm.name || norm.operation;
                }
                if (!norm.parameters && (norm.params || norm.args || norm.arguments)) {
                    norm.parameters = norm.params || norm.args || norm.arguments;
                }
                return norm;
            });
        }
    }
    else if (canonicalName === 'generate_media_via_api') {
        if (!modified.mediaType && modified.type) {
            modified.mediaType = modified.type;
            delete modified.type;
            repairs.push("Mapped 'type' to 'mediaType' parameter for 'generate_media_via_api'");
        }
        if (!modified.prompt && (modified.text || modified.description || modified.query)) {
            modified.prompt = modified.text || modified.description || modified.query;
            delete modified.text;
            delete modified.description;
            delete modified.query;
            repairs.push("Mapped prompt alias to 'prompt' parameter for 'generate_media_via_api'");
        }
        if (!modified.outputPath && (modified.output || modified.path || modified.destination || modified.file)) {
            modified.outputPath = modified.output || modified.path || modified.destination || modified.file;
            delete modified.output;
            delete modified.destination;
            delete modified.file;
            repairs.push("Mapped output path alias to 'outputPath' parameter for 'generate_media_via_api'");
        }
        if (!modified.mediaType) {
            modified.mediaType = 'image';
            repairs.push("Defaulted missing 'mediaType' to 'image' for 'generate_media_via_api'");
        }
    }
    else if (canonicalName === 'browser_act') {
        if (!modified.actions) {
            if (Array.isArray(modified.steps) || Array.isArray(modified.items)) {
                modified.actions = modified.steps || modified.items;
                delete modified.steps;
                delete modified.items;
                repairs.push("Mapped 'steps'/'items' to 'actions' parameter for 'browser_act'");
            }
            else if (typeof modified.type === 'string' || typeof modified.action === 'string') {
                const singleAction = { ...modified };
                if (!singleAction.type && typeof singleAction.action === 'string') {
                    singleAction.type = singleAction.action;
                    delete singleAction.action;
                }
                for (const key of Object.keys(modified)) {
                    delete modified[key];
                }
                modified.actions = [singleAction];
                repairs.push("Wrapped single top-level browser action into 'actions' array for 'browser_act'");
            }
        }
        if (Array.isArray(modified.actions)) {
            modified.actions = modified.actions.map((item) => {
                if (!item || typeof item !== 'object')
                    return item;
                const norm = { ...item };
                if (!norm.type && typeof norm.action === 'string') {
                    norm.type = norm.action;
                    delete norm.action;
                }
                if (!norm.ref && typeof (norm.elementRef || norm.element) === 'string') {
                    norm.ref = norm.elementRef || norm.element;
                    delete norm.elementRef;
                    delete norm.element;
                }
                if ((norm.type === 'download' || norm.type === 'screenshot') && !norm.outputFile && typeof (norm.path || norm.file) === 'string') {
                    norm.outputFile = norm.path || norm.file;
                    delete norm.path;
                    delete norm.file;
                }
                if (norm.type === 'upload' && !norm.filePath && (norm.path || norm.file || norm.files)) {
                    norm.filePath = norm.path || norm.file || norm.files;
                    delete norm.path;
                    delete norm.file;
                    delete norm.files;
                }
                return norm;
            });
        }
    }
    else if (canonicalName === 'update_plan') {
        // Peer checklist tools (TodoWrite / todowrite) are aliased to update_plan by
        // name, so their argument shapes must be mapped here as well.
        const planAliases = ['steps', 'items', 'tasks', 'todos', 'entries', 'checklist'];
        if (modified.plan === undefined || modified.plan === null || modified.plan === '') {
            const source = planAliases.find((key) => modified[key] !== undefined && modified[key] !== null);
            if (source) {
                modified.plan = modified[source];
                repairs.push(`Mapped '${source}' to 'plan' parameter for 'update_plan'`);
            }
        }
        for (const key of planAliases)
            delete modified[key];
        if (typeof modified.plan === 'string') {
            const text = modified.plan.trim();
            let parsed;
            if (text.startsWith('[') || text.startsWith('{')) {
                try {
                    parsed = JSON.parse(text);
                }
                catch {
                    parsed = undefined;
                }
            }
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const inner = parsed;
                parsed = inner.plan ?? inner.todos ?? inner.steps ?? inner.items ?? parsed;
            }
            if (Array.isArray(parsed)) {
                modified.plan = parsed;
                repairs.push("Parsed JSON-encoded 'plan' for 'update_plan'");
            }
            else if (text) {
                const lines = text.split(/\r?\n/)
                    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])?\s*(?:\[[ xX]\])?\s*/, '').trim())
                    .filter(Boolean);
                if (lines.length > 0) {
                    modified.plan = lines;
                    repairs.push("Split plain-text 'plan' into steps for 'update_plan'");
                }
            }
        }
        if (Array.isArray(modified.plan)) {
            let activeCount = 0;
            modified.plan = modified.plan.map((entry, idx) => {
                const raw = typeof entry === 'string' && entry.trim()
                    ? { step: entry.trim(), status: 'pending' }
                    : entry;
                if (!raw || typeof raw !== 'object' || Array.isArray(raw))
                    return raw;
                const item = { ...raw };
                if (item.activeForm !== undefined)
                    delete item.activeForm;
                if (item.priority !== undefined)
                    delete item.priority;
                if (item.id !== undefined && typeof item.id !== 'string')
                    item.id = String(item.id);
                if (!item.id)
                    item.id = `step-${idx + 1}`;
                if (!item.step && (item.content || item.title || item.name || item.description)) {
                    item.step = item.content || item.title || item.name || item.description;
                }
                let status = String(item.status || item.state || 'pending').toLowerCase().trim();
                if (status === 'in-progress' || status === 'in progress' || status === 'running' || status === 'working') {
                    status = 'in_progress';
                }
                else if (status === 'done' || status === 'finished' || status === 'complete') {
                    status = 'completed';
                }
                else if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') {
                    status = 'pending';
                }
                if (status === 'in_progress') {
                    activeCount++;
                    if (activeCount > 1) {
                        status = 'pending';
                        repairs.push(`Normalized extra in_progress step '${item.id}' to pending`);
                    }
                }
                item.status = status;
                return item;
            });
            repairs.push("Auto-healed and normalized plan steps for 'update_plan'");
        }
    }
    // 2. Identify expected parameters from schema or default aliases
    const expectedKeys = new Set();
    if (schema && schema.properties) {
        for (const key of Object.keys(schema.properties)) {
            expectedKeys.add(key);
        }
    }
    // 3. Resolve top-level parameter aliases
    for (const [canonicalParam, aliases] of Object.entries(PARAMETER_ALIASES)) {
        const isExpected = expectedKeys.size === 0
            ? (canonicalParam === 'searchPath'
                ? canonicalName === 'code_search_ripgrep'
                : canonicalParam === 'skill_id'
                    ? canonicalName === 'fs_read_skill'
                    : true)
            : expectedKeys.has(canonicalParam);
        if (!isExpected)
            continue;
        if (modified[canonicalParam] === undefined || modified[canonicalParam] === null || modified[canonicalParam] === '') {
            for (const alias of aliases) {
                if (modified[alias] !== undefined && modified[alias] !== null && modified[alias] !== '') {
                    modified[canonicalParam] = modified[alias];
                    repairs.push(`Mapped hallucinated parameter alias '${alias}' -> '${canonicalParam}' for tool '${canonicalName}'`);
                    break;
                }
            }
        }
    }
    return {
        args: modified,
        repaired: repairs.length > 0,
        repairs
    };
}
function collectSchemaTypes(propSchema) {
    const found = new Set();
    if (typeof propSchema.type === 'string') {
        found.add(propSchema.type);
    }
    else if (Array.isArray(propSchema.type)) {
        for (const entry of propSchema.type) {
            if (typeof entry === 'string' && entry !== 'null')
                found.add(entry);
        }
    }
    for (const branchKey of ['oneOf', 'anyOf', 'allOf']) {
        const branches = propSchema[branchKey];
        if (Array.isArray(branches)) {
            for (const branch of branches) {
                if (branch && typeof branch === 'object') {
                    for (const t of collectSchemaTypes(branch))
                        found.add(t);
                }
            }
        }
    }
    return Array.from(found);
}
function coerceValueBySchema(key, val, propSchema, pathLabel, repairs, depth) {
    if (depth > 8 || val === undefined || val === null)
        return val;
    const allowedTypes = collectSchemaTypes(propSchema);
    const singleType = typeof propSchema.type === 'string'
        ? propSchema.type
        : (allowedTypes.length === 1 ? allowedTypes[0] : undefined);
    // Handle polymorphic / multi-type schemas (e.g. oneOf [string, string[]], union type arrays)
    if (!singleType && allowedTypes.length > 1 && typeof val === 'string') {
        const trimmed = val.trim();
        if (allowedTypes.includes('string') && trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
            try {
                const unquoted = JSON.parse(trimmed);
                if (typeof unquoted === 'string') {
                    repairs.push(`Unwrapped JSON-quoted string literal for polymorphic parameter '${pathLabel}'`);
                    return unquoted;
                }
            }
            catch {
                // Keep original string if not valid JSON string literal
            }
        }
        if (allowedTypes.includes('object') && trimmed.startsWith('{') && trimmed.endsWith('}')) {
            const recovered = repairJsonArguments(trimmed);
            if (!recovered.error) {
                repairs.push(`Decoded JSON object string for polymorphic parameter '${pathLabel}'`);
                return recovered.args;
            }
        }
        if (allowedTypes.includes('array') && trimmed.startsWith('[') && trimmed.endsWith(']')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) {
                    repairs.push(`Decoded JSON array string for polymorphic parameter '${pathLabel}'`);
                    return parsed;
                }
            }
            catch {
                // Keep string intact
            }
        }
        if (allowedTypes.includes('boolean') && (trimmed === 'true' || trimmed === 'false')) {
            repairs.push(`Coerced string "${val}" -> boolean ${trimmed} for parameter '${pathLabel}'`);
            return trimmed === 'true';
        }
        if ((allowedTypes.includes('number') || allowedTypes.includes('integer')) && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
            const num = allowedTypes.includes('integer') && !allowedTypes.includes('number') && !trimmed.includes('.')
                ? parseInt(trimmed, 10)
                : parseFloat(trimmed);
            if (Number.isFinite(num)) {
                repairs.push(`Coerced string "${val}" -> number ${num} for parameter '${pathLabel}'`);
                return num;
            }
        }
        return val;
    }
    const expectedType = singleType;
    // 1. Number / Integer coercion
    if (expectedType === 'number' || expectedType === 'integer') {
        if (typeof val === 'string') {
            const trimmed = val.trim();
            const timeMatch = (key === 'timeout' || key === 'timeoutMs' || key === 'timeout_ms' || key === 'duration')
                ? trimmed.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/i)
                : null;
            if (timeMatch && timeMatch[1]) {
                const rawVal = parseFloat(timeMatch[1]);
                const unit = (timeMatch[2] || '').toLowerCase();
                const isExplicitMsKey = key === 'timeoutMs' || key === 'timeout_ms';
                let ms = rawVal;
                if (unit === 'ms')
                    ms = rawVal;
                else if (unit === 'm')
                    ms = rawVal * 60 * 1000;
                else if (unit === 's')
                    ms = rawVal * 1000;
                else
                    ms = (!isExplicitMsKey && rawVal <= 600) ? rawVal * 1000 : rawVal;
                const normalized = expectedType === 'integer' ? Math.round(ms) : ms;
                repairs.push(`Normalized time string "${val}" -> ${normalized}ms for parameter '${pathLabel}'`);
                return normalized;
            }
            else if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
                const num = expectedType === 'integer' ? parseInt(trimmed, 10) : parseFloat(trimmed);
                if (!isNaN(num)) {
                    repairs.push(`Coerced string "${val}" -> number ${num} for parameter '${pathLabel}'`);
                    return num;
                }
            }
        }
        else if (typeof val === 'number' && key === 'timeout' && pathLabel === 'timeout') {
            if (val > 0 && val <= 600) {
                const ms = Math.round(val * 1000);
                repairs.push(`Scaled timeout from seconds (${val}s) -> ${ms}ms for parameter '${pathLabel}'`);
                return ms;
            }
        }
        else if (Array.isArray(val) && val.length === 1) {
            const item = val[0];
            if (typeof item === 'number') {
                repairs.push(`Unwrapped single-element array to number for parameter '${pathLabel}'`);
                return item;
            }
            else if (typeof item === 'string' && /^-?\d+(\.\d+)?$/.test(item.trim())) {
                const num = expectedType === 'integer' ? parseInt(item.trim(), 10) : parseFloat(item.trim());
                repairs.push(`Unwrapped single-element array to number for parameter '${pathLabel}'`);
                return num;
            }
        }
        return val;
    }
    // 2. Boolean coercion
    if (expectedType === 'boolean') {
        if (typeof val === 'string') {
            const lower = val.trim().toLowerCase();
            if (lower === 'true' || lower === '1') {
                repairs.push(`Coerced string "${val}" -> boolean true for parameter '${pathLabel}'`);
                return true;
            }
            else if (lower === 'false' || lower === '0') {
                repairs.push(`Coerced string "${val}" -> boolean false for parameter '${pathLabel}'`);
                return false;
            }
        }
        else if (typeof val === 'number') {
            const coerced = val !== 0;
            repairs.push(`Coerced number ${val} -> boolean ${coerced} for parameter '${pathLabel}'`);
            return coerced;
        }
        return val;
    }
    // 3. Array coercion (auto-wraps single objects, parses strings, and coerces items recursively)
    if (expectedType === 'array' || (allowedTypes.length === 1 && allowedTypes[0] === 'array')) {
        let arrVal = Array.isArray(val) ? val : null;
        if (!arrVal && typeof val === 'string') {
            const trimmed = val.trim();
            if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
                try {
                    const parsed = JSON.parse(trimmed);
                    if (Array.isArray(parsed)) {
                        arrVal = parsed;
                        repairs.push(`Parsed stringified array for parameter '${pathLabel}'`);
                    }
                }
                catch {
                    // Passthrough
                }
            }
            else if (trimmed.includes(',')) {
                arrVal = trimmed.split(',').map((s) => s.trim());
                repairs.push(`Split comma-separated string into array for parameter '${pathLabel}'`);
            }
            else if (trimmed.length > 0) {
                arrVal = [trimmed];
                repairs.push(`Wrapped single string into array for parameter '${pathLabel}'`);
            }
        }
        else if (!arrVal && val && typeof val === 'object' && !Array.isArray(val)) {
            arrVal = [val];
            repairs.push(`Wrapped single object into array for parameter '${pathLabel}'`);
        }
        if (arrVal && propSchema.items) {
            const itemSchema = propSchema.items;
            return arrVal.map((entry, idx) => coerceValueBySchema(`${key}[]`, entry, itemSchema, `${pathLabel}[${idx}]`, repairs, depth + 1));
        }
        return arrVal ?? val;
    }
    // 4. Object coercion (parses JSON object strings and recurses into nested properties)
    if (expectedType === 'object' || (propSchema.properties && typeof propSchema.properties === 'object')) {
        let objVal = (val && typeof val === 'object' && !Array.isArray(val))
            ? { ...val }
            : null;
        if (!objVal && typeof val === 'string') {
            const trimmed = val.trim();
            if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
                const recovered = repairJsonArguments(trimmed);
                if (!recovered.error) {
                    objVal = recovered.args;
                    repairs.push(`Parsed stringified JSON object for parameter '${pathLabel}'`);
                }
            }
        }
        if (objVal && propSchema.properties) {
            return coerceObjectBySchema(objVal, propSchema, pathLabel, repairs, depth + 1);
        }
        return objVal ?? val;
    }
    // 5. String coercion (unwrapping single-element arrays)
    if (expectedType === 'string') {
        if (Array.isArray(val) && val.length === 1 && typeof val[0] === 'string') {
            repairs.push(`Unwrapped single-element array to string for parameter '${pathLabel}'`);
            return val[0];
        }
    }
    return val;
}
function coerceObjectBySchema(obj, schema, pathPrefix, repairs, depth) {
    if (depth > 8 || !schema.properties)
        return obj;
    const modified = { ...obj };
    for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (!Object.hasOwn(modified, key))
            continue;
        const label = pathPrefix ? `${pathPrefix}.${key}` : key;
        modified[key] = coerceValueBySchema(key, modified[key], propSchema, label, repairs, depth);
    }
    return modified;
}
/**
 * Automatically coerce argument types recursively according to the tool's parameter schema.
 */
export function coerceArgumentTypes(_toolName, args, schema) {
    const repairs = [];
    if (!schema || !schema.properties) {
        return { args: { ...args }, repaired: false, repairs: [] };
    }
    const modified = coerceObjectBySchema(args, schema, '', repairs, 0);
    return {
        args: modified,
        repaired: repairs.length > 0,
        repairs
    };
}
/**
 * Automatically normalize relative file paths to absolute paths using cwd.
 */
export function normalizePaths(args, cwd = process.cwd(), schema, options = {}) {
    const repairs = [];
    const modified = { ...args };
    const skipKeys = new Set(options.skipKeys || []);
    const targetSchema = schema?.properties?.target;
    const hasEnumTarget = Boolean(targetSchema && 'enum' in targetSchema);
    const pathKeys = [
        'path', 'searchPath', 'cwd', 'directory', 'source', 'destination',
        'file_path', 'filePath', 'filepath', 'targetFile',
        ...(hasEnumTarget ? [] : ['target']),
        'outputPath', 'output_path', 'outputFile', 'outputFileName'
    ];
    const normalizeOne = (rawValue, label) => {
        const trimmed = rawValue.trim();
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
            return rawValue;
        }
        if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
            const expanded = trimmed.replace(/^~(?=$|[\\/])/, os.homedir());
            repairs.push(`Expanded home directory path '${trimmed}' -> '${expanded}' for parameter '${label}'`);
            return expanded;
        }
        if (!path.isAbsolute(trimmed)) {
            const resolved = path.resolve(cwd, trimmed);
            repairs.push(`Normalized relative path '${trimmed}' -> '${resolved}' for parameter '${label}'`);
            return resolved;
        }
        return rawValue;
    };
    for (const key of pathKeys) {
        if (skipKeys.has(key))
            continue;
        const val = modified[key];
        if (typeof val === 'string' && val.trim() !== '') {
            modified[key] = normalizeOne(val, key);
        }
    }
    if (!skipKeys.has('target_directories') && Array.isArray(modified.target_directories)) {
        modified.target_directories = modified.target_directories.map((entry, idx) => {
            if (typeof entry !== 'string' || entry.trim() === '')
                return entry;
            return normalizeOne(entry, `target_directories[${idx}]`);
        });
    }
    return {
        args: modified,
        repaired: repairs.length > 0,
        repairs
    };
}
function repairBrowserActions(args, cwd) {
    const repairs = [];
    let workspace;
    try {
        workspace = fs.realpathSync.native(cwd);
    }
    catch {
        return { args, repaired: false, repairs };
    }
    const repairAction = (value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value))
            return value;
        const action = { ...value };
        const actionType = typeof action.type === 'string' ? 'type' : 'action';
        const navType = action[actionType];
        if ((navType === 'goto' || navType === 'navigate' || navType === 'open' || navType === 'newTab' || navType === 'new_tab')
            && typeof action.url === 'string') {
            const rawUrl = action.url.trim();
            if ((navType === 'goto' || navType === 'navigate' || navType === 'open') && rawUrl.startsWith('file:')) {
                try {
                    const target = fs.realpathSync.native(fileURLToPath(rawUrl));
                    const relative = path.relative(workspace, target);
                    if (relative && !relative.startsWith(`..${path.sep}`) && relative !== '..'
                        && !path.isAbsolute(relative) && /\.html?$/i.test(target)) {
                        action[actionType] = 'preview';
                        action.filePath = relative;
                        delete action.url;
                        repairs.push('Converted workspace HTML file navigation to browser preview');
                    }
                }
                catch {
                    // Leave malformed or out-of-scope URLs for the browser sandbox to reject.
                }
            }
            else if (rawUrl && !rawUrl.startsWith('@') && !/^[A-Za-z][A-Za-z\d+.-]*:(?!\d+(?:[/?#]|$))/.test(rawUrl)) {
                const classified = classifyBrowserNavigationInput(rawUrl);
                if (classified.kind === 'url' && classified.url && classified.url !== rawUrl) {
                    action.url = classified.url;
                    repairs.push('Normalized schemeless browser URL to include scheme');
                }
            }
        }
        if (action[actionType] === 'screenshot' && !action.outputFile && action.inline !== true) {
            action.outputFile = `browser-capture-${randomUUID()}.png`;
            repairs.push('Added a unique workspace screenshot destination');
        }
        return action;
    };
    const updated = Array.isArray(args.actions)
        ? { ...args, actions: args.actions.map(repairAction) }
        : repairAction(args);
    return { args: updated, repaired: repairs.length > 0, repairs };
}
/**
 * Master self-repair entrypoint: heals raw tool call JSON, canonicalizes tool names,
 * resolves aliases, coerces argument types, and normalizes paths.
 */
export function selfRepairToolCall(toolCall, toolSchema, options = {}) {
    const rawName = toolCall.function?.name || toolCall.name || '';
    const canonicalName = canonicalizeToolName(rawName);
    const rawArgs = toolCall.function?.arguments !== undefined
        ? toolCall.function.arguments
        : toolCall.arguments;
    const allRepairs = [];
    if (canonicalName !== rawName) {
        allRepairs.push(`Canonicalized tool name '${rawName}' -> '${canonicalName}'`);
    }
    // 1. Repair JSON parsing (never balance-close truncated JSON for file-mutating tools)
    const jsonResult = repairJsonArguments(rawArgs, {
        allowTruncatedBalance: !isFileMutatingTool(canonicalName),
        toolName: canonicalName
    });
    if (jsonResult.error) {
        return {
            name: canonicalName,
            args: {},
            repaired: false,
            repairs: [...allRepairs, ...jsonResult.repairs],
            error: jsonResult.error
        };
    }
    allRepairs.push(...jsonResult.repairs);
    // 1b. Decode any dialect-adapted free-form / polymorphic JSON string paths
    let decodedInput = jsonResult.args;
    if (options.freeFormPaths && options.freeFormPaths.length > 0) {
        try {
            const beforeSnapshot = JSON.stringify(decodedInput);
            const cloned = structuredClone(decodedInput);
            decodedInput = decodeFreeFormArguments(cloned, options.freeFormPaths);
            if (JSON.stringify(decodedInput) !== beforeSnapshot) {
                allRepairs.push('Decoded adapted free-form/polymorphic schema arguments');
            }
        }
        catch {
            decodedInput = decodeFreeFormArguments({ ...decodedInput }, options.freeFormPaths);
        }
    }
    // Unwrap accidental single-key argument envelope { arguments: { ... } }
    if (decodedInput &&
        Object.keys(decodedInput).length === 1 &&
        decodedInput.arguments &&
        typeof decodedInput.arguments === 'object' &&
        !Array.isArray(decodedInput.arguments) &&
        !(toolSchema?.properties && 'arguments' in toolSchema.properties)) {
        decodedInput = decodedInput.arguments;
        allRepairs.push("Unwrapped single-key 'arguments' object envelope");
    }
    // Route `patch` calls carrying V4A patch text (`patch` or `diff` with `*** Begin Patch`) to `apply_patch`
    let effectiveCanonicalName = canonicalName;
    const rawLower = rawName.trim().toLowerCase();
    if (rawLower === 'patch'
        && (typeof decodedInput.patch === 'string'
            || (typeof decodedInput.diff === 'string' && decodedInput.diff.includes('*** Begin Patch')))) {
        effectiveCanonicalName = 'apply_patch';
        if (typeof decodedInput.patch !== 'string' && typeof decodedInput.diff === 'string') {
            decodedInput = { ...decodedInput, patch: decodedInput.diff };
            delete decodedInput.diff;
        }
        allRepairs.push("Routed 'patch' payload with V4A patch text to 'apply_patch'");
    }
    else if (rawLower === 'browser_tabs'
        || rawLower === 'browser_read_page'
        || rawLower === 'browser_screenshot'
        || rawLower === 'browser_navigate'
        || rawLower === 'browser_interact'
        || rawLower === 'browser_extract'
        || rawLower === 'browser_inspect'
        || rawLower === 'browser_console'
        || rawLower === 'browser_network'
        || rawLower === 'browser_evaluate') {
        effectiveCanonicalName = 'browser_act';
        const tabId = typeof decodedInput.tabId === 'string' && decodedInput.tabId.trim() ? decodedInput.tabId.trim() : undefined;
        let mappedAction;
        if (rawLower === 'browser_tabs') {
            mappedAction = { type: 'listTabs' };
        }
        else if (rawLower === 'browser_read_page') {
            mappedAction = {
                type: 'read_page',
                ...(tabId ? { tabId } : {}),
                ...(typeof decodedInput.maxChars === 'number' ? { maxChars: decodedInput.maxChars } : {}),
                ...(typeof decodedInput.includeSnapshot === 'boolean' ? { includeSnapshot: decodedInput.includeSnapshot } : {})
            };
        }
        else if (rawLower === 'browser_screenshot') {
            const outPath = typeof decodedInput.savePath === 'string' && decodedInput.savePath.trim()
                ? decodedInput.savePath.trim()
                : (typeof decodedInput.outputFile === 'string' && decodedInput.outputFile.trim() ? decodedInput.outputFile.trim() : undefined);
            mappedAction = {
                type: 'screenshot',
                ...(tabId ? { tabId } : {}),
                ...(typeof decodedInput.fullPage === 'boolean' ? { fullPage: decodedInput.fullPage } : {}),
                ...(outPath ? { outputFile: outPath } : { inline: true })
            };
        }
        else if (rawLower === 'browser_navigate') {
            const navAction = typeof decodedInput.action === 'string' && decodedInput.action.trim() ? decodedInput.action.trim() : 'goto';
            mappedAction = {
                type: navAction,
                ...(tabId ? { tabId } : {}),
                ...(typeof decodedInput.url === 'string' ? { url: decodedInput.url } : {}),
                ...(typeof decodedInput.query === 'string' ? { query: decodedInput.query } : {})
            };
        }
        else if (rawLower === 'browser_interact') {
            const rawAct = typeof decodedInput.action === 'string' && decodedInput.action.trim() ? decodedInput.action.trim() : 'click';
            const mappedType = rawAct === 'key' ? 'keyPress' : rawAct;
            const deltaY = typeof decodedInput.deltaY === 'number' && Number.isFinite(decodedInput.deltaY) ? decodedInput.deltaY : undefined;
            mappedAction = {
                type: mappedType,
                ...(tabId ? { tabId } : {}),
                ...(typeof decodedInput.ref === 'string' ? { ref: decodedInput.ref.replace(/^@+/, '') } : {}),
                ...(typeof decodedInput.selector === 'string' ? { selector: decodedInput.selector } : {}),
                ...(typeof decodedInput.x === 'number' ? { x: decodedInput.x } : {}),
                ...(typeof decodedInput.y === 'number' ? { y: decodedInput.y } : {}),
                ...(typeof decodedInput.text === 'string' ? { text: decodedInput.text } : {}),
                ...(typeof decodedInput.key === 'string' ? { key: decodedInput.key } : {}),
                ...(typeof decodedInput.value === 'string' ? { value: decodedInput.value } : {}),
                ...(typeof decodedInput.direction === 'string'
                    ? { direction: decodedInput.direction }
                    : (deltaY !== undefined ? { direction: deltaY < 0 ? 'up' : 'down' } : {})),
                ...(deltaY !== undefined ? { amount: Math.max(1, Math.min(10000, Math.abs(Math.round(deltaY)))) } : {}),
                ...(typeof decodedInput.ms === 'number' ? { timeout: decodedInput.ms } : {})
            };
        }
        else if (rawLower === 'browser_extract') {
            const mode = typeof decodedInput.mode === 'string' ? decodedInput.mode.trim() : 'text';
            mappedAction = {
                type: mode === 'links' ? 'links' : mode === 'images' ? 'images' : mode === 'forms' ? 'snapshot' : 'extract',
                ...(tabId ? { tabId } : {}),
                ...(typeof decodedInput.selector === 'string' ? { selector: decodedInput.selector } : {})
            };
        }
        else if (rawLower === 'browser_inspect') {
            mappedAction = {
                type: 'inspect',
                ...(tabId ? { tabId } : {}),
                ...(typeof decodedInput.ref === 'string' ? { ref: decodedInput.ref.replace(/^@+/, '') } : {}),
                ...(typeof decodedInput.selector === 'string' ? { selector: decodedInput.selector } : {}),
                ...(Array.isArray(decodedInput.styles) ? { styles: decodedInput.styles } : {})
            };
        }
        else if (rawLower === 'browser_console' || rawLower === 'browser_network') {
            mappedAction = {
                type: rawLower === 'browser_console' ? 'console' : 'network',
                ...(tabId ? { tabId } : {}),
                ...(typeof decodedInput.errorsOnly === 'boolean' ? { errorsOnly: decodedInput.errorsOnly } : {}),
                ...(typeof decodedInput.limit === 'number' ? { limit: decodedInput.limit } : {})
            };
        }
        else {
            mappedAction = {
                type: 'evaluate',
                ...(tabId ? { tabId } : {}),
                ...(typeof decodedInput.expression === 'string' ? { expression: decodedInput.expression } : {})
            };
        }
        decodedInput = { actions: [mappedAction] };
        allRepairs.push(`Routed '${rawName}' to 'browser_act'`);
    }
    // 2. Resolve parameter aliases & structural transforms
    const aliasResult = resolveParameterAliases(effectiveCanonicalName, decodedInput, toolSchema);
    allRepairs.push(...aliasResult.repairs);
    // 3. Coerce argument types
    const typeResult = coerceArgumentTypes(effectiveCanonicalName, aliasResult.args, toolSchema);
    allRepairs.push(...typeResult.repairs);
    // 4. Normalize filesystem paths (fs_read_skill uses relative skill-bundle paths, never cwd paths)
    const pathResult = effectiveCanonicalName === 'fs_read_skill'
        ? { args: typeResult.args, repaired: false, repairs: [] }
        : normalizePaths(typeResult.args, options.cwd || process.cwd(), toolSchema);
    allRepairs.push(...pathResult.repairs);
    const browserResult = effectiveCanonicalName === 'browser_act'
        ? repairBrowserActions(pathResult.args, options.cwd || process.cwd())
        : pathResult;
    if (effectiveCanonicalName === 'browser_act')
        allRepairs.push(...browserResult.repairs);
    return {
        name: effectiveCanonicalName,
        args: browserResult.args,
        repaired: allRepairs.length > 0,
        repairs: allRepairs
    };
}
/**
 * Generate a rich, non-crashing self-repair diagnostic message for the agent loop
 * when required tool parameters are missing and cannot be automatically inferred.
 */
export function generateSelfRepairDiagnostic(toolName, args, errorMessage, schema) {
    const required = schema?.required || [];
    const properties = schema?.properties || {};
    const expectedFields = {};
    for (const req of required) {
        const prop = properties[req];
        expectedFields[req] = prop?.description || (typeof prop?.type === 'string' ? prop.type : 'required');
    }
    return {
        success: false,
        error: `Validation error for tool '${toolName}': ${errorMessage}`,
        selfRepairGuidance: {
            tool: toolName,
            missingOrInvalid: errorMessage,
            expectedParameters: expectedFields,
            receivedArguments: args,
            instruction: `Please re-invoke '${toolName}' supplying the valid required parameters.`
        }
    };
}

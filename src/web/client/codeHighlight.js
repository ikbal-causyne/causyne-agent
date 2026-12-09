import { fileExtensionOf } from './fileIcons.js';
const JS_KEYWORDS = new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
    'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
    'for', 'from', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface',
    'let', 'new', 'null', 'of', 'package', 'private', 'protected', 'public', 'readonly',
    'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'type',
    'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield', 'as', 'satisfies', 'keyof'
]);
const PY_KEYWORDS = new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
    'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import',
    'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return',
    'True', 'try', 'while', 'with', 'yield', 'match', 'case'
]);
const SYSTEMS_KEYWORDS = new Set([
    'fn', 'let', 'mut', 'pub', 'struct', 'enum', 'impl', 'trait', 'for', 'in', 'if', 'else',
    'match', 'loop', 'while', 'return', 'break', 'continue', 'use', 'mod', 'const', 'static',
    'type', 'where', 'async', 'await', 'move', 'ref', 'self', 'Self', 'true', 'false',
    'func', 'package', 'import', 'var', 'defer', 'go', 'chan', 'select', 'interface', 'map',
    'range', 'switch', 'case', 'default', 'nil', 'void', 'int', 'char', 'float', 'double',
    'bool', 'auto', 'class', 'public', 'private', 'protected', 'virtual', 'override', 'namespace',
    'template', 'typename', 'sizeof', 'typedef', 'include', 'define'
]);
const SQL_KEYWORDS = new Set([
    'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'AS', 'AND', 'OR',
    'NOT', 'IN', 'IS', 'NULL', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'INSERT',
    'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'INDEX', 'DROP', 'ALTER',
    'DISTINCT', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'UNION'
]);
const SHELL_KEYWORDS = new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case',
    'esac', 'function', 'local', 'export', 'return', 'exit', 'echo', 'set', 'unset', 'shift',
    'true', 'false'
]);
const CSS_KEYWORDS = new Set([
    'important', 'media', 'keyframes', 'import', 'layer', 'supports', 'container', 'charset',
    'namespace', 'page', 'font', 'root', 'inherit', 'initial', 'unset', 'revert', 'none',
    'auto', 'flex', 'grid', 'block', 'inline', 'relative', 'absolute', 'fixed', 'sticky',
    'solid', 'dashed', 'dotted', 'transparent', 'currentColor', 'hidden', 'visible', 'scroll'
]);
function profileForPath(filePath) {
    const ext = fileExtensionOf(filePath);
    if (ext === 'json' || ext === 'jsonc' || ext === 'jsonl' || ext === 'ndjson') {
        return { lineComment: ext === 'jsonc' ? '//' : null, blockComment: ext === 'jsonc', keywords: new Set(['true', 'false', 'null']), jsonMode: true };
    }
    if (ext === 'html' || ext === 'htm' || ext === 'xml' || ext === 'svg' || ext === 'xhtml' || ext === 'plist') {
        return { lineComment: null, blockComment: false, keywords: new Set(), markupMode: true };
    }
    if (ext === 'yaml' || ext === 'yml' || ext === 'toml' || ext === 'ini' || ext === 'env') {
        return { lineComment: '#', blockComment: false, keywords: new Set(['true', 'false', 'null', 'yes', 'no']), yamlMode: true };
    }
    if (ext === 'py' || ext === 'pyw' || ext === 'pyi' || ext === 'rb') {
        return { lineComment: '#', blockComment: false, keywords: PY_KEYWORDS };
    }
    if (ext === 'sh' || ext === 'bash' || ext === 'zsh' || ext === 'fish') {
        return { lineComment: '#', blockComment: false, keywords: SHELL_KEYWORDS };
    }
    if (ext === 'sql') {
        return { lineComment: '--', blockComment: true, keywords: SQL_KEYWORDS, sqlUpper: true };
    }
    if (ext === 'rs' || ext === 'go' || ext === 'c' || ext === 'h' || ext === 'cpp' || ext === 'cc' || ext === 'hpp' || ext === 'java' || ext === 'kt' || ext === 'swift' || ext === 'cs') {
        return { lineComment: '//', blockComment: true, keywords: SYSTEMS_KEYWORDS };
    }
    if (ext === 'css') {
        return { lineComment: null, blockComment: true, keywords: CSS_KEYWORDS };
    }
    if (ext === 'scss' || ext === 'less') {
        return { lineComment: '//', blockComment: true, keywords: CSS_KEYWORDS };
    }
    if (ext === 'ts' || ext === 'tsx' || ext === 'mts' || ext === 'cts' || ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs') {
        return { lineComment: '//', blockComment: true, keywords: JS_KEYWORDS };
    }
    return { lineComment: null, blockComment: false, keywords: new Set() };
}
function isIdentStart(ch) {
    const c = ch.charCodeAt(0);
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}
function isIdentPart(ch) {
    const c = ch.charCodeAt(0);
    return isIdentStart(ch) || (c >= 48 && c <= 57);
}
function isDigit(ch) {
    const c = ch.charCodeAt(0);
    return c >= 48 && c <= 57;
}
function appendToken(parent, kind, text) {
    if (!text)
        return;
    if (kind === 'plain') {
        parent.appendChild(document.createTextNode(text));
        return;
    }
    const span = document.createElement('span');
    span.className = `hl-${kind}`;
    span.textContent = text;
    parent.appendChild(span);
}
function highlightMarkupLine(line, target) {
    let i = 0;
    const n = line.length;
    while (i < n) {
        if (line.startsWith('<!--', i)) {
            const end = line.indexOf('-->', i + 4);
            const stop = end === -1 ? n : end + 3;
            appendToken(target, 'comment', line.slice(i, stop));
            i = stop;
            continue;
        }
        if (line[i] === '<') {
            let j = i + 1;
            if (j < n && (line[j] === '/' || line[j] === '!'))
                j += 1;
            const nameStart = j;
            while (j < n && /[A-Za-z0-9:_-]/.test(line[j]))
                j += 1;
            if (j > nameStart) {
                appendToken(target, 'punct', line.slice(i, nameStart));
                appendToken(target, 'tag', line.slice(nameStart, j));
                i = j;
                while (i < n && line[i] !== '>') {
                    const ch = line[i];
                    if (ch === '"' || ch === "'") {
                        let q = i + 1;
                        while (q < n && line[q] !== ch)
                            q += 1;
                        if (q < n)
                            q += 1;
                        appendToken(target, 'string', line.slice(i, q));
                        i = q;
                    }
                    else if (/[A-Za-z0-9:_-]/.test(ch)) {
                        let a = i + 1;
                        while (a < n && /[A-Za-z0-9:_-]/.test(line[a]))
                            a += 1;
                        appendToken(target, 'key', line.slice(i, a));
                        i = a;
                    }
                    else {
                        appendToken(target, 'punct', ch);
                        i += 1;
                    }
                }
                if (i < n && line[i] === '>') {
                    appendToken(target, 'punct', '>');
                    i += 1;
                }
                continue;
            }
        }
        const nextLt = line.indexOf('<', i + 1);
        const stop = nextLt === -1 ? n : nextLt;
        appendToken(target, 'plain', line.slice(i, stop));
        i = stop;
    }
}
function highlightCodeLine(line, profile, target, inBlockComment) {
    if (profile.markupMode) {
        highlightMarkupLine(line, target);
        return false;
    }
    let i = 0;
    const n = line.length;
    let blockOpen = inBlockComment;
    if (blockOpen) {
        const closeIdx = line.indexOf('*/');
        if (closeIdx === -1) {
            appendToken(target, 'comment', line);
            return true;
        }
        appendToken(target, 'comment', line.slice(0, closeIdx + 2));
        i = closeIdx + 2;
        blockOpen = false;
    }
    if (profile.yamlMode && i === 0) {
        let lead = 0;
        while (lead < n && (line[lead] === ' ' || line[lead] === '\t' || line[lead] === '-'))
            lead += 1;
        const colonIdx = line.indexOf(':', lead);
        if (colonIdx > lead && !line.slice(0, colonIdx).includes('#')) {
            const candidate = line.slice(lead, colonIdx);
            if (/^[A-Za-z0-9_.-]+$/.test(candidate)) {
                if (lead > 0)
                    appendToken(target, 'plain', line.slice(0, lead));
                appendToken(target, 'key', candidate);
                appendToken(target, 'punct', ':');
                i = colonIdx + 1;
            }
        }
    }
    while (i < n) {
        const ch = line[i];
        if (profile.lineComment && line.startsWith(profile.lineComment, i)) {
            appendToken(target, 'comment', line.slice(i));
            break;
        }
        if (profile.blockComment && ch === '/' && line[i + 1] === '*') {
            const end = line.indexOf('*/', i + 2);
            if (end === -1) {
                appendToken(target, 'comment', line.slice(i));
                blockOpen = true;
                break;
            }
            appendToken(target, 'comment', line.slice(i, end + 2));
            i = end + 2;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            let j = i + 1;
            while (j < n) {
                if (line[j] === '\\' && j + 1 < n) {
                    j += 2;
                    continue;
                }
                if (line[j] === ch) {
                    j += 1;
                    break;
                }
                j += 1;
            }
            const strText = line.slice(i, j);
            if (profile.jsonMode) {
                let peek = j;
                while (peek < n && (line[peek] === ' ' || line[peek] === '\t'))
                    peek += 1;
                appendToken(target, line[peek] === ':' ? 'key' : 'string', strText);
            }
            else {
                appendToken(target, 'string', strText);
            }
            i = j;
            continue;
        }
        if (isDigit(ch)) {
            let j = i + 1;
            while (j < n && /[0-9a-fA-FxXoObB._eE]/.test(line[j]))
                j += 1;
            appendToken(target, 'number', line.slice(i, j));
            i = j;
            continue;
        }
        if (isIdentStart(ch)) {
            let j = i + 1;
            while (j < n && isIdentPart(line[j]))
                j += 1;
            const word = line.slice(i, j);
            const kwMatch = profile.sqlUpper
                ? profile.keywords.has(word.toUpperCase())
                : profile.keywords.has(word);
            if (kwMatch) {
                appendToken(target, 'keyword', word);
            }
            else if (word.length > 1 && word[0] >= 'A' && word[0] <= 'Z' && /[a-z]/.test(word)) {
                appendToken(target, 'type', word);
            }
            else {
                appendToken(target, 'plain', word);
            }
            i = j;
            continue;
        }
        let j = i + 1;
        while (j < n
            && !isIdentStart(line[j])
            && !isDigit(line[j])
            && line[j] !== '"'
            && line[j] !== "'"
            && line[j] !== '`'
            && line[j] !== '/'
            && line[j] !== '#'
            && line[j] !== '-') {
            j += 1;
        }
        appendToken(target, 'plain', line.slice(i, j));
        i = j;
    }
    return blockOpen;
}
const MAX_HIGHLIGHT_LINES = 4000;
export function renderHighlightedCodeInto(container, content, filePath, options) {
    container.textContent = '';
    container.classList.toggle('is-wrapped', options.wrap);
    const startLine = options.startLine ?? 1;
    const profile = profileForPath(filePath);
    const lines = content.split('\n');
    const shouldHighlight = lines.length <= MAX_HIGHLIGHT_LINES;
    const frag = document.createDocumentFragment();
    const table = document.createElement('div');
    table.className = 'doc-code-lines';
    let inBlockComment = false;
    for (let idx = 0; idx < lines.length; idx += 1) {
        const lineNo = startLine + idx;
        const rawLine = lines[idx] ?? '';
        const row = document.createElement('div');
        row.className = 'doc-code-line';
        row.setAttribute('data-line', String(lineNo));
        const gutter = document.createElement('span');
        gutter.className = 'doc-line-num';
        gutter.setAttribute('aria-hidden', 'true');
        gutter.textContent = String(lineNo);
        const codeCell = document.createElement('span');
        codeCell.className = 'doc-line-text';
        if (shouldHighlight) {
            inBlockComment = highlightCodeLine(rawLine, profile, codeCell, inBlockComment);
        }
        else {
            codeCell.textContent = rawLine;
        }
        if (!rawLine)
            codeCell.appendChild(document.createTextNode('\n'));
        row.appendChild(gutter);
        row.appendChild(codeCell);
        table.appendChild(row);
    }
    frag.appendChild(table);
    container.appendChild(frag);
}
export function jumpAndHighlightCodeLine(container, line) {
    if (!Number.isInteger(line) || line < 1)
        return;
    container.querySelectorAll('.doc-code-line.is-marked').forEach((el) => el.classList.remove('is-marked'));
    const target = container.querySelector(`.doc-code-line[data-line="${line}"]`);
    if (!target)
        return;
    target.scrollIntoView({ block: 'center', inline: 'nearest' });
    target.classList.add('is-marked');
    window.setTimeout(() => {
        target.classList.remove('is-marked');
    }, 2200);
}

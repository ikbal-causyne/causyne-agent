/**
 * Causyne Agent — Cross-OS Shell Dialect Mismatch Hints
 *
 * Appends a conservative single-line hint to non-zero `sysRun` exits when the
 * failure matches an unambiguous shell-dialect mistake (cmd.exe or PowerShell
 * syntax sent to POSIX/Git Bash, POSIX syntax sent to Windows PowerShell/cmd,
 * unquoted Windows backslashes eaten by bash, Microsoft Store Python stub, or
 * indented/cut-off bash heredocs).
 *
 * Strictly zero hint on zero-exit commands or genuinely missing user tools.
 */
const CMD_TO_POSIX = {
    dir: 'ls',
    del: 'rm',
    copy: 'cp',
    move: 'mv',
    findstr: 'grep',
    type: 'cat',
    where: 'command -v'
};
const UNIX_TO_WINDOWS_GIT_BASH = {
    lsof: 'netstat -ano | grep :PORT',
    fuser: 'netstat -ano | grep :PORT',
    pkill: 'taskkill //F //IM name.exe or taskkill //F //PID <pid>',
    killall: 'taskkill //F //IM name.exe',
    python3: 'py -3 or python'
};
const POSIX_TO_CMD_OR_PS = {
    grep: 'Select-String (PowerShell) or findstr (cmd.exe)',
    touch: 'New-Item -ItemType File (PowerShell) or type nul > file (cmd.exe)',
    which: 'where (cmd.exe) or Get-Command (PowerShell)',
    head: 'Select-Object -First N (PowerShell)',
    tail: 'Get-Content -Tail N (PowerShell)',
    export: 'set NAME=value (cmd.exe) or $env:NAME = "value" (PowerShell)',
    sed: '(Get-Content file) -replace "a","b" (PowerShell)',
    wc: 'Measure-Object -Line (PowerShell)'
};
const BASH_NOT_FOUND_RE = /(?:^|\n)[^\n]*bash(?:: line \d+)?: ([A-Za-z][A-Za-z0-9_-]{0,63}): command not found/g;
const CMD_NOT_RECOGNIZED_RE = /'([A-Za-z][A-Za-z0-9_.-]{0,63})' is not recognized as an internal or external command/g;
const PS_TERM_NOT_RECOGNIZED_RE = /The term '([^'\r\n]{1,64})' is not recognized as (?:the|a) name of a cmdlet/g;
const PS_AND_OR_RE = /The token '(&&|\|\|)' is not a valid statement separator/;
const POWERSHELL_ENV_RE = /\$env:[A-Za-z_]/;
const UNTERMINATED_HEREDOC_RE = /here-document at line \d+ delimited by end-of-file \(wanted [`'"]([^`'"\r\n]{1,64})[`'"]\)/;
const PYTHON_STORE_STUB_RE = /Python was not found; run without arguments to install from the Microsoft Store/i;
const RUNS_PYTHON_RE = /(?:^|[\s;&|(])python3?(?:\.exe)?(?=\s|$)/m;
function stripSingleQuotedSegments(cmd) {
    let out = '';
    let inSingle = false;
    for (let i = 0; i < cmd.length; i++) {
        const ch = cmd[i] ?? '';
        if (ch === "'") {
            inSingle = !inSingle;
            continue;
        }
        if (!inSingle)
            out += ch;
    }
    return out;
}
function detectBashHeredocHint(command, output) {
    const match = UNTERMINATED_HEREDOC_RE.exec(output);
    const delimiter = match?.[1];
    if (!delimiter)
        return undefined;
    const lines = command.split('\n');
    if (lines.some((line) => line !== delimiter && line.trim() === delimiter)) {
        return `Hint: the closing heredoc delimiter "${delimiter}" has leading or trailing whitespace, so bash ignored it. Place "${delimiter}" alone at column 0.`;
    }
    return `Hint: the heredoc never reached its closing "${delimiter}" line (likely truncated). Write the script to a file with fs_write and execute that file instead.`;
}
function detectEatenWindowsDrivePath(command, output) {
    let idx = 0;
    while (idx < command.length - 3) {
        const c0 = command[idx] ?? '';
        const c1 = command[idx + 1] ?? '';
        const c2 = command[idx + 2] ?? '';
        const prev = idx > 0 ? (command[idx - 1] ?? ' ') : ' ';
        const atBoundary = prev === ' ' || prev === '\t' || prev === '=' || prev === '\n';
        if (atBoundary && ((c0 >= 'A' && c0 <= 'Z') || (c0 >= 'a' && c0 <= 'z')) && c1 === ':' && c2 === '\\') {
            let end = idx + 3;
            while (end < command.length && !/[\s'"`;|&<>()]/.test(command[end] ?? '')) {
                end++;
            }
            const rawPath = command.slice(idx, end);
            const eaten = rawPath.replace(/\\(.)/g, '$1');
            if (eaten !== rawPath && eaten.length >= 5 && output.includes(eaten)) {
                return true;
            }
            idx = end;
            continue;
        }
        idx++;
    }
    return false;
}
/**
 * Returns an actionable one-line hint when a non-zero command failure clearly
 * stems from a shell dialect mismatch; returns `undefined` otherwise.
 */
export function detectShellMismatchHint(input) {
    if (input.exitCode === 0 || input.exitCode === null)
        return undefined;
    const { platform, shell, command, output, exitCode } = input;
    const shellLower = shell.toLowerCase();
    const isBash = shellLower.includes('bash') || shellLower.endsWith('/sh') || shellLower === 'sh';
    const isPowerShell = shellLower.includes('powershell') || shellLower.includes('pwsh');
    const isCmd = shellLower.includes('cmd.exe') || shellLower === 'cmd';
    if (isBash) {
        const heredocHint = detectBashHeredocHint(command, output);
        if (heredocHint)
            return heredocHint;
        if (platform === 'win32') {
            if (PYTHON_STORE_STUB_RE.test(output) || ((exitCode === 49 || exitCode === 9009) && RUNS_PYTHON_RE.test(command))) {
                return 'Hint: `python` resolved to the Windows Store stub rather than an installed Python. Try `py -3`, or use `node` if Python is not installed.';
            }
            if (POWERSHELL_ENV_RE.test(stripSingleQuotedSegments(command))) {
                return 'Hint: this shell is bash, not PowerShell, so `$env:NAME` expands incorrectly. Use `$NAME` instead.';
            }
            if (detectEatenWindowsDrivePath(command, output)) {
                return 'Hint: bash treats `\\` as an escape character; pass Windows paths with forward slashes (e.g. `C:/Users/...`) or inside single quotes.';
            }
        }
        for (const match of output.matchAll(BASH_NOT_FOUND_RE)) {
            const cmdName = match[1] ?? '';
            const lower = cmdName.toLowerCase();
            const posixReplacement = CMD_TO_POSIX[lower];
            if (posixReplacement) {
                return `Hint: this shell is bash, not cmd.exe; use \`${posixReplacement}\` instead of \`${cmdName}\`.`;
            }
            if (/^(?:Get|Set|New|Remove)-[A-Za-z]+$/.test(cmdName)) {
                return 'Hint: this shell is bash, not PowerShell; use standard POSIX utilities (`ls`, `cat`, `rm -rf`, `mkdir -p`) instead of PowerShell cmdlets.';
            }
            if (platform === 'win32') {
                const winAlt = UNIX_TO_WINDOWS_GIT_BASH[lower];
                if (winAlt) {
                    return `Hint: Git Bash on Windows does not bundle \`${cmdName}\`; use \`${winAlt}\`.`;
                }
            }
        }
        return undefined;
    }
    if (isPowerShell) {
        if (PYTHON_STORE_STUB_RE.test(output) || (exitCode === 9009 && RUNS_PYTHON_RE.test(command))) {
            return 'Hint: `python` resolved to the Windows Store stub rather than an installed Python. Try `py -3`, or use `node`.';
        }
        const andOr = PS_AND_OR_RE.exec(output)?.[1];
        if (andOr) {
            return `Hint: Windows PowerShell 5.1 does not support \`${andOr}\`; chain statements with \`;\` and check \`$LASTEXITCODE\`.`;
        }
        if (command.includes('/dev/null') && /dev[\\/]null/i.test(output)) {
            return 'Hint: PowerShell uses `> $null` or `2> $null` to discard output, not `/dev/null`.';
        }
        if (/\b(?:ls|rm|cp|mv|cat)\s+-[a-z]/.test(command) && /A parameter cannot be found that matches parameter name/i.test(output)) {
            return 'Hint: PowerShell aliases (`ls`, `rm`, `cp`) do not accept POSIX flags; use `Get-ChildItem`, `Remove-Item -Recurse -Force`, or `Copy-Item`.';
        }
        for (const match of output.matchAll(PS_TERM_NOT_RECOGNIZED_RE)) {
            const term = match[1] ?? '';
            if (/^[A-Za-z_]\w*=/.test(term)) {
                return 'Hint: in PowerShell, assign environment variables with `$env:NAME = "value"; <command>` instead of POSIX `NAME=value`.';
            }
            const replacement = POSIX_TO_CMD_OR_PS[term.toLowerCase()];
            if (replacement) {
                return `Hint: this shell is PowerShell; use ${replacement} instead of \`${term}\`.`;
            }
        }
        return undefined;
    }
    if (isCmd) {
        if (PYTHON_STORE_STUB_RE.test(output) || (exitCode === 9009 && RUNS_PYTHON_RE.test(command))) {
            return 'Hint: `python` resolved to the Windows Store stub rather than an installed Python. Try `py -3`, or use `node`.';
        }
        for (const match of output.matchAll(CMD_NOT_RECOGNIZED_RE)) {
            const cmdName = (match[1] ?? '').toLowerCase();
            if (cmdName === 'ls')
                return 'Hint: this shell is Windows cmd.exe; use `dir` instead of `ls`.';
            if (cmdName === 'cat')
                return 'Hint: this shell is Windows cmd.exe; use `type` instead of `cat`.';
            if (cmdName === 'rm')
                return 'Hint: this shell is Windows cmd.exe; use `del` (files) or `rmdir /s /q` (dirs) instead of `rm`.';
            const replacement = POSIX_TO_CMD_OR_PS[cmdName];
            if (replacement) {
                return `Hint: this shell is Windows cmd.exe; use ${replacement} instead of \`${cmdName}\`.`;
            }
        }
    }
    return undefined;
}

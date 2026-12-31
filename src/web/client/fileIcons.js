const SVG_NS = 'http://www.w3.org/2000/svg';
const CODE_EXTS = new Set([
    'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'es6',
    'py', 'pyw', 'pyi', 'pyx', 'pxd', 'rb', 'rake', 'gemspec', 'go', 'rs',
    'java', 'kt', 'kts', 'c', 'h', 'cc', 'cpp', 'cxx', 'c++', 'hh', 'hpp', 'hxx', 'h++', 'ipp', 'tpp',
    'cs', 'csx', 'm', 'mm', 'pch', 'swift', 'php', 'phtml', 'php3', 'php4', 'php5', 'phps',
    'lua', 'r', 'rmd', 'jl', 'dart', 'scala', 'sc', 'clj', 'cljs', 'cljc', 'edn',
    'ex', 'exs', 'erl', 'hrl', 'escript', 'hs', 'lhs', 'pl', 'pm', 'pod', 't',
    'sql', 'ddl', 'dml', 'psql', 'graphql', 'gql', 'proto', 'sol',
    'vue', 'svelte', 'astro', 'zig', 'nim', 'gd', 'glsl', 'wgsl', 'hlsl', 'vert', 'frag', 'shader',
    'cmake', 'mk', 'mak', 'wat', 'wast'
]);
const CONFIG_EXTS = new Set([
    'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'properties', 'env',
    'xml', 'plist', 'xsd', 'xsl', 'xslt', 'dtd', 'hcl', 'tf', 'tfvars', 'lock',
    'editorconfig', 'npmrc', 'nvmrc'
]);
const SHELL_EXTS = new Set(['sh', 'bash', 'zsh', 'fish', 'csh', 'ksh', 'tcsh', 'bat', 'cmd', 'ps1', 'psd1', 'psm1']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico']);
const AUDIO_EXTS = new Set([
    'mp3', 'wav', 'flac', 'ogg', 'oga', 'opus', 'm4a', 'm4b', 'aac', 'weba', 'aiff', 'aif', 'caf', 'wma', 'mid', 'midi'
]);
const VIDEO_EXTS = new Set([
    'mp4', 'm4v', 'webm', 'mov', 'ogv', 'mkv', 'avi', 'mpg', 'mpeg', '3gp', 'flv', 'wmv'
]);
const TABLE_EXTS = new Set(['csv', 'tsv']);
const BINARY_EXTS = new Set([
    'zip', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar', 'tar', 'jar', 'war', 'apk', 'ipa', 'deb', 'rpm', 'pkg', 'nupkg',
    'doc', 'docx', 'rtf', 'xls', 'xlsx', 'xlsm', 'xlsb', 'xlt', 'xltx', 'xltm',
    'ppt', 'pptx', 'odt', 'ods', 'odp', 'pages', 'numbers', 'key',
    'exe', 'msi', 'dll', 'so', 'dylib', 'bin', 'o', 'class', 'pyc', 'wasm',
    'ttf', 'otf', 'woff', 'woff2', 'eot',
    'dmg', 'iso', 'img', 'sqlite', 'sqlite3', 'db', 'duckdb', 'parquet', 'mdb',
    'psd', 'ai', 'fig', 'sketch', 'xd', 'tiff', 'tif', 'heic', 'heif',
    'blend', 'glb', 'gltf', 'obj', 'fbx', 'stl', 'dae', 'usdz',
    'p12', 'pfx'
]);
// Map-based lookups prevent Object.prototype collisions (e.g. "constructor", "__proto__").
const BASENAME_ICON_MAP = new Map(Object.entries({
    '.bash_profile': 'shell',
    '.bashrc': 'shell',
    '.profile': 'shell',
    '.zprofile': 'shell',
    '.zshrc': 'shell',
    '.env': 'env',
    '.editorconfig': 'ini',
    '.gitattributes': 'git',
    '.gitconfig': 'git',
    '.gitignore': 'git',
    '.gitmodules': 'git',
    '.mailmap': 'git',
    'commit_editmsg': 'git',
    'dockerfile': 'docker',
    'compose.yaml': 'docker',
    'compose.yml': 'docker',
    'docker-compose.yaml': 'docker',
    'docker-compose.yml': 'docker',
    '.dockerignore': 'docker',
    'makefile': 'makefile',
    'gnumakefile': 'makefile',
    'bsdmakefile': 'makefile',
    'cmakelists.txt': 'cmake',
    'package.json': 'node',
    'package-lock.json': 'node',
    'npm-shrinkwrap.json': 'node',
    '.npmrc': 'node',
    '.nvmrc': 'node',
    'yarn.lock': 'lock',
    'pnpm-lock.yaml': 'lock',
    'bun.lock': 'lock',
    'bun.lockb': 'lock',
    'cargo.lock': 'lock',
    'poetry.lock': 'lock',
    'uv.lock': 'lock',
    'gemfile.lock': 'lock',
    'composer.lock': 'lock',
    'podfile.lock': 'lock',
    'go.mod': 'go',
    'go.sum': 'go',
    'cargo.toml': 'rust',
    'gemfile': 'ruby',
    'rakefile': 'ruby',
    'guardfile': 'ruby',
    'podfile': 'ruby',
    'readme': 'markdown',
    'changelog': 'markdown',
    'contributing': 'markdown',
    'license': 'text',
    'license.txt': 'text'
}));
const PREFIX_ICON_RULES = [
    ['dockerfile.', 'docker'],
    ['.env.', 'env']
];
const SUFFIX_ICON_RULES = [
    ['.component.ts', 'angular'],
    ['.component.html', 'angular'],
    ['.directive.ts', 'angular'],
    ['.service.ts', 'angular'],
    ['.module.ts', 'angular'],
    ['.pipe.ts', 'angular'],
    ['.guard.ts', 'angular'],
    ['.interceptor.ts', 'angular'],
    ['.dockerfile', 'docker'],
    ['.d.ts', 'typescript'],
    ['.d.mts', 'typescript'],
    ['.d.cts', 'typescript']
];
const EXTENSION_ICON_MAP = new Map(Object.entries({
    // JavaScript & TypeScript
    js: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    es6: 'javascript',
    ts: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    jsx: 'react',
    tsx: 'react-ts',
    // Web & Frameworks
    html: 'html',
    htm: 'html',
    xhtml: 'html',
    css: 'css',
    scss: 'scss',
    sass: 'scss',
    less: 'scss',
    styl: 'scss',
    vue: 'vue',
    svelte: 'svelte',
    astro: 'astro',
    // General-purpose & Systems Languages
    py: 'python',
    pyw: 'python',
    pyi: 'python',
    pyx: 'python',
    pxd: 'python',
    rs: 'rust',
    go: 'go',
    java: 'java',
    kt: 'kotlin',
    kts: 'kotlin',
    swift: 'swift',
    c: 'c',
    h: 'c',
    cpp: 'cpp',
    cc: 'cpp',
    cxx: 'cpp',
    'c++': 'cpp',
    hpp: 'cpp',
    hh: 'cpp',
    hxx: 'cpp',
    'h++': 'cpp',
    ipp: 'cpp',
    tpp: 'cpp',
    cs: 'csharp',
    csx: 'csharp',
    m: 'objc',
    mm: 'objc',
    pch: 'objc',
    php: 'php',
    phtml: 'php',
    php3: 'php',
    php4: 'php',
    php5: 'php',
    phps: 'php',
    rb: 'ruby',
    rake: 'ruby',
    gemspec: 'ruby',
    dart: 'dart',
    lua: 'lua',
    scala: 'scala',
    sc: 'scala',
    r: 'r',
    rmd: 'r',
    jl: 'julia',
    zig: 'zig',
    ex: 'elixir',
    exs: 'elixir',
    erl: 'erlang',
    hrl: 'erlang',
    escript: 'erlang',
    hs: 'haskell',
    lhs: 'haskell',
    clj: 'clojure',
    cljs: 'clojure',
    cljc: 'clojure',
    edn: 'clojure',
    pl: 'perl',
    pm: 'perl',
    pod: 'perl',
    t: 'perl',
    sol: 'solidity',
    nim: 'nim',
    // Data Query, Schema, Notebooks & Shaders
    sql: 'sql',
    ddl: 'sql',
    dml: 'sql',
    psql: 'sql',
    graphql: 'graphql',
    gql: 'graphql',
    proto: 'protobuf',
    ipynb: 'notebook',
    wasm: 'wasm',
    wat: 'wasm',
    wast: 'wasm',
    gd: 'godot',
    tscn: 'godot',
    tres: 'godot',
    glsl: 'shader',
    wgsl: 'shader',
    hlsl: 'shader',
    vert: 'shader',
    frag: 'shader',
    shader: 'shader',
    // Config, Markup & Build
    json: 'json',
    jsonc: 'json',
    json5: 'json',
    jsonl: 'json',
    ndjson: 'json',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'toml',
    xml: 'xml',
    plist: 'xml',
    xsd: 'xml',
    xsl: 'xml',
    xslt: 'xml',
    dtd: 'xml',
    ini: 'ini',
    conf: 'ini',
    cfg: 'ini',
    properties: 'ini',
    env: 'env',
    md: 'markdown',
    mdx: 'markdown',
    markdown: 'markdown',
    sh: 'shell',
    bash: 'shell',
    zsh: 'shell',
    fish: 'shell',
    csh: 'shell',
    ksh: 'shell',
    tcsh: 'shell',
    bat: 'shell',
    cmd: 'shell',
    ps1: 'powershell',
    psd1: 'powershell',
    psm1: 'powershell',
    mk: 'makefile',
    mak: 'makefile',
    cmake: 'cmake',
    tf: 'terraform',
    tfvars: 'terraform',
    hcl: 'terraform',
    lock: 'lock',
    // Office & Documents
    pdf: 'pdf',
    doc: 'word',
    docx: 'word',
    odt: 'word',
    rtf: 'word',
    pages: 'word',
    xls: 'excel',
    xlsx: 'excel',
    xlsm: 'excel',
    xlsb: 'excel',
    xlt: 'excel',
    xltx: 'excel',
    xltm: 'excel',
    ods: 'excel',
    numbers: 'excel',
    csv: 'csv',
    tsv: 'csv',
    ppt: 'powerpoint',
    pptx: 'powerpoint',
    odp: 'powerpoint',
    key: 'powerpoint',
    // Media, Images & Design
    mp4: 'video',
    mov: 'video',
    webm: 'video',
    mkv: 'video',
    avi: 'video',
    m4v: 'video',
    flv: 'video',
    wmv: 'video',
    mpg: 'video',
    mpeg: 'video',
    '3gp': 'video',
    ogv: 'video',
    mp3: 'audio',
    wav: 'audio',
    flac: 'audio',
    ogg: 'audio',
    oga: 'audio',
    m4a: 'audio',
    m4b: 'audio',
    weba: 'audio',
    aiff: 'audio',
    aif: 'audio',
    caf: 'audio',
    aac: 'audio',
    wma: 'audio',
    opus: 'audio',
    mid: 'audio',
    midi: 'audio',
    png: 'image',
    jpg: 'image',
    jpeg: 'image',
    gif: 'image',
    webp: 'image',
    bmp: 'image',
    ico: 'image',
    avif: 'image',
    heic: 'image',
    heif: 'image',
    tiff: 'image',
    tif: 'image',
    svg: 'svg',
    psd: 'design',
    ai: 'design',
    fig: 'design',
    sketch: 'design',
    xd: 'design',
    // Archives, Fonts, Databases, 3D, Certs & Binaries
    zip: 'archive',
    tar: 'archive',
    gz: 'archive',
    tgz: 'archive',
    bz2: 'archive',
    xz: 'archive',
    zst: 'archive',
    '7z': 'archive',
    rar: 'archive',
    dmg: 'archive',
    pkg: 'archive',
    iso: 'archive',
    img: 'archive',
    deb: 'archive',
    rpm: 'archive',
    apk: 'archive',
    ipa: 'archive',
    jar: 'archive',
    war: 'archive',
    nupkg: 'archive',
    ttf: 'font',
    otf: 'font',
    woff: 'font',
    woff2: 'font',
    eot: 'font',
    sqlite: 'database',
    sqlite3: 'database',
    db: 'database',
    duckdb: 'database',
    parquet: 'database',
    mdb: 'database',
    blend: 'model3d',
    glb: 'model3d',
    gltf: 'model3d',
    obj: 'model3d',
    fbx: 'model3d',
    stl: 'model3d',
    dae: 'model3d',
    usdz: 'model3d',
    pem: 'certificate',
    crt: 'certificate',
    cer: 'certificate',
    pub: 'certificate',
    p12: 'certificate',
    pfx: 'certificate',
    exe: 'executable',
    msi: 'executable',
    dll: 'executable',
    so: 'executable',
    dylib: 'executable',
    bin: 'executable',
    o: 'executable',
    class: 'executable',
    pyc: 'executable',
    log: 'log'
}));
const LANGUAGE_LABELS = new Map(Object.entries({
    ts: 'TypeScript', tsx: 'TSX', mts: 'TypeScript', cts: 'TypeScript',
    js: 'JavaScript', jsx: 'JSX', mjs: 'JavaScript', cjs: 'JavaScript',
    py: 'Python', pyi: 'Python', pyw: 'Python', rs: 'Rust', go: 'Go',
    java: 'Java', kt: 'Kotlin', kts: 'Kotlin',
    c: 'C', h: 'C/C++', cpp: 'C++', cc: 'C++', cxx: 'C++', hpp: 'C++', hh: 'C++',
    cs: 'C#', swift: 'Swift', m: 'Objective-C', mm: 'Objective-C++',
    rb: 'Ruby', php: 'PHP', dart: 'Dart', lua: 'Lua', scala: 'Scala', r: 'R', jl: 'Julia',
    zig: 'Zig', ex: 'Elixir', exs: 'Elixir', erl: 'Erlang', hs: 'Haskell', clj: 'Clojure',
    pl: 'Perl', sol: 'Solidity', nim: 'Nim',
    sql: 'SQL', graphql: 'GraphQL', gql: 'GraphQL', proto: 'Protocol Buffers',
    sh: 'Shell', bash: 'Bash', zsh: 'Zsh', fish: 'Fish', ps1: 'PowerShell',
    json: 'JSON', jsonc: 'JSONC', jsonl: 'JSONL', yaml: 'YAML', yml: 'YAML', toml: 'TOML',
    md: 'Markdown', mdx: 'MDX', markdown: 'Markdown',
    html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'SCSS', sass: 'Sass', less: 'Less',
    vue: 'Vue', svelte: 'Svelte', astro: 'Astro',
    svg: 'SVG', xml: 'XML', csv: 'CSV', tsv: 'TSV', ipynb: 'Jupyter Notebook',
    tf: 'Terraform', hcl: 'HCL', wasm: 'WebAssembly', gd: 'GDScript',
    pdf: 'PDF Document',
    doc: 'Word Document', docx: 'Word Document', odt: 'OpenDocument Text', rtf: 'Rich Text', pages: 'Pages Document',
    xls: 'Excel Spreadsheet', xlsx: 'Excel Spreadsheet', xlsm: 'Excel Spreadsheet', ods: 'Spreadsheet', numbers: 'Numbers Spreadsheet',
    ppt: 'PowerPoint', pptx: 'PowerPoint', odp: 'Presentation', key: 'Keynote',
    mp4: 'MP4 Video', mov: 'QuickTime Video', webm: 'WebM Video', mkv: 'MKV Video', avi: 'AVI Video', m4v: 'M4V Video', ogv: 'OGV Video', mpg: 'MPEG Video', mpeg: 'MPEG Video', '3gp': '3GP Video', flv: 'FLV Video', wmv: 'WMV Video',
    mp3: 'MP3 Audio', wav: 'WAV Audio', flac: 'FLAC Audio', ogg: 'OGG Audio', oga: 'OGG Audio', opus: 'Opus Audio', m4a: 'M4A Audio', m4b: 'M4B Audio', aac: 'AAC Audio', weba: 'WebM Audio', aiff: 'AIFF Audio', aif: 'AIFF Audio', caf: 'CAF Audio', wma: 'WMA Audio', mid: 'MIDI Audio', midi: 'MIDI Audio',
    png: 'PNG Image', jpg: 'JPEG Image', jpeg: 'JPEG Image', gif: 'GIF Image', webp: 'WebP Image', avif: 'AVIF Image',
    zip: 'ZIP Archive', tar: 'TAR Archive', gz: 'Gzip Archive', tgz: 'TAR.GZ Archive', '7z': '7z Archive', rar: 'RAR Archive', dmg: 'macOS Disk Image',
    ttf: 'TrueType Font', otf: 'OpenType Font', woff: 'WOFF Font', woff2: 'WOFF2 Font',
    sqlite: 'SQLite Database', sqlite3: 'SQLite Database', db: 'Database', duckdb: 'DuckDB Database', parquet: 'Parquet Data',
    blend: 'Blender 3D', glb: 'glTF Binary 3D', gltf: 'glTF 3D', obj: '3D Object', fbx: 'FBX 3D', stl: 'STL 3D Model'
}));
function baseNameOf(filePath) {
    const cleaned = String(filePath || '');
    const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
    return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}
export function fileExtensionOf(filePath) {
    const base = baseNameOf(filePath);
    const dot = base.lastIndexOf('.');
    if (dot <= 0)
        return '';
    return base.slice(dot + 1).toLowerCase();
}
export function resolveFileIconId(filePath, isDir = false, isExpanded = false) {
    if (isDir)
        return isExpanded ? 'folder-open' : 'folder';
    const base = baseNameOf(filePath).toLowerCase();
    if (!base)
        return 'text';
    const exact = BASENAME_ICON_MAP.get(base);
    if (exact)
        return exact;
    for (const [prefix, iconId] of PREFIX_ICON_RULES) {
        if (base.startsWith(prefix))
            return iconId;
    }
    for (const [suffix, iconId] of SUFFIX_ICON_RULES) {
        if (base.endsWith(suffix))
            return iconId;
    }
    const ext = fileExtensionOf(base);
    if (ext) {
        const byExt = EXTENSION_ICON_MAP.get(ext);
        if (byExt)
            return byExt;
    }
    return 'text';
}
export function classifyFileKind(filePath, isDir = false, isExpanded = false) {
    if (isDir)
        return isExpanded ? 'folder-open' : 'folder';
    const base = baseNameOf(filePath).toLowerCase();
    if (base === 'dockerfile' || base === 'makefile' || base === 'cmakelists.txt')
        return 'code';
    if (base.startsWith('.env'))
        return 'config';
    const ext = fileExtensionOf(filePath);
    if (ext === 'svg')
        return 'svg';
    if (IMAGE_EXTS.has(ext))
        return 'image';
    if (AUDIO_EXTS.has(ext))
        return 'audio';
    if (VIDEO_EXTS.has(ext))
        return 'video';
    if (ext === 'pdf')
        return 'pdf';
    if (ext === 'md' || ext === 'markdown' || ext === 'mdx')
        return 'markdown';
    if (ext === 'html' || ext === 'htm' || ext === 'xhtml')
        return 'html';
    if (ext === 'css' || ext === 'scss' || ext === 'sass' || ext === 'less')
        return 'css';
    if (ext === 'json' || ext === 'jsonc' || ext === 'json5' || ext === 'jsonl' || ext === 'ndjson' || ext === 'ipynb')
        return 'json';
    if (TABLE_EXTS.has(ext))
        return 'table';
    if (SHELL_EXTS.has(ext))
        return 'shell';
    if (CONFIG_EXTS.has(ext))
        return 'config';
    if (CODE_EXTS.has(ext))
        return 'code';
    if (BINARY_EXTS.has(ext))
        return 'binary';
    return 'text';
}
export function isKnownUnpreviewableBinary(filePath) {
    const ext = fileExtensionOf(filePath);
    return Boolean(ext && BINARY_EXTS.has(ext));
}
export function isImagePreviewPath(filePath) {
    const ext = fileExtensionOf(filePath);
    return ext === 'svg' || IMAGE_EXTS.has(ext);
}
export function isAudioPreviewPath(filePath) {
    return AUDIO_EXTS.has(fileExtensionOf(filePath));
}
export function isVideoPreviewPath(filePath) {
    return VIDEO_EXTS.has(fileExtensionOf(filePath));
}
export function isMediaPreviewPath(filePath) {
    const ext = fileExtensionOf(filePath);
    return AUDIO_EXTS.has(ext) || VIDEO_EXTS.has(ext);
}
export function isPdfPreviewPath(filePath) {
    return fileExtensionOf(filePath) === 'pdf';
}
export function isTablePreviewPath(filePath) {
    return TABLE_EXTS.has(fileExtensionOf(filePath));
}
export function isMarkdownPreviewPath(filePath) {
    const ext = fileExtensionOf(filePath);
    return ext === 'md' || ext === 'markdown' || ext === 'mdx';
}
export function isCodeHighlightPath(filePath) {
    const kind = classifyFileKind(filePath, false);
    return kind === 'code' || kind === 'html' || kind === 'css' || kind === 'json'
        || kind === 'shell' || kind === 'config' || kind === 'svg' || kind === 'markdown' || kind === 'table';
}
export function languageLabelForPath(filePath) {
    const base = baseNameOf(filePath).toLowerCase();
    if (base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile'))
        return 'Dockerfile';
    if (base === 'makefile' || base === 'gnumakefile' || base === 'bsdmakefile')
        return 'Makefile';
    if (base === 'cmakelists.txt')
        return 'CMake';
    const ext = fileExtensionOf(filePath);
    return LANGUAGE_LABELS.get(ext) || (ext ? ext.toUpperCase() : 'Plain Text');
}
function el(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs))
        node.setAttribute(k, v);
    return node;
}
const MONOGRAM_FONT = "ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
function appendMonogram(svg, label, options = {}) {
    const text = el('text', {
        x: '12',
        y: options.y || '13.2',
        'text-anchor': 'middle',
        'dominant-baseline': 'central',
        fill: options.fill || 'currentColor',
        stroke: 'none',
        'font-family': MONOGRAM_FONT,
        'font-weight': '800',
        'font-size': options.fontSize || (label.length >= 3 ? '9.2' : label.length === 2 ? '11.8' : '14.5'),
        ...(options.letterSpacing ? { 'letter-spacing': options.letterSpacing } : {})
    });
    text.textContent = label;
    svg.appendChild(text);
}
function appendFoldedDocBadge(svg, badgeText, fontSize) {
    // Filled folded-corner document body in currentColor + lighter dog-ear fold + high-contrast white mark
    svg.appendChild(el('path', {
        d: 'M6 2h8.2L20 7.8V20a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z',
        fill: 'currentColor',
        stroke: 'none'
    }));
    svg.appendChild(el('path', {
        d: 'M14.2 2v4.3A1.5 1.5 0 0 0 15.7 7.8H20L14.2 2Z',
        fill: '#ffffff',
        'fill-opacity': '0.42',
        stroke: 'none'
    }));
    const mark = el('text', {
        x: '12',
        y: '15.2',
        'text-anchor': 'middle',
        'dominant-baseline': 'central',
        fill: '#ffffff',
        stroke: 'none',
        'font-family': MONOGRAM_FONT,
        'font-weight': '800',
        'font-size': fontSize,
        'letter-spacing': badgeText.length >= 3 ? '-0.4' : '0'
    });
    mark.textContent = badgeText;
    svg.appendChild(mark);
}
function appendStrokeGroup(svg, strokeWidth = '1.85') {
    const g = el('g', {
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': strokeWidth,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round'
    });
    svg.appendChild(g);
    return g;
}
const SIMPLE_MONOGRAMS = new Map([
    ['javascript', { text: 'JS', size: '12.6', spacing: '-0.3' }],
    ['typescript', { text: 'TS', size: '12.6', spacing: '-0.3' }],
    ['rust', { text: 'RS', size: '12', spacing: '-0.2' }],
    ['go', { text: 'GO', size: '11.6', spacing: '-0.3' }],
    ['java', { text: 'JV', size: '12', spacing: '-0.3' }],
    ['kotlin', { text: 'KT', size: '12', spacing: '-0.2' }],
    ['swift', { text: 'SW', size: '11.2', spacing: '-0.4' }],
    ['c', { text: 'C', size: '15' }],
    ['cpp', { text: 'C++', size: '9.4', spacing: '-0.5' }],
    ['csharp', { text: 'C#', size: '12.4', spacing: '-0.3' }],
    ['objc', { text: 'OC', size: '11.6', spacing: '-0.2' }],
    ['php', { text: 'PHP', size: '8.8', spacing: '-0.4' }],
    ['dart', { text: 'DT', size: '12', spacing: '-0.2' }],
    ['lua', { text: 'LUA', size: '8.8', spacing: '-0.4' }],
    ['scala', { text: 'SC', size: '12', spacing: '-0.2' }],
    ['r', { text: 'R', size: '15' }],
    ['julia', { text: 'JL', size: '12.2', spacing: '-0.2' }],
    ['zig', { text: 'ZIG', size: '9.2', spacing: '-0.3' }],
    ['erlang', { text: 'ERL', size: '8.8', spacing: '-0.4' }],
    ['clojure', { text: 'CLJ', size: '9', spacing: '-0.4' }],
    ['perl', { text: 'PL', size: '12.2', spacing: '-0.2' }],
    ['nim', { text: 'NIM', size: '8.6', spacing: '-0.4' }],
    ['sql', { text: 'SQL', size: '8.8', spacing: '-0.3' }],
    ['protobuf', { text: 'PB', size: '12', spacing: '-0.2' }],
    ['svelte', { text: 'SV', size: '12', spacing: '-0.2' }],
    ['astro', { text: 'AS', size: '12', spacing: '-0.2' }],
    ['angular', { text: 'NG', size: '11.6', spacing: '-0.3' }],
    ['yaml', { text: 'YML', size: '8.6', spacing: '-0.4' }],
    ['toml', { text: 'TML', size: '8.4', spacing: '-0.4' }],
    ['xml', { text: 'XML', size: '8.6', spacing: '-0.4' }],
    ['env', { text: 'ENV', size: '8.6', spacing: '-0.4' }],
    ['powershell', { text: 'PS', size: '12.2', spacing: '-0.2' }],
    ['notebook', { text: 'NB', size: '12', spacing: '-0.2' }],
    ['wasm', { text: 'WA', size: '11.2', spacing: '-0.4' }],
    ['terraform', { text: 'TF', size: '12.2', spacing: '-0.2' }],
    ['godot', { text: 'GD', size: '11.8', spacing: '-0.2' }],
    ['shader', { text: 'GL', size: '12', spacing: '-0.2' }],
    ['font', { text: 'Aa', size: '13', spacing: '-0.3' }]
]);
function renderIconGlyph(svg, iconId) {
    // 1. Folders
    if (iconId === 'folder') {
        const g = appendStrokeGroup(svg, '1.8');
        g.appendChild(el('path', { d: 'M3 7a2 2 0 0 1 2-2h4.6l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z' }));
        return;
    }
    if (iconId === 'folder-open') {
        const g = appendStrokeGroup(svg, '1.8');
        g.appendChild(el('path', { d: 'M3 7a2 2 0 0 1 2-2h4.5l2 2H19a2 2 0 0 1 2 2v1H5.5a2 2 0 0 0-1.9 1.37L3 14Z' }));
        g.appendChild(el('path', { d: 'M3 18.5 5.2 11a1.5 1.5 0 0 1 1.44-1h14.1a1.2 1.2 0 0 1 1.15 1.54L19.8 18.5a1.5 1.5 0 0 1-1.44 1H4.4A1.4 1.4 0 0 1 3 18.5Z' }));
        return;
    }
    // 2. Office & PDF folded-document icons
    if (iconId === 'pdf') {
        appendFoldedDocBadge(svg, 'PDF', '6.6');
        return;
    }
    if (iconId === 'word') {
        appendFoldedDocBadge(svg, 'W', '10.2');
        return;
    }
    if (iconId === 'excel') {
        appendFoldedDocBadge(svg, 'X', '10.4');
        return;
    }
    if (iconId === 'powerpoint') {
        appendFoldedDocBadge(svg, 'P', '10.4');
        return;
    }
    if (iconId === 'csv') {
        const g = appendStrokeGroup(svg, '1.75');
        g.appendChild(el('rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }));
        g.appendChild(el('line', { x1: '3', y1: '10', x2: '21', y2: '10' }));
        g.appendChild(el('line', { x1: '9', y1: '4', x2: '9', y2: '20' }));
        g.appendChild(el('line', { x1: '15', y1: '4', x2: '15', y2: '20' }));
        return;
    }
    // 3. Python dual-tone monogram (blue P + gold Y)
    if (iconId === 'python') {
        const pNode = el('text', {
            x: '7.6',
            y: '13.2',
            'text-anchor': 'middle',
            'dominant-baseline': 'central',
            fill: 'currentColor',
            stroke: 'none',
            'font-family': MONOGRAM_FONT,
            'font-weight': '800',
            'font-size': '12.4'
        });
        pNode.textContent = 'P';
        const yNode = el('text', {
            x: '16.2',
            y: '13.2',
            'text-anchor': 'middle',
            'dominant-baseline': 'central',
            class: 'ft-python-accent',
            stroke: 'none',
            'font-family': MONOGRAM_FONT,
            'font-weight': '800',
            'font-size': '12.4'
        });
        yNode.textContent = 'Y';
        svg.appendChild(pNode);
        svg.appendChild(yNode);
        return;
    }
    // 4. Direct Seti-style bold language monograms
    const mono = SIMPLE_MONOGRAMS.get(iconId);
    if (mono) {
        appendMonogram(svg, mono.text, {
            ...(mono.size ? { fontSize: mono.size } : {}),
            ...(mono.spacing ? { letterSpacing: mono.spacing } : {})
        });
        return;
    }
    // 5. Iconic geometric language & ecosystem glyphs
    if (iconId === 'react' || iconId === 'react-ts') {
        const g = appendStrokeGroup(svg, '1.55');
        g.appendChild(el('ellipse', { cx: '12', cy: '12', rx: '9.2', ry: '3.6' }));
        g.appendChild(el('ellipse', { cx: '12', cy: '12', rx: '9.2', ry: '3.6', transform: 'rotate(60 12 12)' }));
        g.appendChild(el('ellipse', { cx: '12', cy: '12', rx: '9.2', ry: '3.6', transform: 'rotate(120 12 12)' }));
        svg.appendChild(el('circle', { cx: '12', cy: '12', r: '1.8', fill: 'currentColor', stroke: 'none' }));
        return;
    }
    if (iconId === 'html') {
        const g = appendStrokeGroup(svg, '2.1');
        g.appendChild(el('polyline', { points: '8 7 3 12 8 17' }));
        g.appendChild(el('polyline', { points: '16 7 21 12 16 17' }));
        g.appendChild(el('line', { x1: '13.8', y1: '5.5', x2: '10.2', y2: '18.5' }));
        return;
    }
    if (iconId === 'css') {
        const g = appendStrokeGroup(svg, '2.15');
        g.appendChild(el('line', { x1: '9.5', y1: '4.5', x2: '7.5', y2: '19.5' }));
        g.appendChild(el('line', { x1: '16.5', y1: '4.5', x2: '14.5', y2: '19.5' }));
        g.appendChild(el('line', { x1: '4.5', y1: '9.2', x2: '19.5', y2: '9.2' }));
        g.appendChild(el('line', { x1: '4', y1: '14.8', x2: '19', y2: '14.8' }));
        return;
    }
    if (iconId === 'scss') {
        appendMonogram(svg, 'S', { fontSize: '15.2' });
        return;
    }
    if (iconId === 'vue') {
        const g = appendStrokeGroup(svg, '2');
        g.appendChild(el('polyline', { points: '3 5 12 20 21 5' }));
        g.appendChild(el('polyline', { points: '7.6 5 12 12.6 16.4 5' }));
        return;
    }
    if (iconId === 'json') {
        const g = appendStrokeGroup(svg, '2');
        g.appendChild(el('path', { d: 'M8.5 4a2 2 0 0 0-2 2v3.3a2 2 0 0 1-1.5 1.9L4.2 12l.8.8a2 2 0 0 1 1.5 1.9V18a2 2 0 0 0 2 2' }));
        g.appendChild(el('path', { d: 'M15.5 4a2 2 0 0 1 2 2v3.3a2 2 0 0 0 1.5 1.9l.8.8-.8.8a2 2 0 0 0-1.5 1.9V18a2 2 0 0 1-2 2' }));
        return;
    }
    if (iconId === 'markdown') {
        const g = appendStrokeGroup(svg, '1.75');
        g.appendChild(el('rect', { x: '2.5', y: '5', width: '19', height: '14', rx: '2' }));
        g.appendChild(el('path', { d: 'M6.5 15V9l3 3.4L12.5 9v6' }));
        g.appendChild(el('path', { d: 'M17 9v6m0 0-2-2m2 2 2-2' }));
        return;
    }
    if (iconId === 'shell') {
        const g = appendStrokeGroup(svg, '2.1');
        g.appendChild(el('polyline', { points: '4 17 10 11 4 5' }));
        g.appendChild(el('line', { x1: '12', y1: '19', x2: '20', y2: '19' }));
        return;
    }
    if (iconId === 'ruby') {
        const g = appendStrokeGroup(svg, '1.8');
        g.appendChild(el('polygon', { points: '6 4 18 4 21 9.5 12 20.5 3 9.5' }));
        g.appendChild(el('line', { x1: '3', y1: '9.5', x2: '21', y2: '9.5' }));
        g.appendChild(el('polyline', { points: '9 4 12 9.5 15 4' }));
        return;
    }
    if (iconId === 'git') {
        const g = appendStrokeGroup(svg, '1.9');
        g.appendChild(el('circle', { cx: '7', cy: '6', r: '2.2' }));
        g.appendChild(el('circle', { cx: '7', cy: '18', r: '2.2' }));
        g.appendChild(el('circle', { cx: '17', cy: '10', r: '2.2' }));
        g.appendChild(el('line', { x1: '7', y1: '8.2', x2: '7', y2: '15.8' }));
        g.appendChild(el('path', { d: 'M17 12.2a4.5 4.5 0 0 1-4.5 4.5H9.2' }));
        return;
    }
    if (iconId === 'docker') {
        const g = appendStrokeGroup(svg, '1.7');
        g.appendChild(el('rect', { x: '4.5', y: '8', width: '3.6', height: '3.2', rx: '0.5' }));
        g.appendChild(el('rect', { x: '9.6', y: '8', width: '3.6', height: '3.2', rx: '0.5' }));
        g.appendChild(el('rect', { x: '14.7', y: '8', width: '3.6', height: '3.2', rx: '0.5' }));
        g.appendChild(el('rect', { x: '9.6', y: '3.8', width: '3.6', height: '3.2', rx: '0.5' }));
        g.appendChild(el('path', { d: 'M2.5 13.4h18.5c-.7 4-3.7 6.4-8.8 6.4-5.4 0-9-2.2-9.7-6.4Z' }));
        return;
    }
    if (iconId === 'node') {
        const g = appendStrokeGroup(svg, '1.85');
        g.appendChild(el('polygon', { points: '12 2.5 20 7.2 20 16.8 12 21.5 4 16.8 4 7.2' }));
        g.appendChild(el('circle', { cx: '12', cy: '12', r: '2.4' }));
        return;
    }
    if (iconId === 'graphql') {
        const g = appendStrokeGroup(svg, '1.6');
        g.appendChild(el('polygon', { points: '12 3 19.8 7.5 19.8 16.5 12 21 4.2 16.5 4.2 7.5' }));
        g.appendChild(el('polygon', { points: '12 3 19.8 16.5 4.2 16.5' }));
        return;
    }
    if (iconId === 'elixir') {
        const g = appendStrokeGroup(svg, '1.85');
        g.appendChild(el('path', { d: 'M12 2.8C8.5 7.4 6 11.2 6 14.8a6 6 0 0 0 12 0c0-3.6-2.5-7.4-6-12Z' }));
        return;
    }
    if (iconId === 'haskell') {
        appendMonogram(svg, 'λ', { fontSize: '16.5', y: '12.5' });
        return;
    }
    if (iconId === 'solidity') {
        const g = appendStrokeGroup(svg, '1.75');
        g.appendChild(el('polygon', { points: '12 2.5 18.5 12 12 21.5 5.5 12' }));
        g.appendChild(el('line', { x1: '5.5', y1: '12', x2: '18.5', y2: '12' }));
        return;
    }
    if (iconId === 'makefile' || iconId === 'executable') {
        const g = appendStrokeGroup(svg, '1.75');
        g.appendChild(el('circle', { cx: '12', cy: '12', r: '3.2' }));
        g.appendChild(el('path', { d: 'M12 2.8v2.4M12 18.8v2.4M4.8 4.8l1.7 1.7M17.5 17.5l1.7 1.7M2.8 12h2.4M18.8 12h2.4M4.8 19.2l1.7-1.7M17.5 6.5l1.7-1.7' }));
        return;
    }
    if (iconId === 'cmake') {
        const g = appendStrokeGroup(svg, '1.8');
        g.appendChild(el('polygon', { points: '12 3 21 20 3 20' }));
        g.appendChild(el('line', { x1: '12', y1: '3', x2: '12', y2: '15' }));
        g.appendChild(el('line', { x1: '12', y1: '15', x2: '3', y2: '20' }));
        g.appendChild(el('line', { x1: '12', y1: '15', x2: '21', y2: '20' }));
        return;
    }
    if (iconId === 'ini') {
        const g = appendStrokeGroup(svg, '1.8');
        g.appendChild(el('line', { x1: '4', y1: '7', x2: '20', y2: '7' }));
        g.appendChild(el('circle', { cx: '9', cy: '7', r: '2' }));
        g.appendChild(el('line', { x1: '4', y1: '17', x2: '20', y2: '17' }));
        g.appendChild(el('circle', { cx: '15', cy: '17', r: '2' }));
        return;
    }
    if (iconId === 'lock') {
        const g = appendStrokeGroup(svg, '1.85');
        g.appendChild(el('rect', { x: '5', y: '11', width: '14', height: '10', rx: '2' }));
        g.appendChild(el('path', { d: 'M8 11V7.5a4 4 0 0 1 8 0V11' }));
        return;
    }
    // 6. Media, Design, Archive, Database, 3D, Certs
    if (iconId === 'video') {
        svg.appendChild(el('rect', {
            x: '2.5',
            y: '4',
            width: '19',
            height: '16',
            rx: '3',
            fill: 'currentColor',
            'fill-opacity': '0.2',
            stroke: 'currentColor',
            'stroke-width': '1.7'
        }));
        svg.appendChild(el('polygon', {
            points: '10,8.5 16.5,12 10,15.5',
            fill: 'currentColor',
            stroke: 'none'
        }));
        return;
    }
    if (iconId === 'audio') {
        const bars = [
            [4.5, 10, 4],
            [8.25, 6.5, 11],
            [12, 4, 16],
            [15.75, 7.5, 9],
            [19.5, 9.5, 5]
        ];
        for (const [x, y, h] of bars) {
            svg.appendChild(el('rect', {
                x: String(x - 1),
                y: String(y),
                width: '2',
                height: String(h),
                rx: '1',
                fill: 'currentColor',
                stroke: 'none'
            }));
        }
        return;
    }
    if (iconId === 'image') {
        const g = appendStrokeGroup(svg, '1.75');
        g.appendChild(el('rect', { x: '3', y: '4', width: '18', height: '16', rx: '2.2' }));
        g.appendChild(el('circle', { cx: '8.5', cy: '9.5', r: '1.5' }));
        g.appendChild(el('polyline', { points: '21 15.5 16 10.5 6 20' }));
        return;
    }
    if (iconId === 'svg') {
        const g = appendStrokeGroup(svg, '1.75');
        g.appendChild(el('polygon', { points: '12 3 20 12 12 21 4 12' }));
        g.appendChild(el('circle', { cx: '12', cy: '12', r: '2.5' }));
        return;
    }
    if (iconId === 'design') {
        const g = appendStrokeGroup(svg, '1.75');
        g.appendChild(el('path', { d: 'M12 3 19 10l-7 11-7-11 7-7Z' }));
        g.appendChild(el('circle', { cx: '12', cy: '11', r: '1.8' }));
        g.appendChild(el('line', { x1: '12', y1: '12.8', x2: '12', y2: '21' }));
        return;
    }
    if (iconId === 'archive') {
        const g = appendStrokeGroup(svg, '1.75');
        g.appendChild(el('rect', { x: '3', y: '4', width: '18', height: '16', rx: '2.2' }));
        g.appendChild(el('line', { x1: '12', y1: '4', x2: '12', y2: '20' }));
        g.appendChild(el('line', { x1: '9.5', y1: '8', x2: '12', y2: '8' }));
        g.appendChild(el('line', { x1: '12', y1: '11', x2: '14.5', y2: '11' }));
        g.appendChild(el('line', { x1: '9.5', y1: '14', x2: '12', y2: '14' }));
        g.appendChild(el('line', { x1: '12', y1: '17', x2: '14.5', y2: '17' }));
        return;
    }
    if (iconId === 'database') {
        const g = appendStrokeGroup(svg, '1.75');
        g.appendChild(el('ellipse', { cx: '12', cy: '5.5', rx: '7.5', ry: '2.8' }));
        g.appendChild(el('path', { d: 'M4.5 5.5v13c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8v-13' }));
        g.appendChild(el('path', { d: 'M4.5 12c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8' }));
        return;
    }
    if (iconId === 'model3d' || iconId === 'binary') {
        const g = appendStrokeGroup(svg, '1.75');
        g.appendChild(el('path', { d: 'M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z' }));
        g.appendChild(el('polyline', { points: '3.3 7 12 12 20.7 7' }));
        g.appendChild(el('line', { x1: '12', y1: '22', x2: '12', y2: '12' }));
        return;
    }
    if (iconId === 'certificate') {
        const g = appendStrokeGroup(svg, '1.8');
        g.appendChild(el('path', { d: 'M12 2.8 19.5 6v5.4c0 4.6-3.1 8.3-7.5 9.8-4.4-1.5-7.5-5.2-7.5-9.8V6L12 2.8Z' }));
        g.appendChild(el('polyline', { points: '9 12.2 11.2 14.4 15.5 10' }));
        return;
    }
    // 7. Plain text / log fallback
    const g = appendStrokeGroup(svg, '1.75');
    g.appendChild(el('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }));
    g.appendChild(el('polyline', { points: '14 2 14 8 20 8' }));
    g.appendChild(el('line', { x1: '8', y1: '13', x2: '16', y2: '13' }));
    g.appendChild(el('line', { x1: '8', y1: '17', x2: '13', y2: '17' }));
}
export function createFileIconSvg(filePath, isDir = false, isExpanded = false, extraClass = 'ft-icon') {
    const iconId = resolveFileIconId(filePath, isDir, isExpanded);
    const svg = el('svg', {
        class: `${extraClass} ft-glyph ft-icon-${iconId}`,
        viewBox: '0 0 24 24',
        'data-file-icon': iconId,
        'aria-hidden': 'true'
    });
    renderIconGlyph(svg, iconId);
    return svg;
}
const KIND_TO_ICON_ID = {
    folder: 'folder',
    'folder-open': 'folder-open',
    code: 'html',
    markdown: 'markdown',
    html: 'html',
    css: 'css',
    json: 'json',
    image: 'image',
    svg: 'svg',
    audio: 'audio',
    video: 'video',
    pdf: 'pdf',
    table: 'csv',
    shell: 'shell',
    config: 'ini',
    binary: 'binary',
    text: 'text'
};
export function createFileKindSvg(kind, extraClass = 'ft-icon') {
    const iconId = KIND_TO_ICON_ID[kind] || 'text';
    const svg = el('svg', {
        class: `${extraClass} ft-glyph ft-${kind} ft-icon-${iconId}`,
        viewBox: '0 0 24 24',
        'data-file-icon': iconId,
        'aria-hidden': 'true'
    });
    renderIconGlyph(svg, iconId);
    return svg;
}

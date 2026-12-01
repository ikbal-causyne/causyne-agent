const SVG_NS = 'http://www.w3.org/2000/svg';

export type FileKind =
  | 'folder'
  | 'folder-open'
  | 'code'
  | 'markdown'
  | 'html'
  | 'css'
  | 'json'
  | 'image'
  | 'svg'
  | 'pdf'
  | 'table'
  | 'shell'
  | 'config'
  | 'binary'
  | 'text';

const CODE_EXTS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs',
  'py', 'pyw', 'pyi', 'rb', 'go', 'rs', 'java', 'kt', 'kts',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hh', 'hpp', 'cs', 'swift', 'php',
  'lua', 'r', 'jl', 'dart', 'scala', 'clj', 'ex', 'exs', 'hs',
  'sql', 'graphql', 'gql', 'proto', 'vue', 'svelte', 'zig', 'nim'
]);

const CONFIG_EXTS = new Set([
  'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'properties', 'env', 'xml', 'plist', 'hcl', 'tf', 'lock'
]);

const SHELL_EXTS = new Set(['sh', 'bash', 'zsh', 'fish', 'bat', 'cmd', 'ps1']);

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico']);

const TABLE_EXTS = new Set(['csv', 'tsv']);

const BINARY_EXTS = new Set([
  'mp4', 'mov', 'avi', 'mkv', 'webm', 'flv', 'wmv', 'm4v',
  'mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac', 'wma', 'opus',
  'zip', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar', 'tar', 'jar',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'pages', 'numbers',
  'exe', 'dll', 'so', 'dylib', 'bin', 'o', 'class', 'pyc', 'wasm',
  'ttf', 'otf', 'woff', 'woff2', 'eot',
  'dmg', 'iso', 'img', 'sqlite', 'db',
  'psd', 'ai', 'sketch', 'tiff', 'tif', 'heic', 'heif', 'avif', 'blend'
]);

export function fileExtensionOf(filePath: string): string {
  const base = (filePath || '').split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot + 1).toLowerCase();
}

export function classifyFileKind(filePath: string, isDir = false, isExpanded = false): FileKind {
  if (isDir) return isExpanded ? 'folder-open' : 'folder';
  const base = ((filePath || '').split('/').pop() || '').toLowerCase();
  if (base === 'dockerfile' || base === 'makefile' || base === 'cmakelists.txt') return 'code';
  if (base.startsWith('.env')) return 'config';
  const ext = fileExtensionOf(filePath);
  if (ext === 'svg') return 'svg';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'markdown';
  if (ext === 'html' || ext === 'htm' || ext === 'xhtml') return 'html';
  if (ext === 'css' || ext === 'scss' || ext === 'less') return 'css';
  if (ext === 'json' || ext === 'jsonc' || ext === 'jsonl' || ext === 'ndjson' || ext === 'ipynb') return 'json';
  if (TABLE_EXTS.has(ext)) return 'table';
  if (SHELL_EXTS.has(ext)) return 'shell';
  if (CONFIG_EXTS.has(ext)) return 'config';
  if (CODE_EXTS.has(ext)) return 'code';
  if (BINARY_EXTS.has(ext)) return 'binary';
  return 'text';
}

export function isKnownUnpreviewableBinary(filePath: string): boolean {
  const ext = fileExtensionOf(filePath);
  return Boolean(ext && BINARY_EXTS.has(ext));
}

export function isImagePreviewPath(filePath: string): boolean {
  const ext = fileExtensionOf(filePath);
  return ext === 'svg' || IMAGE_EXTS.has(ext);
}

export function isPdfPreviewPath(filePath: string): boolean {
  return fileExtensionOf(filePath) === 'pdf';
}

export function isTablePreviewPath(filePath: string): boolean {
  return TABLE_EXTS.has(fileExtensionOf(filePath));
}

export function isMarkdownPreviewPath(filePath: string): boolean {
  const ext = fileExtensionOf(filePath);
  return ext === 'md' || ext === 'markdown' || ext === 'mdx';
}

export function isCodeHighlightPath(filePath: string): boolean {
  const kind = classifyFileKind(filePath, false);
  return kind === 'code' || kind === 'html' || kind === 'css' || kind === 'json'
    || kind === 'shell' || kind === 'config' || kind === 'svg' || kind === 'markdown' || kind === 'table';
}

export function languageLabelForPath(filePath: string): string {
  const ext = fileExtensionOf(filePath);
  const map: Record<string, string> = {
    ts: 'TypeScript', tsx: 'TSX', mts: 'TypeScript', cts: 'TypeScript',
    js: 'JavaScript', jsx: 'JSX', mjs: 'JavaScript', cjs: 'JavaScript',
    py: 'Python', rs: 'Rust', go: 'Go', java: 'Java', kt: 'Kotlin',
    c: 'C', h: 'C/C++', cpp: 'C++', cc: 'C++', hpp: 'C++', cs: 'C#', swift: 'Swift',
    rb: 'Ruby', php: 'PHP', sql: 'SQL', sh: 'Shell', bash: 'Bash', zsh: 'Zsh',
    json: 'JSON', jsonl: 'JSONL', yaml: 'YAML', yml: 'YAML', toml: 'TOML',
    md: 'Markdown', markdown: 'Markdown', html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'SCSS',
    svg: 'SVG', xml: 'XML', csv: 'CSV', tsv: 'TSV', pdf: 'PDF'
  };
  return map[ext] || (ext ? ext.toUpperCase() : 'Plain Text');
}

function el(tag: string, attrs: Record<string, string>): SVGElement {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

export function createFileKindSvg(kind: FileKind, extraClass = 'ft-icon'): SVGSVGElement {
  const svg = el('svg', {
    class: `${extraClass} ft-${kind}`,
    viewBox: '0 0 24 24',
    'aria-hidden': 'true'
  }) as SVGSVGElement;

  if (kind === 'folder') {
    svg.appendChild(el('path', { d: 'M3 7a2 2 0 0 1 2-2h4.6l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z' }));
  } else if (kind === 'folder-open') {
    svg.appendChild(el('path', { d: 'M3 7a2 2 0 0 1 2-2h4.5l2 2H19a2 2 0 0 1 2 2v1H5.5a2 2 0 0 0-1.9 1.37L3 14Z' }));
    svg.appendChild(el('path', { d: 'M3 18.5 5.2 11a1.5 1.5 0 0 1 1.44-1h14.1a1.2 1.2 0 0 1 1.15 1.54L19.8 18.5a1.5 1.5 0 0 1-1.44 1H4.4A1.4 1.4 0 0 1 3 18.5Z' }));
  } else if (kind === 'image' || kind === 'svg') {
    svg.appendChild(el('rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }));
    svg.appendChild(el('circle', { cx: '8.5', cy: '9.5', r: '1.5' }));
    svg.appendChild(el('polyline', { points: '21 15 16 10 5 20' }));
  } else if (kind === 'pdf') {
    svg.appendChild(el('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }));
    svg.appendChild(el('polyline', { points: '14 2 14 8 20 8' }));
    svg.appendChild(el('path', { d: 'M8 15h8M8 12h5' }));
  } else if (kind === 'table') {
    svg.appendChild(el('rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }));
    svg.appendChild(el('line', { x1: '3', y1: '10', x2: '21', y2: '10' }));
    svg.appendChild(el('line', { x1: '9', y1: '4', x2: '9', y2: '20' }));
    svg.appendChild(el('line', { x1: '15', y1: '4', x2: '15', y2: '20' }));
  } else if (kind === 'code' || kind === 'html' || kind === 'css') {
    svg.appendChild(el('polyline', { points: '8 8 3 12 8 16' }));
    svg.appendChild(el('polyline', { points: '16 8 21 12 16 16' }));
    svg.appendChild(el('line', { x1: '14', y1: '5', x2: '10', y2: '19' }));
  } else if (kind === 'json' || kind === 'config') {
    svg.appendChild(el('path', { d: 'M8 4a2 2 0 0 0-2 2v3.5a2 2 0 0 1-1.5 1.9L4 12l.5.6A2 2 0 0 1 6 14.5V18a2 2 0 0 0 2 2' }));
    svg.appendChild(el('path', { d: 'M16 4a2 2 0 0 1 2 2v3.5a2 2 0 0 0 1.5 1.9l.5.6-.5.6a2 2 0 0 0-1.5 1.9V18a2 2 0 0 1-2 2' }));
  } else if (kind === 'shell') {
    svg.appendChild(el('polyline', { points: '4 17 10 11 4 5' }));
    svg.appendChild(el('line', { x1: '12', y1: '19', x2: '20', y2: '19' }));
  } else if (kind === 'markdown') {
    svg.appendChild(el('rect', { x: '3', y: '5', width: '18', height: '14', rx: '2' }));
    svg.appendChild(el('path', { d: 'M7 15V9l3 3.5L13 9v6' }));
    svg.appendChild(el('path', { d: 'M17 9v6m0 0-2-2m2 2 2-2' }));
  } else if (kind === 'binary') {
    svg.appendChild(el('path', { d: 'M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z' }));
    svg.appendChild(el('polyline', { points: '3.3 7 12 12 20.7 7' }));
    svg.appendChild(el('line', { x1: '12', y1: '22', x2: '12', y2: '12' }));
  } else {
    svg.appendChild(el('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }));
    svg.appendChild(el('polyline', { points: '14 2 14 8 20 8' }));
    svg.appendChild(el('line', { x1: '8', y1: '13', x2: '16', y2: '13' }));
    svg.appendChild(el('line', { x1: '8', y1: '17', x2: '13', y2: '17' }));
  }

  return svg;
}

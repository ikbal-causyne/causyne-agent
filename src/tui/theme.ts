// Terminal theme — colour that adapts instead of assuming.
//
// The CLI used hardcoded \x1b[36m-style escapes everywhere. That assumes a dark
// background, assumes colour is wanted, and assumes the terminal supports it.
// On a light terminal the "muted grey" comments were nearly invisible; piped
// into a file or a CI log, every line carried escape bytes.
//
// This module answers three questions once, at import: may we colour at all,
// how many colours, and is the background light or dark. Everything else in the
// TUI asks for a SEMANTIC role (accent, danger, muted) and gets whatever that
// resolves to here.
//
// Pure Node: no dependency, no shell. Readable by construction.

import os from 'os';
import { getEngineFrames, getEngineFrame } from './engineSpinner.js';

export type RgbTuple = readonly [number, number, number];

export interface GlyphSet {
  arrow: string;
  check: string;
  cross: string;
  dot: string;
  bullet: string;
  spinner: readonly string[];
  hLine: string;
  vLine: string;
  corner: string;
  tee: string;
  ellipsis: string;
  bar: string;
  step: string;
  skill: string;
  sparkle: string;
  diamond: string;
  warnMark: string;
  barHeavy: string;
  topLeft: string;
  topRight: string;
  bottomLeft: string;
  bottomRight: string;
  block?: string;
  shadeLight?: string;
}

// ---------------------------------------------------------------------------
// Capability detection
// ---------------------------------------------------------------------------

function detectColorSupport(): number {
  // https://no-color.org — an explicit user opt-out beats every heuristic.
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return 0;
  if (process.env.CAUSYNE_NO_COLOR === '1') return 0;

  const forced = process.env.FORCE_COLOR;
  if (forced === '0') return 0;
  if (forced === '1') return 16;
  if (forced === '2') return 256;
  if (forced === '3') return 16777216;

  // Not a terminal: piped to a file, a pager or a CI log. Escapes there are
  // noise at best and corrupt parsing at worst.
  if (!process.stdout.isTTY) return 0;
  if (process.env.TERM === 'dumb') return 0;

  const colorterm = String(process.env.COLORTERM || '').toLowerCase();
  if (colorterm === 'truecolor' || colorterm === '24bit') return 16777216;

  const term = String(process.env.TERM || '');
  if (/-256(color)?$/i.test(term)) return 256;
  if (/^(screen|xterm|vt100|vt220|rxvt|color|ansi|cygwin|linux)/i.test(term)) return 16;

  // Windows Terminal and modern conhost handle truecolor; older ones do not.
  if (os.platform() === 'win32') return 256;
  return 16;
}

/**
 * Is the terminal background light?
 *
 * COLORFGBG is set by several terminals as "foreground;background" in xterm
 * palette indices. It is the only broadly available signal that does not
 * require querying the terminal and parsing an escape reply, which would mean
 * writing to stdout during startup.
 */
function detectLightBackground(): boolean {
  const explicit = String(process.env.CAUSYNE_THEME || '').toLowerCase();
  if (explicit === 'light') return true;
  if (explicit === 'dark') return false;

  const colorfgbg = process.env.COLORFGBG;
  if (colorfgbg && colorfgbg.length <= 64) {
    const parts = colorfgbg.split(';');
    const lastPart = parts[parts.length - 1];
    const background = lastPart !== undefined ? parseInt(lastPart, 10) : Number.NaN;
    if (Number.isFinite(background)) {
      // 7 and 15 are the light greys/white of the base 16; 232-255 is the
      // greyscale ramp, where the upper half reads as a light background.
      if (background <= 15) return background === 7 || background === 15;
      if (background >= 232) return background >= 244;
    }
  }
  return false; // dark is the safer default: most developer terminals are dark
}

export const COLOR_DEPTH: number = detectColorSupport();
export const IS_LIGHT: boolean = detectLightBackground();
export const HAS_COLOR: boolean = COLOR_DEPTH > 0;

// Unicode box drawing is not safe everywhere — Windows code pages and some CI
// runners mangle it. One flag decides, so every renderer stays consistent.
export const HAS_UNICODE: boolean = HAS_COLOR
  && process.env.CAUSYNE_ASCII !== '1'
  && (os.platform() !== 'win32' || Boolean(process.env.WT_SESSION));

// ---------------------------------------------------------------------------
// Palette
// ---------------------------------------------------------------------------

// Roles, not colours. A caller asking for `danger` should never care whether
// that is truecolor crimson or plain ANSI red.
const DARK_PALETTE: Record<string, RgbTuple> = {
  // Causyne brand palette from the canonical site/logo reference:
  // signal #b6e06f, text #e9edf2, muted #8d96a4, line #272c35,
  // panel #161920 and background #0f1115.
  accent:  [182, 224, 111],
  agent:   [182, 224, 111],
  user:    [154, 199,  86],
  success: [182, 224, 111],
  warn:    [230, 190,  90],
  danger:  [235, 110, 110],
  muted:   [141, 150, 164],
  ink:     [233, 237, 242],
  rule:    [ 39,  44,  53],
  // The scroll rail uses a deliberately darker brand green than the accent.
  //
  // The rail is orientation, not information you act on — it says where you are
  // while you read something else, so it must be legible without competing with
  // the transcript for attention. Dark enough to recede, while remaining part
  // of the same graphite-and-signal-green visual system as the rest of the CLI.
  scroll:  [ 99, 125,  63],
  // Background roles. opencode fills its input surface with theme
  // backgroundElement and marks it with a left border in the agent's colour
  // (component/prompt/index.tsx: border={["left"]} + backgroundColor). These are
  // that fill: one step off the terminal's own background, never a block of
  // colour that fights the text sitting on it.
  surface:  [ 22,  25,  32],
  surfaceHi:[ 27,  31,  39]
};

const LIGHT_PALETTE: Record<string, RgbTuple> = {
  accent:  [ 91, 130,  29],
  agent:   [ 91, 130,  29],
  user:    [ 74, 112,  26],
  success: [ 74, 112,  26],
  warn:    [155, 110,   0],
  danger:  [185,  40,  40],
  muted:   [105, 112, 123],
  ink:     [ 58,  63,  71],
  rule:    [198, 203, 211],
  scroll:  [ 91, 130,  29],
  surface:  [242, 244, 247],
  surfaceHi:[232, 235, 240]
};

// Fallback for 16-colour terminals: the closest base ANSI code per role.
const BASIC_CODES: Record<string, number> = {
  accent: 92, agent: 92, user: 32, success: 92,
  warn: 33, danger: 31, muted: 90, ink: 39, rule: 90,
  scroll: 32,
  surface: 39, surfaceHi: 39
};

const PALETTE: Record<string, RgbTuple> = IS_LIGHT ? LIGHT_PALETTE : DARK_PALETTE;

function rgbTo256(r: number, g: number, b: number): number {
  // Greyscale ramp first — it is far more accurate for the muted/rule roles
  // than the 6×6×6 cube, which has coarse steps near grey.
  if (Math.abs(r - g) < 12 && Math.abs(g - b) < 12) {
    const level = Math.round(((r + g + b) / 3 - 8) / 247 * 24);
    return 232 + Math.max(0, Math.min(23, level));
  }
  const scale = (value: number): number => Math.round(value / 255 * 5);
  return 16 + 36 * scale(r) + 6 * scale(g) + scale(b);
}

/** Open the escape sequence for a role, or '' when colour is off. */
function open(role: string): string {
  if (!HAS_COLOR || typeof role !== 'string' || !Object.hasOwn(PALETTE, role)) return '';
  const rgb = PALETTE[role];
  if (!rgb) return '';
  if (COLOR_DEPTH >= 16777216) return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  if (COLOR_DEPTH >= 256) return `\x1b[38;5;${rgbTo256(rgb[0], rgb[1], rgb[2])}m`;
  const basic = Object.hasOwn(BASIC_CODES, role) ? (BASIC_CODES[role] ?? 39) : 39;
  return `\x1b[${basic}m`;
}

const RESET = '\x1b[0m';

/** Paint `text` in a semantic role. A no-op when colour is unavailable. */
export function paint(role: string, text: unknown): string {
  const prefix = open(role);
  return prefix ? `${prefix}${String(text)}${RESET}` : String(text);
}

export function bold(text: unknown): string {
  return HAS_COLOR ? `\x1b[1m${String(text)}${RESET}` : String(text);
}

export function dim(text: unknown): string {
  return HAS_COLOR ? `\x1b[2m${String(text)}${RESET}` : String(text);
}

/**
 * Paint a BACKGROUND in a semantic role.
 *
 * The companion to paint(). opencode gives its input surface and each user
 * message a filled background plus a left border, which is what makes them read
 * as blocks rather than as more lines of shell output. This is that fill.
 *
 * Two deliberate degradations:
 *  * no colour at all → returns the text untouched, so NO_COLOR still gets a
 *    clean transcript and the left bar alone carries the block;
 *  * 16-colour terminals → also untouched, because the only greys available
 *    there are black and bright-black, and a slab of either behind body text is
 *    less readable than no fill.
 *
 * The caller pads the text to the block width BEFORE calling: a background only
 * reads as a surface if it extends past the last character.
 */
export function openFill(role: string): string {
  if (!HAS_COLOR || typeof role !== 'string' || !Object.hasOwn(PALETTE, role)) return '';
  const rgb = PALETTE[role];
  if (!rgb) return '';
  if (COLOR_DEPTH >= 16777216) return `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  if (COLOR_DEPTH >= 256) return `\x1b[48;5;${rgbTo256(rgb[0], rgb[1], rgb[2])}m`;
  return '';
}

export function fill(role: string, text: unknown): string {
  const openSeq = openFill(role);
  if (!openSeq) return String(text);

  // Re-open the background after every reset inside the text.
  //
  // THIS is why the box did not look like a box. paint() and dim() each close
  // with \x1b[0m, and \x1b[0m resets EVERY attribute — including the background
  // this function just set. So the fill survived only as far as the first
  // styled word: on a 99-column row the model line was filled for 6 columns and
  // bare for the other 93, and the "surface" read as a stray highlight.
  //
  // Re-establishing the background immediately after each reset costs a few
  // bytes per row and makes the fill continuous whatever the caller styled.
  const body = String(text).split(RESET).join(RESET + openSeq);
  return `${openSeq}${body}${RESET}`;
}

/** A filled badge — used for risk banners, where a fill reads faster than text. */
export function badge(role: string, text: unknown): string {
  const value = text == null ? '' : String(text);
  const rgb = typeof role === 'string' && Object.prototype.hasOwnProperty.call(PALETTE, role)
    ? PALETTE[role]
    : null;
  if (!HAS_COLOR || !rgb) return `[${value}]`;
  const label = ` ${value} `;
  if (COLOR_DEPTH >= 16777216) {
    return `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m\x1b[38;2;16;16;20m\x1b[1m${label}${RESET}`;
  }
  if (COLOR_DEPTH >= 256) {
    return `\x1b[48;5;${rgbTo256(rgb[0], rgb[1], rgb[2])}m\x1b[30m\x1b[1m${label}${RESET}`;
  }
  const basicCode = Object.prototype.hasOwnProperty.call(BASIC_CODES, role) ? (BASIC_CODES[role] ?? 39) : 39;
  return `\x1b[${basicCode + 10}m\x1b[30m${label}${RESET}`;
}

/** Glyph set, degrading to ASCII where Unicode is unsafe. */
export const GLYPHS: GlyphSet = HAS_UNICODE
  ? {
      arrow: '▸', check: '✓', cross: '✕', dot: '·', bullet: '•',
      spinner: getEngineFrames({ unicode: true }),
      hLine: '─', vLine: '│', corner: '└', tee: '├', ellipsis: '…',
      // The left accent bar of a block. Uses box-drawing heavy vertical ('┃')
      // so it joins seamlessly from row to row without font line-height leading gaps.
      bar: '┃', step: '▪',
      // Clean icon glyphs for skills and status indicators (no color emoticons).
      skill: '✦', sparkle: '✦', diamond: '◆',
      // The permission marker. opencode shows a warning triangle and NO risk
      // word — the level is internal plumbing, and printing 'DANGEROUS' at
      // someone just makes them numb to it. Colour still carries the tier.
      warnMark: '△',
      // A CONTINUOUS thick rule, for the one place that needs the eye to read a
      // single unbroken edge: the input box. `▌` is a half BLOCK — it does not
      // fill the cell's full height in most terminal fonts, so a column of them
      // comes out as ragged stubs with gaps nobody chose. `┃` is box-drawing
      // heavy vertical, which is drawn to join between rows.
      barHeavy: '┃',
      // Rounded panel corners, for the session header.
      topLeft: '╭', topRight: '╮', bottomLeft: '╰', bottomRight: '╯'
    }
  : {
      arrow: '>', check: 'v', cross: 'x', dot: '.', bullet: '*',
      spinner: getEngineFrames({ unicode: false }),
      hLine: '-', vLine: '|', corner: '`', tee: '+', ellipsis: '...',
      bar: '|', step: '*',
      skill: '*', sparkle: '*', diamond: '*',
      warnMark: '!',
      barHeavy: '|',
      topLeft: '+', topRight: '+', bottomLeft: '+', bottomRight: '+'
    };

/**
 * Does the terminal turn OSC 8 sequences into clickable links?
 *
 * Deliberately an allowlist. A terminal that does not understand OSC 8 mostly
 * ignores it, but some older ones print the URL as literal text in the middle
 * of a line — so a wrong guess here is visible corruption, and the cost of
 * guessing "no" is only that a path is not clickable.
 */
function detectHyperlinkSupport(): boolean {
  if (!HAS_COLOR) return false;                      // piped, or colour opted out
  if (process.env.CAUSYNE_NO_LINKS === '1') return false;
  if (process.env.TERM_PROGRAM === 'Apple_Terminal') return false; // no OSC 8 support

  return Boolean(
    process.env.WT_SESSION ||                        // Windows Terminal
    process.env.KITTY_WINDOW_ID ||
    process.env.VTE_VERSION ||                       // GNOME Terminal, Tilix
    process.env.WEZTERM_PANE ||
    ['iTerm.app', 'WezTerm', 'ghostty', 'vscode', 'Hyper'].includes(String(process.env.TERM_PROGRAM || ''))
  );
}

export const HAS_HYPERLINKS: boolean = detectHyperlinkSupport();

/**
 * Wrap `text` as a clickable link to `url`.
 *
 * ONLY for URLs this process builds itself — a workspace file path, a spill
 * file. Never for a URL taken from tool output or from a model reply: OSC 8 is
 * an escape sequence, and emitting one on behalf of untrusted content is the
 * injection that src/tui/text.js sanitize() exists to prevent.
 *
 * For a URL that DID come from a model reply, use safeLink() below, which
 * rebuilds the URL from a parsed object instead of trusting the string.
 */
export function link(text: unknown, url: unknown): string {
  if (!HAS_HYPERLINKS) return String(text);
  const rawUrl = String(url ?? '');
  // eslint-disable-next-line no-control-regex
  if (!rawUrl || rawUrl.length > 4096 || /[\x00-\x1f\x7f-\x9f]/.test(rawUrl)) return String(text);
  return `\x1b]8;;${rawUrl}\x1b\\${String(text)}\x1b]8;;\x1b\\`;
}

/**
 * A link for a URL that came from a model reply or from tool output.
 *
 * The rule above still holds: OSC 8 is an escape sequence, and passing
 * untrusted text into one is an injection. The way to publish a link anyway is
 * not to trust the string — it is to stop treating it as a string. The URL is
 * parsed, rejected unless it is plain http/https, and then RE-SERIALISED from
 * the parsed object through encodeURI, so what reaches the terminal is a URL
 * this process constructed. A payload carrying \x1b, \x07, an OSC terminator or
 * a `javascript:` scheme cannot survive that round trip, and gets printed as
 * ordinary text instead.
 *
 * Returns the plain text unchanged whenever the URL does not clear the bar.
 */
export function safeLink(text: unknown, url: unknown): string {
  if (!HAS_HYPERLINKS) return String(text);

  const raw = String(url || '');
  // 2048 is the practical URL ceiling; beyond it this is a payload, not a link.
  if (raw.length === 0 || raw.length > 2048) return String(text);
  // Any C0/DEL/C1 control byte disqualifies the string before it is even parsed.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f-\x9f]/.test(raw)) return String(text);

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return String(text);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return String(text);
  if (!parsed.hostname) return String(text);

  // Built from the PARSED URL (already RFC 3986 percent-encoded; never double-encode via encodeURI).
  // eslint-disable-next-line no-control-regex
  const safeUrl = parsed.href.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  return `\x1b]8;;${safeUrl}\x1b\\${String(text)}\x1b]8;;\x1b\\`;
}

/** A file path as a clickable file:// link, absolute as OSC 8 requires. */
export function fileLink(text: unknown, absolutePath: unknown): string {
  const pathText = typeof absolutePath === 'string' ? absolutePath : '';
  // eslint-disable-next-line no-control-regex
  if (!HAS_HYPERLINKS || !pathText || /[\x00-\x1f\x7f-\x9f]/.test(pathText)) return String(text);
  const normalized = pathText.replace(/\\/g, '/');
  const isAbsolutePath = normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized);
  if (!isAbsolutePath) return String(text);
  const urlPath = normalized.startsWith('/') ? normalized : '/' + normalized;
  const encodedPath = urlPath
    .split('/')
    .map((segment, index) => (index === 1 && /^[a-zA-Z]:$/.test(segment) ? segment : encodeURIComponent(segment)))
    .join('/');
  return link(text, 'file://' + encodedPath);
}

/**
 * The terminal's ACTUAL width. Chrome fills it.
 *
 * This used to clamp to 120. Stretching a window to 220 columns therefore left
 * 101 of them empty: the input box, its fill and the footer all stopped dead
 * two thirds of the way across while the terminal carried on. A hardcoded
 * ceiling cannot follow a window the user is resizing, and the whole point of
 * the box is that it is the surface they are typing into.
 */
export function terminalWidth(): number {
  const raw = Number.isFinite(process.stdout.columns) && process.stdout.columns > 0
    ? Math.floor(process.stdout.columns)
    : 80;
  return Math.max(40, raw);
}

/**
 * The widest a line of PROSE may be, given the space available.
 *
 * Chrome and text want opposite things from a wide terminal. A box should fill
 * it; a paragraph should not — 200 characters per line is genuinely hard to
 * read, because the eye loses the return sweep. Typographic practice puts the
 * comfortable range at 45-75 characters and the outer limit near 100, which is
 * exactly what native-skills/design/type-scale-and-hierarchy tells the agent to
 * do for anyone else's interface.
 *
 * Expressed as a share of the width rather than a fixed number, so it still
 * responds to the terminal instead of pinning at one value.
 */
export const READABLE_MAX = 100;

export function readableWidth(available: number = terminalWidth()): number {
  const width = Number.isFinite(available) ? Math.floor(available) : terminalWidth();
  return Math.max(40, Math.min(width, READABLE_MAX));
}

export { getEngineFrames, getEngineFrame };

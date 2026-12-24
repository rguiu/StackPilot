// Display-width helpers that understand ANSI SGR sequences. The full-screen
// TUI composes every row to an exact column count, so measuring and slicing
// text by *visible* width (not code units) is load-bearing: a stray escape
// sequence or a wide CJK glyph otherwise shifts the sidebar and corrupts the
// whole frame. Pure — no I/O — so the layout can be unit-tested headlessly.

// CSI, OSC and single-character ESC sequences (mirrors screen.ts).
// eslint-disable-next-line no-control-regex -- matching raw ESC bytes is the point
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-_])/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

// 0 for combining marks / zero-width, 2 for East Asian wide + emoji, else 1.
export function charWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    cp === 0x2060 ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f004 && cp <= 0x1f0cf) ||
    (cp >= 0x1f18e && cp <= 0x1f18e) ||
    (cp >= 0x1f191 && cp <= 0x1f19a) ||
    (cp >= 0x1f200 && cp <= 0x1f2ff) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f7e0 && cp <= 0x1f7eb) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa70 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function visibleWidth(s: string): number {
  const plain = stripAnsi(s);
  let width = 0;
  for (const ch of plain) {
    width += charWidth(ch.codePointAt(0) ?? 0);
  }
  return width;
}

export function isWideChar(ch: string): boolean {
  return charWidth(ch.codePointAt(0) ?? 0) === 2;
}

interface Piece {
  raw: string;
  width: number;
  ansi: boolean;
}

// Split into ANSI sequences and single (code point) glyphs with widths.
function tokenize(s: string): Piece[] {
  const out: Piece[] = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\x1b") {
      ANSI.lastIndex = i;
      const m = ANSI.exec(s);
      if (m && m.index === i) {
        out.push({ raw: m[0], width: 0, ansi: true });
        i += m[0].length;
        continue;
      }
    }
    const cp = s.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    out.push({ raw: ch, width: charWidth(cp), ansi: false });
    i += ch.length;
  }
  return out;
}

const RESET = "\x1b[0m";

// Track which SGR sequences are still open so a line broken mid-span can
// re-apply its styling on the continuation.
function applySgr(open: string[], seq: string): void {
  if (!seq.endsWith("m")) return;
  const body = seq.slice(2, -1);
  if (body === "" || body === "0") {
    open.length = 0;
    return;
  }
  open.push(seq);
}

// Slice a line to at most `width` visible columns. Appends an ellipsis when
// text was dropped and `mark` is provided. Always leaves the terminal reset.
export function truncateVisible(
  s: string,
  width: number,
  mark: "" | "…" = "…",
): string {
  if (width <= 0) return "";
  const pieces = tokenize(s);
  let out = "";
  let used = 0;
  let truncated = false;
  const open: string[] = [];
  for (const p of pieces) {
    if (p.ansi) {
      out += p.raw;
      applySgr(open, p.raw);
      continue;
    }
    if (used + p.width > width) {
      truncated = true;
      break;
    }
    out += p.raw;
    used += p.width;
  }
  if (!truncated) return out;
  if (mark === "") {
    // Dropping the tail entirely: keep the row width exact via padding later,
    // but never leave a style dangling.
    return open.length > 0 ? out + RESET : out;
  }
  // Reserve one column for the ellipsis.
  let trimmed = "";
  let usedTrimmed = 0;
  const open2: string[] = [];
  for (const p of pieces) {
    if (p.ansi) {
      trimmed += p.raw;
      applySgr(open2, p.raw);
      continue;
    }
    if (usedTrimmed + p.width > Math.max(0, width - 1)) break;
    trimmed += p.raw;
    usedTrimmed += p.width;
  }
  return trimmed + mark + (open2.length > 0 ? RESET : "");
}

// Shorten a path-ish string from the *middle* so both the root hint and the
// leaf stay readable: ~/Projects/…/tui/app.ts
export function ellipsizeMiddle(s: string, width: number): string {
  const plain = stripAnsi(s);
  if (visibleWidth(plain) <= width) return s;
  if (width <= 1) return "…".slice(0, Math.max(0, width));
  const keep = width - 1;
  const headLen = Math.ceil(keep / 2);
  const tailLen = keep - headLen;
  const head = plain.slice(0, headLen);
  const tail = tailLen > 0 ? plain.slice(plain.length - tailLen) : "";
  return `${head}…${tail}`;
}

// Right-pad (or truncate) to exactly `width` visible columns.
export function padVisible(s: string, width: number): string {
  if (width <= 0) return "";
  const clipped = truncateVisible(s, width, "");
  const pad = width - visibleWidth(clipped);
  return pad > 0 ? clipped + " ".repeat(pad) : clipped;
}

// Left-pad with spaces, keeping the tail visible (used for right-aligned
// header/footer text).
export function padStartVisible(s: string, width: number): string {
  if (width <= 0) return "";
  let clipped = s;
  if (visibleWidth(s) > width) {
    // Keep the tail; walk backwards counting widths.
    const pieces = tokenize(s);
    let used = 0;
    let start = pieces.length;
    while (start > 0) {
      const p = pieces[start - 1];
      if (p === undefined) break;
      if (used + p.width > width) break;
      used += p.width;
      start -= 1;
    }
    clipped = pieces
      .slice(start)
      .map((p) => p.raw)
      .join("");
  }
  const pad = width - visibleWidth(clipped);
  return pad > 0 ? " ".repeat(pad) + clipped : clipped;
}

// Hard-wrap by visible width, never splitting an escape sequence or a wide
// glyph across the boundary. Returns at least one (possibly empty) line.
export function wrapVisible(s: string, width: number): string[] {
  if (width <= 0) return [""];
  const pieces = tokenize(s);
  const lines: string[] = [];
  let line = "";
  let used = 0;
  const open: string[] = [];

  const pushLine = (): void => {
    lines.push(open.length > 0 ? line + RESET : line);
    line = open.join("");
    used = 0;
  };

  for (const p of pieces) {
    if (p.ansi) {
      line += p.raw;
      applySgr(open, p.raw);
      continue;
    }
    if (p.width === 0) {
      line += p.raw;
      continue;
    }
    if (used + p.width > width) {
      pushLine();
    }
    line += p.raw;
    used += p.width;
  }
  lines.push(line);
  return lines;
}

// --- Word wrapping ---------------------------------------------------------

interface Chunk {
  pieces: Piece[];
  width: number;
  // A run of spaces: dropped at a line break, never starts a line.
  space: boolean;
}

// Group pieces into word / space runs. Escape sequences and zero-width marks
// stay attached to the run they precede, so a break can never strand them.
function chunkPieces(pieces: Piece[]): Chunk[] {
  const chunks: Chunk[] = [];
  let cur: Chunk | null = null;
  for (const p of pieces) {
    if (p.ansi || p.width === 0) {
      cur ??= { pieces: [], width: 0, space: false };
      cur.pieces.push(p);
      continue;
    }
    const space = p.raw === " " || p.raw === "\t";
    if (cur === null || cur.space !== space) {
      if (cur !== null) chunks.push(cur);
      cur = { pieces: [], width: 0, space };
    }
    cur.pieces.push(p);
    cur.width += p.width;
  }
  if (cur !== null) chunks.push(cur);
  return chunks;
}

// Columns of leading whitespace, so a continuation line of an indented block
// (list item, code fence) stays aligned instead of snapping back to column 0.
function leadingIndent(pieces: Piece[], width: number): number {
  let used = 0;
  for (const p of pieces) {
    if (p.ansi) continue;
    if (p.raw !== " " && p.raw !== "\t") break;
    used += p.width;
  }
  return Math.min(used, Math.max(0, width - 1));
}

// Drop the whitespace a break consumed. Escape sequences trailing the run are
// dropped with it; anything still open is closed by the caller's RESET.
function trimTrailingSpaces(parts: Piece[]): Piece[] {
  const kept: Piece[] = [];
  let pending: Piece[] = [];
  for (const p of parts) {
    if (p.ansi || p.width === 0) {
      pending.push(p);
      continue;
    }
    if (p.raw === " " || p.raw === "\t") {
      pending.push(p);
      continue;
    }
    kept.push(...pending, p);
    pending = [];
  }
  return pending.length > 0 ? kept : parts;
}

// Word-wrap by visible width: breaks between words, keeps indentation on
// continuation rows, and hard-splits a run longer than the width (a URL, a
// minified line) rather than dropping it. Styling survives the break.
export function wrapVisibleWords(s: string, width: number): string[] {
  if (width <= 0) return [""];
  const pieces = tokenize(s);
  if (pieces.length === 0) return [""];
  const chunks = chunkPieces(pieces);
  // Whitespace-only input is a blank line, not a line of indent.
  if (chunks.every((c) => c.space)) return [""];
  const indentWidth = leadingIndent(pieces, width);

  const lines: string[] = [];
  let line: Piece[] = [];
  let used = 0;
  // Hanging indent applied to every line, including the first: the original
  // leading run is re-created from `indentWidth` rather than from its pieces.
  let indent = indentWidth;
  // SGR sequences active at the start of the current line.
  let open: string[] = [];

  const emit = (parts: Piece[]): void => {
    const trimmed = trimTrailingSpaces(parts);
    let text = open.join("") + " ".repeat(indent);
    for (const p of trimmed) text += p.raw;
    if (open.length > 0) text += RESET;
    lines.push(text);
  };

  const advance = (parts: Piece[]): string[] => {
    const next = open.slice();
    for (const p of parts) if (p.ansi) applySgr(next, p.raw);
    return next;
  };

  const breakLine = (): void => {
    emit(line);
    open = advance(line);
    line = [];
    used = 0;
    indent = indentWidth;
  };

  for (const c of chunks) {
    if (c.space) {
      // Never begin a line with whitespace, never overflow with it either.
      if (used > 0 && indent + used + c.width <= width) {
        line.push(...c.pieces);
        used += c.width;
      }
      continue;
    }
    if (indent + used + c.width <= width) {
      line.push(...c.pieces);
      used += c.width;
      continue;
    }
    if (used > 0) breakLine();
    // The run alone is wider than the line: hard-split it glyph by glyph.
    for (const p of c.pieces) {
      if (p.ansi || p.width === 0) {
        line.push(p);
        continue;
      }
      if (used > 0 && indent + used + p.width > width) breakLine();
      line.push(p);
      used += p.width;
    }
  }
  emit(line);
  // A trailing space run can leave an empty tail; never return "" unless the
  // whole input was blank.
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

// Visible column of a character offset within a line (cursor placement).
export function widthUpTo(s: string, offset: number): number {
  return visibleWidth(s.slice(0, offset));
}

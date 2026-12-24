// Minimal line editor for the full-screen TUI.
//
// The old TUI leaned on readline's `question()`, which paints on the main
// screen and cannot coexist with the alternate screen. This is a small,
// dependency-free replacement: a pure reducer over keypress events plus the
// history ring, so every editing behaviour is unit-testable without a TTY.
//
// Multi-line paste
// ----------------
// Bracketed paste (DECSET 2004, enabled by Screen) makes the terminal wrap
// pasted text in ESC[200~ … ESC[201~; node's keypress emitter reports those as
// `paste-start` / `paste-end`. Without this, a pasted newline is
// indistinguishable from Enter and submits a half-finished prompt.
//
// Pasted blocks are held out of the buffer as an atomic placeholder token
// (U+E000 <id> U+E001) rendered as `[Pasted text #1 +11 lines]`, exactly like
// Claude Code / opencode. The token is expanded back to the real text on
// submit, so the model always receives the full paste.

export interface KeyPress {
  sequence?: string;
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

export interface PasteBlock {
  id: number;
  text: string;
  // Lines in the pasted text (1 for a single-line paste).
  lines: number;
}

export interface EditorState {
  buffer: string;
  // Code-unit offset into buffer.
  cursor: number;
  history: readonly string[];
  // -1 when not browsing; otherwise an index into history.
  historyIndex: number;
  // Buffer stashed while browsing history, restored on return.
  draft: string;
  pastes: readonly PasteBlock[];
  nextPasteId: number;
  // Non-null while a bracketed paste is streaming in.
  pasting: string | null;
}

export type EditorAction =
  | { type: "none" }
  | { type: "submit"; line: string }
  | { type: "exit" }
  | { type: "interrupt" }
  | { type: "tab" }
  | { type: "clear" }
  | { type: "redraw" };

export const MAX_HISTORY = 200;
// A single-line paste longer than this becomes a placeholder too.
export const INLINE_PASTE_MAX_CHARS = 300;

const TOKEN_OPEN = "\uE000";
const TOKEN_CLOSE = "\uE001";
const TOKEN_RE = /\uE000(\d+)\uE001/g;
const TOKEN_STICKY = /\uE000(\d+)\uE001/y;

export function createEditor(history: readonly string[] = []): EditorState {
  return {
    buffer: "",
    cursor: 0,
    history,
    historyIndex: -1,
    draft: "",
    pastes: [],
    nextPasteId: 1,
    pasting: null,
  };
}

const WORD_BREAK = /[\s/._-]/;

function prevWordStart(s: string, from: number): number {
  let i = from;
  while (i > 0 && WORD_BREAK.test(s[i - 1] ?? "")) i--;
  while (i > 0 && !WORD_BREAK.test(s[i - 1] ?? "")) i--;
  return i;
}

function nextWordEnd(s: string, from: number): number {
  let i = from;
  while (i < s.length && WORD_BREAK.test(s[i] ?? "")) i++;
  while (i < s.length && !WORD_BREAK.test(s[i] ?? "")) i++;
  return i;
}

interface Span {
  start: number;
  end: number;
}

function tokenSpans(buffer: string): Span[] {
  const spans: Span[] = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(buffer)) !== null) {
    spans.push({ start: m.index, end: m.index + m[0].length });
  }
  return spans;
}

// The placeholder immediately before `at`, if the cursor sits right after it.
function tokenEndingAt(buffer: string, at: number): Span | null {
  for (const span of tokenSpans(buffer)) {
    if (span.end === at) return span;
  }
  return null;
}

// The placeholder starting exactly at `at`, if any.
function tokenStartingAt(buffer: string, at: number): Span | null {
  for (const span of tokenSpans(buffer)) {
    if (span.start === at) return span;
  }
  return null;
}

function withBuffer(
  state: EditorState,
  buffer: string,
  cursor: number,
): EditorState {
  return {
    ...state,
    buffer,
    cursor,
    // Editing after recalling history turns it into a draft again.
    historyIndex: -1,
  };
}

function insertText(state: EditorState, text: string): EditorState {
  const buffer =
    state.buffer.slice(0, state.cursor) +
    text +
    state.buffer.slice(state.cursor);
  return withBuffer(state, buffer, state.cursor + text.length);
}

function isPrintable(key: KeyPress): boolean {
  if (key.ctrl || key.meta) return false;
  const seq = key.sequence;
  if (seq === undefined || seq.length === 0) return false;
  // Drop control characters (tab/esc/cr arrive as named keys anyway).
  // eslint-disable-next-line no-control-regex -- filtering control bytes is the point
  return !/[\x00-\x1f\x7f]/.test(seq);
}

// --- Paste blocks ----------------------------------------------------------

export function pasteLabel(block: PasteBlock): string {
  if (block.lines > 1) {
    return `[Pasted text #${block.id} +${block.lines - 1} lines]`;
  }
  return `[Pasted text #${block.id} · ${block.text.length} chars]`;
}

// Turn a finished paste into either inline text or a placeholder token.
export function insertPaste(state: EditorState, raw: string): EditorState {
  const text = raw.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (text.length === 0) return state;
  const lines = text.split("\n").length;
  if (lines <= 1 && text.length <= INLINE_PASTE_MAX_CHARS) {
    return insertText(state, text);
  }
  const id = state.nextPasteId;
  const token = `${TOKEN_OPEN}${id}${TOKEN_CLOSE}`;
  return {
    ...insertText(state, token),
    pastes: [...state.pastes, { id, text, lines }],
    nextPasteId: id + 1,
  };
}

// Buffer as the user sees it: placeholder tokens become their labels.
export function displayText(
  buffer: string,
  pastes: readonly PasteBlock[],
): string {
  let out = "";
  let i = 0;
  while (i < buffer.length) {
    TOKEN_STICKY.lastIndex = i;
    const m = TOKEN_STICKY.exec(buffer);
    if (m) {
      const block = pastes.find((p) => p.id === Number(m[1]));
      out += block ? pasteLabel(block) : m[0];
      i += m[0].length;
      continue;
    }
    const cp = buffer.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    out += ch;
    i += ch.length;
  }
  return out;
}

// Buffer with placeholders expanded back to the pasted text (what the model
// receives).
export function expandPastes(
  buffer: string,
  pastes: readonly PasteBlock[],
): string {
  return buffer.replace(TOKEN_RE, (whole, id: string) => {
    const block = pastes.find((p) => p.id === Number(id));
    return block ? block.text : whole;
  });
}

export function emptyEditor(state: EditorState): boolean {
  return state.buffer.length === 0;
}

// --- Key handling ----------------------------------------------------------

export function applyKey(
  state: EditorState,
  key: KeyPress,
): { state: EditorState; action: EditorAction } {
  const none: EditorAction = { type: "none" };
  const seq = key.sequence ?? "";
  const name = key.name;

  // Bracketed paste framing: collect raw characters, then insert them as one
  // unit. Newlines inside the paste never reach the submit path.
  if (name === "paste-start") {
    return { state: { ...state, pasting: "" }, action: none };
  }
  if (name === "paste-end") {
    if (state.pasting === null) return { state, action: none };
    const withPaste = insertPaste(state, state.pasting);
    return { state: { ...withPaste, pasting: null }, action: none };
  }
  if (state.pasting !== null) {
    return { state: { ...state, pasting: state.pasting + seq }, action: none };
  }

  // Ctrl/meta bindings first: several share a name with plain keys.
  if (key.ctrl) {
    switch (name) {
      case "c":
        if (state.buffer.length === 0)
          return { state, action: { type: "exit" } };
        return {
          state: {
            ...state,
            buffer: "",
            cursor: 0,
            historyIndex: -1,
            pastes: [],
            pasting: null,
          },
          action: { type: "clear" },
        };
      case "d":
        if (state.buffer.length === 0)
          return { state, action: { type: "exit" } };
        return { state, action: none };
      case "l":
        return { state, action: { type: "redraw" } };
      case "a":
        return { state: { ...state, cursor: 0 }, action: none };
      case "e":
        return {
          state: { ...state, cursor: state.buffer.length },
          action: none,
        };
      case "b":
        return { state: { ...state, cursor: moveLeft(state) }, action: none };
      case "f":
        return { state: { ...state, cursor: moveRight(state) }, action: none };
      case "u": {
        const buffer = state.buffer.slice(state.cursor);
        return { state: withBuffer(state, buffer, 0), action: none };
      }
      case "k": {
        const buffer = state.buffer.slice(0, state.cursor);
        return {
          state: withBuffer(state, buffer, buffer.length),
          action: none,
        };
      }
      case "w": {
        const start = prevWordStart(state.buffer, state.cursor);
        const buffer =
          state.buffer.slice(0, start) + state.buffer.slice(state.cursor);
        return { state: withBuffer(state, buffer, start), action: none };
      }
      default:
        return { state, action: none };
    }
  }

  if (key.meta) {
    if (name === "b") {
      return {
        state: { ...state, cursor: prevWordStart(state.buffer, state.cursor) },
        action: none,
      };
    }
    if (name === "f") {
      return {
        state: { ...state, cursor: nextWordEnd(state.buffer, state.cursor) },
        action: none,
      };
    }
    return { state, action: none };
  }

  switch (name) {
    // CR submits; a bare LF is a newline from a pasted block on terminals
    // without bracketed paste — insert it instead of running a half prompt.
    case "return": {
      if (state.buffer.trim().length === 0) {
        // An empty Enter is a no-op, like Claude Code's prompt.
        return { state, action: none };
      }
      const line = expandPastes(state.buffer, state.pastes);
      const lastHist = state.history[state.history.length - 1];
      const history =
        lastHist === line
          ? [...state.history]
          : [...state.history, line].slice(-MAX_HISTORY);
      return {
        state: {
          ...state,
          buffer: "",
          cursor: 0,
          history,
          historyIndex: -1,
          draft: "",
          pastes: [],
          pasting: null,
        },
        action: { type: "submit", line },
      };
    }
    case "enter":
      return { state: insertText(state, "\n"), action: none };
    case "escape":
      return { state, action: { type: "interrupt" } };
    case "tab":
      return { state, action: { type: "tab" } };
    case "backspace": {
      if (state.cursor === 0) return { state, action: none };
      const token = tokenEndingAt(state.buffer, state.cursor);
      if (token) {
        // A placeholder deletes as one unit.
        const buffer =
          state.buffer.slice(0, token.start) + state.buffer.slice(state.cursor);
        return { state: withBuffer(state, buffer, token.start), action: none };
      }
      const buffer =
        state.buffer.slice(0, state.cursor - 1) +
        state.buffer.slice(state.cursor);
      return {
        state: withBuffer(state, buffer, state.cursor - 1),
        action: none,
      };
    }
    case "delete": {
      if (state.cursor >= state.buffer.length) return { state, action: none };
      const token = tokenStartingAt(state.buffer, state.cursor);
      if (token) {
        const buffer =
          state.buffer.slice(0, token.start) + state.buffer.slice(token.end);
        return { state: withBuffer(state, buffer, token.start), action: none };
      }
      const buffer =
        state.buffer.slice(0, state.cursor) +
        state.buffer.slice(state.cursor + 1);
      return { state: withBuffer(state, buffer, state.cursor), action: none };
    }
    case "left":
      return { state: { ...state, cursor: moveLeft(state) }, action: none };
    case "right":
      return { state: { ...state, cursor: moveRight(state) }, action: none };
    case "home":
      return { state: { ...state, cursor: 0 }, action: none };
    case "end":
      return { state: { ...state, cursor: state.buffer.length }, action: none };
    case "up":
      return recallHistory(state, -1);
    case "down":
      return recallHistory(state, 1);
    default:
      break;
  }

  if (isPrintable(key)) {
    return { state: insertText(state, seq), action: none };
  }

  return { state, action: none };
}

function moveLeft(state: EditorState): number {
  if (state.cursor === 0) return 0;
  const token = tokenEndingAt(state.buffer, state.cursor);
  if (token) return token.start;
  return state.cursor - 1;
}

function moveRight(state: EditorState): number {
  if (state.cursor >= state.buffer.length) return state.buffer.length;
  const token = tokenStartingAt(state.buffer, state.cursor);
  if (token) return token.end;
  return state.cursor + 1;
}

function recallHistory(
  state: EditorState,
  direction: -1 | 1,
): { state: EditorState; action: EditorAction } {
  const none: EditorAction = { type: "none" };
  const last = state.history.length - 1;
  if (last < 0) return { state, action: none };

  if (state.historyIndex === -1) {
    if (direction === 1) return { state, action: none };
    const buffer = state.history[last] ?? "";
    return {
      state: {
        ...state,
        buffer,
        cursor: buffer.length,
        historyIndex: last,
        draft: state.buffer,
      },
      action: none,
    };
  }

  const next = state.historyIndex + direction;
  if (next < 0) {
    const buffer = state.history[0] ?? "";
    return {
      state: { ...state, buffer, cursor: buffer.length, historyIndex: 0 },
      action: none,
    };
  }
  if (next > last) {
    return {
      state: {
        ...state,
        buffer: state.draft,
        cursor: state.draft.length,
        historyIndex: -1,
      },
      action: none,
    };
  }
  const buffer = state.history[next] ?? "";
  return {
    state: { ...state, buffer, cursor: buffer.length, historyIndex: next },
    action: none,
  };
}

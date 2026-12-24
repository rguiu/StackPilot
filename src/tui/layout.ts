// Frame geometry and composition for the full-screen TUI.
//
// Layout (rows):
//   0                header bar  · brand · model · mode · session
//   1 .. n           transcript (left) │ sidebar (right)
//   n+1 .. rows-2    input box (grows 1..MAX_INPUT_ROWS for multi-line input)
//   rows-1           footer bar  · activity + key hints
//
// Pure: every row is returned as a string of exactly `cols` visible columns,
// so the painter only has to move the cursor and write.

import { dim, reverse } from "./ansi.js";
import { padVisible, visibleWidth, wrapVisible } from "./width.js";

export const MIN_COLS = 20;
export const MIN_ROWS = 6;
// Below this the sidebar is dropped: the transcript needs the columns more.
export const SIDEBAR_MIN_COLS = 76;
export const SIDEBAR_MIN_ROWS = 16;
export const SIDEBAR_MAX = 38;
export const SIDEBAR_MIN = 22;
// The input box grows with the buffer (pasted blocks, multi-line prompts) up
// to this many rows; beyond that it scrolls with the cursor.
export const MAX_INPUT_ROWS = 6;

export interface Layout {
  cols: number;
  rows: number;
  showSidebar: boolean;
  // Columns of transcript, excluding the separator column.
  mainWidth: number;
  // Total columns reserved on the right (content only, no separator).
  sidebarWidth: number;
  headerRow: number;
  mainTop: number;
  // Rows available to the transcript, before the input box grows.
  mainRows: number;
  // Columns the input box may use. Matches the transcript column, so a long
  // prompt wraps inside its own pane instead of running under the sidebar.
  inputWidth: number;
  inputRow: number;
  footerRow: number;
}

export function computeLayout(cols: number, rows: number): Layout {
  const c = Math.max(MIN_COLS, cols);
  const r = Math.max(MIN_ROWS, rows);
  const showSidebar = c >= SIDEBAR_MIN_COLS && r >= SIDEBAR_MIN_ROWS;
  const sidebarWidth = showSidebar
    ? Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(c * 0.26)))
    : 0;
  const mainWidth = c - (showSidebar ? sidebarWidth + 1 : 0);
  const headerRow = 0;
  const mainTop = 1;
  const inputRow = r - 2;
  const footerRow = r - 1;
  const mainRows = Math.max(1, inputRow - mainTop);
  return {
    cols: c,
    rows: r,
    showSidebar,
    mainWidth,
    sidebarWidth,
    headerRow,
    mainTop,
    mainRows,
    inputWidth: mainWidth,
    inputRow,
    footerRow,
  };
}

// Sidebar inner content width (one column of breathing room each side).
export function sidebarContentWidth(layout: Layout): number {
  return Math.max(0, layout.sidebarWidth - 2);
}

// --- Input box -------------------------------------------------------------

export interface InputView {
  // Rendered rows, prompt prefix already applied.
  lines: string[];
  // Cursor position relative to `lines`.
  cursorRow: number;
  cursorCol: number;
  height: number;
}

// Lay out the prompt buffer into rows. The buffer may contain real newlines
// (multi-line prompt, or a paste on a terminal without bracketed paste); rows
// grow upward from the footer and are capped at `maxRows`, scrolling with the
// cursor when the buffer is taller than the box.
export function layoutInput(
  input: string,
  cursor: number,
  cols: number,
  prompt: string,
  maxRows = MAX_INPUT_ROWS,
): InputView {
  const promptWidth = visibleWidth(prompt);
  const avail = Math.max(1, cols - promptWidth - 1);
  const clamped = Math.min(Math.max(0, cursor), input.length);

  const logical = input.split("\n");
  // Which logical line holds the cursor, and where inside it.
  const before = input.slice(0, clamped);
  const nlCount = (before.match(/\n/g) ?? []).length;
  const logicalIndex = Math.min(nlCount, logical.length - 1);
  const lineStart = clamped - (before.length - before.lastIndexOf("\n") - 1);
  const colInLine = clamped - lineStart;

  const wrapped = logical.map((line) => {
    const parts = wrapVisible(line, avail);
    return parts.length === 0 ? [""] : parts;
  });

  // Locate the cursor inside the cursor line's wrapped rows.
  const cursorLineRows = wrapped[logicalIndex] ?? [""];
  let cursorRowWithinLine = 0;
  let cursorColWithinRow = 0;
  let consumed = 0;
  for (let i = 0; i < cursorLineRows.length; i++) {
    const row = cursorLineRows[i] ?? "";
    const rowWidth = visibleWidth(row);
    if (colInLine <= consumed + row.length) {
      cursorRowWithinLine = i;
      cursorColWithinRow = visibleWidth(
        row.slice(0, Math.max(0, colInLine - consumed)),
      );
      break;
    }
    consumed += row.length;
    cursorRowWithinLine = i;
    cursorColWithinRow = rowWidth;
  }

  const rows: string[] = [];
  for (let i = 0; i < wrapped.length; i++) rows.push(...(wrapped[i] ?? [""]));
  const prefixRows = wrapped
    .slice(0, logicalIndex)
    .reduce((sum, w) => sum + w.length, 0);
  const cursorRow = prefixRows + cursorRowWithinLine;

  // Window the box around the cursor.
  const height = Math.min(Math.max(1, maxRows), Math.max(1, rows.length));
  let top = 0;
  if (rows.length > height) {
    top = Math.min(Math.max(0, cursorRow - height + 1), rows.length - height);
  }
  const visibleRows = rows.slice(top, top + height);
  while (visibleRows.length < height) visibleRows.push("");

  const lines = visibleRows.map((row, i) => {
    // The prompt sits on the first visible row; continuation rows are
    // indented to the same column so the box stays aligned when it scrolls.
    const prefix = i === 0 ? prompt : " ".repeat(promptWidth);
    return padVisible(`${prefix}${row}`, cols);
  });

  return {
    lines,
    cursorRow: cursorRow - top,
    cursorCol: Math.min(cols - 1, promptWidth + cursorColWithinRow),
    height,
  };
}

// --- Frame -----------------------------------------------------------------

export interface FrameParts {
  cols: number;
  rows: number;
  layout: Layout;
  headerLeft: string;
  headerRight: string;
  // Already wrapped to layout.mainWidth.
  main: readonly string[];
  // Already wrapped to sidebarContentWidth.
  sidebar: readonly string[];
  input: InputView;
  footerLeft: string;
  footerRight: string;
  showCursor: boolean;
}

export interface Frame {
  rows: string[];
  cursor: { row: number; col: number } | null;
}

// Two columns of text, one left-aligned and one right-aligned, padded to
// exactly `width`. The gap collapses gracefully when space runs out.
export function splitBar(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  const leftW = visibleWidth(left);
  const rightW = visibleWidth(right);
  const gap = width - leftW - rightW;
  if (gap >= 1) return `${left}${" ".repeat(gap)}${right}`;
  if (gap <= -1 && rightW > 0) {
    // Not enough room for both: give the left side what it needs and elide
    // the right side entirely rather than overlapping.
    return padVisible(left, width);
  }
  return padVisible(`${left}${right}`, width);
}

export function composeFrame(p: FrameParts): Frame {
  // The clamped geometry from computeLayout is authoritative: a caller can
  // hand us a 0x0 pty measurement and still get a sane, exact frame.
  const { layout } = p;
  const cols = layout.cols;
  const rows = layout.rows;
  const mainRows = Math.max(1, layout.mainRows - (p.input.height - 1));
  const out: string[] = [];

  // Header ---------------------------------------------------------------
  const header = splitBar(p.headerLeft, p.headerRight, cols);
  out.push(reverse(padVisible(header, cols)));

  // Body -----------------------------------------------------------------
  for (let i = 0; i < mainRows; i++) {
    const left = padVisible(p.main[i] ?? "", layout.mainWidth);
    if (!layout.showSidebar) {
      out.push(left);
      continue;
    }
    const sideText = p.sidebar[i] ?? "";
    const side = ` ${padVisible(sideText, sidebarContentWidth(layout))} `;
    out.push(`${left}${dim("│")}${side}`);
  }

  // Input ----------------------------------------------------------------
  // The box lives in the transcript column: a wrapped prompt stays inside the
  // pane and the sidebar rule keeps running beside it. Only the footer is
  // allowed to span the full width.
  const sideGutter = ` ${" ".repeat(Math.max(0, layout.sidebarWidth - 2))} `;
  for (const line of p.input.lines) {
    const left = padVisible(line, layout.mainWidth);
    out.push(
      layout.showSidebar
        ? `${left}${dim("│")}${sideGutter}`
        : padVisible(line, cols),
    );
  }

  // Footer ---------------------------------------------------------------
  out.push(dim(padVisible(splitBar(p.footerLeft, p.footerRight, cols), cols)));

  // Guarantee exactly `rows` rows even if a caller under-supplies.
  while (out.length < rows) out.push(" ".repeat(cols));
  out.length = rows;

  const cursor = p.showCursor
    ? {
        row: layout.mainTop + mainRows + p.input.cursorRow,
        col: Math.max(0, Math.min(layout.mainWidth - 1, p.input.cursorCol)),
      }
    : null;
  return { rows: out, cursor };
}

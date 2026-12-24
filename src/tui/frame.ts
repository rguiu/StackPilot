// Terminal painter for the full-screen TUI: alternate screen, cursor
// placement, resize handling and a per-row diff so an idle frame costs no
// writes at all.
//
// Every write happens inside a synchronized-output block (DECSET 2026), which
// supported terminals apply atomically — no tearing while the spinner ticks.
// Unsupported terminals ignore the sequence, and the row diff still keeps
// updates small.

import process from "node:process";
import type { Frame } from "./layout.js";

const ALT_ON = "\x1b[?1049h";
const ALT_OFF = "\x1b[?1049l";
const CURSOR_HIDE = "\x1b[?25l";
const CURSOR_SHOW = "\x1b[?25h";
const CLEAR = "\x1b[2J\x1b[H";
const SYNC_ON = "\x1b[?2026h";
const SYNC_OFF = "\x1b[?2026l";
// Bracketed paste: the terminal wraps pasted text in ESC[200~ … ESC[201~ so a
// pasted newline can never be mistaken for Enter. Also lets the editor show a
// placeholder instead of dumping a wall of text into the prompt.
const PASTE_ON = "\x1b[?2004h";
const PASTE_OFF = "\x1b[?2004l";

export interface ScreenSink {
  write(chunk: string): unknown;
  columns?: number;
  rows?: number;
}

export class Screen {
  private active = false;
  private prev: string[] = [];
  private prevCols = 0;
  private cursorVisible = false;
  private lastCursor = { row: -1, col: -1 };

  constructor(private readonly out: ScreenSink = process.stdout) {}

  // A pty can report 0 columns/rows before the first resize event; treat that
  // as "unknown" rather than composing a zero-sized frame.
  get cols(): number {
    const c = this.out.columns;
    return typeof c === "number" && c > 0 ? c : 80;
  }

  get rows(): number {
    const r = this.out.rows;
    return typeof r === "number" && r > 0 ? r : 24;
  }

  get isActive(): boolean {
    return this.active;
  }

  enter(): void {
    if (this.active) return;
    this.active = true;
    this.prev = [];
    this.prevCols = 0;
    this.out.write(ALT_ON + PASTE_ON + CURSOR_HIDE + CLEAR);
  }

  // Restore the user's scrollback and cursor. Safe to call twice.
  exit(): void {
    if (!this.active) return;
    this.active = false;
    this.out.write(PASTE_OFF + SYNC_ON + CURSOR_SHOW + ALT_OFF + SYNC_OFF);
    this.prev = [];
  }

  // Hand the terminal back temporarily (clack prompts, shell passthrough).
  suspend(): void {
    if (!this.active) return;
    this.out.write(PASTE_OFF + SYNC_ON + CURSOR_SHOW + ALT_OFF + SYNC_OFF);
    this.prev = [];
    this.prevCols = 0;
    this.active = false;
  }

  resume(): void {
    if (this.active) return;
    this.active = true;
    this.out.write(ALT_ON + PASTE_ON + CLEAR + CURSOR_HIDE);
    this.prev = [];
    this.prevCols = 0;
  }

  // Force the next draw to repaint every row.
  invalidate(): void {
    this.prev = [];
    this.prevCols = 0;
  }

  draw(frame: Frame): void {
    if (!this.active) return;
    const cols = this.cols;
    const full =
      this.prev.length !== frame.rows.length || this.prevCols !== cols;
    let buf = SYNC_ON;
    if (full) {
      buf += CLEAR;
      this.prev = [];
    }
    for (let i = 0; i < frame.rows.length; i++) {
      const row = frame.rows[i] ?? "";
      if (!full && this.prev[i] === row) continue;
      buf += `\x1b[${i + 1};1H`;
      buf += row;
    }
    if (frame.cursor) {
      const { row, col } = frame.cursor;
      if (
        !this.cursorVisible ||
        this.lastCursor.row !== row ||
        this.lastCursor.col !== col
      ) {
        buf += `\x1b[${row + 1};${col + 1}H`;
        if (!this.cursorVisible) buf += CURSOR_SHOW;
        this.cursorVisible = true;
        this.lastCursor = { row, col };
      }
    } else if (this.cursorVisible) {
      buf += CURSOR_HIDE;
      this.cursorVisible = false;
      this.lastCursor = { row: -1, col: -1 };
    }
    buf += SYNC_OFF;
    if (buf !== SYNC_ON + SYNC_OFF) this.out.write(buf);
    this.prev = frame.rows.slice();
    this.prevCols = cols;
  }
}

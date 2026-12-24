// Transcript buffer for the full-screen TUI.
//
// The old inline TUI wrote straight to stdout; a full-screen frame needs the
// scrollback as data so it can be wrapped to the main pane and re-drawn every
// tick. Logical lines keep their styling; they are wrapped to the current
// width lazily and only the last (streaming) line is re-wrapped when a delta
// arrives, so appending a token does not cost O(transcript).

import { normalizeNewlines } from "./screen.js";
import { wrapVisibleWords } from "./width.js";

const MAX_LOGICAL_LINES = 5000;
const TRIM_CHUNK = 1000;

export class TranscriptBuffer {
  private logical: string[] = [""];
  private wrapped: string[] = [""];
  private wrapWidth = 80;
  // Index of the first logical line not yet fully wrapped (the open line).
  private wrappedThrough = 0;
  // Offset in `wrapped` where the open logical line begins.
  private openStart = 0;

  setWidth(width: number): void {
    const w = Math.max(1, Math.floor(width));
    if (w === this.wrapWidth) return;
    this.wrapWidth = w;
    this.rebuild();
  }

  get width(): number {
    return this.wrapWidth;
  }

  // Total wrapped lines.
  get lineCount(): number {
    return this.wrapped.length;
  }

  get isEmpty(): boolean {
    return this.logical.length === 1 && this.logical[0] === "";
  }

  // Append a streaming chunk: the head joins the open line, the rest start
  // new lines.
  push(text: string): void {
    if (text.length === 0) return;
    const parts = normalizeNewlines(text).split("\n");
    const head = parts[0] ?? "";
    const last = this.logical.length - 1;
    this.logical[last] = (this.logical[last] ?? "") + head;
    for (let i = 1; i < parts.length; i++) {
      this.logical.push(parts[i] ?? "");
    }
    if (this.logical.length > MAX_LOGICAL_LINES) {
      this.logical.splice(0, TRIM_CHUNK);
      this.rebuild();
      return;
    }
    this.rewrapOpen();
  }

  // Append a complete block (multi-line, trailing newline optional). Unlike
  // push(), a block always starts on a fresh line: streaming deltas continue
  // the open line, blocks never share one.
  write(text: string): void {
    const body = normalizeNewlines(text).replace(/\n+$/, "");
    const last = this.logical[this.logical.length - 1] ?? "";
    if (last.length > 0) this.push("\n");
    this.push(body);
  }

  // One blank line, collapsed: never two in a row, never a leading one.
  blank(): void {
    const n = this.logical.length;
    const last = this.logical[n - 1] ?? "";
    if (last.length > 0) {
      this.push("\n\n");
      return;
    }
    const prev = this.logical[n - 2];
    // Empty transcript, or a blank gap is already there.
    if (prev === undefined || prev.length === 0) return;
    this.push("\n");
  }

  clear(): void {
    this.logical = [""];
    this.wrapped = [""];
    this.wrappedThrough = 0;
    this.openStart = 0;
  }

  // Last `count` wrapped lines, scrolled up by `scrollUp` lines from the end.
  visible(count: number, scrollUp = 0): string[] {
    if (count <= 0) return [];
    const total = this.wrapped.length;
    const end = Math.max(0, total - Math.max(0, scrollUp));
    const start = Math.max(0, end - count);
    const slice = this.wrapped.slice(start, end);
    while (slice.length < count) slice.push("");
    return slice;
  }

  // How many lines we can scroll up before hitting the top.
  maxScroll(viewRows: number): number {
    return Math.max(0, this.wrapped.length - viewRows);
  }

  private rebuild(): void {
    this.wrapped = [];
    this.wrappedThrough = 0;
    this.openStart = 0;
    this.rewrapOpen();
    // Everything but the open line is stable now.
    this.wrappedThrough = Math.max(0, this.logical.length - 1);
  }

  private rewrapOpen(): void {
    this.wrapped.length = this.openStart;
    for (let i = this.wrappedThrough; i < this.logical.length; i++) {
      if (i === this.logical.length - 1) this.openStart = this.wrapped.length;
      this.wrapped.push(
        ...wrapVisibleWords(this.logical[i] ?? "", this.wrapWidth),
      );
    }
    this.wrappedThrough = Math.max(0, this.logical.length - 1);
  }
}

// Multi-line prompt input for the REPL.
//
// readline's `question()` resolves on any Return, and readline offers no way to
// bind "insert a newline" — so before this, a prompt that needs two lines (a
// diff, a stack trace, a list of instructions) could not be composed at all,
// and pasting one submitted a truncated prompt. See
// docs/SESSION_REVIEW_2026-12-07.md §5.
//
// This does not take over the line editor: readline still owns editing, history
// and Tab, and still submits on Return. We only listen on the same keypress
// channel InterruptController and ModeController already use, notice that the
// Return that just fired was Alt+Enter, and keep collecting. Two ways to ask
// for a continuation:
//
//   Alt+Enter  (ESC+CR; Ctrl+J also works on terminals that send LF)
//   line ends with a backslash "\"   ← works everywhere, including piped input
//
// The backslash form is what makes this testable and scriptable, since it needs
// no modifier key at all.

import { emitKeypressEvents } from "node:readline";
import process from "node:process";
import type { Readable } from "node:stream";

export interface KeyLike {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

// True when this keypress means "newline, not submit". Terminals cannot
// distinguish Shift+Enter from a plain Enter (both send CR), so Alt+Enter and
// Ctrl+J are the portable bindings.
export function isContinuationKey(key: KeyLike | undefined): boolean {
  if (!key) return false;
  if (key.name === "return" && (key.meta === true || key.shift === true))
    return true;
  // Ctrl+J sends LF, which reads as "enter" with ctrl set.
  if (key.name === "enter") return true;
  if (key.name === "j" && key.ctrl === true) return true;
  return false;
}

// The modifier-free fallback: "foo \" + Return means "keep going".
export function hasTrailingBackslash(line: string): boolean {
  return line.trimEnd().endsWith("\\");
}

// Strips the continuation backslash (and the space before it, if the user
// padded it) so the sent text does not contain the marker.
export function stripContinuationMarker(line: string): string {
  const trimmed = line.trimEnd();
  if (!trimmed.endsWith("\\")) return line;
  // Drop the marker and the padding space people put before it.
  return trimmed.slice(0, -1).trimEnd();
}

// Collects "the Return that readline just processed was actually Alt+Enter" so
// the prompt loop can re-open the line instead of sending. readline consumes
// the same keypress and submits anyway — the intent is simply recorded and
// consumed by the next `shouldContinue` call.
export class ContinuationDetector {
  private requested = false;
  private attached = false;
  private stream: Readable = process.stdin;
  private readonly onKeypress = (
    _str: string,
    key: KeyLike | undefined,
  ): void => {
    if (isContinuationKey(key)) this.requested = true;
  };

  // Injectable stream so the ESC+CR parsing can be tested without a TTY.
  attach(stream: Readable = process.stdin): void {
    if (this.attached) return;
    this.attached = true;
    this.stream = stream;
    emitKeypressEvents(stream);
    stream.on("keypress", this.onKeypress);
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.stream.off("keypress", this.onKeypress);
    this.requested = false;
  }

  // Consumes the recorded intent. Call once per submitted line, in order.
  take(): boolean {
    const value = this.requested;
    this.requested = false;
    return value;
  }

  // Should the line that just came back be extended rather than sent?
  // Consumes the recorded key intent.
  shouldContinue(line: string): boolean {
    const viaKey = this.take();
    return viaKey || hasTrailingBackslash(line);
  }
}

export interface ReadLineOptions {
  prompt: string;
  // Continuation lines are prefixed with this so a multi-line buffer reads as
  // one block rather than as several prompts.
  continuationPrompt?: string;
  // Called after each continuation so the caller can redraw mode indicators.
  onContinue?: (partial: string) => void;
}

// Reads one logical input: a single line normally, or several lines joined with
// "\n" when the user asked for a continuation. Injected `ask` keeps this
// testable without a TTY.
export async function readLogicalLine(
  ask: (prompt: string) => Promise<string>,
  detector: { shouldContinue(line: string): boolean },
  options: ReadLineOptions,
): Promise<string> {
  const continuationPrompt = options.continuationPrompt ?? "  ";
  let text = await ask(options.prompt);
  while (detector.shouldContinue(text)) {
    const stripped = stripContinuationMarker(text);
    text = stripped + "\n";
    options.onContinue?.(stripped);
    text += await ask(continuationPrompt);
  }
  return text.trim();
}

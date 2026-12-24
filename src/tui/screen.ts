// Terminal output hygiene. Tool output frequently contains carriage returns
// (progress bars), ANSI colour/cursor codes, and runs of blank lines; left
// untouched they overwrite the transcript and scramble the prompt. Everything
// here is pure so it can be unit-tested without a terminal.

// CSI, OSC and single-character ESC sequences. Stripped from tool output so an
// inner `\x1b[2J` or colour reset cannot move our cursor or leak style.
// eslint-disable-next-line no-control-regex -- matching raw ESC bytes is the point
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-_])/g;
// C0 controls except tab/newline, plus DEL.
// eslint-disable-next-line no-control-regex -- matching raw control bytes is the point
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

// Normalize CRLF and simulate carriage-return overwrites: only the text after
// the last `\r` on a line survives, which is what the terminal would show.
export function normalizeNewlines(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const i = line.lastIndexOf("\r");
      return i === -1 ? line : line.slice(i + 1);
    })
    .join("\n");
}

export function sanitizeToolOutput(text: string): string {
  return normalizeNewlines(text).replace(ANSI, "").replace(CONTROL, "");
}

// Keep the first and last few lines, with a marker for what was hidden.
export function compactLines(
  lines: readonly string[],
  maxLines: number,
): string[] {
  if (lines.length <= maxLines) return [...lines];
  const keepHead = Math.max(1, maxLines - 3);
  const keepTail = 2;
  const omitted = lines.length - keepHead - keepTail;
  if (omitted <= 0) return [...lines];
  return [
    ...lines.slice(0, keepHead),
    `… ${omitted} more line${omitted === 1 ? "" : "s"}`,
    ...lines.slice(-keepTail),
  ];
}

export interface OutputSink {
  write(chunk: string): unknown;
}

// Writes transcript blocks while keeping terminal state sane: no leading blank
// lines, never more than one blank line between blocks, and every block ends
// on a fresh line.
export class Transcript {
  private trailingNewlines = 2;

  constructor(private readonly out: OutputSink = process.stdout) {}

  write(text: string): void {
    const normalized = normalizeNewlines(text);
    if (normalized.length === 0) return;
    const lines = normalized.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    for (const line of lines) {
      if (line.length === 0) {
        this.blank();
      } else {
        this.out.write(line + "\n");
        this.trailingNewlines = 1;
      }
    }
  }

  // Force a single blank line before the next block.
  blank(): void {
    if (this.trailingNewlines < 2) {
      this.out.write("\n");
      this.trailingNewlines = 2;
    }
  }
}

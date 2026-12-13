import { describe, expect, it } from "vitest";
import {
  Transcript,
  compactLines,
  normalizeNewlines,
  sanitizeToolOutput,
} from "./screen.js";

class Sink {
  out = "";
  write(chunk: string): void {
    this.out += chunk;
  }
}

describe("normalizeNewlines", () => {
  it("normalizes CRLF", () => {
    expect(normalizeNewlines("a\r\nb")).toBe("a\nb");
  });

  it("keeps only the final carriage-return segment of a line", () => {
    expect(normalizeNewlines("10%\r50%\r100%\n")).toBe("100%\n");
  });

  it("leaves plain text untouched", () => {
    expect(normalizeNewlines("a\nb")).toBe("a\nb");
  });
});

describe("sanitizeToolOutput", () => {
  it("strips ANSI escapes and control bytes", () => {
    expect(sanitizeToolOutput("a\x1b[31mred\x1b[0m\x07b")).toBe("aredb");
  });

  it("collapses progress-bar carriage returns", () => {
    expect(sanitizeToolOutput("downloading 10%\rdownloading 100%")).toBe(
      "downloading 100%",
    );
  });
});

describe("compactLines", () => {
  it("passes short input through unchanged", () => {
    expect(compactLines(["a", "b"], 6)).toEqual(["a", "b"]);
  });

  it("keeps head/tail and reports the rest", () => {
    const lines = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
    const out = compactLines(lines, 6);
    expect(out).toHaveLength(6);
    expect(out[0]).toBe("l1");
    expect(out[3]).toContain("15 more lines");
    expect(out[5]).toBe("l20");
  });
});

describe("Transcript", () => {
  it("writes lines without a leading blank line", () => {
    const sink = new Sink();
    const t = new Transcript(sink);
    t.write("a\nb");
    expect(sink.out).toBe("a\nb\n");
  });

  it("collapses runs of blank lines to one", () => {
    const sink = new Sink();
    const t = new Transcript(sink);
    t.write("a");
    t.blank();
    t.blank();
    t.write("b");
    expect(sink.out).toBe("a\n\nb\n");
  });

  it("normalizes carriage returns before writing", () => {
    const sink = new Sink();
    const t = new Transcript(sink);
    t.write("working 10%\rworking 100%");
    expect(sink.out).toBe("working 100%\n");
  });
});

import { describe, expect, it } from "vitest";
import {
  ContinuationDetector,
  hasTrailingBackslash,
  isContinuationKey,
  readLogicalLine,
  stripContinuationMarker,
} from "./continuation.js";

describe("isContinuationKey", () => {
  it("accepts Alt+Enter", () => {
    expect(isContinuationKey({ name: "return", meta: true })).toBe(true);
  });

  it("accepts Shift+Enter where the terminal reports it", () => {
    expect(isContinuationKey({ name: "return", shift: true })).toBe(true);
  });

  it("accepts Ctrl+J (bare LF)", () => {
    expect(isContinuationKey({ name: "enter" })).toBe(true);
    expect(isContinuationKey({ name: "j", ctrl: true })).toBe(true);
  });

  it("does not treat a plain Return as a continuation", () => {
    expect(isContinuationKey({ name: "return" })).toBe(false);
  });

  it("ignores ordinary characters and undefined", () => {
    expect(isContinuationKey({ name: "a" })).toBe(false);
    expect(isContinuationKey(undefined)).toBe(false);
  });
});

describe("hasTrailingBackslash / stripContinuationMarker", () => {
  it("detects a trailing backslash, ignoring trailing spaces", () => {
    expect(hasTrailingBackslash("half a prompt \\")).toBe(true);
    expect(hasTrailingBackslash("done")).toBe(false);
  });

  it("removes the marker and the padding before it", () => {
    expect(stripContinuationMarker("half a prompt \\")).toBe("half a prompt");
    expect(stripContinuationMarker("trailing\\")).toBe("trailing");
    expect(stripContinuationMarker("untouched")).toBe("untouched");
  });
});

describe("ContinuationDetector.shouldContinue", () => {
  it("is one-shot: the recorded intent is consumed", () => {
    const d = new ContinuationDetector();
    // Simulate the keypress path without a TTY.
    (d as unknown as { requested: boolean }).requested = true;
    expect(d.shouldContinue("line")).toBe(true);
    expect(d.shouldContinue("line")).toBe(false);
  });

  it("continues on a trailing backslash with no key intent", () => {
    const d = new ContinuationDetector();
    expect(d.shouldContinue("more \\")).toBe(true);
  });

  it("never leaks a stale intent into the next line", () => {
    const d = new ContinuationDetector();
    (d as unknown as { requested: boolean }).requested = true;
    d.shouldContinue("first");
    expect(d.shouldContinue("plain line")).toBe(false);
  });
});

describe("readLogicalLine", () => {
  const makeAsk = (lines: string[]) => {
    const seen: string[] = [];
    const ask = (prompt: string): Promise<string> => {
      seen.push(prompt);
      return Promise.resolve(lines.shift() ?? "");
    };
    return { ask, seen };
  };

  it("returns a single line unchanged when no continuation is requested", async () => {
    const { ask, seen } = makeAsk(["one line"]);
    const line = await readLogicalLine(
      ask,
      { shouldContinue: () => false },
      {
        prompt: "> ",
      },
    );
    expect(line).toBe("one line");
    expect(seen).toEqual(["> "]);
  });

  it("joins continued lines with a real newline", async () => {
    const { ask, seen } = makeAsk(["first", "second", "third"]);
    let n = 0;
    const detector = { shouldContinue: () => n++ < 2 };
    const line = await readLogicalLine(ask, detector, {
      prompt: "> ",
      continuationPrompt: "  | ",
    });
    expect(line).toBe("first\nsecond\nthird");
    expect(seen).toEqual(["> ", "  | ", "  | "]);
  });

  it("uses the backslash fallback end to end", async () => {
    const { ask } = makeAsk(["explain this diff: \\", "+ const x = 1;"]);
    let first = true;
    const detector = {
      shouldContinue: (line: string) => {
        if (!first) return false;
        first = false;
        return hasTrailingBackslash(line);
      },
    };
    const line = await readLogicalLine(ask, detector, { prompt: "> " });
    expect(line).toBe("explain this diff:\n+ const x = 1;");
  });

  it("reports each continuation to the caller for redrawing", async () => {
    const { ask } = makeAsk(["a\\", "b\\", "c"]);
    const partials: string[] = [];
    let n = 0;
    const detector = { shouldContinue: () => n++ < 2 };
    await readLogicalLine(ask, detector, {
      prompt: "> ",
      onContinue: (partial) => partials.push(partial),
    });
    expect(partials).toEqual(["a", "a\nb"]);
  });
});

describe("ContinuationDetector on a real keypress stream", () => {
  it("parses ESC+CR (Alt+Enter) as a continuation request", async () => {
    // This is the part unit tests cannot fake: node's keypress parser turns
    // the two-byte Alt+Enter sequence into { name: "return", meta: true }.
    const { PassThrough } = await import("node:stream");
    const stream = new PassThrough();
    const d = new ContinuationDetector();
    d.attach(stream);
    stream.write("\x1b\r");
    // keypress parsing is synchronous on write, but let the stream flush.
    await new Promise((r) => setImmediate(r));
    expect(d.shouldContinue("typed line")).toBe(true);
    d.detach();
  });

  it("does not treat a plain CR as a continuation request", async () => {
    const { PassThrough } = await import("node:stream");
    const stream = new PassThrough();
    const d = new ContinuationDetector();
    d.attach(stream);
    stream.write("\r");
    await new Promise((r) => setImmediate(r));
    expect(d.shouldContinue("typed line")).toBe(false);
    d.detach();
  });
});

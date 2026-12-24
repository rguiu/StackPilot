import { describe, expect, it } from "vitest";
import {
  ellipsizeMiddle,
  padVisible,
  stripAnsi,
  truncateVisible,
  visibleWidth,
  widthUpTo,
  wrapVisible,
  wrapVisibleWords,
} from "./width.js";

describe("visibleWidth", () => {
  it("ignores ANSI styling", () => {
    expect(visibleWidth("\x1b[1mbold\x1b[22m")).toBe(4);
    expect(visibleWidth("plain")).toBe(5);
  });

  it("counts East Asian wide glyphs as two columns", () => {
    expect(visibleWidth("あいう")).toBe(6);
  });

  it("counts emoji as two columns", () => {
    expect(visibleWidth("🚀")).toBe(2);
  });

  it("ignores combining marks", () => {
    expect(visibleWidth("e\u0301")).toBe(1);
  });
});

describe("stripAnsi", () => {
  it("removes colour codes but keeps text", () => {
    expect(stripAnsi("\x1b[31mred\x1b[39m!")).toBe("red!");
  });
});

describe("truncateVisible", () => {
  it("returns the input untouched when it fits", () => {
    expect(truncateVisible("abc", 10)).toBe("abc");
  });

  it("reserves a column for the ellipsis", () => {
    expect(truncateVisible("abcdef", 4)).toBe("abc…");
  });

  it("can drop the tail without an ellipsis", () => {
    expect(truncateVisible("abcdef", 3, "")).toBe("abc");
    expect(visibleWidth(truncateVisible("abcdef", 3, ""))).toBe(3);
  });

  it("never cuts inside an escape sequence", () => {
    const out = truncateVisible("\x1b[31mabcdef\x1b[39m", 4, "");
    expect(stripAnsi(out)).toBe("abcd");
  });

  it("closes the style it truncated", () => {
    const out = truncateVisible("\x1b[31mabcdef", 3, "");
    expect(out.endsWith("\x1b[0m")).toBe(true);
  });

  it("does not split a wide glyph", () => {
    expect(visibleWidth(truncateVisible("あああ", 5, ""))).toBe(4);
  });
});

describe("padVisible", () => {
  it("pads to an exact width", () => {
    expect(padVisible("ab", 5)).toBe("ab   ");
  });

  it("truncates instead of overflowing", () => {
    const out = padVisible("abcdef", 3);
    expect(visibleWidth(out)).toBe(3);
  });

  it("measures styled text by visible width", () => {
    expect(padVisible("\x1b[2mab\x1b[22m", 4)).toBe("\x1b[2mab\x1b[22m  ");
  });
});

describe("wrapVisible", () => {
  it("wraps on the column budget", () => {
    expect(wrapVisible("abcdef", 3)).toEqual(["abc", "def"]);
  });

  it("keeps a single empty line for empty input", () => {
    expect(wrapVisible("", 10)).toEqual([""]);
  });

  it("breaks before a wide glyph that would overflow", () => {
    expect(wrapVisible("あああ", 5)).toEqual(["ああ", "あ"]);
  });

  it("keeps styling active across a wrap", () => {
    const lines = wrapVisible("\x1b[2mabcdef\x1b[22m", 3);
    expect(lines).toHaveLength(2);
    expect(lines[1]?.startsWith("\x1b[2m")).toBe(true);
    expect(stripAnsi(lines.join(""))).toBe("abcdef");
  });
});

describe("wrapVisibleWords", () => {
  it("breaks between words instead of through them", () => {
    expect(wrapVisibleWords("the quick brown fox", 10)).toEqual([
      "the quick",
      "brown fox",
    ]);
  });

  it("drops the space that ended the line", () => {
    for (const line of wrapVisibleWords("alpha beta gamma delta", 11)) {
      expect(line).not.toMatch(/ $/);
      expect(line).not.toMatch(/^ /);
    }
  });

  it("hard-splits a run longer than the width", () => {
    expect(wrapVisibleWords("abcdefghijklmnop", 10)).toEqual([
      "abcdefghij",
      "klmnop",
    ]);
  });

  it("keeps a word whole when it only just fits", () => {
    expect(wrapVisibleWords("abcd efgh", 9)).toEqual(["abcd efgh"]);
  });

  it("keeps the indentation of an indented block", () => {
    const lines = wrapVisibleWords("    - one two three four", 12);
    expect(lines[0]).toBe("    - one");
    expect(lines[1]?.startsWith("    ")).toBe(true);
    expect(stripAnsi(lines.join(" "))).toContain("four");
  });

  it("counts wide glyphs as two columns", () => {
    for (const line of wrapVisibleWords("ああ いい うう", 6)) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(6);
    }
  });

  it("carries styling across the break", () => {
    const lines = wrapVisibleWords("\x1b[1malpha beta\x1b[22m", 6);
    expect(lines).toHaveLength(2);
    expect(lines[1]?.startsWith("\x1b[1m")).toBe(true);
    expect(stripAnsi(lines.join(" "))).toBe("alpha beta");
  });

  it("returns one empty line for empty input", () => {
    expect(wrapVisibleWords("", 10)).toEqual([""]);
    expect(wrapVisibleWords("    ", 10)).toEqual([""]);
  });
});

describe("ellipsizeMiddle", () => {
  it("keeps the head and tail", () => {
    const out = ellipsizeMiddle("~/Projects/StackPilot/src/tui/app.ts", 20);
    expect(visibleWidth(out)).toBeLessThanOrEqual(20);
    expect(out).toContain("…");
    expect(out.startsWith("~/Projects")).toBe(true);
    expect(out.endsWith("app.ts")).toBe(true);
  });

  it("leaves short strings alone", () => {
    expect(ellipsizeMiddle("src/tui", 20)).toBe("src/tui");
  });
});

describe("widthUpTo", () => {
  it("measures a prefix by visible columns", () => {
    // "\x1b[1m" is 4 code units, so offset 6 is right after "ab".
    expect(widthUpTo("\x1b[1mab\x1b[22mc", 6)).toBe(2);
    expect(widthUpTo("abc", 0)).toBe(0);
  });
});

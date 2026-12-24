import { describe, expect, it } from "vitest";
import { TranscriptBuffer } from "./transcript.js";
import { visibleWidth } from "./width.js";

function make(width = 40): TranscriptBuffer {
  const t = new TranscriptBuffer();
  t.setWidth(width);
  return t;
}

describe("TranscriptBuffer", () => {
  it("starts empty", () => {
    const t = make();
    expect(t.isEmpty).toBe(true);
    expect(t.visible(3)).toEqual(["", "", ""]);
  });

  it("appends a streaming chunk to the open line", () => {
    const t = make();
    t.push("hello");
    t.push(", world");
    t.push("!");
    expect(t.visible(1)).toEqual(["hello, world!"]);
  });

  it("starts a new line on a newline", () => {
    const t = make();
    t.push("one\ntwo");
    expect(t.visible(2)).toEqual(["one", "two"]);
  });

  it("keeps markdown blank lines", () => {
    const t = make();
    t.push("one\n\ntwo");
    expect(t.visible(3)).toEqual(["one", "", "two"]);
  });

  it("wraps long lines to the width", () => {
    const t = make(10);
    t.push("abcdefghijklmnop");
    expect(t.visible(2)).toEqual(["abcdefghij", "klmnop"]);
  });

  it("breaks prose between words, not through them", () => {
    const t = make(12);
    t.push("the quick brown fox");
    expect(t.visible(2)).toEqual(["the quick", "brown fox"]);
  });

  it("wraps only the open line when a delta arrives", () => {
    const t = make(5);
    t.push("aa\nbb");
    expect(t.lineCount).toBe(2);
    t.push("cc");
    expect(t.visible(2)).toEqual(["aa", "bbcc"]);
  });

  it("rewraps everything on a width change", () => {
    const t = make(10);
    t.push("abcdefghijklmnop");
    expect(t.lineCount).toBe(2);
    t.setWidth(5);
    expect(t.lineCount).toBe(4);
    expect(t.visible(4)).toEqual(["abcde", "fghij", "klmno", "p"]);
  });

  it("collapses a trailing blank into a single blank gap", () => {
    const t = make();
    t.write("a");
    t.blank();
    t.blank();
    t.write("b");
    expect(t.visible(3)).toEqual(["a", "", "b"]);
  });

  it("does not start with a blank line", () => {
    const t = make();
    t.blank();
    t.write("first");
    expect(t.visible(1)).toEqual(["first"]);
  });

  it("scrolls up from the end", () => {
    const t = make();
    t.push("1\n2\n3\n4\n5");
    expect(t.visible(2)).toEqual(["4", "5"]);
    expect(t.visible(2, 2)).toEqual(["2", "3"]);
    expect(t.maxScroll(2)).toBe(3);
  });

  it("strips trailing newlines written as a block", () => {
    const t = make();
    t.write("block\n\n");
    expect(t.visible(1)).toEqual(["block"]);
  });

  it("keeps ANSI styling intact through wrapping", () => {
    const t = make(4);
    t.push("\x1b[1mabcdef\x1b[22m");
    const lines = t.visible(2);
    expect(visibleWidth(lines[0] ?? "")).toBe(4);
    expect(visibleWidth(lines[1] ?? "")).toBe(2);
  });

  it("clears back to empty", () => {
    const t = make();
    t.push("x");
    t.clear();
    expect(t.isEmpty).toBe(true);
  });
});

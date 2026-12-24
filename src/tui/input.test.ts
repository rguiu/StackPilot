import { describe, expect, it } from "vitest";
import {
  applyKey,
  createEditor,
  displayText,
  expandPastes,
  pasteLabel,
  type EditorState,
  type KeyPress,
} from "./input.js";

function press(state: EditorState, key: KeyPress): EditorState {
  return applyKey(state, key).state;
}

function type(state: EditorState, text: string): EditorState {
  let s = state;
  for (const ch of text) {
    s = press(s, { name: ch, sequence: ch });
  }
  return s;
}

// Replays what node's keypress emitter produces for a bracketed paste: a
// paste-start key, the characters (newlines as "enter"), then paste-end.
function paste(state: EditorState, text: string): EditorState {
  let s = press(state, { name: "paste-start", sequence: "\x1b[200~" });
  for (const ch of text) {
    s =
      ch === "\n"
        ? press(s, { name: "enter", sequence: "\n" })
        : press(s, { name: ch, sequence: ch });
  }
  return press(s, { name: "paste-end", sequence: "\x1b[201~" });
}

function submit(state: EditorState): string | null {
  const { action } = applyKey(state, { name: "return", sequence: "\r" });
  return action.type === "submit" ? action.line : null;
}

describe("line editing", () => {
  it("inserts printable characters and submits on CR", () => {
    const s = type(createEditor(), "hi");
    expect(s.buffer).toBe("hi");
    expect(s.cursor).toBe(2);
    expect(submit(s)).toBe("hi");
  });

  it("ignores an empty Enter", () => {
    const { action } = applyKey(createEditor(), { name: "return" });
    expect(action.type).toBe("none");
  });

  it("edits around the cursor", () => {
    let s = type(createEditor(), "ac");
    s = press(s, { name: "left" });
    s = press(s, { name: "b", sequence: "b" });
    expect(s.buffer).toBe("abc");
    s = press(s, { name: "backspace" });
    expect(s.buffer).toBe("ac");
  });

  it("inserts a newline for a bare LF instead of submitting", () => {
    const s = type(createEditor(), "a");
    const r = applyKey(s, { name: "enter", sequence: "\n" });
    expect(r.action.type).toBe("none");
    expect(r.state.buffer).toBe("a\n");
  });

  it("recalls history", () => {
    let s = createEditor();
    s = type(s, "first");
    s = press(s, { name: "return", sequence: "\r" });
    s = press(s, { name: "up" });
    expect(s.buffer).toBe("first");
    s = press(s, { name: "down" });
    expect(s.buffer).toBe("");
  });

  it("clears on ctrl+c and exits from an empty prompt", () => {
    const typed = type(createEditor(), "x");
    expect(applyKey(typed, { name: "c", ctrl: true }).action.type).toBe(
      "clear",
    );
    expect(
      applyKey(createEditor(), { name: "c", ctrl: true }).action.type,
    ).toBe("exit");
  });
});

describe("multi-line paste", () => {
  it("collapses a multi-line paste into a placeholder", () => {
    const s = paste(createEditor(), "line one\nline two\nline three");
    expect(s.buffer).toBe("\uE0001\uE001");
    expect(s.pastes).toHaveLength(1);
    expect(displayText(s.buffer, s.pastes)).toBe("[Pasted text #1 +2 lines]");
  });

  it("expands the placeholder back to the full text on submit", () => {
    const s = paste(createEditor(), "line one\nline two\nline three");
    expect(submit(s)).toBe("line one\nline two\nline three");
  });

  it("keeps surrounding typed text around the placeholder", () => {
    let s = type(createEditor(), "fix: ");
    s = paste(s, "a\nb");
    s = type(s, " please");
    expect(displayText(s.buffer, s.pastes)).toBe(
      "fix: [Pasted text #1 +1 lines] please",
    );
    expect(submit(s)).toBe("fix: a\nb please");
  });

  it("trims trailing newlines from the paste", () => {
    const s = paste(createEditor(), "one\ntwo\n\n");
    expect(submit(s)).toBe("one\ntwo");
  });

  it("inserts short single-line pastes inline", () => {
    const s = paste(createEditor(), "npm test");
    expect(s.pastes).toHaveLength(0);
    expect(s.buffer).toBe("npm test");
  });

  it("uses a char-count placeholder for long single-line pastes", () => {
    const long = "x".repeat(400);
    const s = paste(createEditor(), long);
    expect(displayText(s.buffer, s.pastes)).toBe(
      "[Pasted text #1 · 400 chars]",
    );
    expect(submit(s)).toBe(long);
  });

  it("numbers placeholders per block", () => {
    let s = paste(createEditor(), "a\nb");
    s = type(s, " and ");
    s = paste(s, "c\nd");
    expect(displayText(s.buffer, s.pastes)).toBe(
      "[Pasted text #1 +1 lines] and [Pasted text #2 +1 lines]",
    );
    expect(submit(s)).toBe("a\nb and c\nd");
  });

  it("treats a placeholder as one unit for movement and deletion", () => {
    let s = paste(createEditor(), "a\nb");
    expect(s.cursor).toBe(s.buffer.length);
    s = press(s, { name: "left" });
    expect(s.cursor).toBe(0);
    s = press(s, { name: "right" });
    expect(s.cursor).toBe(s.buffer.length);
    s = press(s, { name: "backspace" });
    expect(s.buffer).toBe("");
    expect(s.pastes).toHaveLength(1); // unreferenced block, not expanded
  });

  it("does not swallow the key after the paste ends", () => {
    let s = paste(createEditor(), "a\nb");
    s = type(s, "!");
    expect(s.buffer.endsWith("!")).toBe(true);
  });

  it("labels a paste by its line count", () => {
    expect(pasteLabel({ id: 3, text: "a\nb\nc", lines: 3 })).toBe(
      "[Pasted text #3 +2 lines]",
    );
  });

  it("expands nothing when a token has no block", () => {
    expect(expandPastes("x\uE0009\uE001y", [])).toBe("x\uE0009\uE001y");
  });
});

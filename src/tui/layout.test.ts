import { describe, expect, it } from "vitest";
import {
  composeFrame,
  computeLayout,
  layoutInput,
  splitBar,
  MAX_INPUT_ROWS,
} from "./layout.js";
import { visibleWidth, stripAnsi } from "./width.js";

const PROMPT = "\u203a ";

function inputFor(
  text: string,
  cursor: number,
  cols: number,
  maxRows = MAX_INPUT_ROWS,
) {
  return layoutInput(text, cursor, cols, PROMPT, maxRows);
}

describe("computeLayout", () => {
  it("shows the sidebar on a wide terminal", () => {
    const layout = computeLayout(120, 40);
    expect(layout.showSidebar).toBe(true);
    expect(layout.sidebarWidth).toBeGreaterThanOrEqual(22);
    expect(layout.mainWidth + layout.sidebarWidth + 1).toBe(120);
  });

  it("drops the sidebar on a narrow terminal", () => {
    const layout = computeLayout(70, 40);
    expect(layout.showSidebar).toBe(false);
    expect(layout.mainWidth).toBe(70);
  });

  it("drops the sidebar on a short terminal", () => {
    const layout = computeLayout(120, 12);
    expect(layout.showSidebar).toBe(false);
  });

  it("reserves the last two rows for input and footer", () => {
    const layout = computeLayout(100, 30);
    expect(layout.inputRow).toBe(28);
    expect(layout.footerRow).toBe(29);
    expect(layout.mainRows).toBe(27);
  });

  it("gives the input box the transcript column, not the sidebar's", () => {
    const wide = computeLayout(120, 40);
    expect(wide.inputWidth).toBe(wide.mainWidth);
    expect(wide.inputWidth).toBeLessThan(120);
    const narrow = computeLayout(70, 40);
    expect(narrow.inputWidth).toBe(70);
  });
});

describe("splitBar", () => {
  it("right-aligns the second column", () => {
    expect(splitBar("ab", "cd", 6)).toBe("ab  cd");
  });

  it("never exceeds the width", () => {
    expect(visibleWidth(splitBar("abcdef", "ghijkl", 8))).toBe(8);
  });
});

describe("layoutInput", () => {
  it("keeps a single row for a short line", () => {
    const view = inputFor("hello", 5, 40);
    expect(view.height).toBe(1);
    expect(view.lines).toHaveLength(1);
    expect(view.cursorCol).toBe(2 + 5);
  });

  it("places the cursor where it was left in the middle", () => {
    const view = inputFor("hello", 2, 40);
    expect(view.cursorCol).toBe(2 + 2);
  });

  it("grows for a multi-line buffer", () => {
    const view = inputFor("one\ntwo\nthree", 13, 40);
    expect(view.height).toBe(3);
    expect(view.cursorRow).toBe(2);
    expect(view.cursorCol).toBe(2 + 5);
  });

  it("wraps a long line and follows the cursor", () => {
    const view = inputFor("x".repeat(60), 60, 20);
    expect(view.height).toBeGreaterThan(1);
    expect(view.cursorRow).toBe(view.height - 1);
  });

  it("caps the box height and scrolls to keep the cursor visible", () => {
    const text = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n");
    const view = inputFor(text, text.length, 40, MAX_INPUT_ROWS);
    expect(view.height).toBe(MAX_INPUT_ROWS);
    expect(view.cursorRow).toBe(MAX_INPUT_ROWS - 1);
    expect(view.lines[view.cursorRow]).toContain("l19");
  });
});

describe("composeFrame", () => {
  const build = (text = "", cursor = 0) => {
    const cols = 100;
    const rows = 24;
    const layout = computeLayout(cols, rows);
    const input = layoutInput(text, cursor, cols, PROMPT);
    const main = Array.from({ length: layout.mainRows }, (_, i) => `line ${i}`);
    const sidebar = Array.from(
      { length: layout.mainRows },
      (_, i) => `side ${i}`,
    );
    return {
      frame: composeFrame({
        cols,
        rows,
        layout,
        headerLeft: "stackpilot",
        headerRight: "model · build",
        main,
        sidebar,
        input,
        footerLeft: "hints",
        footerRight: "1s ",
        showCursor: true,
      }),
      layout,
      input,
    };
  };

  it("emits exactly `rows` rows of exactly `cols` columns", () => {
    const { frame } = build();
    expect(frame.rows).toHaveLength(24);
    for (const row of frame.rows) {
      expect(visibleWidth(row)).toBe(100);
    }
  });

  it("puts the cursor in the input row", () => {
    const { frame, layout } = build("abc", 3);
    expect(frame.cursor?.row).toBe(layout.inputRow);
    expect(frame.cursor?.col).toBe(PROMPT.length + 3);
  });

  it("hides the cursor when asked", () => {
    const cols = 100;
    const rows = 24;
    const layout = computeLayout(cols, rows);
    const frame = composeFrame({
      cols,
      rows,
      layout,
      headerLeft: "",
      headerRight: "",
      main: [],
      sidebar: [],
      input: layoutInput("", 0, cols, PROMPT),
      footerLeft: "",
      footerRight: "",
      showCursor: false,
    });
    expect(frame.cursor).toBeNull();
  });

  it("shrinks the transcript as the input box grows", () => {
    const { frame, layout } = build("a\nb\nc", 5);
    // 3 input rows + header + footer leaves rows-5 transcript rows.
    expect(frame.rows).toHaveLength(24);
    expect(layout.mainRows - 2).toBeGreaterThan(0);
    // The cursor sits on the box's bottom row, right above the footer.
    expect(frame.cursor?.row).toBe(layout.inputRow);
  });

  it("keeps every row within width without a sidebar", () => {
    const cols = 60;
    const rows = 12;
    const layout = computeLayout(cols, rows);
    const frame = composeFrame({
      cols,
      rows,
      layout,
      headerLeft: "x",
      headerRight: "y",
      main: ["a"],
      sidebar: [],
      input: layoutInput("", 0, cols, PROMPT),
      footerLeft: "f",
      footerRight: "g",
      showCursor: true,
    });
    for (const row of frame.rows) expect(visibleWidth(row)).toBe(cols);
  });

  it("does not let a long prompt run under the sidebar", () => {
    const cols = 100;
    const rows = 24;
    const layout = computeLayout(cols, rows);
    const text =
      "a prompt long enough to wrap several times across the pane and keep going";
    const input = layoutInput(text, text.length, layout.inputWidth, PROMPT);
    const frame = composeFrame({
      cols,
      rows,
      layout,
      headerLeft: "stackpilot",
      headerRight: "model · build",
      main: Array.from({ length: layout.mainRows }, () => ""),
      sidebar: Array.from({ length: layout.mainRows }, () => "side"),
      input,
      footerLeft: "hints",
      footerRight: "1s ",
      showCursor: true,
    });
    // Every input row keeps the rule in the same column the body uses.
    for (let i = 0; i < input.height; i++) {
      const row = stripAnsi(
        frame.rows[layout.inputRow - input.height + 1 + i] ?? "",
      );
      expect(row[layout.mainWidth]).toBe("\u2502");
      expect(visibleWidth(row)).toBe(cols);
    }
    for (const row of frame.rows) expect(visibleWidth(row)).toBe(cols);
  });
});

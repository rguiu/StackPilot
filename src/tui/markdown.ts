// Markdown stream renderer. Accepts text deltas and emits ANSI-formatted
// lines. Stateful — buffers incomplete lines across delta calls.

import { bold, dim, italic, underline, blue, cyan } from "./ansi.js";
import { normalizeNewlines } from "./screen.js";

type BlockType = "code" | "none";

interface State {
  block: BlockType;
  codeLang: string;
  codeBuffer: string[];
  lineBuffer: string;
}

function freshState(): State {
  return {
    block: "none",
    codeLang: "",
    codeBuffer: [],
    lineBuffer: "",
  };
}

const MAX_CODE_LINES = 24;

export class MarkdownRenderer {
  private state = freshState();

  reset(): void {
    this.state = freshState();
  }

  push(delta: string): string {
    this.state.lineBuffer += delta;
    const lines = this.state.lineBuffer.split("\n");
    this.state.lineBuffer = lines.pop() ?? "";

    const out: string[] = [];
    for (const line of lines) {
      const rendered = this.processLine(line);
      if (rendered !== null) out.push(rendered);
    }
    return out.join("\n");
  }

  flush(): string {
    const out: string[] = [];
    if (this.state.lineBuffer.length > 0) {
      const rendered = this.processLine(this.state.lineBuffer);
      this.state.lineBuffer = "";
      if (rendered !== null) out.push(rendered);
    }
    if (this.state.block === "code" && this.state.codeBuffer.length > 0) {
      out.push(this.renderCodeBlock());
      this.state.block = "none";
      this.state.codeLang = "";
    }
    return out.join("\n");
  }

  // `null` means "emit nothing" (fence lines, code body — it is rendered once
  // when the block closes). An empty string is a real blank line.
  private processLine(raw: string): string | null {
    const s = this.state;
    const line = normalizeNewlines(raw);

    if (s.block === "code") {
      if (/^```$/.test(line.trim())) {
        const rendered = this.renderCodeBlock();
        s.block = "none";
        s.codeLang = "";
        return rendered;
      }
      s.codeBuffer.push(line);
      return null;
    }

    if (/^```(\S*)$/.exec(line.trim())) {
      s.block = "code";
      s.codeLang = (/^```(\S*)$/.exec(line.trim())?.[1] ?? "").trim();
      s.codeBuffer = [];
      return null;
    }

    const heading = /^(#{1,4})\s+(.+)/.exec(line);
    if (heading && heading[1] && heading[2]) {
      const level = heading[1].length;
      const text = heading[2];
      if (level === 1)
        return `${bold(underline(text))}\n${dim("─".repeat(Math.min(text.length, 60)))}`;
      // A blank line before a section heading; the transcript collapses extras.
      if (level === 2) return `\n${bold(text)}`;
      return bold(text);
    }

    const listItem = /^(\s*)[-*]\s+(.+)/.exec(line);
    if (listItem) {
      const bullet = listItem[1] ? "  ◦" : "•";
      return `  ${dim(bullet)} ${listItem[2]}`;
    }

    const blockquote = /^>\s?(.*)/.exec(line);
    if (blockquote) {
      return `${dim("│")} ${italic(blockquote[1] ?? "")}`;
    }

    const hr = /^(---|\*\*\*)$/.exec(line.trim());
    if (hr) {
      return dim("─".repeat(60));
    }

    if (line.trim().length === 0) return "";

    return renderInline(line);
  }

  private renderCodeBlock(): string {
    const lines = this.state.codeBuffer;
    this.state.codeBuffer = [];
    if (lines.length === 0) return "";

    const label = this.state.codeLang ? ` ${this.state.codeLang} ` : "";
    const rule = "─".repeat(58);
    const header = dim(
      cyan(`┌─${label}${"─".repeat(Math.max(0, 58 - label.length))}`),
    );
    const footer = dim(cyan(`└${rule}`));
    const maxNum = String(lines.length).length;

    const format = (line: string, n: number): string => {
      const num = dim(blue(String(n).padStart(maxNum, " ")));
      return line.length === 0
        ? dim(cyan("│"))
        : `${dim(cyan("│"))} ${num} ${dim(line)}`;
    };

    let body: string[];
    if (lines.length <= MAX_CODE_LINES) {
      body = lines.map((line, i) => format(line, i + 1));
    } else {
      const headCount = MAX_CODE_LINES - 4;
      const tailCount = 3;
      const omitted = lines.length - headCount - tailCount;
      body = [
        ...lines.slice(0, headCount).map((line, i) => format(line, i + 1)),
        `${dim(cyan("│"))} ${dim(`… ${omitted} lines omitted`)}`,
        ...lines
          .slice(-tailCount)
          .map((line, i) => format(line, lines.length - tailCount + i + 1)),
      ];
    }

    return [header, ...body, footer].join("\n");
  }
}

function renderInline(line: string): string {
  let out = line;

  out = out.replace(/\*\*(\S[^*]*\S|\S)\*\*/g, (_, m: string) => bold(m));
  out = out.replace(/\*(\S[^*]*\S|\S)\*/g, (_, m: string) => italic(m));
  out = out.replace(/`([^`]+)`/g, (_, m: string) => dim(m));
  out = out.replace(
    /\[([^\]]+)\]\(([^)]+)\)/g,
    (_, text: string, url: string) => `${underline(text)} ${dim(`(${url})`)}`,
  );

  return out;
}

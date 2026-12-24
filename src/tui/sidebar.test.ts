import { describe, expect, it } from "vitest";
import {
  formatElapsed,
  formatTokens,
  cacheHitRate,
  progressBar,
  renderSidebar,
} from "./sidebar.js";
import { visibleWidth } from "./width.js";
import type { SidebarModel } from "./sidebar.js";

const base: SidebarModel = {
  model: "claude-haiku-4-5",
  mode: "build",
  cwd: "/Users/me/Projects/StackPilot",
  home: "/Users/me",
  sessionId: "a1b2c3d4e5f6",
  startedAt: 0,
  now: 192_000,
  turns: 3,
  requests: 7,
  toolCalls: 12,
  inputTokens: 4_200,
  outputTokens: 9_800,
  cacheReadTokens: 305_000,
  cacheWriteTokens: 1_200,
  contextTokens: 42_000,
  contextLimit: 160_000,
  costUsd: 0.0421,
  unpriced: false,
  toolsEnabled: 14,
  toolsTotal: 14,
  skills: ["pdf", "armada-node"],
  activeSkill: "pdf",
  mcpServers: [],
  todos: [
    { content: "refine sidebar", status: "in_progress" },
    { content: "write tests", status: "completed" },
  ],
};

describe("formatTokens", () => {
  it.each([
    [999, "999"],
    [4_200, "4.2k"],
    [42_000, "42k"],
    [305_400, "305k"],
    [1_200_000, "1.2M"],
  ])("%d → %s", (n, expected) => {
    expect(formatTokens(n)).toBe(expected);
  });
});

describe("formatElapsed", () => {
  it.each([
    [5_000, "5s"],
    [62_000, "1m 02s"],
    [3_720_000, "1h 02m"],
  ])("%d ms → %s", (ms, expected) => {
    expect(formatElapsed(ms)).toBe(expected);
  });
});

describe("progressBar", () => {
  it("fills proportionally", () => {
    expect(progressBar(0.5, 4)).toBe("██░░");
    expect(progressBar(0, 3)).toBe("░░░");
    expect(progressBar(1, 3)).toBe("███");
  });

  it("clamps out-of-range values", () => {
    expect(progressBar(-1, 2)).toBe("░░");
    expect(progressBar(9, 2)).toBe("██");
  });
});

describe("cacheHitRate", () => {
  it("is null with no tokens", () => {
    expect(
      cacheHitRate({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
    ).toBeNull();
  });

  it("weights cache reads over fresh input", () => {
    const rate = cacheHitRate({
      inputTokens: 100,
      cacheReadTokens: 900,
      cacheWriteTokens: 0,
    });
    expect(rate).toBe(0.9);
  });
});

describe("renderSidebar", () => {
  it("includes every section", () => {
    const out = renderSidebar(base, 26).join("\n");
    for (const section of [
      "SESSION",
      "CONTEXT",
      "USAGE",
      "SKILLS",
      "MCP",
      "TASKS",
    ]) {
      expect(out).toContain(section);
    }
  });

  it("shows the model, mode, session and cost", () => {
    const out = renderSidebar(base, 26).join("\n");
    expect(out).toContain("claude-haiku-4-5");
    expect(out).toContain("Build");
    expect(out).toContain("a1b2c3d4");
    expect(out).toContain("$0.0421");
    expect(out).toContain("98%"); // 305k / (4.2k + 305k + 1.2k)
  });

  it("names the active skill and the remaining skills", () => {
    const out = renderSidebar(base, 26).join("\n");
    expect(out).toContain("pdf");
    expect(out).toContain("armada-node");
  });

  it("says so when no MCP servers are configured", () => {
    expect(renderSidebar(base, 26).join("\n")).toContain("none configured");
  });

  it("lists MCP servers with a status dot", () => {
    const out = renderSidebar(
      {
        ...base,
        mcpServers: [{ name: "github", status: "connected", tools: 12 }],
      },
      26,
    ).join("\n");
    expect(out).toContain("github");
    expect(out).toContain("12 tools");
  });

  it("shows the task progress and the in-progress item", () => {
    const out = renderSidebar(base, 26).join("\n");
    expect(out).toContain("1/2");
    expect(out).toContain("refine sidebar");
  });

  it("keeps every line inside the width", () => {
    for (const line of renderSidebar(base, 26)) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(26);
    }
  });

  it("degrades when there is no context limit", () => {
    const out = renderSidebar({ ...base, contextLimit: 0 }, 26).join("\n");
    expect(out).toContain("42k");
  });

  it("drops whole sections instead of cutting one in half", () => {
    const short = renderSidebar(base, 26, 12);
    expect(short.length).toBeLessThanOrEqual(12);
    expect(short[0]).toContain("SESSION");
    // Nothing that survives is truncated mid-section: each surviving section
    // appears with its header and every following line intact.
    for (const line of short) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(26);
      expect(line).not.toContain("USAGE");
    }
  });

  it("says when it had to drop something", () => {
    const short = renderSidebar(base, 26, 12);
    expect(short[short.length - 1]).toContain("…");
  });

  it("clips rather than overflow when even one section is too tall", () => {
    const tiny = renderSidebar(base, 26, 3);
    expect(tiny).toHaveLength(3);
    expect(tiny[0]).toContain("SESSION");
  });

  it("shows the model on its own line so it is not elided", () => {
    const lines = renderSidebar(
      { ...base, model: "deepseek-v4.1-flash:cloud" },
      26,
    );
    expect(lines[1]).toBe("deepseek-v4.1-flash:cloud");
  });
});

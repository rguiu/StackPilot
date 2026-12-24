// Sidebar content for the full-screen TUI: a live summary of the session
// (model, mode, cwd), context/token pressure, cumulative usage and cost,
// active skills, configured MCP servers and the task list.
//
// Pure: takes a snapshot model and a width, returns styled lines. The frame
// painter pads/clips them, so nothing here touches the terminal.

import { bold, dim, green, red, yellow, cyan } from "./ansi.js";
import {
  ellipsizeMiddle,
  padVisible,
  truncateVisible,
  visibleWidth,
} from "./width.js";
import { formatUsd } from "../core/cost.js";
import type { SessionMode } from "../core/mode.js";
import type { TodoItem } from "../tools/todo.js";

export type McpServerStatus = "connected" | "connecting" | "failed";

export interface McpServerInfo {
  name: string;
  status: McpServerStatus;
  tools: number;
}

export interface SidebarModel {
  model: string;
  mode: SessionMode;
  cwd: string;
  // Home directory, used to shorten cwd to ~/… (optional).
  home?: string;
  sessionId: string;
  startedAt: number;
  now: number;
  turns: number;
  requests: number;
  toolCalls: number;
  // Fresh (non-cached) input tokens billed this session.
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  // Total input of the most recent request — the context-size metric.
  contextTokens: number;
  // Auto-compaction threshold; 0 = unknown/disabled.
  contextLimit: number;
  costUsd: number;
  unpriced: boolean;
  toolsEnabled: number;
  toolsTotal: number;
  skills: readonly string[];
  activeSkill: string | null;
  mcpServers: readonly McpServerInfo[];
  todos: readonly TodoItem[];
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

// ████░░░░░░░░ — fraction is clamped to [0,1].
export function progressBar(fraction: number, width: number): string {
  if (width <= 0) return "";
  const clamped = Number.isFinite(fraction)
    ? Math.min(1, Math.max(0, fraction))
    : 0;
  const filled = Math.round(clamped * width);
  return "█".repeat(filled) + "░".repeat(Math.max(0, width - filled));
}

// Cache hit rate across all input tokens read this session.
export function cacheHitRate(m: {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}): number | null {
  const total = m.inputTokens + m.cacheReadTokens + m.cacheWriteTokens;
  if (total === 0) return null;
  return m.cacheReadTokens / total;
}

const LABEL_WIDTH = 11;

// "label     value", with the value clipped to the remaining columns.
function kv(label: string, value: string, width: number): string {
  const gap = " ";
  const labelCell = padVisible(dim(label), Math.max(0, LABEL_WIDTH - 1));
  const room = width - visibleWidth(labelCell) - gap.length;
  if (room < 4) return truncateVisible(`${label} ${value}`, width, "…");
  return `${labelCell}${gap}${truncateVisible(value, room, "…")}`;
}

function section(title: string): string {
  return bold(dim(title));
}

function rule(width: number): string {
  return dim("─".repeat(Math.max(0, width)));
}

function homeShortened(cwd: string, home?: string): string {
  if (home && home.length > 1 && cwd.startsWith(home)) {
    return `~${cwd.slice(home.length)}`;
  }
  return cwd;
}

function modeText(mode: SessionMode): string {
  return mode === "plan" ? cyan("● Plan") : green("● Build");
}

export function renderSidebar(
  m: SidebarModel,
  width: number,
  maxRows = Number.POSITIVE_INFINITY,
): string[] {
  if (width <= 0 || maxRows <= 0) return [];
  const out: string[] = [];
  const push = (...lines: string[]): void => {
    out.push(...lines);
  };
  const sep = (): void => {
    push(rule(width));
  };

  // Sections are emitted as whole blocks, in priority order, so a short pane
  // loses the least useful section entirely instead of cutting one in half.
  // The model rides on its own line: it is the pane's title and the widest
  // identifier we have — a label column only steals from it.
  const blocks: string[][] = [];
  const block = (...lines: string[]): void => {
    blocks.push(lines);
  };

  // --- Session ------------------------------------------------------------
  block(
    section("SESSION"),
    truncateVisible(m.model, width, "…"),
    kv("mode", modeText(m.mode), width),
    kv("session", m.sessionId.slice(0, 8), width),
    kv("elapsed", formatElapsed(m.now - m.startedAt), width),
    kv(
      "cwd",
      dim(
        ellipsizeMiddle(
          homeShortened(m.cwd, m.home),
          Math.max(4, width - LABEL_WIDTH),
        ),
      ),
      width,
    ),
    kv("tools", `${m.toolsEnabled}/${m.toolsTotal}`, width),
  );

  // --- Context ------------------------------------------------------------
  const context: string[] = [section("CONTEXT")];
  if (m.contextLimit > 0) {
    const fraction = m.contextTokens / m.contextLimit;
    const barWidth = Math.max(6, width - 1);
    const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
    const bar = progressBar(fraction, barWidth);
    context.push(
      ` ${fraction >= 0.85 ? red(bar) : fraction >= 0.6 ? yellow(bar) : green(bar)}`,
      kv(
        "used",
        `${formatTokens(m.contextTokens)} / ${formatTokens(m.contextLimit)} (${pct}%)`,
        width,
      ),
    );
  } else {
    context.push(kv("used", formatTokens(m.contextTokens), width));
  }
  block(...context);

  // --- Usage --------------------------------------------------------------
  const rate = cacheHitRate(m);
  const cost = m.unpriced ? `${formatUsd(m.costUsd)}*` : formatUsd(m.costUsd);
  block(
    section("USAGE"),
    kv("turns", String(m.turns), width),
    kv("requests", String(m.requests), width),
    kv("tool calls", String(m.toolCalls), width),
    kv("input", formatTokens(m.inputTokens), width),
    kv("output", formatTokens(m.outputTokens), width),
    kv("cache r", formatTokens(m.cacheReadTokens), width),
    kv("cache w", formatTokens(m.cacheWriteTokens), width),
    kv(
      "hit rate",
      rate === null ? dim("n/a") : `${Math.round(rate * 100)}%`,
      width,
    ),
    kv("cost", m.costUsd === 0 && m.requests === 0 ? dim("—") : cost, width),
  );

  // --- Tasks --------------------------------------------------------------
  const tasks: string[] = [section("TASKS")];
  if (m.todos.length === 0) {
    tasks.push(dim("no todos"));
  } else {
    const done = m.todos.filter((t) => t.status === "completed").length;
    tasks.push(kv("progress", `${done}/${m.todos.length}`, width));
    const current = m.todos.find((t) => t.status === "in_progress");
    if (current) {
      tasks.push(
        truncateVisible(`${yellow("▸")} ${current.content}`, width, "…"),
      );
    }
  }
  block(...tasks);

  // --- Skills -------------------------------------------------------------
  const available = m.skills.filter((s) => s !== m.activeSkill);
  const skills: string[] = [
    section("SKILLS"),
    kv(
      "active",
      m.activeSkill ? cyan(m.activeSkill) : dim("none loaded"),
      width,
    ),
  ];
  if (available.length === 0) {
    skills.push(kv("available", dim("0"), width));
  } else {
    skills.push(kv("available", String(m.skills.length), width));
    for (const name of available.slice(0, 4)) {
      skills.push(truncateVisible(dim(` · ${name}`), width, "…"));
    }
    if (available.length > 4) {
      skills.push(
        truncateVisible(dim(` · +${available.length - 4} more`), width, "…"),
      );
    }
  }
  block(...skills);

  // --- MCP ----------------------------------------------------------------
  const mcp: string[] = [section("MCP")];
  if (m.mcpServers.length === 0) {
    mcp.push(dim("none configured"));
  } else {
    for (const server of m.mcpServers) {
      const dot =
        server.status === "connected"
          ? green("●")
          : server.status === "failed"
            ? red("●")
            : yellow("○");
      const tools = server.tools > 0 ? dim(` ${server.tools} tools`) : "";
      mcp.push(truncateVisible(`${dot} ${server.name}${tools}`, width, "…"));
    }
  }
  block(...mcp);

  // Fit whole blocks; the rule before a section is part of that section.
  let dropped = false;
  for (const lines of blocks) {
    const extra = out.length > 0 ? lines.length + 1 : lines.length;
    if (out.length + extra > maxRows) {
      dropped = true;
      break;
    }
    if (out.length > 0) sep();
    push(...lines);
  }
  if (out.length === 0) {
    // Even the first block is taller than the pane: clip, never overflow.
    return blocks[0]?.slice(0, maxRows) ?? [];
  }
  if (dropped && out.length < maxRows) push(dim("…"));
  return out;
}

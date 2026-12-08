import type { TransportConfig } from "../transport/anthropic.js";
import type { HookConfig } from "../core/hooks.js";

export class ConfigError extends Error {}

export const DEFAULT_MODEL = "claude-haiku-4-5";
export const DEFAULT_OLLAMA_MODEL = "deepseek-v4.1-flash:cloud";
export const DEFAULT_AUTO_COMPACT_AT_TOKENS = 160_000;
export const DEFAULT_MAX_TOOL_RESULT_CHARS = 10_000;
// 0 disables. When set, an idle gap this long (ms) before the next REPL turn
// triggers a minimal keep-alive request that refreshes the cached prefix
// before the provider's ~5-min TTL expires — trading one tiny request for a
// full prefix re-write. Off by default; a conservative on-value is ~240000.
export const DEFAULT_CACHE_PREWARM_IDLE_MS = 0;
// Maximum tool-use iterations per turn (main loop). Guards against unbounded
// loops in autonomous mode. Tune up for complex multi-objective tasks.
export const DEFAULT_MAX_ITERATIONS = 200;
// Maximum iterations for subagent exploration. Subagents are read-only and
// cheaper per-turn but should still be bounded. TODO: evaluate real-world
// subagent session lengths to pick a better default.
export const DEFAULT_SUBAGENT_MAX_ITERATIONS = 80;
// Compaction "rounds" a progressively-activated tool can go unused before
// contractDisused() deactivates it again. 0 disables contraction.
export const DEFAULT_TOOL_CONTRACTION_ROUNDS = 3;
// Tools activated at turn 1 in addition to CORE_TOOLS, so their schemas land in
// the prefix that turn 1 writes anyway. "auto" learns the set from this
// project's recent sessions; an explicit list pins it; [] disables warm-start
// (pure lazy activation). See src/core/warmstart.ts for the cost model.
export const DEFAULT_WARM_START_TOOLS: readonly string[] | "auto" = "auto";
// Hard cap (chars) on a compaction summary. Longer summaries get one
// compression follow-up call, then a hard truncate as a fallback. 0 disables.
export const DEFAULT_COMPACT_SUMMARY_MAX_CHARS = 6000;
// Session cost cap in dollars. 0 disables. Enforced in runTurn at a clean
// iteration boundary, so hitting it leaves a resumable session. Subagent spend
// counts toward it (child usage is folded into the turn's cost).
export const DEFAULT_MAX_COST_USD = 0;

// One stdio MCP server. Tools are exposed as `mcp__<name>__<tool>` and go
// through the same progressive-activation gate as native tools, so a server's
// schemas only enter the cached prefix when a tool is actually used.
export interface McpServerSpec {
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
  // Per-request timeout for initialize/tools/list/tools/call. Default 20000.
  timeoutMs?: number;
}

export interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheInputPerMTok?: number;
  cacheWritePerMTok?: number;
}

// Code mode: the Run tool, which executes model-written JavaScript against a
// namespace of the agent's own tools (see src/tools/run.ts).
export type CodeModeMode = "off" | "soft" | "hard";

export interface CodeModeConfig {
  // Master switch. false (the default) means no Run tool at all and no change
  // to the tool list.
  readonly enabled: boolean;
  // off = no change; soft = Run is added alongside everything else; hard =
  // only Run (plus keepTools) is enabled and active.
  readonly mode: CodeModeMode;
  // Advisory: how many direct tool calls before the prompt nudges the model
  // towards Run. Parsed and surfaced, not yet enforced.
  readonly directCallBudget: number;
  readonly maxScriptMs: number;
  readonly maxReturnChars: number;
  // Tools the script may call. Mutating tools are deliberately absent: the
  // sandbox is not a security boundary.
  readonly allow: readonly string[];
  // Tools that survive hard mode alongside Run (e.g. "Edit").
  readonly keepTools: readonly string[];
}

export const DEFAULT_CODEMODE_ALLOW: readonly string[] = [
  "Read",
  "Grep",
  "Glob",
  "WebFetch",
];

export const DEFAULT_CODEMODE: CodeModeConfig = {
  enabled: false,
  mode: "off",
  directCallBudget: 3,
  maxScriptMs: 15_000,
  maxReturnChars: 12_000,
  allow: DEFAULT_CODEMODE_ALLOW,
  keepTools: [],
};

export interface AppConfig {
  transport: TransportConfig;
  pricing: Record<string, ModelPricing>;
  enabledTools: string[] | null;
  autoCompactAtTokens: number;
  hooks: {
    preTool?: HookConfig;
    postTool?: HookConfig;
    sessionStart?: HookConfig;
    sessionEnd?: HookConfig;
    preCompact?: HookConfig;
    postCompact?: HookConfig;
  };
  maxToolResultChars: number;
  confineToWorkspace: boolean;
  progressiveTools: boolean;
  // Idle threshold (ms) before a REPL turn that triggers a cache keep-alive
  // request. 0 disables. See DEFAULT_CACHE_PREWARM_IDLE_MS.
  cachePrewarmIdleMs: number;
  // Maximum tool-use iterations per turn in the main loop. Default 200.
  maxIterations: number;
  // Maximum iterations for subagent exploration. Default 80.
  subagentMaxIterations: number;
  // Compaction rounds a progressively-activated tool can go unused before
  // it's deactivated again. 0 disables contraction. Default 3.
  toolContractionRounds: number;
  // Tool schemas to activate at turn 1, beyond CORE_TOOLS. "auto" derives the
  // set from recent sessions in this project. Default "auto".
  warmStartTools: readonly string[] | "auto";
  // Dollar cap for the whole session; 0 disables. See DEFAULT_MAX_COST_USD.
  maxCostUsd: number;
  // Hard cap (chars) on a compaction summary before compression/truncation
  // kicks in. 0 disables. Default 6000.
  compactSummaryMaxChars: number;
  // MCP stdio servers, by name. Empty by default: no server is spawned unless
  // the user configures one.
  mcpServers: Record<string, McpServerSpec>;
  // Code mode (the Run tool). Off by default; see CodeModeConfig.
  codeMode: CodeModeConfig;
}

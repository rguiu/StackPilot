import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import type { RetryConfig } from "../transport/anthropic.js";
import { DEFAULT_RETRY } from "../transport/anthropic.js";
import type { HookConfig } from "../core/hooks.js";
import {
  ConfigError,
  DEFAULT_AUTO_COMPACT_AT_TOKENS,
  DEFAULT_CACHE_PREWARM_IDLE_MS,
  DEFAULT_CODEMODE,
  DEFAULT_COMPACT_SUMMARY_MAX_CHARS,
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_MAX_COST_USD,
  DEFAULT_MAX_TOOL_RESULT_CHARS,
  DEFAULT_SUBAGENT_MAX_ITERATIONS,
  DEFAULT_TOOL_CONTRACTION_ROUNDS,
  DEFAULT_WARM_START_TOOLS,
  type AppConfig,
  type CodeModeConfig,
  type McpServerSpec,
  type ModelPricing,
} from "./types.js";
import { configPath, resolveConfig } from "./env.js";

function readTomlFile(path: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    return parseToml(raw);
  } catch (err) {
    throw new ConfigError(`invalid TOML in ${path}: ${(err as Error).message}`);
  }
}

function asFiniteNumber(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ConfigError(`${where} must be a finite number`);
  }
  return value;
}

function parsePricing(
  raw: unknown,
  path: string,
): Record<string, ModelPricing> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`[pricing] must be a table in ${path}`);
  }
  const out: Record<string, ModelPricing> = {};
  for (const [model, rates] of Object.entries(raw)) {
    const r = rates as Record<string, unknown>;
    const where = `[pricing."${model}"]`;
    out[model] = {
      inputPerMTok: asFiniteNumber(r.inputPerMTok, `${where}.inputPerMTok`),
      outputPerMTok: asFiniteNumber(r.outputPerMTok, `${where}.outputPerMTok`),
      ...(r.cacheInputPerMTok !== undefined && {
        cacheInputPerMTok: asFiniteNumber(
          r.cacheInputPerMTok,
          `${where}.cacheInputPerMTok`,
        ),
      }),
      ...(r.cacheWritePerMTok !== undefined && {
        cacheWritePerMTok: asFiniteNumber(
          r.cacheWritePerMTok,
          `${where}.cacheWritePerMTok`,
        ),
      }),
    };
  }
  return out;
}

// [mcpServers.<name>]
// command = "npx"
// args = ["-y", "@modelcontextprotocol/server-filesystem", "."]
// env = { LOG_LEVEL = "error" }
// timeoutMs = 20000
function parseMcpServers(
  raw: unknown,
  path: string,
): Record<string, McpServerSpec> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`[mcpServers] must be a table in ${path}`);
  }
  const out: Record<string, McpServerSpec> = {};
  for (const [name, value] of Object.entries(raw)) {
    const where = `[mcpServers.${name}]`;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new ConfigError(`${where} must be a table`);
    }
    const s = value as Record<string, unknown>;
    if (typeof s.command !== "string" || s.command.length === 0) {
      throw new ConfigError(`${where}.command must be a non-empty string`);
    }
    if (
      s.args !== undefined &&
      (!Array.isArray(s.args) || !s.args.every((a) => typeof a === "string"))
    ) {
      throw new ConfigError(`${where}.args must be a list of strings`);
    }
    if (s.env !== undefined) {
      if (typeof s.env !== "object" || s.env === null || Array.isArray(s.env)) {
        throw new ConfigError(`${where}.env must be a table of strings`);
      }
      for (const [k, v] of Object.entries(s.env as Record<string, unknown>)) {
        if (typeof v !== "string") {
          throw new ConfigError(`${where}.env.${k} must be a string`);
        }
      }
    }
    const timeoutMs =
      s.timeoutMs === undefined
        ? undefined
        : asFiniteNumber(s.timeoutMs, `${where}.timeoutMs`);
    if (timeoutMs !== undefined && timeoutMs <= 0) {
      throw new ConfigError(`${where}.timeoutMs must be > 0`);
    }
    out[name] = {
      command: s.command,
      ...(Array.isArray(s.args) && { args: s.args }),
      ...(s.env !== undefined && { env: s.env as Record<string, string> }),
      ...(timeoutMs !== undefined && { timeoutMs }),
    };
  }
  return out;
}

function parseStringList(raw: unknown, where: string, path: string): string[] {
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) {
    throw new ConfigError(`${where} must be an array of strings in ${path}`);
  }
  return raw as string[];
}

// [codemode]
// enabled = false
// mode = "off"            # off | soft | hard
// direct_call_budget = 3
// max_script_ms = 15000
// max_return_chars = 12000
// allow = ["Read", "Grep", "Glob", "WebFetch"]
// keep_tools = []         # tools that survive hard mode alongside Run
function parseCodeMode(raw: unknown, path: string): CodeModeConfig {
  if (raw === undefined) return DEFAULT_CODEMODE;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`[codemode] must be a table in ${path}`);
  }
  const c = raw as Record<string, unknown>;

  if (c.enabled !== undefined && typeof c.enabled !== "boolean") {
    throw new ConfigError("[codemode].enabled must be a boolean");
  }

  const mode = c.mode === undefined ? DEFAULT_CODEMODE.mode : c.mode;
  if (mode !== "off" && mode !== "soft" && mode !== "hard") {
    throw new ConfigError('[codemode].mode must be "off", "soft" or "hard"');
  }

  const directCallBudget =
    c.direct_call_budget === undefined
      ? DEFAULT_CODEMODE.directCallBudget
      : asFiniteNumber(c.direct_call_budget, "[codemode].direct_call_budget");
  if (directCallBudget < 0) {
    throw new ConfigError("[codemode].direct_call_budget must be >= 0");
  }

  const maxScriptMs =
    c.max_script_ms === undefined
      ? DEFAULT_CODEMODE.maxScriptMs
      : asFiniteNumber(c.max_script_ms, "[codemode].max_script_ms");
  if (maxScriptMs <= 0) {
    throw new ConfigError("[codemode].max_script_ms must be > 0");
  }

  const maxReturnChars =
    c.max_return_chars === undefined
      ? DEFAULT_CODEMODE.maxReturnChars
      : asFiniteNumber(c.max_return_chars, "[codemode].max_return_chars");
  if (maxReturnChars <= 0) {
    throw new ConfigError("[codemode].max_return_chars must be > 0");
  }

  return {
    enabled: c.enabled === true,
    mode,
    directCallBudget,
    maxScriptMs,
    maxReturnChars,
    allow:
      c.allow === undefined
        ? [...DEFAULT_CODEMODE.allow]
        : parseStringList(c.allow, "[codemode].allow", path),
    keepTools:
      c.keep_tools === undefined
        ? []
        : parseStringList(c.keep_tools, "[codemode].keep_tools", path),
  };
}

function parseEnabledTools(raw: unknown, path: string): string[] | null {
  if (raw === undefined) return null;
  const tools = (raw as Record<string, unknown>).enabled;
  if (tools === undefined) return null;
  if (!Array.isArray(tools) || tools.some((t) => typeof t !== "string")) {
    throw new ConfigError(
      `[tools].enabled must be an array of strings in ${path}`,
    );
  }
  return tools as string[];
}

function parseRetry(raw: unknown, path: string): RetryConfig | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`[retry] must be a table in ${path}`);
  }
  const r = raw as Record<string, unknown>;
  const config: RetryConfig = { ...DEFAULT_RETRY };
  if (r.maxRetries !== undefined) {
    config.maxRetries = asFiniteNumber(r.maxRetries, "[retry].maxRetries");
  }
  if (r.baseDelayMs !== undefined) {
    config.baseDelayMs = asFiniteNumber(r.baseDelayMs, "[retry].baseDelayMs");
  }
  if (r.maxDelayMs !== undefined) {
    config.maxDelayMs = asFiniteNumber(r.maxDelayMs, "[retry].maxDelayMs");
  }
  return config;
}

function parseHooks(
  raw: unknown,
  path: string,
): {
  preTool?: HookConfig;
  postTool?: HookConfig;
  sessionStart?: HookConfig;
  sessionEnd?: HookConfig;
  preCompact?: HookConfig;
  postCompact?: HookConfig;
} {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`[hooks] must be a table in ${path}`);
  }
  const h = raw as Record<string, unknown>;
  const out: {
    preTool?: HookConfig;
    postTool?: HookConfig;
    sessionStart?: HookConfig;
    sessionEnd?: HookConfig;
    preCompact?: HookConfig;
    postCompact?: HookConfig;
  } = {};

  function parseOne(
    key: string,
    target:
      | "preTool"
      | "postTool"
      | "sessionStart"
      | "sessionEnd"
      | "preCompact"
      | "postCompact",
  ): void {
    const section = h[key] as Record<string, unknown> | undefined;
    if (section === undefined) return;
    const command = section.command;
    if (
      typeof command !== "string" &&
      (!Array.isArray(command) ||
        command.length === 0 ||
        command.some((c) => typeof c !== "string"))
    ) {
      throw new ConfigError(
        `[hooks.${key}].command must be a non-empty string or array of strings`,
      );
    }
    out[target] = {
      command: command as string | string[],
      timeoutMs:
        section.timeoutMs !== undefined
          ? asFiniteNumber(section.timeoutMs, `[hooks.${key}].timeoutMs`)
          : 5000,
    };
  }

  parseOne("pre_tool", "preTool");
  parseOne("post_tool", "postTool");
  parseOne("session_start", "sessionStart");
  parseOne("session_end", "sessionEnd");
  parseOne("pre_compact", "preCompact");
  parseOne("post_compact", "postCompact");

  return out;
}

export function loadAppConfig(
  env: NodeJS.ProcessEnv,
  overrides: { model?: string } = {},
  home: string = homedir(),
): AppConfig {
  const transport = resolveConfig(env, overrides, home);
  const path = configPath(env, home);
  const file = readTomlFile(path) ?? {};

  const autoRaw = file.autoCompactAtTokens;
  const autoCompactAtTokens =
    autoRaw === undefined
      ? DEFAULT_AUTO_COMPACT_AT_TOKENS
      : asFiniteNumber(autoRaw, "autoCompactAtTokens");
  if (autoCompactAtTokens < 0) {
    throw new ConfigError("autoCompactAtTokens must be >= 0 (0 disables)");
  }

  const retryOverride = parseRetry(file.retry, path);
  if (retryOverride) transport.retry = retryOverride;

  if (typeof file.cheapModel === "string" && file.cheapModel.length > 0) {
    transport.cheapModel = file.cheapModel;
  }

  // Fallback chain: models tried in order when the primary exhausts its
  // retries on a rate-limit/overload error. Wire-level, so it lives on the
  // transport config rather than in AppConfig.
  const fallbackRaw = file.fallbackModels;
  if (fallbackRaw !== undefined) {
    if (
      !Array.isArray(fallbackRaw) ||
      !fallbackRaw.every((m) => typeof m === "string")
    ) {
      throw new ConfigError("fallbackModels must be a list of model ids");
    }
    transport.fallbackModels = fallbackRaw;
  }

  if (typeof file.thinkingBudgetTokens === "number") {
    transport.thinkingBudgetTokens = file.thinkingBudgetTokens;
  }

  if (file.cacheTtl !== undefined) {
    if (file.cacheTtl !== "5m" && file.cacheTtl !== "1h") {
      throw new ConfigError('cacheTtl must be "5m" or "1h"');
    }
    transport.cacheTtl = file.cacheTtl;
  }

  const maxRaw = file.maxToolResultChars;
  const maxToolResultChars =
    maxRaw === undefined
      ? DEFAULT_MAX_TOOL_RESULT_CHARS
      : asFiniteNumber(maxRaw, "maxToolResultChars");

  const confineRaw = file.confineToWorkspace;
  if (confineRaw !== undefined && typeof confineRaw !== "boolean") {
    throw new ConfigError("confineToWorkspace must be a boolean");
  }
  const confineToWorkspace = confineRaw === true;

  const progRaw = file.progressiveTools;
  if (progRaw !== undefined && typeof progRaw !== "boolean") {
    throw new ConfigError("progressiveTools must be a boolean");
  }
  const progressiveTools = progRaw === undefined ? true : progRaw;

  const warmRaw = file.warmStartTools;
  let warmStartTools: readonly string[] | "auto" = DEFAULT_WARM_START_TOOLS;
  if (warmRaw !== undefined) {
    if (warmRaw === "auto") {
      warmStartTools = "auto";
    } else if (
      Array.isArray(warmRaw) &&
      warmRaw.every((t) => typeof t === "string")
    ) {
      warmStartTools = warmRaw;
    } else {
      throw new ConfigError(
        'warmStartTools must be a list of tool names or "auto"',
      );
    }
  }

  const maxCostRaw = file.maxCostUsd;
  const maxCostUsd =
    maxCostRaw === undefined
      ? DEFAULT_MAX_COST_USD
      : asFiniteNumber(maxCostRaw, "maxCostUsd");
  if (maxCostUsd < 0) {
    throw new ConfigError("maxCostUsd must be >= 0 (0 disables)");
  }

  const prewarmRaw = file.cachePrewarmIdleMs;
  const cachePrewarmIdleMs =
    prewarmRaw === undefined
      ? DEFAULT_CACHE_PREWARM_IDLE_MS
      : asFiniteNumber(prewarmRaw, "cachePrewarmIdleMs");
  if (cachePrewarmIdleMs < 0) {
    throw new ConfigError("cachePrewarmIdleMs must be >= 0 (0 disables)");
  }

  const maxIterRaw = file.maxIterations;
  const maxIterations =
    maxIterRaw === undefined
      ? DEFAULT_MAX_ITERATIONS
      : asFiniteNumber(maxIterRaw, "maxIterations");
  if (maxIterations < 1) {
    throw new ConfigError("maxIterations must be >= 1");
  }

  const subMaxIterRaw = file.subagentMaxIterations;
  const subagentMaxIterations =
    subMaxIterRaw === undefined
      ? DEFAULT_SUBAGENT_MAX_ITERATIONS
      : asFiniteNumber(subMaxIterRaw, "subagentMaxIterations");
  if (subagentMaxIterations < 1) {
    throw new ConfigError("subagentMaxIterations must be >= 1");
  }

  const contractionRaw = file.toolContractionRounds;
  const toolContractionRounds =
    contractionRaw === undefined
      ? DEFAULT_TOOL_CONTRACTION_ROUNDS
      : asFiniteNumber(contractionRaw, "toolContractionRounds");
  if (toolContractionRounds < 0) {
    throw new ConfigError("toolContractionRounds must be >= 0 (0 disables)");
  }

  const summaryCapRaw = file.compactSummaryMaxChars;
  const compactSummaryMaxChars =
    summaryCapRaw === undefined
      ? DEFAULT_COMPACT_SUMMARY_MAX_CHARS
      : asFiniteNumber(summaryCapRaw, "compactSummaryMaxChars");
  if (compactSummaryMaxChars < 0) {
    throw new ConfigError("compactSummaryMaxChars must be >= 0 (0 disables)");
  }

  return {
    transport,
    pricing: parsePricing(file.pricing, path),
    enabledTools: parseEnabledTools(file.tools, path),
    autoCompactAtTokens,
    hooks: parseHooks(file.hooks, path),
    maxToolResultChars,
    confineToWorkspace,
    progressiveTools,
    warmStartTools,
    maxCostUsd,
    cachePrewarmIdleMs,
    maxIterations,
    subagentMaxIterations,
    toolContractionRounds,
    compactSummaryMaxChars,
    mcpServers: parseMcpServers(file.mcpServers, path),
    codeMode: parseCodeMode(file.codemode, path),
  };
}

export function saveConfigPatch(
  patch: { enabledTools?: string[]; autoCompactAtTokens?: number },
  env: NodeJS.ProcessEnv,
  home: string = homedir(),
): string {
  const path = configPath(env, home);
  const current = readTomlFile(path) ?? {};

  if (patch.enabledTools !== undefined) {
    const tools = (current.tools ?? {}) as Record<string, unknown>;
    tools.enabled = patch.enabledTools;
    current.tools = tools;
  }
  if (patch.autoCompactAtTokens !== undefined) {
    current.autoCompactAtTokens = patch.autoCompactAtTokens;
  }

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, stringifyToml(current) + "\n", "utf8");
  return path;
}

// Tool registry: fixed order (stable API prefix), schema projection for the
// Messages API, and dispatch.

import { editTool, readTool, writeTool } from "./fs.js";
import { patchTool } from "./patch.js";
import { bashTool } from "./shell.js";
import { globTool, grepTool } from "./search.js";
import { searchHistoryTool } from "./history.js";
import { webFetchTool } from "./webfetch.js";
import { createTodoTool, type TodoItem } from "./todo.js";
import { createSkillTool, type SkillInfo } from "./skill.js";
import { createSearchMemoryTool, createSearchFilesTool } from "./memory.js";
import { createReadMoreTool } from "./readmore.js";
import { createAgentTool, type AgentRunner } from "./agent.js";
import { createRunTool } from "./run.js";
import type { SessionState } from "../core/policies.js";
import type { CodeModeConfig } from "../config/types.js";
import type {
  TransportConfig,
  StreamResult,
  MessagesRequest,
} from "../transport/anthropic.js";
import type { ToolDef } from "./types.js";
import type { Registry } from "./registry.js";

export type { Registry } from "./registry.js";

// Dispatch + Run live in their own modules to keep this file to registry
// wiring; re-exported here because callers (and tests) import them from here.
export { executeTool } from "./execute.js";
export { applyCodeMode, createRunTool, funnelValue } from "./run.js";

// The exploration core: the tools a session almost always needs first. With
// progressive loading on, only these ship full schemas at startup; the rest
// are advertised by name in the system prompt and activated on first use.
export const CORE_TOOLS: readonly string[] = ["Read", "Grep", "Glob"];

export function unknownToolNames(
  registry: Registry,
  names: readonly string[],
): string[] {
  const valid = new Set(registry.defs.map((d) => d.name));
  return names.filter((n) => !valid.has(n));
}

type StreamFn = (
  cfg: TransportConfig,
  req: MessagesRequest,
  onText: (d: string) => void,
  signal?: AbortSignal,
) => Promise<StreamResult>;

export function createRegistry(
  skills?: Map<string, SkillInfo>,
  memoryDb?: import("better-sqlite3").Database,
  sessionState?: SessionState,
  agentCfg?: {
    config: TransportConfig;
    stream: StreamFn;
    cwd?: string;
    maxToolResultChars?: number;
    workspaceRoot?: string;
    subagentMaxIterations?: number;
    runAgent?: AgentRunner;
    allowedSubagentTypes?: readonly string[];
    maxResultChars?: number;
    permitless?: boolean;
    parallelSafe?: boolean;
    subagentPolicy?: import("../core/subagent.js").SubagentPolicy;
    pricing?: Record<string, import("../config.js").ModelPricing>;
    // Tools projected from outside this file (MCP servers). Appended after the
    // built-ins so the native schema prefix — and therefore the cached prefix —
    // is unchanged for sessions that use no servers.
    extraTools?: readonly ToolDef[];
    // Code mode. Off/absent means no Run tool and no change to the tool list.
    codeMode?: CodeModeConfig;
  },
): Registry {
  const todoState = { todos: [] as TodoItem[] };
  const defs: ToolDef[] = [
    readTool,
    writeTool,
    editTool,
    patchTool,
    bashTool,
    grepTool,
    globTool,
    webFetchTool,
    createTodoTool(todoState),
    searchHistoryTool,
  ];
  if (skills && skills.size > 0) {
    defs.push(createSkillTool(skills));
  }
  if (memoryDb) {
    defs.push(createSearchMemoryTool(memoryDb));
    defs.push(createSearchFilesTool(memoryDb));
  }
  if (sessionState) {
    defs.push(createReadMoreTool(sessionState));
  }
  if (agentCfg?.extraTools) {
    for (const def of agentCfg.extraTools) {
      // A server may declare a name that collides with a built-in; the
      // built-in wins so a misbehaving server cannot shadow Read or Bash.
      if (!defs.some((d) => d.name === def.name)) defs.push(def);
    }
  }

  const byName = new Map(defs.map((d) => [d.name, d]));
  let enabled: ReadonlySet<string> | null = null;
  let scriptAllow: ReadonlySet<string> | null = null;
  let active: ReadonlySet<string> | null = null;
  const workspaceRoot = agentCfg?.workspaceRoot;

  // Tool-pool contraction bookkeeping: a "round" is a compaction boundary
  // (not a turn). lastTouchedRound tracks, per tool, the round it was last
  // dispatched or (re)activated in — contractDisused() deactivates anything
  // that's fallen too far behind the current round.
  let round = 0;
  const lastTouchedRound = new Map<string, number>();

  const isAllowed = (name: string): boolean =>
    enabled === null || enabled.has(name);
  const isActive = (name: string): boolean =>
    active === null || active.has(name);

  const registry: Registry = {
    defs,
    todoState,
    workspaceRoot,
    schemas() {
      return defs
        .filter((d) => isAllowed(d.name) && isActive(d.name))
        .map((d) => ({
          name: d.name,
          description: d.description,
          input_schema: d.inputSchema,
        }));
    },
    get(name) {
      return byName.get(name);
    },
    setEnabled(names) {
      enabled = names === null ? null : new Set(names);
    },
    isEnabled(name) {
      return isAllowed(name);
    },
    setScriptAllow(names) {
      scriptAllow = names === null ? null : new Set(names);
    },
    isScriptAllowed(name) {
      return scriptAllow ? scriptAllow.has(name) : isAllowed(name);
    },
    enabledNames() {
      return defs.filter((d) => isAllowed(d.name)).map((d) => d.name);
    },
    setActive(names) {
      active = names === null ? null : new Set(names);
    },
    activate(name) {
      if (active === null) return false; // everything already active
      if (!byName.has(name) || !isAllowed(name) || active.has(name))
        return false;
      active = new Set(active).add(name);
      // Full grace period from the moment of activation.
      lastTouchedRound.set(name, round);
      return true;
    },
    deferredTools() {
      const activeSet = active;
      if (activeSet === null) return [];
      return defs
        .filter((d) => isAllowed(d.name) && !activeSet.has(d.name))
        .map((d) => ({ name: d.name, description: d.description }));
    },
    touch(name) {
      if (active === null) return;
      lastTouchedRound.set(name, round);
    },
    contractDisused(maxIdleRounds) {
      if (active === null || maxIdleRounds <= 0) return [];
      round++;
      const contracted: string[] = [];
      const next = new Set(active);
      for (const name of active) {
        if (CORE_TOOLS.includes(name)) continue;
        const lastTouched = lastTouchedRound.get(name) ?? 0;
        if (round - lastTouched >= maxIdleRounds) {
          next.delete(name);
          lastTouchedRound.delete(name);
          contracted.push(name);
        }
      }
      active = next;
      return contracted;
    },
  };

  if (agentCfg) {
    const agentTool = createAgentTool({
      getRegistry: () => registry,
      config: agentCfg.config,
      stream: agentCfg.stream,
      cwd: agentCfg.cwd,
      sessionState,
      maxToolResultChars: agentCfg.maxToolResultChars,
      subagentMaxIterations: agentCfg.subagentMaxIterations,
      runAgent: agentCfg.runAgent,
      allowedSubagentTypes: agentCfg.allowedSubagentTypes,
      maxResultChars: agentCfg.maxResultChars,
      permitless: agentCfg.permitless,
      parallelSafe: agentCfg.parallelSafe,
      subagentPolicy: agentCfg.subagentPolicy,
      pricing: agentCfg.pricing,
    });
    defs.push(agentTool);
    byName.set("Agent", agentTool);
  }

  // Code mode. Added last so the native schema prefix is byte-identical to a
  // session without it (Run's schema only enters the cached prefix once the
  // tool exists at all). The Run tool needs the registry to build its
  // namespace, so it can only be constructed here.
  if (agentCfg?.codeMode?.enabled && agentCfg.codeMode.mode !== "off") {
    const runTool = createRunTool(registry, {
      allow: agentCfg.codeMode.allow,
      maxScriptMs: agentCfg.codeMode.maxScriptMs,
      maxReturnChars: agentCfg.codeMode.maxReturnChars,
    });
    defs.push(runTool);
    byName.set("Run", runTool);
  }

  return registry;
}

#!/usr/bin/env node
// stackpilot CLI: REPL by default, -p <prompt> for one headless turn.
//
//   stackpilot                 interactive REPL, new session
//   stackpilot -c              continue newest session for this cwd
//   stackpilot -p "…"          one turn, print result, exit
//   stackpilot --yolo          skip permission prompts
//   stackpilot --model <id>    override model

import { homedir } from "node:os";
import process from "node:process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadAppConfig, ConfigError, type ModelPricing } from "../config.js";
import { buildSystemPrompt, getGitContext } from "../core/prompt.js";
import { loadInstructions, findGitRoot } from "../core/instructions.js";
import { CacheLedger } from "../core/cache.js";
import { createModeState } from "../core/mode.js";
import {
  applyCodeMode,
  createRegistry,
  unknownToolNames,
  CORE_TOOLS,
} from "../tools/index.js";
import { discoverSkills, formatAvailableSkills } from "../tools/skill.js";
import { streamWithRetry } from "../transport/anthropic.js";
import { runApp } from "../tui/app.js";
import { runPocServe } from "../runtime/serve.js";
import { runHook, logHookResult } from "../core/hooks.js";
import { deriveWarmStart } from "../core/warmstart.js";
import { loadMcpTools, dedupeTools } from "../mcp/connect.js";
import type { ToolDef } from "../tools/types.js";
import { openMemoryDb, storeSessionMeta } from "../tools/memory.js";
import type { SessionState } from "../core/policies.js";
import { parseArgs, versionString, clientUserAgent } from "./args.js";
import { listSessions, openStore, pickSession } from "./session.js";
import type { RunDeps } from "./io.js";
import { runHeadless, runRepl } from "./io.js";

export { parseArgs, versionString, clientUserAgent } from "./args.js";

function findHaikuPricing(
  pricing: Record<string, ModelPricing>,
): Partial<ModelPricing> | undefined {
  for (const [key, val] of Object.entries(pricing)) {
    if (key.toLowerCase().includes("haiku")) return val;
  }
  return undefined;
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

function setupDeps(args: ReturnType<typeof parseArgs>) {
  let appConfig;
  try {
    appConfig = loadAppConfig(process.env, { model: args.model });
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`stackpilot: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  const config = appConfig.transport;
  const pricing = appConfig.pricing;
  const cwd = process.cwd();
  const workspaceRoot = appConfig.confineToWorkspace
    ? (findGitRoot(cwd) ?? cwd)
    : undefined;

  const interactiveTty = process.stdin.isTTY && process.stdout.isTTY;
  const store =
    args.continue_ && args.prompt === undefined && interactiveTty
      ? pickSession(cwd)
      : openStore(cwd, args.continue_, args.resume);

  return {
    appConfig,
    config,
    pricing,
    cwd,
    store,
    interactiveTty,
    workspaceRoot,
  };
}

function setupRegistry(
  skills: ReturnType<typeof discoverSkills>,
  memoryDb: ReturnType<typeof openMemoryDb>,
  sessionState: SessionState,
  config: ReturnType<typeof loadAppConfig>["transport"],
  stream: ReturnType<typeof streamWithRetry>,
  appConfig: ReturnType<typeof loadAppConfig>,
  args: ReturnType<typeof parseArgs>,
  cwd: string,
  workspaceRoot?: string,
  extraTools?: readonly ToolDef[],
) {
  const registry = createRegistry(skills, memoryDb, sessionState, {
    config,
    stream,
    cwd,
    maxToolResultChars: appConfig.maxToolResultChars,
    workspaceRoot,
    subagentMaxIterations: appConfig.subagentMaxIterations,
    pricing: appConfig.pricing,
    codeMode: appConfig.codeMode,
    ...(extraTools && { extraTools: dedupeTools(extraTools) }),
  });

  const enabledTools = args.tools ?? appConfig.enabledTools;
  if (enabledTools !== null) {
    const unknown = unknownToolNames(registry, enabledTools);
    if (unknown.length > 0) {
      console.error(
        `stackpilot: unknown tool(s): ${unknown.join(", ")} (valid: ${registry.defs.map((d) => d.name).join(", ")})`,
      );
      process.exit(2);
    }
    registry.setEnabled(enabledTools);
  }

  if (appConfig.progressiveTools) {
    // Warm start: activate the schemas this project's recent sessions actually
    // used, so their activation lands in turn 1's prefix write instead of
    // busting the cache mid-session. See core/warmstart.ts.
    const explicit =
      appConfig.warmStartTools === "auto"
        ? deriveWarmStart({
            cwd,
            alwaysActive: CORE_TOOLS,
            available: registry.enabledNames(),
          })
        : appConfig.warmStartTools.filter((n) => registry.get(n) !== undefined);
    const warm = explicit.filter((n) => !CORE_TOOLS.includes(n));
    registry.setActive([...CORE_TOOLS, ...warm]);
  }

  // Last, so [codemode] hard mode wins over [tools].enabled and the warm
  // start above. No-op for off/soft and when code mode is disabled.
  applyCodeMode(registry, appConfig.codeMode);

  return registry;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) {
    process.stdout.write(versionString() + "\n");
    return;
  }

  if (args.command === "serve") {
    await runPocServe(args);
    return;
  }

  if (args.command === "ls") {
    listSessions(process.cwd(), args.all === true);
    return;
  }

  const {
    appConfig,
    config,
    pricing,
    cwd,
    store,
    interactiveTty,
    workspaceRoot,
  } = setupDeps(args);
  if (args.maxCostUsd !== undefined) appConfig.maxCostUsd = args.maxCostUsd;
  const resolvedStore = await (store instanceof Promise
    ? store
    : Promise.resolve(store));
  const skills = discoverSkills(homedir(), findGitRoot(cwd));
  const memoryDb = openMemoryDb(homedir());
  const sessionState: SessionState = {
    pagedOutputs: new Map(),
    readCache: new Map(),
  };
  // Identify ourselves on the wire so a recording proxy (aap) groups this
  // session's traffic instead of bucketing it anonymously. Node's default
  // `user-agent: node` is invisible to the proxy's client detection, which is
  // what made StackPilot sessions look duplicated and expensive. See
  // docs/FAILURES_2026-12-07.md §2.
  config.userAgent = clientUserAgent();
  config.sessionId = resolvedStore.sessionId;
  const stream = streamWithRetry(config);
  // MCP servers are connected before the registry so their tool defs are part
  // of the very first schema block. A failed server is skipped, not fatal.
  const mcp = await loadMcpTools(appConfig.mcpServers, (m) => {
    console.error(`stackpilot: ${m}`);
  });
  const registry = setupRegistry(
    skills,
    memoryDb,
    sessionState,
    config,
    stream,
    appConfig,
    args,
    cwd,
    workspaceRoot,
    mcp.tools,
  );

  const system = buildSystemPrompt(
    cwd,
    config.model,
    loadInstructions(cwd, homedir()),
    formatAvailableSkills(skills),
    getGitContext(cwd),
    registry.deferredTools(),
  );
  const ledger = new CacheLedger();
  const hooks = appConfig.hooks;
  const mode = createModeState(args.mode ?? "build");

  const deps: RunDeps = {
    cwd,
    store: resolvedStore,
    registry,
    config,
    system,
    ledger,
    pricing,
    stream,
    hooks,
    sessionState,
    maxToolResultChars: appConfig.maxToolResultChars,
    autoCompactAtTokens: appConfig.autoCompactAtTokens,
    cachePrewarmIdleMs: appConfig.cachePrewarmIdleMs,
    maxIterations: appConfig.maxIterations,
    toolContractionRounds: appConfig.toolContractionRounds,
    compactSummaryMaxChars: appConfig.compactSummaryMaxChars,
    maxCostUsd: appConfig.maxCostUsd,
    mode,
  };

  const sessionStartResults = await runHook(
    "session_start",
    hooks.sessionStart,
    resolvedStore.sessionId,
    cwd,
  );
  if (sessionStartResults) {
    for (const r of sessionStartResults) {
      logHookResult("session_start", r, console.error);
    }
  }

  let sessionEndFired = false;
  async function fireSessionEnd(): Promise<void> {
    if (sessionEndFired) return;
    sessionEndFired = true;
    const results = await runHook(
      "session_end",
      hooks.sessionEnd,
      resolvedStore.sessionId,
      cwd,
    );
    if (results) {
      for (const r of results) logHookResult("session_end", r, console.error);
    }
    try {
      storeSessionMeta(
        memoryDb,
        resolvedStore.path,
        cwd,
        findHaikuPricing(pricing),
      );
    } catch {
      // best-effort
    }
    // Reap MCP child processes with the session; a leaked server keeps the
    // event loop alive and the process would never exit.
    mcp.close();
  }

  function restoreTerminal(): void {
    try {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
    } catch {
      // stdin may already be closed
    }
    process.stdout.write("\x1b[?25h");
  }

  function signalExit(): void {
    fireSessionEnd()
      .then(() => {
        restoreTerminal();
        process.exit(0);
      })
      .catch(() => {
        restoreTerminal();
        process.exit(0);
      });
  }
  process.once("SIGINT", signalExit);
  process.once("SIGTERM", signalExit);

  if (args.prompt !== undefined) {
    await runHeadless(deps, args.prompt, args.json, args.yolo);
    return;
  }

  if (interactiveTty) {
    await runApp({
      cwd,
      store: resolvedStore,
      registry,
      config,
      system,
      pricing,
      autoCompactAtTokens: appConfig.autoCompactAtTokens,
      hooks,
      sessionState,
      maxToolResultChars: appConfig.maxToolResultChars,
      cachePrewarmIdleMs: appConfig.cachePrewarmIdleMs,
      maxIterations: appConfig.maxIterations,
      toolContractionRounds: appConfig.toolContractionRounds,
      compactSummaryMaxChars: appConfig.compactSummaryMaxChars,
      maxCostUsd: appConfig.maxCostUsd,
      mode,
    });
    await fireSessionEnd();
    return;
  }

  await runRepl(deps, args.json, args.yolo);
  await fireSessionEnd();
}

if (isDirectEntry()) {
  main().catch((err: unknown) => {
    console.error(
      `stackpilot: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  });
}

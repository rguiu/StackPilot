// CLI entry for the read-only POC: build a read-only registry, start the
// runtime + local server, and wait for Ctrl+C.

import { homedir } from "node:os";
import process from "node:process";
import { loadAppConfig } from "../config.js";
import { buildSystemPrompt, getGitContext } from "../core/prompt.js";
import { findGitRoot, loadInstructions } from "../core/instructions.js";
import { createRegistry } from "../tools/index.js";
import { streamWithRetry } from "../transport/anthropic.js";
import type { SessionState } from "../core/policies.js";
import type { CliArgs } from "../cli/args.js";
import { PocRuntime, POC_SYSTEM_ADDENDUM } from "./poc.js";
import { startPocServer } from "./poc-server.js";

export const POC_TOOLS: readonly string[] = ["Read", "Grep", "Glob", "Agent"];

export async function runPocServe(args: CliArgs): Promise<void> {
  const appConfig = loadAppConfig(process.env, { model: args.model });
  const config = appConfig.transport;
  const cwd = process.cwd();
  const workspaceRoot = appConfig.confineToWorkspace
    ? (findGitRoot(cwd) ?? cwd)
    : undefined;
  const sessionState: SessionState = {
    pagedOutputs: new Map(),
    readCache: new Map(),
  };
  const stream = streamWithRetry(config);

  const holder: { runtime?: PocRuntime } = {};
  const registry = createRegistry(undefined, undefined, sessionState, {
    config,
    stream,
    cwd,
    maxToolResultChars: appConfig.maxToolResultChars,
    workspaceRoot,
    subagentMaxIterations: appConfig.subagentMaxIterations,
    pricing: appConfig.pricing,
    subagentPolicy: { allowedTools: [] },
    runAgent: (sub, signal) => {
      const active = holder.runtime;
      if (!active) throw new Error("POC runtime is not ready");
      return active.runAgent(sub, signal);
    },
    allowedSubagentTypes: ["explore"],
    maxResultChars: 24_000,
    // The POC is read-only by registry construction and explore-only by
    // allowedSubagentTypes, so the Agent tool can be promptless and parallel.
    permitless: true,
    parallelSafe: true,
  });
  registry.setEnabled(POC_TOOLS);
  registry.setActive(null);

  const system =
    buildSystemPrompt(
      cwd,
      config.model,
      loadInstructions(cwd, homedir()),
      "",
      getGitContext(cwd),
      [],
    ) +
    "\n\n" +
    POC_SYSTEM_ADDENDUM;

  const runtime = new PocRuntime({
    cwd,
    config,
    registry,
    system,
    stream,
    pricing: appConfig.pricing,
    maxToolResultChars: appConfig.maxToolResultChars,
    maxIterations: appConfig.maxIterations,
    sessionState,
  });
  holder.runtime = runtime;

  const server = await startPocServer(runtime, { port: args.port });
  process.stdout.write(
    [
      `stackpilot POC · read-only · ${config.model}`,
      `session ${runtime.main.id}`,
      `open ${server.url}`,
      "Ctrl+C to stop",
      "",
    ].join("\n"),
  );

  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  runtime.interrupt();
  await server.close();
}

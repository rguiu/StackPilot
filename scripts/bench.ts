#!/usr/bin/env node
// Benchmark harness: run a fixed task suite through the real turn loop and
// report the numbers the cost claims in README / OPTIMIZATION_IDEAS rest on.
//
//   npm run bench                       # measure, write benchmarks/last.json
//   npm run bench -- --baseline benchmarks/baseline.json   # compare
//   npm run bench -- --dry-run          # scripted model, no API key, no spend
//
//   # Code-mode fixture: ONE task, two strategies, scripted, no key needed.
//   npm run bench -- --dry-run --codemode off   # M0: one tool call per turn
//   npm run bench -- --dry-run --codemode hard   # M2: one Run script
//   npm run bench -- --dry-run --codemode both   # both, one invocation
//
// Design notes
// - Tasks run in PLAN mode, so write tools are refused: the suite measures
//   reading, searching and reasoning, and cannot damage the checkout.
// - Every task gets a fresh session in a temp home, so cache metrics are not
//   polluted by a previous task's prefix.
// - Metrics come from TurnStats (the same numbers `/usage` shows), not from a
//   proxy, so what you measure is what the agent bills.
// - A recorded run is only comparable to another recorded run: same model, same
//   suite. The report always names the model and the suite version.
// - The --codemode fixture is the exception to the plan-mode rule (see
//   runCodeModeSuite): the Run tool is not plan-safe, and the fixture needs it.
//   It substitutes a scripted tool-calling plan for the model, so its numbers
//   describe the mechanism, never a model's choices. Read the report's caveat.

import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import process from "node:process";
import {
  loadAppConfig,
  type AppConfig,
  type CodeModeConfig,
} from "../src/config.js";
import { applyCodeMode, createRegistry } from "../src/tools/index.js";
import { SessionStore } from "../src/session/store.js";
import { CacheLedger } from "../src/core/cache.js";
import { createModeState } from "../src/core/mode.js";
import { buildSystemPrompt, getGitContext } from "../src/core/prompt.js";
import { loadInstructions, findGitRoot } from "../src/core/instructions.js";
import { reduce } from "../src/core/reducer.js";
import { runTurn } from "../src/core/loop.js";
import { streamWithRetry } from "../src/transport/anthropic.js";
import {
  CODEMODE_TASK,
  planFor,
  type CodeModeFlag,
} from "../src/bench/codemode.js";
import {
  scriptedToolStream,
  type RequestPayload,
} from "../src/bench/scripted.js";
import {
  SUITE_VERSION,
  TASKS,
  compareReports,
  scriptedStream,
  statsToResult,
  summarize,
  type BenchReport,
  type TaskResult,
} from "../src/bench/report.js";

async function runSuite(dryRun: boolean): Promise<BenchReport> {
  const appConfig = loadAppConfig(process.env);
  const config = appConfig.transport;
  const cwd = process.cwd();
  const home = mkdtempSync(join(tmpdir(), "sp-bench-"));
  const stream = dryRun ? scriptedStream() : streamWithRetry(config);
  const results: TaskResult[] = [];

  for (const task of TASKS) {
    // Fresh session per task: a shared store would let task n cache-hit on
    // task n-1's prefix and inflate the hit rate.
    const store = SessionStore.create(cwd, home);
    const registry = createRegistry(
      undefined,
      undefined,
      { pagedOutputs: new Map(), readCache: new Map() },
      dryRun ? undefined : { config, stream, cwd },
    );
    if (appConfig.progressiveTools)
      registry.setActive(["Read", "Grep", "Glob"]);
    const system = buildSystemPrompt(
      cwd,
      config.model,
      loadInstructions(cwd, homedir()),
      "",
      getGitContext(cwd),
      registry.deferredTools(),
    );
    const started = Date.now();
    try {
      const stats = await runTurn(
        {
          cwd,
          store,
          registry,
          config,
          system,
          stream,
          io: {
            onText: () => {},
            onToolStart: () => {},
            onToolEnd: () => {},
            // Plan mode already refuses writes; deny anything else the suite
            // did not anticipate rather than prompting in a benchmark.
            permit: () => Promise.resolve({ allowed: false }),
          },
          ledger: new CacheLedger(),
          pricing: appConfig.pricing,
          // Plan mode is the safety property of this harness.
          mode: createModeState("plan"),
          maxIterations: appConfig.maxIterations,
          maxToolResultChars: appConfig.maxToolResultChars,
          autoCompactAtTokens: appConfig.autoCompactAtTokens,
          toolContractionRounds: appConfig.toolContractionRounds,
          compactSummaryMaxChars: appConfig.compactSummaryMaxChars,
        },
        task.prompt,
      );
      results.push(statsToResult(task.id, Date.now() - started, stats));
    } catch (err) {
      results.push({
        id: task.id,
        ok: false,
        wallMs: Date.now() - started,
        requests: 0,
        toolCalls: 0,
        freshInput: 0,
        cachedInput: 0,
        cacheWriteInput: 0,
        output: 0,
        hitRate: 0,
        costUsd: null,
        notes: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return summarize(results, config.model, dryRun);
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

const CODEMODE_CAVEAT =
  "Scripted model: the assistant turns are a fixed plan, so this measures the " +
  "mechanism (API round-trips and context tokens per strategy) against the real " +
  "repository. It does NOT measure whether a real model would write, or prefer, " +
  "the Run script when offered both.";

// Last assistant text on the active path, in chars. Measured from the session
// tree rather than from the plan, so "size of the final answer" is what the
// turn actually produced.
function finalAnswerChars(store: SessionStore): number {
  const messages = reduce(store.all()).messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== "assistant") continue;
    return m.content.reduce(
      (n, b) => n + (b.type === "text" ? b.text.length : 0),
      0,
    );
  }
  return 0;
}

// The code-mode fixture: one task, one strategy, a scripted plan instead of a
// model. `mode` is forced into the loaded config exactly as a [codemode] table
// would, then applyCodeMode runs exactly where the CLI runs it (last), so the
// arm's tool surface is the one a real session would have.
//
// Build mode, not plan mode: Run is deliberately not plan-safe (a script can
// call anything in its namespace), so plan mode would refuse it. The permit
// callback is what keeps this honest — it allows Run and nothing else, and
// every tool the fixture uses is read-only (Read/Grep/Glob are permitless).
async function runCodeModeSuite(
  appConfig: AppConfig,
  mode: CodeModeFlag,
  dryRun: boolean,
): Promise<BenchReport> {
  const plan = planFor(mode);
  const config = appConfig.transport;
  const cwd = process.cwd();
  const home = mkdtempSync(join(tmpdir(), "sp-bench-cm-"));
  const codeMode: CodeModeConfig = {
    ...appConfig.codeMode,
    enabled: mode !== "off",
    mode,
  };
  const requestsDetail: RequestPayload[] = [];
  // Scripted arm: the plan *is* the model. Live arm: the real transport, and
  // the model decides whether to use Run — which is the one question the
  // scripted arm cannot answer.
  const stream = dryRun
    ? scriptedToolStream(plan.steps, {
        onRequest: (p) => requestsDetail.push(p),
      })
    : streamWithRetry(config);
  const store = SessionStore.create(cwd, home);
  const registry = createRegistry(
    undefined,
    undefined,
    { pagedOutputs: new Map(), readCache: new Map() },
    {
      config,
      stream,
      cwd,
      maxToolResultChars: appConfig.maxToolResultChars,
      pricing: appConfig.pricing,
      codeMode,
    },
  );
  // Same progressive setup the CLI does, then hard mode last, as in main.ts.
  if (appConfig.progressiveTools) registry.setActive(["Read", "Grep", "Glob"]);
  applyCodeMode(registry, codeMode);

  const system = buildSystemPrompt(
    cwd,
    config.model,
    loadInstructions(cwd, homedir()),
    "",
    getGitContext(cwd),
    registry.deferredTools(),
  );
  const started = Date.now();
  try {
    const stats = await runTurn(
      {
        cwd,
        store,
        registry,
        config,
        system,
        stream,
        io: {
          onText: () => {},
          onToolStart: () => {},
          onToolEnd: () => {},
          // Run is the only tool here that asks, and the fixture needs it.
          // Everything else stays refused.
          permit: (name: string) =>
            Promise.resolve(
              name === "Run"
                ? { allowed: true }
                : { allowed: false, reason: "read-only fixture" },
            ),
        },
        ledger: new CacheLedger(),
        pricing: appConfig.pricing,
        mode: createModeState("build"),
        maxIterations: appConfig.maxIterations,
        maxToolResultChars: appConfig.maxToolResultChars,
        autoCompactAtTokens: appConfig.autoCompactAtTokens,
        toolContractionRounds: appConfig.toolContractionRounds,
        compactSummaryMaxChars: appConfig.compactSummaryMaxChars,
      },
      CODEMODE_TASK.prompt,
    );
    const result = statsToResult(
      CODEMODE_TASK.id,
      Date.now() - started,
      stats,
      {
        requestsDetail,
        finalAnswerChars: finalAnswerChars(store),
      },
    );
    // The model field names the configuration, not a model: nothing was called.
    const label = dryRun
      ? `scripted (configured model ${config.model} unused)`
      : config.model;
    return summarize([result], label, dryRun, {
      codeMode: mode,
      ...(dryRun ? { caveat: CODEMODE_CAVEAT } : {}),
    });
  } catch (err) {
    const result: TaskResult = {
      id: CODEMODE_TASK.id,
      ok: false,
      wallMs: Date.now() - started,
      requests: 0,
      toolCalls: 0,
      freshInput: 0,
      cachedInput: 0,
      cacheWriteInput: 0,
      output: 0,
      hitRate: 0,
      costUsd: null,
      notes: [],
      error: err instanceof Error ? err.message : String(err),
      requestsDetail,
    };
    const label = dryRun
      ? `scripted (configured model ${config.model} unused)`
      : config.model;
    return summarize([result], label, dryRun, {
      codeMode: mode,
      ...(dryRun ? { caveat: CODEMODE_CAVEAT } : {}),
    });
  }
}

function printCodeModeReport(report: BenchReport): void {
  const task = report.tasks[0];
  if (!task) return;
  const lines = [
    `code-mode fixture · mode ${report.codeMode ?? "?"} · model ${report.model}${report.scripted ? " (scripted)" : ""}`,
  ];
  if (!task.ok) {
    lines.push(`FAILED: ${task.error ?? "unknown error"}`);
  } else {
    lines.push(
      `requests ${task.requests} · tool calls ${task.toolCalls} · wall ${task.wallMs}ms`,
      `prompt ${task.freshInput} est. tokens (cumulative) · final context ${task.finalContextTokens} est. tokens`,
      `output ${task.output} est. tokens · answer ${task.finalAnswerChars} chars`,
    );
    for (const r of task.requestsDetail ?? []) {
      lines.push(
        `  req ${r.index}: system ${r.systemChars}c · tools ${r.toolsChars}c · messages ${r.messagesChars}c → ${r.promptTokens} est. tokens`,
      );
    }
  }
  process.stdout.write(lines.join("\n") + "\n");
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const baselinePath = arg("--baseline");
  const codeModeArg = arg("--codemode");

  // --codemode selects the single-task fixture, and the arm follows the mode:
  // off/soft → direct tool calls, hard → one Run script. `both` runs the pair
  // back to back, which is the honest way to record a comparison: the system
  // prompt embeds `git status`, so two separate invocations can see different
  // working-tree states and stop being like-for-like.
  if (codeModeArg !== undefined) {
    const modes: CodeModeFlag[] =
      codeModeArg === "both"
        ? ["off", "hard"]
        : codeModeArg === "off" ||
            codeModeArg === "soft" ||
            codeModeArg === "hard"
          ? [codeModeArg]
          : [];
    if (modes.length === 0) {
      process.stderr.write(
        `# --codemode must be off, soft, hard or both (got "${codeModeArg}")\n`,
      );
      process.exitCode = 2;
      return;
    }
    // The live arm needs a usable provider, not specifically an Anthropic key:
    // StackPilot also runs against Ollama/OpenAI-compatible endpoints. Let the
    // config loader decide, and turn its ConfigError into one clean line.
    let appConfig: AppConfig;
    try {
      appConfig = loadAppConfig(process.env);
    } catch (err) {
      process.stderr.write(
        `# ${err instanceof Error ? err.message : String(err)}\n` +
          "# (or pass --dry-run for the scripted fixture, which needs no provider)\n",
      );
      process.exitCode = 2;
      return;
    }
    if (codeModeArg === "both" && arg("--out") !== undefined) {
      process.stderr.write(
        "# --out names one file; --codemode both writes benchmarks/codemode-<mode>.json\n",
      );
      process.exitCode = 2;
      return;
    }
    for (const mode of modes) {
      const outPath = arg("--out") ?? `benchmarks/codemode-${mode}.json`;
      process.stderr.write(
        `# code-mode fixture · ${mode} · ${dryRun ? "scripted model, no API calls" : `live model ${appConfig.transport.model}`}\n`,
      );
      const report = await runCodeModeSuite(appConfig, mode, dryRun);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
      process.stderr.write(`# wrote ${outPath}\n`);
      printCodeModeReport(report);
      if (report.tasks.some((t) => !t.ok)) process.exitCode = 1;
    }
    return;
  }

  const outPath = arg("--out") ?? "benchmarks/last.json";

  if (dryRun) {
    process.stderr.write("# dry run: scripted model, no API calls\n");
  }
  const report = await runSuite(dryRun);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  process.stderr.write(`# wrote ${outPath}\n`);

  const t = report.totals;
  process.stdout.write(
    [
      `suite v${report.suiteVersion} · model ${report.model}${report.scripted ? " (scripted)" : ""}`,
      `requests ${t.requests} · tools ${t.toolCalls} · hit ${(t.hitRate * 100).toFixed(1)}%`,
      `in ${t.freshInput} fresh / ${t.cachedInput} cached · out ${t.output}`,
      `cost ${t.costUsd === null ? "unpriced" : `$${t.costUsd.toFixed(4)}`} · wall ${(t.wallMs / 1000).toFixed(1)}s`,
    ].join("\n") + "\n",
  );

  if (baselinePath) {
    const baseline = JSON.parse(
      readFileSync(baselinePath, "utf8"),
    ) as BenchReport;
    if (baseline.suiteVersion !== report.suiteVersion) {
      process.stderr.write(
        "# suite version changed — comparison not meaningful\n",
      );
    }
    const rows = compareReports(report, baseline);
    process.stdout.write("\nvs " + baselinePath + "\n");
    for (const r of rows) {
      const sign = r.deltaPct > 0 ? "+" : "";
      process.stdout.write(
        `  ${r.metric.padEnd(12)} ${r.baseline.toString().padStart(10)} -> ${r.current
          .toString()
          .padStart(10)}  ${sign}${r.deltaPct.toFixed(1)}%\n`,
      );
    }
    const failed = report.tasks.filter((x) => !x.ok);
    if (failed.length > 0) {
      process.stderr.write(
        `# ${failed.length} task(s) failed: ${failed.map((f) => f.id).join(", ")}\n`,
      );
      process.exitCode = 1;
    }
  }
}

// Only run when invoked directly, so the pure helpers stay importable in tests.
if (process.argv[1] && process.argv[1].endsWith("bench.ts")) {
  await main();
}

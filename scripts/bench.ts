#!/usr/bin/env node
// Benchmark harness: run a fixed task suite through the real turn loop and
// report the numbers the cost claims in README / OPTIMIZATION_IDEAS rest on.
//
//   npm run bench                       # measure, write benchmarks/last.json
//   npm run bench -- --baseline benchmarks/baseline.json   # compare
//   npm run bench -- --dry-run          # scripted model, no API key, no spend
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

import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import process from "node:process";
import { loadAppConfig } from "../src/config.js";
import { createRegistry } from "../src/tools/index.js";
import { SessionStore } from "../src/session/store.js";
import { CacheLedger } from "../src/core/cache.js";
import { createModeState } from "../src/core/mode.js";
import { buildSystemPrompt, getGitContext } from "../src/core/prompt.js";
import { loadInstructions, findGitRoot } from "../src/core/instructions.js";
import { runTurn } from "../src/core/loop.js";
import { streamWithRetry } from "../src/transport/anthropic.js";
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

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const baselinePath = arg("--baseline");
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

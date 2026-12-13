#!/usr/bin/env node
// Minimal agent eval runner. Runs each task through `stackpilot -p --json
// --yolo`, reconstructs the streamed text, applies deterministic graders, and
// records cost/tokens. No test framework and no API mocking: the point is to
// measure the real harness, including its cost.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const out = {
    suite: "evals/smoke.json",
    model: undefined,
    out: undefined,
    filter: undefined,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--suite") out.suite = argv[++i];
    else if (a === "--model") out.model = argv[++i];
    else if (a === "--out") out.out = argv[++i];
    else if (a === "--filter") out.filter = argv[++i];
    else if (a === "--verbose") out.verbose = true;
    else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return out;
}

function parseEvents(stdout) {
  const events = [];
  for (const line of stdout.split("\n")) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    try {
      events.push(JSON.parse(text));
    } catch {
      // ignore non-JSON lines (warnings, partial writes)
    }
  }
  return events;
}

function grade(task, text, turn) {
  const checks = [];
  for (const g of task.graders ?? []) {
    let ok = false;
    let actual = "";
    if (g.type === "contains") {
      ok = text.toLowerCase().includes(String(g.value).toLowerCase());
      actual = `contains ${JSON.stringify(g.value)}`;
    } else if (g.type === "notContains") {
      ok = !text.toLowerCase().includes(String(g.value).toLowerCase());
      actual = `not contains ${JSON.stringify(g.value)}`;
    } else if (g.type === "regex") {
      try {
        ok = new RegExp(g.value, g.flags ?? "i").test(text);
        actual = `/${g.value}/`;
      } catch {
        ok = false;
        actual = `invalid regex /${g.value}/`;
      }
    } else if (g.type === "maxCost") {
      // No pricing table means no measurable cost. Skip rather than fail:
      // otherwise every task fails on a stock install with no config.toml.
      if (typeof turn?.costUsd !== "number") continue;
      ok = turn.costUsd <= g.value;
      actual = `cost ≤ $${g.value}`;
    } else if (g.type === "minChars") {
      ok = text.length >= g.value;
      actual = `≥ ${g.value} chars`;
    } else {
      actual = `unknown grader: ${g.type}`;
    }
    checks.push({ type: g.type, ok, actual });
  }
  return checks;
}

function formatCost(cost) {
  if (typeof cost !== "number") return "n/a";
  return `$${cost.toFixed(4)}`;
}

function runTask(task, args) {
  const cwd = task.workspace ? resolve(root, task.workspace) : root;
  // Always run source through tsx. A stale dist/ would silently measure old
  // harness behavior, which is worse than a few hundred ms of startup.
  const tsx = join(root, "node_modules/tsx/dist/cli.mjs");
  const entry = [tsx, join(root, "src/cli/main.ts")];

  if (!existsSync(tsx)) {
    console.error("missing tsx — run npm install first");
    process.exit(2);
  }

  const argv = [...entry, "-p", task.prompt, "--json", "--yolo"];
  if (args.model) argv.push("--model", args.model);

  const startedAt = Date.now();
  const res = spawnSync(process.execPath, argv, {
    cwd,
    encoding: "utf8",
    timeout: task.timeoutMs ?? 180_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: "1" },
  });
  const durationMs = Date.now() - startedAt;

  const events = parseEvents(res.stdout ?? "");
  const text = events
    .filter((e) => e.type === "text")
    .map((e) => e.content)
    .join("");
  const turn = [...events].reverse().find((e) => e.type === "turn_end");
  const checks = grade(task, text, turn);
  const pass =
    res.status === 0 && checks.length > 0 && checks.every((c) => c.ok);

  if (args.verbose) {
    console.log(`\n--- ${task.id} ---`);
    console.log(text.trim());
    if (res.stderr) console.log(res.stderr.trim());
  }

  return {
    id: task.id,
    pass,
    checks,
    exitCode: res.status,
    durationMs,
    costUsd: turn?.costUsd ?? null,
    usage: turn?.usage ?? null,
    text: text.trim().slice(0, 4000),
    stderr: (res.stderr ?? "").trim().slice(0, 2000),
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const suitePath = resolve(root, args.suite);
  const suite = JSON.parse(readFileSync(suitePath, "utf8"));
  const tasks = (suite.tasks ?? []).filter(
    (t) => !args.filter || t.id.includes(args.filter),
  );
  if (tasks.length === 0) {
    console.error(`no tasks matched in ${suitePath}`);
    process.exit(2);
  }

  console.log(
    `StackPilot eval · ${suite.name ?? "suite"} · ${tasks.length} task(s)${args.model ? ` · ${args.model}` : ""}`,
  );

  const results = [];
  let totalCost = 0;
  let totalChecks = 0;
  let passedChecks = 0;

  for (const task of tasks) {
    const result = runTask(task, args);
    results.push(result);
    totalCost += result.costUsd ?? 0;
    totalChecks += result.checks.length;
    passedChecks += result.checks.filter((c) => c.ok).length;
    const usage = result.usage
      ? `${result.usage.input_tokens ?? 0}+${result.usage.cache_read_input_tokens ?? 0}→${result.usage.output_tokens ?? 0}`
      : "no usage";
    console.log(
      `${result.pass ? "PASS" : "FAIL"} ${task.id.padEnd(24)} ${result.checks.filter((c) => c.ok).length}/${result.checks.length} checks · ${formatCost(result.costUsd)} · ${usage} tok · ${(result.durationMs / 1000).toFixed(1)}s`,
    );
    if (!result.pass) {
      for (const check of result.checks) {
        if (!check.ok) console.log(`     ✗ ${check.actual}`);
      }
      if (result.exitCode !== 0) {
        console.log(
          `     exit ${result.exitCode}: ${result.stderr.split("\n")[0]}`,
        );
      }
    }
  }

  const passed = results.filter((r) => r.pass).length;
  console.log(
    `\n${passed}/${results.length} passed · ${passedChecks}/${totalChecks} checks · total ${formatCost(totalCost)}`,
  );

  const outPath = args.out
    ? resolve(root, args.out)
    : join(
        root,
        "evals",
        "results",
        `${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
      );
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        suite: suite.name ?? suitePath,
        model: args.model ?? null,
        ranAt: new Date().toISOString(),
        passed,
        total: results.length,
        totalCostUsd: totalCost,
        tasks: results,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(`results: ${outPath}`);

  process.exitCode = passed === results.length ? 0 : 1;
}

main();

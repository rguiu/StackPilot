// The benchmark harness is only useful if it is itself verified: the numbers it
// prints are what every cost claim in the docs rests on. These tests cover the
// pure half, so CI catches a broken harness without spending a cent.

import { describe, expect, it } from "vitest";
import {
  SUITE_VERSION,
  TASKS,
  compareReports,
  scriptedStream,
  statsToResult,
  summarize,
  type BenchReport,
} from "./report.js";
import type { TurnDeps } from "../core/loop.js";

const totals = (over: Partial<BenchReport["totals"]> = {}) => ({
  requests: 10,
  toolCalls: 4,
  freshInput: 1000,
  cachedInput: 3000,
  output: 200,
  hitRate: 0.75,
  costUsd: 0.02,
  wallMs: 5000,
  ...over,
});

const report = (over: Partial<BenchReport["totals"]> = {}): BenchReport => ({
  suiteVersion: 1,
  model: "test",
  recordedAt: "2026-01-01T00:00:00.000Z",
  scripted: true,
  tasks: [],
  totals: totals(over),
});

describe("suite definition", () => {
  it("has a version and a stable, non-trivial task list", () => {
    expect(SUITE_VERSION).toBeGreaterThanOrEqual(1);
    expect(TASKS.length).toBe(10);
    expect(new Set(TASKS.map((t) => t.id)).size).toBe(TASKS.length);
  });
});

describe("compareReports", () => {
  it("reports a percentage delta per metric", () => {
    const rows = compareReports(
      report({ costUsd: 0.01, freshInput: 500 }),
      report({ costUsd: 0.02, freshInput: 1000 }),
    );
    expect(rows.find((r) => r.metric === "costUsd")).toMatchObject({
      baseline: 0.02,
      current: 0.01,
      deltaPct: -50,
    });
    expect(rows.find((r) => r.metric === "freshInput")?.deltaPct).toBe(-50);
  });

  it("does not divide by zero on an unpriced baseline", () => {
    const rows = compareReports(
      report({ costUsd: null }),
      report({ costUsd: null }),
    );
    expect(rows.find((r) => r.metric === "costUsd")?.deltaPct).toBe(0);
  });

  it("covers every headline metric the docs quote", () => {
    expect(compareReports(report(), report()).map((r) => r.metric)).toEqual([
      "costUsd",
      "freshInput",
      "cachedInput",
      "output",
      "requests",
      "toolCalls",
      "hitRate",
      "wallMs",
    ]);
  });
});

describe("statsToResult / summarize", () => {
  const stats = {
    requests: 2,
    toolCalls: 1,
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 300,
      cache_creation_input_tokens: 0,
    },
    notes: ["kept"],
    costUsd: 0.5,
    lastRequestInputTokens: 400,
    hookReminders: [],
    budgetExceeded: false,
  };

  it("maps a turn's stats onto the report row", () => {
    const row = statsToResult("t1", 42, stats);
    expect(row).toMatchObject({
      id: "t1",
      ok: true,
      wallMs: 42,
      requests: 2,
      toolCalls: 1,
      freshInput: 100,
      cachedInput: 300,
      output: 20,
      costUsd: 0.5,
      notes: ["kept"],
    });
    // 300 cached / (300 cached + 100 fresh + 0 write)
    expect(row.hitRate).toBeCloseTo(0.75, 5);
  });

  it("aggregates totals and keeps cost null when any task is unpriced", () => {
    const a = statsToResult("a", 10, stats);
    const b = { ...statsToResult("b", 20, stats), costUsd: null };
    const priced = summarize([a, statsToResult("b", 20, stats)], "m", false);
    expect(priced.totals.requests).toBe(4);
    expect(priced.totals.costUsd).toBeCloseTo(1, 5);
    expect(priced.totals.wallMs).toBe(30);

    const unpriced = summarize([a, b], "m", false);
    expect(unpriced.totals.costUsd).toBeNull();
  });
});

describe("scriptedStream", () => {
  it("is a valid transport that reports cache usage", async () => {
    const stream: TurnDeps["stream"] = scriptedStream();
    const deltas: string[] = [];
    const result = await stream(
      { baseUrl: "x", apiKey: "x", model: "test", maxTokens: 10 },
      { system: "s", tools: [], messages: [] },
      (d) => deltas.push(d),
    );
    expect(deltas.join("")).toBe("scripted answer");
    expect(result.stopReason).toBe("end_turn");
    expect(result.usage.cache_read_input_tokens).toBe(3000);
  });
});

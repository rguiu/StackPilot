// The pure half of the benchmark harness: suite definition, per-task metric
// shaping, report aggregation and baseline comparison. Kept under src/ so it is
// covered by the normal test run; scripts/bench.ts is the thin CLI on top.
//
// A recorded run is only comparable to another recorded run of the same suite
// version on the same model. Bump SUITE_VERSION whenever TASKS changes.

import type { TurnDeps, TurnStats } from "../core/loop.js";
import type { StreamResult } from "../transport/anthropic.js";
import type { RequestPayload } from "./scripted.js";

export const SUITE_VERSION = 1;

// Read-only tasks with a checkable shape. Keep this list stable: changing it
// invalidates every recorded baseline, so bump SUITE_VERSION when you do.
export const TASKS: { id: string; prompt: string }[] = [
  {
    id: "locate-loop",
    prompt: "Which file implements the agent turn loop? Answer with the path.",
  },
  {
    id: "count-tools",
    prompt:
      "How many tools are registered in the tool registry? Answer with the number.",
  },
  {
    id: "cache-breakpoints",
    prompt:
      "Where are cache_control breakpoints applied? Answer with the file and function.",
  },
  {
    id: "policy-functions",
    prompt:
      "List the context policy functions and what each one does, one line each.",
  },
  {
    id: "session-format",
    prompt: "What is the on-disk session format? Describe the event shape.",
  },
  {
    id: "compaction-trigger",
    prompt: "What triggers auto-compaction, and what is the default threshold?",
  },
  {
    id: "subagent-gate",
    prompt: "How are subagent tool calls gated? Answer with the mechanism.",
  },
  {
    id: "retry-behaviour",
    prompt: "What does the retry wrapper do on a 429? Describe the backoff.",
  },
  {
    id: "test-count",
    prompt:
      "How many test files are in src? Answer with the number and how you counted.",
  },
  {
    id: "cost-meter",
    prompt:
      "Where is per-request cost computed and in which units is it returned?",
  },
];

interface TaskResult {
  id: string;
  ok: boolean;
  wallMs: number;
  requests: number;
  toolCalls: number;
  freshInput: number;
  cachedInput: number;
  cacheWriteInput: number;
  output: number;
  hitRate: number;
  costUsd: number | null;
  notes: string[];
  error?: string;
  // Recorded only by the code-mode fixture (src/bench/codemode.ts): the exact
  // payload of every request, so a round-trip/context claim can be audited
  // rather than trusted.
  requestsDetail?: RequestPayload[];
  // Chars of the final assistant text, measured from the session tree.
  finalAnswerChars?: number;
  // Prompt tokens of the LAST request — i.e. the context the strategy is left
  // holding at the end of the turn.
  finalContextTokens?: number;
}

export interface BenchContext {
  // Human label for the configuration measured (e.g. "hard"), so a recorded
  // file says what it is without reading the commit message.
  codeMode?: string;
  // What this report does and does not prove. Carried in the artefact because
  // the artefact travels further than the conversation that produced it.
  caveat?: string;
}

export interface BenchReport {
  suiteVersion: number;
  model: string;
  recordedAt: string;
  scripted: boolean;
  tasks: TaskResult[];
  codeMode?: string;
  caveat?: string;
  totals: {
    requests: number;
    toolCalls: number;
    freshInput: number;
    cachedInput: number;
    output: number;
    hitRate: number;
    costUsd: number | null;
    wallMs: number;
  };
}

const hitRate = (cached: number, fresh: number, write: number): number => {
  const prompt = cached + fresh + write;
  return prompt === 0 ? 0 : cached / prompt;
};

// Scripted model for --dry-run: exercises the full harness (request, tool call,
// stats, report) without a provider. Deterministic so the dry-run report can be
// asserted in tests.
export function scriptedStream(): TurnDeps["stream"] {
  // async is required by the StreamFn contract even though nothing is awaited.
  // eslint-disable-next-line @typescript-eslint/require-await
  return async (_cfg, _req, onText): Promise<StreamResult> => {
    onText("scripted answer");
    return {
      content: [{ type: "text", text: "scripted answer" }],
      stopReason: "end_turn",
      usage: {
        input_tokens: 1_000,
        output_tokens: 20,
        cache_read_input_tokens: 3_000,
        cache_creation_input_tokens: 500,
      },
      model: "scripted",
    };
  };
}

export function summarize(
  results: TaskResult[],
  model: string,
  scripted: boolean,
  context: BenchContext = {},
): BenchReport {
  const sum = (pick: (r: TaskResult) => number): number =>
    results.reduce((acc, r) => acc + pick(r), 0);
  const costs = results.map((r) => r.costUsd);
  const priced = costs.every((c) => c !== null);
  const freshInput = sum((r) => r.freshInput);
  const cachedInput = sum((r) => r.cachedInput);
  const cacheWrite = sum((r) => r.cacheWriteInput);
  return {
    suiteVersion: SUITE_VERSION,
    model,
    recordedAt: new Date().toISOString(),
    scripted,
    tasks: results,
    ...context,
    totals: {
      requests: sum((r) => r.requests),
      toolCalls: sum((r) => r.toolCalls),
      freshInput,
      cachedInput,
      output: sum((r) => r.output),
      hitRate: hitRate(cachedInput, freshInput, cacheWrite),
      costUsd: priced ? costs.reduce((a, b) => a + b, 0) : null,
      wallMs: sum((r) => r.wallMs),
    },
  };
}

export function statsToResult(
  id: string,
  wallMs: number,
  stats: TurnStats,
  extra: {
    requestsDetail?: RequestPayload[];
    finalAnswerChars?: number;
  } = {},
): TaskResult {
  const u = stats.usage;
  return {
    id,
    ok: true,
    wallMs,
    requests: stats.requests,
    toolCalls: stats.toolCalls,
    freshInput: u.input_tokens,
    cachedInput: u.cache_read_input_tokens,
    cacheWriteInput: u.cache_creation_input_tokens,
    output: u.output_tokens,
    hitRate: hitRate(
      u.cache_read_input_tokens,
      u.input_tokens,
      u.cache_creation_input_tokens,
    ),
    costUsd: stats.costUsd,
    notes: stats.notes,
    finalContextTokens: stats.lastRequestInputTokens,
    ...(extra.requestsDetail === undefined
      ? {}
      : { requestsDetail: extra.requestsDetail }),
    ...(extra.finalAnswerChars === undefined
      ? {}
      : { finalAnswerChars: extra.finalAnswerChars }),
  };
}

// Compare a run against a recorded baseline, metric by metric.
export function compareReports(
  current: BenchReport,
  baseline: BenchReport,
): { metric: string; baseline: number; current: number; deltaPct: number }[] {
  const metrics: [string, number, number][] = [
    ["costUsd", baseline.totals.costUsd ?? 0, current.totals.costUsd ?? 0],
    ["freshInput", baseline.totals.freshInput, current.totals.freshInput],
    ["cachedInput", baseline.totals.cachedInput, current.totals.cachedInput],
    ["output", baseline.totals.output, current.totals.output],
    ["requests", baseline.totals.requests, current.totals.requests],
    ["toolCalls", baseline.totals.toolCalls, current.totals.toolCalls],
    ["hitRate", baseline.totals.hitRate, current.totals.hitRate],
    ["wallMs", baseline.totals.wallMs, current.totals.wallMs],
  ];
  return metrics.map(([metric, before, after]) => ({
    metric,
    baseline: before,
    current: after,
    deltaPct: before === 0 ? 0 : ((after - before) / before) * 100,
  }));
}

// Agent turn orchestration. Owns the request→tool→request cycle; all
// dependencies are injected so the loop itself stays testable and free of
// direct I/O decisions.

import type { SessionStore } from "../session/store.js";
import { reduce } from "./reducer.js";
import { runCompact } from "./compact.js";
import { applyCacheControl, type CacheLedger } from "./cache.js";
import { computeCostUsd, resolveRates, formatUsd } from "./cost.js";
import { pageToolResults, type SessionState } from "./policies.js";
import type { ModelPricing } from "../config.js";
import type {
  MessagesRequest,
  StreamResult,
  TransportConfig,
  UsageInfo,
} from "../transport/anthropic.js";
import type { Registry } from "../tools/index.js";
import { runHook, type HookConfig } from "./hooks.js";
import {
  validateToolUse,
  executeToolWithPolicies,
  makeToolResult,
} from "./tool-exec.js";
import { toolUses, accumulateUsage } from "../util/message.js";
import type { ToolUseBlock, ContentBlock } from "../types.js";
import type { ToolResultBlock } from "../types.js";
import { modeReminder, type ModeState } from "./mode.js";

export interface TurnIO {
  onText(delta: string): void;
  onToolStart(
    name: string,
    input: Record<string, unknown>,
    toolUseId?: string,
  ): void;
  onToolEnd(
    name: string,
    output: string,
    isError: boolean,
    toolUseId?: string,
  ): void;
  // Per-request usage reconciliation. Optional so existing terminal/headless
  // adapters keep working; the runtime uses it to stream live cost/token
  // events without waiting for the whole turn to finish.
  onUsage?(
    usage: UsageInfo,
    costUsd: number | null,
    model: string | null,
  ): void;
  // Permission gate: resolved → allowed, optional denial reason.
  // Read-only tools bypass this entirely.
  permit(
    name: string,
    input: Record<string, unknown>,
  ): Promise<{ allowed: boolean; reason?: string }>;
}

export interface TurnDeps {
  cwd: string;
  store: SessionStore;
  registry: Registry;
  config: TransportConfig;
  system: string;
  io: TurnIO;
  // Cache awareness (§4.4 of IMPLEMENTATION.md): predicts hits before each
  // request and reconciles with the server's usage counters after. Owned by
  // the caller so it spans turns.
  ledger?: CacheLedger;
  // Pricing tables keyed by server-reported model id; when provided, turn
  // cost is computed per request (unknown model → costUsd null + one note).
  pricing?: Record<string, ModelPricing>;
  // Optional interrupt (Esc in the TUI). Aborting mid-stream discards the
  // in-flight assistant turn; the event tree stays consistent because events
  // are only appended after a request completes.
  signal?: AbortSignal;
  // Shared mutable state for context policies (paging, dedup, eviction).
  sessionState?: SessionState;
  // Session operating mode (build/plan). In plan mode, write tools are refused
  // in dispatchTool. Read by reference so a Tab press between turns applies to
  // the next turn.
  mode?: ModeState;
  // Max chars per tool_result before paging kicks in. 0 = no paging.
  maxToolResultChars?: number;
  // Hook configs keyed by point ("pre-tool" / "post-tool"). Undefined hooks
  // are skipped (no-op). Hook stdout is collected and injected as a
  // <system-reminder> into the next user message.
  hooks?: {
    preTool?: HookConfig;
    postTool?: HookConfig;
    sessionStart?: HookConfig;
    sessionEnd?: HookConfig;
    preCompact?: HookConfig;
    postCompact?: HookConfig;
  };
  // When the last request's total input tokens reach this value, compact
  // before the next request. 0/undefined disables. Checked in runTurn so
  // both the headless (-p) path and long in-turn tool chains stay bounded —
  // not just the TUI. Compaction is a pure append to the cached prefix, so
  // the summary itself bills at cache-read rates.
  autoCompactAtTokens?: number;
  // Maximum tool-use iterations per turn. Defaults to DEFAULT_MAX_ITERATIONS
  // (200) from config/types if not set. Guards against unbounded loops.
  maxIterations?: number;
  // Compaction rounds a progressively-activated tool can go unused before
  // it's deactivated again. 0/undefined disables contraction.
  toolContractionRounds?: number;
  // Hard cap (chars) on a compaction summary before compression/truncation
  // kicks in. 0/undefined disables.
  compactSummaryMaxChars?: number;
  // Dollar cap for the whole session. 0/undefined disables. Checked at every
  // clean iteration boundary, so hitting it leaves a resumable tree (every
  // tool_use already has its tool_result sibling) rather than a dangling call.
  maxCostUsd?: number;
  // Cost already spent in earlier turns of this session. Ignored when the cap
  // is disabled. Subagent spend is already inside stats.costUsd.
  spentUsd?: number;
  // Notified when an auto-compaction runs mid-turn, so the UI can surface it.
  onCompact?: (info: {
    totalMessages: number;
    summaryChars: number;
    costUsd: number | null;
  }) => void;
  stream(
    cfg: TransportConfig,
    req: MessagesRequest,
    onText: (d: string) => void,
    signal?: AbortSignal,
  ): Promise<StreamResult>;
}

export interface TurnStats {
  requests: number;
  toolCalls: number;
  usage: Required<Pick<UsageInfo, "input_tokens" | "output_tokens">> & {
    cache_read_input_tokens: number;
    cache_creation_input_tokens: number;
  };
  // Cache verdicts worth surfacing (regens, misses) — empty on clean turns.
  notes: string[];
  // Dollar cost of the turn; null when no/incomplete pricing is available.
  costUsd: number | null;
  // Total input tokens (fresh + cache read + cache write) of the LAST
  // request — the auto-compaction trigger metric.
  lastRequestInputTokens: number;
  hookReminders: string[];
  // True when the turn was stopped early by the session cost cap.
  budgetExceeded: boolean;
}

function withReminders(
  results: ToolResultBlock[],
  reminders: string[],
): ContentBlock[] {
  if (reminders.length === 0) return results;
  const blocks: ContentBlock[] = reminders.map((text) => ({
    type: "text" as const,
    text,
  }));
  reminders.length = 0;
  return [...blocks, ...results];
}

export async function runTurn(
  deps: TurnDeps,
  userText: string,
): Promise<TurnStats> {
  const { store, config, io } = deps;
  const stats: TurnStats = {
    requests: 0,
    toolCalls: 0,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    notes: [],
    costUsd: null,
    lastRequestInputTokens: 0,
    hookReminders: [],
    budgetExceeded: false,
  };
  let priceIncomplete = false;

  const budgetUsd = deps.maxCostUsd ?? 0;
  const spentUsd = deps.spentUsd ?? 0;
  // A session that already spent its cap must not open a new turn at all.
  // Refuse before writing the user event so the transcript has no prompt with
  // no reply — the caller surfaces the refusal instead.
  if (budgetUsd > 0 && spentUsd >= budgetUsd) {
    stats.budgetExceeded = true;
    stats.costUsd = 0;
    stats.notes.push(
      `cost budget already spent (${formatUsd(spentUsd)} of ${formatUsd(budgetUsd)}) — no request sent`,
    );
    return stats;
  }

  let leaf = reduce(store.all()).leafUuid;
  const reminder = deps.mode ? modeReminder(deps.mode.current) : null;
  const userContent = reminder
    ? [
        { type: "text" as const, text: reminder },
        { type: "text" as const, text: userText },
      ]
    : [{ type: "text" as const, text: userText }];
  const userEvent = store.append({
    type: "user",
    parentUuid: leaf,
    message: { role: "user", content: userContent },
  });
  if (!userEvent.uuid) throw new Error("store.append returned no uuid");
  leaf = userEvent.uuid;

  const maxIter = deps.maxIterations ?? 40;
  // Session cost cap. Checked at the top of each iteration, which is a clean
  // boundary: the previous iteration appended its tool_result event, so every
  // tool_use in the tree is paired. Stopping here therefore leaves a
  // resumable session, not a request the API would reject. Cost is only known
  // after a response, so the cap is enforced at the point where spending the
  // *next* request would cross it — never by cancelling an in-flight one.
  const overBudget = (): boolean =>
    budgetUsd > 0 &&
    stats.costUsd !== null &&
    spentUsd + stats.costUsd >= budgetUsd;
  for (let i = 0; i < maxIter; i++) {
    if (i > 0 && overBudget()) {
      stats.budgetExceeded = true;
      stats.notes.push(
        `cost budget reached (${formatUsd(spentUsd + (stats.costUsd ?? 0))} of ${formatUsd(budgetUsd)}) — turn stopped`,
      );
      break;
    }
    const request = buildRequest(deps);
    deps.ledger?.beforeRequest(request);
    stats.requests++;
    const result = await deps.stream(
      config,
      request,
      (d) => {
        io.onText(d);
      },
      deps.signal,
    );
    accumulateUsage(stats.usage, result.usage);
    stats.lastRequestInputTokens =
      (result.usage.input_tokens ?? 0) +
      (result.usage.cache_read_input_tokens ?? 0) +
      (result.usage.cache_creation_input_tokens ?? 0);
    let requestCostUsd: number | null = null;
    if (deps.pricing && !priceIncomplete) {
      const rates = resolveRates(result.model, deps.pricing);
      if (rates === null) {
        stats.notes.push(`no pricing for model ${result.model ?? "(unknown)"}`);
        stats.costUsd = null;
        priceIncomplete = true;
      } else {
        requestCostUsd = computeCostUsd(result.usage, rates);
        stats.costUsd = (stats.costUsd ?? 0) + requestCostUsd;
      }
    }
    io.onUsage?.(result.usage, requestCostUsd, result.model);
    const verdict = deps.ledger?.afterResponse(result.usage);
    if (verdict?.note) stats.notes.push(verdict.note);

    const assistantEvent = store.append({
      type: "assistant",
      parentUuid: leaf,
      message: {
        role: "assistant",
        content: result.content,
        usage: result.usage,
      },
    });
    if (!assistantEvent.uuid) throw new Error("store.append returned no uuid");
    leaf = assistantEvent.uuid;

    const uses = toolUses(result.content);
    if (result.stopReason !== "tool_use" || uses.length === 0) break;

    const results: ToolResultBlock[] = [];
    try {
      // Independent read-only tools from the same assistant turn run
      // concurrently; anything with side effects, shared state, or a
      // permission prompt stays serial. We walk the uses in order, greedily
      // batching a contiguous run of parallel-safe calls, so tool_result
      // order still mirrors tool_use order (the API pairs by id, but stable
      // order keeps the transcript readable and the cache prefix predictable).
      let idx = 0;
      while (idx < uses.length) {
        let end = idx;
        while (end < uses.length && isParallelSafe(deps.registry, uses[end])) {
          end++;
        }
        if (end > idx) {
          // Contiguous run of parallel-safe calls: dispatch concurrently.
          const batch = uses.slice(idx, end);
          const batchResults = await Promise.all(
            batch.map((b) => dispatchTool(deps, b, stats)),
          );
          results.push(...batchResults);
          idx = end;
        } else {
          // Not parallel-safe: dispatch this one serially.
          const use = uses[idx];
          if (use) results.push(await dispatchTool(deps, use, stats));
          idx++;
        }
      }
    } catch (err) {
      // Invariant: an assistant tool_use block stored in the tree MUST get a
      // tool_result sibling, or every future request on this path is
      // rejected by the API. On interrupt/crash mid-phase, backfill
      // synthetic results for whatever didn't finish, then rethrow.
      const done = new Set(results.map((r) => r.tool_use_id));
      for (const use of uses) {
        if (!done.has(use.id)) {
          results.push({
            type: "tool_result",
            tool_use_id: use.id,
            content: "[interrupted by user]",
            is_error: true,
          });
        }
      }
      store.append({
        type: "user",
        parentUuid: leaf,
        message: {
          role: "user",
          content: withReminders(results, stats.hookReminders),
        },
      });
      throw err;
    }
    const toolResultEvent = store.append({
      type: "user",
      parentUuid: leaf,
      message: {
        role: "user",
        content: withReminders(results, stats.hookReminders),
      },
    });
    if (!toolResultEvent.uuid) throw new Error("store.append returned no uuid");
    leaf = toolResultEvent.uuid;

    // Compact between iterations once the stack crosses the threshold. This is
    // a clean boundary: every tool_use has its tool_result sibling, so the
    // reducer restarts from the summary without orphaning a pending call. The
    // summary is appended as an isCompactSummary user event; the next iteration
    // reduces from it, shrinking the API-visible history.
    leaf = await maybeCompact(deps, stats, leaf);

    if (i === maxIter - 1) {
      stats.notes.push(`reached max iterations (${maxIter}) — turn truncated`);
    }
  }

  return stats;
}

// Builds the next API request from the current store state, applying the
// same tool-result paging and cache-control breakpoints every turn uses.
// Shared by the turn loop and the idle keep-alive so both send a byte-stable
// prefix — the whole point of the keep-alive is to hit that exact prefix.
function buildRequest(deps: TurnDeps): MessagesRequest {
  const { store, registry, system } = deps;
  const reduced = reduce(store.all());
  let apiMessages = reduced.messages.map((m) => ({
    role: m.role,
    content: m.content,
  }));
  if (
    deps.sessionState &&
    deps.maxToolResultChars &&
    deps.maxToolResultChars > 0
  ) {
    apiMessages = pageToolResults(
      apiMessages,
      deps.sessionState,
      deps.maxToolResultChars,
    );
  }
  return applyCacheControl(
    system,
    registry.schemas(),
    apiMessages,
    deps.config.cacheTtl,
  );
}

// Idle keep-alive: re-sends the current cached prefix with a 1-token cap so
// the provider refreshes the prefix's TTL before it expires. Costs one small
// request (mostly cache reads) instead of a full multi-100k-token re-write on
// the next real turn. Best-effort — any error is swallowed; the next real
// turn simply pays the re-write it would have paid anyway. Does NOT append to
// the event tree, so it never perturbs the transcript or the moving
// breakpoint. The ledger is intentionally not updated: this request's usage
// isn't a turn and shouldn't skew regen detection.
export async function prewarmCache(deps: TurnDeps): Promise<boolean> {
  const request = buildRequest(deps);
  if (request.messages.length === 0) return false;
  try {
    await deps.stream(
      { ...deps.config, maxTokens: 1 },
      request,
      () => {},
      deps.signal,
    );
    return true;
  } catch {
    return false;
  }
}

// Runs auto-compaction when the last request's total input tokens reach the
// configured threshold. Returns the new leaf uuid (the summary event) on
// success, or the unchanged leaf when compaction is disabled, not yet
// triggered, or produced nothing. Failures are non-fatal: a note is recorded
// and the turn continues on the uncompacted stack.
async function maybeCompact(
  deps: TurnDeps,
  stats: TurnStats,
  leaf: string,
): Promise<string> {
  const threshold = deps.autoCompactAtTokens ?? 0;
  if (threshold <= 0 || stats.lastRequestInputTokens < threshold) return leaf;

  try {
    const res = await runCompact({
      store: deps.store,
      registry: deps.registry,
      config: deps.config,
      system: deps.system,
      pricing: deps.pricing,
      signal: deps.signal,
      stream: (cfg, req, onText, signal) =>
        deps.stream(cfg, req, onText, signal),
      hooks: deps.hooks
        ? {
            preCompact: deps.hooks.preCompact,
            postCompact: deps.hooks.postCompact,
          }
        : undefined,
      toolContractionRounds: deps.toolContractionRounds,
      compactSummaryMaxChars: deps.compactSummaryMaxChars,
    });
    if (!res) return leaf;

    if (res.costUsd !== null) {
      stats.costUsd = (stats.costUsd ?? 0) + res.costUsd;
    }
    stats.notes.push(
      `auto-compacted at ${stats.lastRequestInputTokens} tokens (≥ ${threshold}): ${res.totalMessages} messages → ${res.summaryChars}-char summary${res.compressed ? " (compressed)" : ""}`,
    );
    if (res.contractedTools.length > 0) {
      stats.notes.push(
        `contracted disused tools: ${res.contractedTools.join(", ")}`,
      );
    }
    deps.onCompact?.({
      totalMessages: res.totalMessages,
      summaryChars: res.summaryChars,
      costUsd: res.costUsd,
    });

    // The summary is the new leaf; subsequent iterations parent to it.
    const newLeaf = reduce(deps.store.all()).leafUuid;
    return newLeaf ?? leaf;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw err;
    stats.notes.push(
      `auto-compaction failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return leaf;
  }
}

// A tool call may join a concurrent batch only when its definition opts in
// via parallelSafe (read-only, no shared mutable state) AND it runs without a
// permission prompt. Unknown/disabled tools fall through to serial dispatch,
// where validateToolUse produces the proper error result. The synchronous
// prefix of dispatchTool (validate + schema activation) always runs to
// completion before the first await, so batching never races registry state.
function isParallelSafe(
  registry: Registry,
  use: ToolUseBlock | undefined,
): boolean {
  if (!use) return false;
  const def = registry.get(use.name);
  return def?.parallelSafe === true && def.runPermitless;
}

async function dispatchTool(
  deps: TurnDeps,
  use: ToolUseBlock,
  stats: TurnStats,
): Promise<ToolResultBlock> {
  const { registry, io, store } = deps;
  const validation = validateToolUse(registry, use.name, stats);

  if (!validation.valid) {
    return makeToolResult(use.id, validation.output, true);
  }

  const def = validation.def;

  const planSafe =
    typeof def.planSafe === "function"
      ? def.planSafe(use.input)
      : def.planSafe === true;
  if (deps.mode?.current === "plan" && !def.runPermitless && !planSafe) {
    return makeToolResult(
      use.id,
      `blocked: Plan mode is read-only, so ${use.name} cannot run. Present your plan; switch to Build (tab) to apply changes.`,
      true,
    );
  }

  if (!def.runPermitless) {
    const perm = await io.permit(use.name, use.input);
    if (!perm.allowed) {
      const output = perm.reason
        ? `user denied permission for this tool call: ${perm.reason}`
        : "user denied permission for this tool call";
      return makeToolResult(use.id, output, true);
    }
  }

  const sessionId = store.sessionId;
  const cwd = deps.cwd;
  const preResults = await runHook(
    "pre_tool",
    deps.hooks?.preTool,
    sessionId,
    cwd,
    use.name,
    use.input,
  );
  if (preResults) {
    for (const r of preResults) {
      if (r.stdout) {
        stats.hookReminders.push(
          `<system-reminder>\n${r.stdout}\n</system-reminder>`,
        );
      }
    }
  }

  io.onToolStart(use.name, use.input, use.id);
  const { output, isError, usage, costUsd } = await executeToolWithPolicies(
    def,
    use.input,
    cwd,
    deps.sessionState,
    deps.registry.workspaceRoot,
  );
  if (usage) accumulateUsage(stats.usage, usage);
  if (costUsd !== undefined && costUsd !== null) {
    stats.costUsd = (stats.costUsd ?? 0) + costUsd;
  }
  io.onToolEnd(use.name, output, isError, use.id);

  const postResults = await runHook(
    "post_tool",
    deps.hooks?.postTool,
    sessionId,
    cwd,
    use.name,
    use.input,
  );
  if (postResults) {
    for (const r of postResults) {
      if (r.stdout) {
        stats.hookReminders.push(
          `<system-reminder>\n${r.stdout}\n</system-reminder>`,
        );
      }
    }
  }

  return makeToolResult(use.id, output, isError);
}

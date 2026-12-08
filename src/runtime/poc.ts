// POC runtime: a read-only, evented, multi-agent investigation console.
//
// It wraps the existing runTurn loop with a typed event stream, persists
// explore subagents as child sessions, and exposes a snapshot the local web
// UI can render. It deliberately enables only Read/Grep/Glob/Agent so no
// write tools or permission prompts are reachable.

import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { SessionStore } from "../session/store.js";
import {
  runTurn,
  type TurnDeps,
  type TurnIO,
  type TurnStats,
} from "../core/loop.js";
import {
  runSubagent,
  type SubagentConfig,
  type SubagentHooks,
  type SubagentResult,
} from "../core/subagent.js";
import { reduce, toApiMessages } from "../core/reducer.js";
import { computeCostUsd, resolveRates } from "../core/cost.js";
import type { CacheLedger } from "../core/cache.js";
import type { ModelPricing } from "../config.js";
import type { SessionState } from "../core/policies.js";
import type { Registry } from "../tools/index.js";
import type {
  MessagesRequest,
  StreamResult,
  TransportConfig,
  UsageInfo,
} from "../transport/anthropic.js";
import {
  addUsage,
  emptyUsage,
  EventLog,
  type AgentStatus,
  type RuntimeUsage,
  type SessionStatus,
} from "./events.js";

export const POC_SYSTEM_ADDENDUM = [
  "# Read-only investigation POC",
  "You are running as a read-only multi-agent investigator.",
  "Only Read, Grep, Glob and Agent(explore) are available.",
  "Use several explore agents in parallel for independent areas, then",
  "synthesize a concise answer. Do not attempt to write or modify files.",
].join("\n");

export interface PocRuntimeOptions {
  cwd: string;
  config: TransportConfig;
  registry: Registry;
  system: string;
  stream: (
    cfg: TransportConfig,
    req: MessagesRequest,
    onText: (delta: string) => void,
    signal?: AbortSignal,
  ) => Promise<StreamResult>;
  pricing?: Record<string, ModelPricing>;
  maxToolResultChars?: number;
  maxIterations?: number;
  sessionState?: SessionState;
  ledger?: CacheLedger;
  store?: SessionStore;
  home?: string;
  logPath?: string;
}

export interface PocAgentSnapshot {
  id: string;
  agentType: "main" | "explore";
  parentId?: string;
  task?: string;
  status: AgentStatus;
  currentTool?: string;
  usage: RuntimeUsage;
  costUsd: number | null;
  startedAt: number;
  endedAt?: number;
  summary?: string;
}

export interface PocSnapshot {
  sessionId: string;
  cwd: string;
  model: string;
  status: SessionStatus;
  running: boolean;
  usage: RuntimeUsage;
  costUsd: number | null;
  agents: PocAgentSnapshot[];
}

interface RunState {
  id: string;
  store: SessionStore;
  agentType: "main" | "explore";
  parentId?: string;
  task?: string;
  status: AgentStatus;
  currentTool?: string;
  usage: RuntimeUsage;
  costUsd: number | null;
  startedAt: number;
  endedAt?: number;
  summary?: string;
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function makeRun(
  store: SessionStore,
  agentType: "main" | "explore",
  parentId?: string,
  task?: string,
): RunState {
  return {
    id: store.sessionId,
    store,
    agentType,
    parentId,
    task,
    status: agentType === "main" ? "idle" : "queued",
    usage: emptyUsage(),
    costUsd: null,
    startedAt: Date.now(),
  };
}

export class PocRuntime {
  readonly main: RunState;
  readonly log: EventLog;
  readonly cwd: string;
  readonly model: string;
  private readonly config: TransportConfig;
  private readonly registry: Registry;
  private readonly system: string;
  private readonly stream: PocRuntimeOptions["stream"];
  private readonly pricing?: Record<string, ModelPricing>;
  private readonly maxToolResultChars?: number;
  private readonly maxIterations?: number;
  private readonly sessionState?: SessionState;
  private readonly ledger?: CacheLedger;
  private readonly home?: string;
  private readonly children = new Map<string, RunState>();
  private abort?: AbortController;
  private busy = false;

  constructor(options: PocRuntimeOptions) {
    this.cwd = options.cwd;
    this.model = options.config.model;
    this.config = options.config;
    this.registry = options.registry;
    this.system = options.system;
    this.stream = options.stream;
    this.pricing = options.pricing;
    this.maxToolResultChars = options.maxToolResultChars;
    this.maxIterations = options.maxIterations;
    this.sessionState = options.sessionState;
    this.ledger = options.ledger;
    this.home = options.home;

    const store =
      options.store ?? SessionStore.create(options.cwd, options.home);
    this.main = makeRun(store, "main");
    this.log = new EventLog(
      options.logPath ??
        join(dirname(store.path), `${store.sessionId}.runtime.ndjson`),
    );
    this.log.append({
      type: "session.created",
      sessionId: this.main.id,
      agentId: this.main.id,
      cwd: this.cwd,
      model: this.model,
      agentType: "main",
    });
    this.log.append({
      type: "session.status",
      sessionId: this.main.id,
      agentId: this.main.id,
      status: "idle",
    });
  }

  get running(): boolean {
    return this.busy;
  }

  get totalCostUsd(): number | null {
    let total = 0;
    let any = false;
    for (const run of [this.main, ...this.children.values()]) {
      if (run.costUsd !== null) {
        any = true;
        total += run.costUsd;
      }
    }
    return any ? total : null;
  }

  subscribe(
    listener: (event: ReturnType<EventLog["append"]>) => void,
  ): () => void {
    return this.log.subscribe(listener);
  }

  history(after: number = 0): ReturnType<EventLog["after"]> {
    return this.log.after(after);
  }

  snapshot(): PocSnapshot {
    const agents = [this.main, ...this.children.values()].map((run) => ({
      id: run.id,
      agentType: run.agentType,
      ...(run.parentId === undefined ? {} : { parentId: run.parentId }),
      ...(run.task === undefined ? {} : { task: run.task }),
      status: run.status,
      ...(run.currentTool === undefined
        ? {}
        : { currentTool: run.currentTool }),
      usage: { ...run.usage },
      costUsd: run.costUsd,
      startedAt: run.startedAt,
      ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
      ...(run.summary === undefined ? {} : { summary: run.summary }),
    }));
    return {
      sessionId: this.main.id,
      cwd: this.cwd,
      model: this.model,
      status: this.main.status as SessionStatus,
      running: this.busy,
      usage: { ...this.main.usage },
      costUsd: this.totalCostUsd,
      agents,
    };
  }

  sessionMessages(sessionId: string): {
    id: string;
    agentType: string;
    messages: unknown;
  } | null {
    const run =
      sessionId === this.main.id ? this.main : this.children.get(sessionId);
    if (!run) return null;
    return {
      id: run.id,
      agentType: run.agentType,
      messages: toApiMessages(reduce(run.store.all()).messages),
    };
  }

  interrupt(): void {
    this.abort?.abort();
  }

  async prompt(text: string): Promise<TurnStats> {
    if (this.busy) throw new Error("a turn is already running");
    this.busy = true;
    this.abort = new AbortController();
    const turnId = randomUUID();
    const signal = this.abort.signal;

    this.main.status = "running";
    this.main.currentTool = undefined;
    this.emitSessionStatus("running");
    this.log.append({
      type: "turn.started",
      sessionId: this.main.id,
      agentId: this.main.id,
      turnId,
      text,
    });

    const io: TurnIO = {
      onText: (delta) => {
        this.log.append({
          type: "text.delta",
          sessionId: this.main.id,
          agentId: this.main.id,
          turnId,
          text: delta,
        });
      },
      onToolStart: (name, input, toolUseId) => {
        this.main.currentTool = name;
        this.emitAgentStatus(this.main.id, "running", name);
        this.log.append({
          type: "tool.started",
          sessionId: this.main.id,
          agentId: this.main.id,
          turnId,
          toolUseId: toolUseId ?? randomUUID(),
          name,
          input,
        });
      },
      onToolEnd: (name, output, isError, toolUseId) => {
        this.main.currentTool = undefined;
        this.log.append({
          type: "tool.finished",
          sessionId: this.main.id,
          agentId: this.main.id,
          turnId,
          toolUseId: toolUseId ?? randomUUID(),
          name,
          output,
          isError,
        });
      },
      onUsage: (usage, costUsd, model) => {
        addUsage(this.main.usage, usage);
        if (costUsd !== null) {
          this.main.costUsd = (this.main.costUsd ?? 0) + costUsd;
        }
        this.log.append({
          type: "usage",
          sessionId: this.main.id,
          agentId: this.main.id,
          turnId,
          usage: {
            ...usage,
            input_tokens: usage.input_tokens ?? 0,
            output_tokens: usage.output_tokens ?? 0,
            cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
            cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
          },
          costUsd,
          model,
        });
      },
      // The POC registry only enables Agent plus read-only tools. Agent is
      // the only gated tool, and it is restricted to explore subagents.
      permit: (name) =>
        Promise.resolve(
          name === "Agent"
            ? { allowed: true }
            : {
                allowed: false,
                reason: "read-only POC: only Agent(explore) is permitted",
              },
        ),
    };

    const deps: TurnDeps = {
      cwd: this.cwd,
      store: this.main.store,
      registry: this.registry,
      config: this.config,
      system: this.system,
      io,
      ...(this.ledger === undefined ? {} : { ledger: this.ledger }),
      ...(this.pricing === undefined ? {} : { pricing: this.pricing }),
      ...(this.sessionState === undefined
        ? {}
        : { sessionState: this.sessionState }),
      ...(this.maxToolResultChars === undefined
        ? {}
        : { maxToolResultChars: this.maxToolResultChars }),
      maxIterations: this.maxIterations ?? 60,
      signal,
      stream: this.stream,
      autoCompactAtTokens: 0,
    };

    try {
      const stats = await runTurn(deps, text);
      this.main.status = "idle";
      this.main.endedAt = Date.now();
      this.emitSessionStatus("idle");
      this.log.append({
        type: "turn.finished",
        sessionId: this.main.id,
        agentId: this.main.id,
        turnId,
        usage: { ...this.main.usage },
        costUsd: this.totalCostUsd,
        toolCalls: stats.toolCalls,
        requests: stats.requests,
        notes: stats.notes,
      });
      return stats;
    } catch (err) {
      const aborted = isAbort(err);
      this.main.status = aborted ? "interrupted" : "failed";
      this.main.endedAt = Date.now();
      this.emitSessionStatus(aborted ? "interrupted" : "failed");
      this.log.append({
        type: "error",
        sessionId: this.main.id,
        agentId: this.main.id,
        message: err instanceof Error ? err.message : String(err),
        recoverable: aborted,
      });
      throw err;
    } finally {
      this.busy = false;
      this.abort = undefined;
    }
  }

  // Called by the Agent tool via the registry override. Persists a child
  // session, streams its events, and prices its usage. Explore-only by
  // construction; the POC never enables general/write agents.
  async runAgent(
    sub: SubagentConfig,
    signal?: AbortSignal,
  ): Promise<SubagentResult> {
    if (sub.subagentType !== "explore") {
      throw new Error("read-only POC only supports explore subagents");
    }
    const store = SessionStore.create(this.cwd, this.home);
    const child = makeRun(store, "explore", this.main.id, sub.description);
    this.children.set(child.id, child);
    this.log.append({
      type: "agent.spawned",
      sessionId: this.main.id,
      agentId: child.id,
      parentSessionId: this.main.id,
      agentType: "explore",
      task: sub.description,
      model: this.model,
    });
    child.status = "running";
    this.emitAgentStatus(child.id, "running");

    const turnId = randomUUID();
    const hooks: SubagentHooks = {
      store,
      onText: (delta) => {
        this.log.append({
          type: "text.delta",
          sessionId: child.id,
          agentId: child.id,
          turnId,
          text: delta,
        });
      },
      onToolStart: (name, input, toolUseId) => {
        child.currentTool = name;
        this.emitAgentStatus(child.id, "running", name);
        this.log.append({
          type: "tool.started",
          sessionId: child.id,
          agentId: child.id,
          turnId,
          toolUseId,
          name,
          input,
        });
      },
      onToolEnd: (name, output, isError, toolUseId) => {
        child.currentTool = undefined;
        this.log.append({
          type: "tool.finished",
          sessionId: child.id,
          agentId: child.id,
          turnId,
          toolUseId,
          name,
          output,
          isError,
        });
      },
      onUsage: (usage, model) => {
        addUsage(child.usage, usage);
        const cost = this.price(usage, model);
        if (cost !== null) child.costUsd = (child.costUsd ?? 0) + cost;
        this.log.append({
          type: "usage",
          sessionId: child.id,
          agentId: child.id,
          turnId,
          usage: {
            input_tokens: usage.input_tokens ?? 0,
            output_tokens: usage.output_tokens ?? 0,
            cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
            cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
          },
          costUsd: cost,
          model,
        });
      },
    };

    try {
      const result = await runSubagent(
        this.config,
        this.registry,
        sub,
        this.stream,
        signal ?? this.abort?.signal,
        undefined,
        this.cwd,
        this.sessionState,
        this.maxToolResultChars,
        this.maxIterations,
        hooks,
      );
      const cost = this.price(result.usage, this.model);
      result.costUsd = child.costUsd ?? cost;
      child.status = "done";
      child.endedAt = Date.now();
      child.summary = result.text;
      this.log.append({
        type: "agent.finished",
        sessionId: child.id,
        agentId: child.id,
        summary: result.text,
        usage: { ...child.usage },
        costUsd: child.costUsd,
        ...(result.abort ? { isError: true } : {}),
      });
      this.emitAgentStatus(child.id, "done");
      return result;
    } catch (err) {
      child.status = isAbort(err) ? "interrupted" : "failed";
      child.endedAt = Date.now();
      const message = `[agent failed: ${err instanceof Error ? err.message : String(err)}]`;
      child.summary = message;
      this.log.append({
        type: "agent.finished",
        sessionId: child.id,
        agentId: child.id,
        summary: message,
        usage: { ...child.usage },
        costUsd: child.costUsd,
        isError: true,
      });
      this.emitAgentStatus(child.id, child.status);
      return {
        text: message,
        toolCalls: 0,
        usage: { ...child.usage },
        abort: "error",
        costUsd: child.costUsd,
      };
    }
  }

  private price(usage: UsageInfo, model: string | null): number | null {
    if (!this.pricing) return null;
    const rates = resolveRates(model ?? this.model, this.pricing);
    return rates ? computeCostUsd(usage, rates) : null;
  }

  private emitSessionStatus(status: SessionStatus): void {
    this.log.append({
      type: "session.status",
      sessionId: this.main.id,
      agentId: this.main.id,
      status,
    });
  }

  private emitAgentStatus(
    agentId: string,
    status: AgentStatus,
    currentTool?: string,
  ): void {
    this.log.append({
      type: "agent.status",
      sessionId: agentId,
      agentId,
      status,
      ...(currentTool === undefined ? {} : { currentTool }),
    });
  }
}

// Runtime events: the typed, sequenced stream a UI subscribes to. Separate
// from the conversation event tree: the tree is what the model sees; this log
// is what the runtime/UI saw (turns, tools, agents, usage).

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { UsageInfo } from "../transport/anthropic.js";

export type SessionStatus = "idle" | "running" | "failed" | "interrupted";
export type AgentStatus =
  | "idle"
  | "queued"
  | "running"
  | "waiting"
  | "done"
  | "failed"
  | "interrupted"
  | "cancelled";

export interface RuntimeUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

export function emptyUsage(): RuntimeUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
}

export function addUsage(target: RuntimeUsage, usage: UsageInfo): void {
  target.input_tokens += usage.input_tokens ?? 0;
  target.output_tokens += usage.output_tokens ?? 0;
  target.cache_read_input_tokens += usage.cache_read_input_tokens ?? 0;
  target.cache_creation_input_tokens += usage.cache_creation_input_tokens ?? 0;
}

interface EventBase {
  sessionId: string;
  agentId?: string;
}

export type EngineEvent = EventBase &
  (
    | {
        type: "session.created";
        cwd: string;
        model: string;
        parentSessionId?: string;
        agentType?: "main" | "explore";
        task?: string;
      }
    | { type: "session.status"; status: SessionStatus }
    | { type: "turn.started"; turnId: string; text: string }
    | { type: "text.delta"; turnId: string; text: string }
    | {
        type: "tool.started";
        turnId: string;
        toolUseId: string;
        name: string;
        input: Record<string, unknown>;
      }
    | {
        type: "tool.finished";
        turnId: string;
        toolUseId: string;
        name: string;
        output: string;
        isError: boolean;
      }
    | {
        type: "usage";
        turnId?: string;
        usage: RuntimeUsage;
        costUsd: number | null;
        model: string | null;
      }
    | {
        type: "agent.spawned";
        parentSessionId: string;
        agentId: string;
        agentType: string;
        task: string;
        model: string;
      }
    | {
        type: "agent.status";
        agentId: string;
        status: AgentStatus;
        currentTool?: string;
      }
    | {
        type: "agent.finished";
        agentId: string;
        summary: string;
        usage: RuntimeUsage;
        costUsd: number | null;
        isError?: boolean;
      }
    | {
        type: "turn.finished";
        turnId: string;
        usage: RuntimeUsage;
        costUsd: number | null;
        toolCalls: number;
        requests: number;
        notes?: string[];
      }
    | { type: "error"; message: string; recoverable: boolean }
  );

export type StoredEvent = EngineEvent & { seq: number; ts: string };

function parseLines(raw: string): StoredEvent[] {
  const events: StoredEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const event = JSON.parse(trimmed) as StoredEvent;
      if (typeof event.seq === "number" && typeof event.type === "string") {
        events.push(event);
      }
    } catch {
      // A truncated final line is normal while the process is live.
    }
  }
  return events;
}

export class EventLog {
  readonly path: string;
  private readonly events: StoredEvent[];
  private nextSeq: number;
  private readonly listeners = new Set<(event: StoredEvent) => void>();

  constructor(path: string) {
    this.path = path;
    this.events = existsSync(path)
      ? parseLines(readFileSync(path, "utf8"))
      : [];
    this.nextSeq =
      this.events.length > 0
        ? (this.events[this.events.length - 1]?.seq ?? 0) + 1
        : 1;
    mkdirSync(dirname(path), { recursive: true });
  }

  append(event: EngineEvent): StoredEvent {
    const stored: StoredEvent = {
      ...event,
      seq: this.nextSeq++,
      ts: new Date().toISOString(),
    };
    appendFileSync(this.path, JSON.stringify(stored) + "\n", "utf8");
    this.events.push(stored);
    for (const listener of this.listeners) listener(stored);
    return stored;
  }

  all(): readonly StoredEvent[] {
    return this.events;
  }

  after(seq: number): StoredEvent[] {
    return this.events.filter((event) => event.seq > seq);
  }

  subscribe(listener: (event: StoredEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

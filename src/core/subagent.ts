// Subagent: isolated context sidechain. Shares the transport and tool
// registry with the parent but runs in its own message array. By default the
// turns are ephemeral; a runtime can pass hooks.store to persist the child as
// a first-class session (and hooks to stream its events).

import { toolUses, accumulateUsage, textOf } from "../util/message.js";
import type { ContentBlock, ToolResultBlock } from "../types.js";
import type { Registry } from "../tools/registry.js";
import { executeTool } from "../tools/index.js";
import type {
  MessagesRequest,
  StreamResult,
  TransportConfig,
  UsageInfo,
} from "../transport/anthropic.js";
import { applyCacheControl } from "./cache.js";
import { reduce } from "./reducer.js";
import type { SessionStore } from "../session/store.js";
import {
  pageToolResults,
  deduplicateReadResult,
  evictOldResults,
  type SessionState,
} from "./policies.js";

export interface SubagentConfig {
  description: string;
  prompt: string;
  subagentType?: "explore" | "general";
  model?: string;
}

export interface SubagentUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

export interface SubagentHooks {
  // Persist the child conversation. When provided, every user/assistant event
  // is appended to the child store, making the subagent inspectable and
  // resumable like a first-class session.
  store?: SessionStore;
  onText?: (delta: string) => void;
  onToolStart?: (
    name: string,
    input: Record<string, unknown>,
    toolUseId: string,
  ) => void;
  onToolEnd?: (
    name: string,
    output: string,
    isError: boolean,
    toolUseId: string,
  ) => void;
  onUsage?: (usage: UsageInfo, model: string | null) => void;
}

export interface SubagentPolicy {
  // Non-permitless tools a child may run. Omitted/empty means "read-only
  // tools only" — the safe default after the P0 permission-bypass finding.
  allowedTools?: readonly string[];
  // Nested agents are disabled unless a caller explicitly opts in. This is
  // the depth guard: there is no recursive spawning by default.
  allowNestedAgents?: boolean;
}

export interface SubagentResult {
  text: string;
  toolCalls: number;
  usage: SubagentUsage;
  abort: string | null;
  // Set by a runtime that prices child usage; the default runner leaves it
  // undefined.
  costUsd?: number | null;
}

const EXPLORE_SYSTEM = [
  "You are a subagent for stackpilot, specialized in codebase exploration.",
  "Your task: answer the user's question by reading and searching the code.",
  "Rules:",
  "- Use Grep, Glob, and Read to explore. Do NOT edit or write files.",
  "- Be thorough — explore relevant files before answering.",
  "- Return a clear, structured answer. No tool calls in your final response.",
].join("\n");

const GENERAL_SYSTEM = [
  "You are a subagent for stackpilot. Complete the assigned task.",
  "Rules:",
  "- Use the provided tools to accomplish the task.",
  "- Be thorough but efficient.",
  "- Return a text result. Do NOT call tools in your final response.",
  "- If you can't complete the task, explain why.",
].join("\n");

function pickTools(
  registry: Registry,
  type: string,
  policy?: SubagentPolicy,
): unknown[] {
  // A subagent's tool set is fixed for its whole run (see the cache_control
  // markers applied in the iteration loop below), so progressive tool
  // loading gives it no benefit and must not narrow the toolset. Build from
  // every ALLOWED tool, ignoring the parent's active set.
  const allowed = registry.defs
    .filter(
      (d) =>
        registry.isEnabled(d.name) &&
        // No recursive spawning by default; this is the depth guard.
        (d.name !== "Agent" || policy?.allowNestedAgents === true),
    )
    .map((d) => ({
      name: d.name,
      description: d.description,
      input_schema: d.inputSchema,
    }));
  if (type === "explore") {
    return allowed.filter((t) =>
      ["Read", "Grep", "Glob", "SearchMemory", "SearchFiles"].includes(t.name),
    );
  }
  return allowed;
}

export async function runSubagent(
  config: TransportConfig,
  registry: Registry,
  sub: SubagentConfig,
  stream: (
    cfg: TransportConfig,
    req: MessagesRequest,
    onText: (d: string) => void,
    signal?: AbortSignal,
  ) => Promise<StreamResult>,
  signal: AbortSignal | undefined,
  onText: ((d: string) => void) | undefined,
  cwd: string,
  sessionState?: SessionState,
  maxToolResultChars?: number,
  // Maximum iterations for the subagent loop. Falls back to
  // the caller-provided default. TODO: evaluate real-world subagent
  // session lengths to pick a better default than the current 80.
  maxIterations?: number,
  hooks?: SubagentHooks,
  policy?: SubagentPolicy,
): Promise<SubagentResult> {
  const subConfig = sub.model ? { ...config, model: sub.model } : config;
  const system =
    sub.subagentType === "explore" ? EXPLORE_SYSTEM : GENERAL_SYSTEM;
  const tools = pickTools(registry, sub.subagentType ?? "general", policy);

  const messages: { role: "user" | "assistant"; content: ContentBlock[] }[] = [
    { role: "user", content: [{ type: "text", text: sub.prompt }] },
  ];

  let leaf = hooks?.store ? reduce(hooks.store.all()).leafUuid : null;
  if (hooks?.store) {
    const event = hooks.store.append({
      type: "user",
      parentUuid: leaf,
      message: {
        role: "user",
        content: [{ type: "text", text: sub.prompt }],
      },
    });
    leaf = event.uuid ?? null;
  }

  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  let toolCalls = 0;
  let abort: string | null = null;

  const maxIter = maxIterations ?? 10;
  for (let i = 0; i < maxIter; i++) {
    let view = messages;
    if (sessionState) {
      if (maxToolResultChars && maxToolResultChars > 0) {
        view = pageToolResults(view, sessionState, maxToolResultChars);
      }
      view = evictOldResults(view);
    }

    const result = await stream(
      subConfig,
      applyCacheControl(system, tools, view, subConfig.cacheTtl),
      (delta) => {
        onText?.(delta);
        hooks?.onText?.(delta);
      },
      signal,
    );

    accumulateUsage(usage, result.usage);
    hooks?.onUsage?.(result.usage, result.model);

    messages.push({ role: "assistant", content: result.content });
    if (hooks?.store) {
      const event = hooks.store.append({
        type: "assistant",
        parentUuid: leaf,
        message: {
          role: "assistant",
          content: result.content,
          usage: result.usage,
        },
      });
      leaf = event.uuid ?? null;
    }

    const uses = toolUses(result.content);
    if (result.stopReason !== "tool_use" || uses.length === 0) break;

    const results: ToolResultBlock[] = [];
    for (const use of uses) {
      toolCalls++;
      const def = registry.get(use.name);
      if (!def) {
        results.push({
          tool_use_id: use.id,
          type: "tool_result",
          content: `unknown tool: ${use.name}`,
          is_error: true,
        });
        continue;
      }
      if (!registry.isEnabled(use.name)) {
        results.push({
          tool_use_id: use.id,
          type: "tool_result",
          content: `tool disabled: ${use.name}`,
          is_error: true,
        });
        continue;
      }
      const allowedByPolicy =
        use.name === "Agent"
          ? policy?.allowNestedAgents === true
          : policy?.allowedTools?.includes(use.name) === true;
      if (!def.runPermitless && !allowedByPolicy) {
        results.push({
          tool_use_id: use.id,
          type: "tool_result",
          content:
            `subagent tool "${use.name}" is blocked: mutations require an ` +
            "explicit subagent policy (children are read-only by default)",
          is_error: true,
        });
        continue;
      }
      hooks?.onToolStart?.(use.name, use.input, use.id);
      const toolResult = await executeTool(def, use.input, cwd);
      let output = toolResult.output;
      if (use.name === "Read" && !toolResult.isError && sessionState) {
        const filePath = use.input.file_path as string;
        if (filePath && typeof output === "string") {
          output = deduplicateReadResult(filePath, output, sessionState);
        }
      }
      const isError = toolResult.isError === true;
      hooks?.onToolEnd?.(use.name, output, isError, use.id);
      results.push({
        tool_use_id: use.id,
        type: "tool_result",
        content: output,
        ...(isError ? { is_error: true } : {}),
      });
    }

    messages.push({
      role: "user",
      content: results,
    });
    if (hooks?.store) {
      const event = hooks.store.append({
        type: "user",
        parentUuid: leaf,
        message: { role: "user", content: results },
      });
      leaf = event.uuid ?? null;
    }
  }

  let text = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "assistant" && Array.isArray(msg.content)) {
      text = textOf(msg.content).trim();
      if (text) break;
    }
  }

  if (!text && signal?.aborted) {
    abort = "interrupted";
    text = "[subagent interrupted by user]";
  }

  if (!text) {
    abort = "no_text";
    text = "[subagent returned no text]";
  }

  return { text, toolCalls, usage, abort };
}

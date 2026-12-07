// Agent tool: spawns isolated subagents for focused tasks.
// Subagents run in their own message context using the transport.

import {
  runSubagent,
  type SubagentConfig,
  type SubagentResult,
} from "../core/subagent.js";
import type { Registry } from "./registry.js";
import type {
  TransportConfig,
  MessagesRequest,
  StreamResult,
} from "../transport/anthropic.js";
import type { SessionState } from "../core/policies.js";
import { formatUsd } from "../core/cost.js";
import { truncate, type ToolDef, type ToolResult } from "./types.js";

export type AgentRunner = (
  sub: SubagentConfig,
  signal?: AbortSignal,
) => Promise<SubagentResult>;

export interface AgentState {
  getRegistry: () => Registry;
  config: TransportConfig;
  stream: (
    cfg: TransportConfig,
    req: MessagesRequest,
    onText: (d: string) => void,
    signal?: AbortSignal,
  ) => Promise<StreamResult>;
  signal?: AbortSignal;
  cwd?: string;
  sessionState?: SessionState;
  maxToolResultChars?: number;
  subagentMaxIterations?: number;
  // Optional runtime override: persist the child session, stream its events,
  // and price its usage. When absent, the default ephemeral runner is used.
  runAgent?: AgentRunner;
  // Restrict which subagent types this installation may spawn.
  allowedSubagentTypes?: readonly string[];
  // Cap the summary returned to the parent (chars). The full child
  // transcript remains addressable by session id.
  maxResultChars?: number;
  // POC/read-only installations can make Agent promptless + parallel-safe.
  // The tool still validates input and delegates to an explore-only runtime.
  permitless?: boolean;
  parallelSafe?: boolean;
}

export function createAgentTool(state: AgentState): ToolDef {
  return {
    name: "Agent",
    description:
      "Spawn a subagent to handle a focused task in an isolated context. " +
      "Use for codebase exploration, research that requires multiple queries, " +
      "or tasks that would bloat the main conversation. The subagent returns " +
      "a single text result.",
    runPermitless: state.permitless === true,
    parallelSafe: state.parallelSafe === true,
    inputSchema: {
      type: "object",
      properties: {
        description: {
          type: "string",
          description:
            "Short description of what the subagent should do (3-5 words)",
        },
        prompt: {
          type: "string",
          description: "The task for the subagent to complete",
        },
        subagent_type: {
          type: "string",
          enum: ["explore", "general"],
          description:
            "explore = read-only tools for codebase research. general = all tools.",
        },
      },
      required: ["description", "prompt"],
    },
    async execute(input): Promise<ToolResult> {
      const description =
        typeof input.description === "string"
          ? input.description
          : "subagent task";
      const prompt = typeof input.prompt === "string" ? input.prompt : "";
      if (!prompt) {
        return { output: "prompt must be a non-empty string", isError: true };
      }

      const requestedType =
        typeof input.subagent_type === "string" &&
        (input.subagent_type === "explore" || input.subagent_type === "general")
          ? input.subagent_type
          : "general";

      if (
        state.allowedSubagentTypes &&
        !state.allowedSubagentTypes.includes(requestedType)
      ) {
        return {
          output: `subagent type "${requestedType}" is disabled (allowed: ${state.allowedSubagentTypes.join(", ")})`,
          isError: true,
        };
      }

      const sub: SubagentConfig = {
        description,
        prompt,
        subagentType: requestedType,
      };
      const result = state.runAgent
        ? await state.runAgent(sub, state.signal)
        : await runSubagent(
            state.config,
            state.getRegistry(),
            sub,
            state.stream,
            state.signal,
            undefined,
            state.cwd ?? process.cwd(),
            state.sessionState,
            state.maxToolResultChars,
            state.subagentMaxIterations,
          );

      const text =
        state.maxResultChars && state.maxResultChars > 0
          ? truncate(result.text, state.maxResultChars)
          : result.text;
      const cost =
        result.costUsd !== undefined && result.costUsd !== null
          ? ` · ${formatUsd(result.costUsd)}`
          : "";
      const usage =
        result.toolCalls > 0
          ? `\n[subagent: ${result.toolCalls} tool calls, ${result.usage.input_tokens} in / ${result.usage.output_tokens} out tokens${cost}]`
          : "";

      if (result.abort) {
        return {
          output: `${text}${usage}`,
          isError: true,
        };
      }

      return {
        output: `## Subagent: ${description}\n\n${text}${usage}`,
      };
    },
  };
}

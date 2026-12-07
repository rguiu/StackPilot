import { describe, expect, it } from "vitest";
import { createAgentTool, type AgentState } from "./agent.js";
import { createRegistry } from "./index.js";
import type { StreamResult, TransportConfig } from "../transport/anthropic.js";

const config: TransportConfig = {
  baseUrl: "http://unused",
  apiKey: "test",
  model: "test-model",
  maxTokens: 100,
};

function textResponse(text: string): StreamResult {
  return {
    content: [{ type: "text", text }],
    stopReason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
    model: "test-model",
  };
}

function makeTool(
  overrides: Partial<AgentState> = {},
): ReturnType<typeof createAgentTool> {
  const registry = createRegistry();
  return createAgentTool({
    getRegistry: () => registry,
    config,
    stream: async () => textResponse("ok"),
    ...overrides,
  });
}

describe("Agent tool policy", () => {
  it("is plan-safe only for explore", () => {
    const def = makeTool();
    const planSafe = def.planSafe;
    expect(typeof planSafe).toBe("function");
    if (typeof planSafe !== "function") throw new Error("expected function");
    expect(planSafe({ subagent_type: "explore" })).toBe(true);
    expect(planSafe({ subagent_type: "general" })).toBe(false);
  });

  it("rejects a disabled subagent type", async () => {
    let called = false;
    const def = makeTool({
      runAgent: async () => {
        called = true;
        return {
          text: "should not run",
          toolCalls: 0,
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          abort: null,
        };
      },
      allowedSubagentTypes: ["explore"],
    });
    const result = await def.execute(
      { description: "x", prompt: "y", subagent_type: "general" },
      "/tmp",
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("disabled");
    expect(called).toBe(false);
  });

  it("propagates child usage and cost into the tool result", async () => {
    const def = makeTool({
      runAgent: async () => ({
        text: "child answer",
        toolCalls: 2,
        usage: {
          input_tokens: 7,
          output_tokens: 3,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
        abort: null,
        costUsd: 0.0123,
      }),
    });
    const result = await def.execute(
      { description: "explore", prompt: "go", subagent_type: "explore" },
      "/tmp",
    );
    expect(result.isError).toBeUndefined();
    expect(result.output).toContain("child answer");
    expect(result.output).toContain("$0.0123");
    expect(result.usage?.input_tokens).toBe(7);
    expect(result.costUsd).toBe(0.0123);
  });
});

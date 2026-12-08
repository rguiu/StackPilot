// The scripted tool-calling stream is the measuring instrument for the
// code-mode comparison, so it gets the same treatment as the harness: if it is
// non-deterministic or never terminates, every number it produces is fiction.

import { describe, expect, it } from "vitest";
import type { MessagesRequest } from "../transport/stream.js";
import {
  CHARS_PER_TOKEN,
  SCRIPT_EXHAUSTED,
  estimateTokens,
  scriptedToolStream,
  tokensForChars,
  type RequestPayload,
  type ScriptStep,
} from "./scripted.js";

const cfg = { baseUrl: "x", apiKey: "x", model: "test", maxTokens: 10 };

function request(extra = "hi"): MessagesRequest {
  return {
    system: "system prompt",
    tools: [{ name: "Read", input_schema: { type: "object" } }],
    messages: [{ role: "user", content: [{ type: "text", text: extra }] }],
  };
}

const steps: readonly ScriptStep[] = [
  { toolCalls: [{ name: "Glob", input: { pattern: "**/*.ts" } }] },
  { text: "done" },
];

describe("scriptedToolStream determinism", () => {
  it("emits the same blocks and ids for the same plan and request", async () => {
    const a = scriptedToolStream(steps);
    const b = scriptedToolStream(steps);

    const first = await a(cfg, request(), () => {});
    const second = await b(cfg, request(), () => {});

    expect(first.content).toEqual(second.content);
    expect(first.usage).toEqual(second.usage);
    expect(first.content[0]).toMatchObject({
      type: "tool_use",
      id: "toolu_scripted_0_0",
      name: "Glob",
    });
    expect(first.stopReason).toBe("tool_use");
  });

  it("plays steps in order, one request per step", async () => {
    const stream = scriptedToolStream(steps);
    const deltas: string[] = [];
    const first = await stream(cfg, request(), (d) => deltas.push(d));
    const second = await stream(cfg, request(), (d) => deltas.push(d));

    expect(first.content).toHaveLength(1);
    expect(second.content).toEqual([{ type: "text", text: "done" }]);
    expect(second.stopReason).toBe("end_turn");
    expect(deltas.join("")).toBe("done");

    // Ids differ per call, so two identical tool calls in one turn cannot
    // collide in the transcript.
    const thirdStream = scriptedToolStream([
      { toolCalls: [{ name: "Read", input: {} }] },
      { toolCalls: [{ name: "Read", input: {} }] },
    ]);
    const r1 = await thirdStream(cfg, request(), () => {});
    const r2 = await thirdStream(cfg, request(), () => {});
    const id = (r: typeof r1): string => {
      const block = r.content[0];
      return block && block.type === "tool_use" ? block.id : "";
    };
    expect(id(r1)).not.toBe(id(r2));
  });
});

describe("scriptedToolStream exhaustion", () => {
  it("answers instead of hanging once the plan runs out", async () => {
    const stream = scriptedToolStream(steps);
    await stream(cfg, request(), () => {});
    await stream(cfg, request(), () => {});

    // Two calls past the end of a two-step plan: both must terminate the turn.
    for (const _ of [0, 1]) {
      const res = await stream(cfg, request(), () => {});
      expect(res.stopReason).toBe("end_turn");
      expect(res.content).toEqual([{ type: "text", text: SCRIPT_EXHAUSTED }]);
      expect(res.content.some((b) => b.type === "tool_use")).toBe(false);
    }
  });

  it("treats an empty step as a stop, not as a tool_use with no calls", async () => {
    const stream = scriptedToolStream([{}]);
    const res = await stream(cfg, request(), () => {});
    expect(res.stopReason).toBe("end_turn");
  });
});

describe("scriptedToolStream token accounting", () => {
  it("derives prompt tokens from the request it was handed", async () => {
    const seen: RequestPayload[] = [];
    const stream = scriptedToolStream(steps, {
      onRequest: (p) => seen.push(p),
    });
    const small = await stream(cfg, request("short"), () => {});
    const big = await stream(cfg, request("x".repeat(4000)), () => {});

    expect(seen).toHaveLength(2);
    expect(seen[0]?.promptChars).toBeGreaterThan(0);
    expect(seen[1]?.promptChars).toBeGreaterThan(
      seen[0]?.promptChars ?? Infinity,
    );
    expect(big.usage.input_tokens).toBeGreaterThan(
      small.usage.input_tokens ?? 0,
    );
    expect(seen[0]?.promptTokens).toBe(
      tokensForChars(seen[0]?.promptChars ?? 0),
    );
    expect(seen[0]?.index).toBe(1);
    expect(seen[1]?.index).toBe(2);
    // No provider, so no cache counters — reported as zero, not modelled.
    expect(small.usage.cache_read_input_tokens).toBe(0);
    expect(small.usage.cache_creation_input_tokens).toBe(0);
  });

  it("splits the payload so a report can show where the tokens went", async () => {
    const seen: RequestPayload[] = [];
    const stream = scriptedToolStream(steps, {
      onRequest: (p) => seen.push(p),
    });
    await stream(cfg, request(), () => {});
    const p = seen[0];
    expect(p?.systemChars).toBeGreaterThan(0);
    expect(p?.toolsChars).toBeGreaterThan(0);
    expect(p?.messagesChars).toBeGreaterThan(0);
    expect(p?.promptChars).toBe(
      (p?.systemChars ?? 0) + (p?.toolsChars ?? 0) + (p?.messagesChars ?? 0),
    );
  });

  it("uses one ratio for text and payloads", () => {
    expect(CHARS_PER_TOKEN).toBe(4);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(tokensForChars(0)).toBe(0);
  });
});

import { describe, expect, it } from "vitest";
import { createDemoStream } from "./demo.js";
import type {
  MessagesRequest,
  TransportConfig,
} from "../transport/anthropic.js";

const config: TransportConfig = {
  baseUrl: "http://demo",
  apiKey: "demo",
  model: "demo-model",
  maxTokens: 100,
};

function request(system: string, text: string): MessagesRequest {
  return {
    system,
    tools: [],
    messages: [{ role: "user", content: [{ type: "text", text }] }],
  };
}

describe("createDemoStream", () => {
  it("fans out three explore agents, then summarizes", async () => {
    const stream = createDemoStream();
    const first = await stream(
      config,
      request("system", "investigate"),
      () => {},
    );
    expect(first.stopReason).toBe("tool_use");
    const uses = first.content.filter((b) => b.type === "tool_use");
    expect(uses).toHaveLength(3);
    expect(uses.every((b) => b.name === "Agent")).toBe(true);

    let childText = "";
    const child = await stream(
      config,
      request(
        "You are a subagent for stackpilot, specialized in codebase exploration.",
        "explore billing",
      ),
      (delta) => {
        childText += delta;
      },
    );
    expect(child.stopReason).toBe("end_turn");
    expect(childText).toContain("billing findings");
    expect(childText).toContain("billing");

    let finalText = "";
    const final = await stream(
      config,
      request("system", "continue"),
      (delta) => {
        finalText += delta;
      },
    );
    expect(final.stopReason).toBe("end_turn");
    expect(finalText).toContain("Demo summary");
  });
});

import { describe, expect, it } from "vitest";
import { assembleOpenAIStream, toOpenAIRequest } from "./openai.js";
import type { MessagesRequest, TransportConfig } from "./stream.js";

const config: TransportConfig = {
  baseUrl: "http://127.0.0.1:8080/v1",
  apiKey: "",
  model: "deepseek-v4.1-flash:cloud",
  maxTokens: 1000,
  provider: "openai",
};

async function* events(lines: string[]): AsyncGenerator<string> {
  for (const line of lines) yield line;
}

describe("toOpenAIRequest", () => {
  it("maps system, text, tool_use, tool_result and tools", () => {
    const req: MessagesRequest = {
      system: [
        { type: "text", text: "You are a test." },
        { type: "text", text: "Be brief." },
      ],
      tools: [
        {
          name: "Read",
          description: "Read a file",
          input_schema: {
            type: "object",
            properties: { file_path: { type: "string" } },
          },
        },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "inspect" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "reading" },
            {
              type: "tool_use",
              id: "t1",
              name: "Read",
              input: { file_path: "a.ts" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              content: "file body",
            },
            { type: "text", text: "now summarize" },
          ],
        },
      ],
    };

    const out = toOpenAIRequest(config, req);
    expect(out.model).toBe("deepseek-v4.1-flash:cloud");
    expect(out.stream).toBe(true);
    expect(out.messages[0]).toEqual({
      role: "system",
      content: "You are a test.\n\nBe brief.",
    });
    expect(out.messages[1]).toEqual({ role: "user", content: "inspect" });
    expect(out.messages[2]?.role).toBe("assistant");
    expect(out.messages[2]?.tool_calls?.[0]?.function.name).toBe("Read");
    expect(out.messages[2]?.tool_calls?.[0]?.function.arguments).toBe(
      '{"file_path":"a.ts"}',
    );
    expect(out.messages[3]).toEqual({
      role: "tool",
      tool_call_id: "t1",
      content: "file body",
    });
    expect(out.messages[4]).toEqual({
      role: "user",
      content: "now summarize",
    });
    expect(out.tools?.[0]?.function.name).toBe("Read");
  });
});

describe("assembleOpenAIStream", () => {
  it("assembles text, reasoning, tool calls, usage and stop reason", async () => {
    const chunks = [
      JSON.stringify({
        model: "deepseek-v4.1-flash",
        choices: [{ delta: { content: "Hel" } }],
      }),
      JSON.stringify({
        choices: [{ delta: { content: "lo", reasoning_content: "think" } }],
      }),
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  function: { name: "Read", arguments: '{"file_' },
                },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: 'path":"a.ts"}' } },
              ],
            },
          },
        ],
      }),
      JSON.stringify({ choices: [{ finish_reason: "tool_calls" }] }),
      JSON.stringify({
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 60 },
        },
      }),
      "[DONE]",
    ];

    let streamed = "";
    const result = await assembleOpenAIStream(events(chunks), (delta) => {
      streamed += delta;
    });

    expect(streamed).toBe("Hello");
    expect(result.stopReason).toBe("tool_use");
    expect(result.model).toBe("deepseek-v4.1-flash");
    expect(result.usage.input_tokens).toBe(40);
    expect(result.usage.cache_read_input_tokens).toBe(60);
    expect(result.usage.output_tokens).toBe(20);
    const text = result.content.find((b) => b.type === "text");
    expect(text).toEqual({ type: "text", text: "Hello" });
    const thinking = result.content.find((b) => b.type === "thinking");
    expect(thinking).toEqual({ type: "thinking", thinking: "think" });
    const tool = result.content.find((b) => b.type === "tool_use");
    expect(tool).toEqual({
      type: "tool_use",
      id: "call_1",
      name: "Read",
      input: { file_path: "a.ts" },
    });
  });

  it("maps stop and length finish reasons", async () => {
    const stop = await assembleOpenAIStream(
      events([
        JSON.stringify({
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        }),
        "[DONE]",
      ]),
      () => {},
    );
    expect(stop.stopReason).toBe("end_turn");

    const length = await assembleOpenAIStream(
      events([
        JSON.stringify({
          choices: [{ delta: {}, finish_reason: "length" }],
        }),
        "[DONE]",
      ]),
      () => {},
    );
    expect(length.stopReason).toBe("max_tokens");
  });
});

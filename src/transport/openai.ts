// OpenAI-compatible transport (Ollama, DeepSeek, OpenAI, most gateways).
// StackPilot's internal request shape is Anthropic Messages; this module maps
// it to /v1/chat/completions and maps the streamed result back to
// ContentBlock[] so the loop, cache ledger and tools stay provider-agnostic.

import type { ContentBlock, ToolResultBlock, ToolUseBlock } from "../types.js";
import { userAgent } from "../util/ua.js";
import {
  ApiError,
  MidStreamError,
  parseRetryAfter,
  sseData,
  type MessagesRequest,
  type StreamResult,
  type TransportConfig,
  type UsageInfo,
} from "./stream.js";

interface OpenAIToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
}

export interface OpenAIRequest {
  model: string;
  messages: OpenAIMessage[];
  tools?: {
    type: "function";
    function: {
      name: string;
      description: string;
      parameters: unknown;
    };
  }[];
  stream: true;
  stream_options: { include_usage: true };
  max_tokens: number;
}

function systemText(system: unknown): string {
  if (typeof system === "string") return system;
  if (!Array.isArray(system)) return "";
  return system
    .map((block) => {
      if (typeof block !== "object" || block === null) return "";
      const text = (block as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    })
    .filter((text) => text.length > 0)
    .join("\n\n");
}

function toolContent(content: ToolResultBlock["content"]): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

function toAssistantMessage(content: ContentBlock[]): OpenAIMessage | null {
  const text = content
    .filter(
      (b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text",
    )
    .map((b) => b.text)
    .join("");
  const thinking = content
    .filter(
      (b): b is Extract<ContentBlock, { type: "thinking" }> =>
        b.type === "thinking",
    )
    .map((b) => b.thinking)
    .join("");
  const toolCalls: OpenAIToolCall[] = content
    .filter((b): b is ToolUseBlock => b.type === "tool_use")
    .map((b) => ({
      id: b.id,
      type: "function" as const,
      function: {
        name: b.name,
        arguments: JSON.stringify(b.input),
      },
    }));
  if (!text && !thinking && toolCalls.length === 0) return null;
  return {
    role: "assistant",
    content: text || null,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    ...(thinking ? { reasoning_content: thinking } : {}),
  };
}

function pushUserContent(
  messages: OpenAIMessage[],
  content: ContentBlock[],
): void {
  const toolResults = content.filter(
    (b): b is ToolResultBlock => b.type === "tool_result",
  );
  for (const result of toolResults) {
    messages.push({
      role: "tool",
      tool_call_id: result.tool_use_id,
      content: toolContent(result.content),
    });
  }
  const text = content
    .filter(
      (b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text",
    )
    .map((b) => b.text)
    .join("");
  if (text) messages.push({ role: "user", content: text });
}

export function toOpenAIRequest(
  cfg: TransportConfig,
  req: MessagesRequest,
): OpenAIRequest {
  const messages: OpenAIMessage[] = [];
  const system = systemText(req.system);
  if (system) messages.push({ role: "system", content: system });

  for (const message of req.messages) {
    if (message.role === "assistant") {
      const mapped = toAssistantMessage(message.content);
      if (mapped) messages.push(mapped);
    } else {
      pushUserContent(messages, message.content);
    }
  }

  const tools = req.tools
    .map((tool) => {
      const t = tool as {
        name?: unknown;
        description?: unknown;
        input_schema?: unknown;
        parameters?: unknown;
      };
      if (typeof t.name !== "string" || t.name.length === 0) return null;
      return {
        type: "function" as const,
        function: {
          name: t.name,
          description: typeof t.description === "string" ? t.description : "",
          parameters: t.input_schema ??
            t.parameters ?? { type: "object", properties: {} },
        },
      };
    })
    .filter((tool): tool is NonNullable<typeof tool> => tool !== null);

  return {
    model: cfg.model,
    messages,
    ...(tools.length > 0 ? { tools } : {}),
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: cfg.maxTokens,
  };
}

interface OpenAIStreamChunk {
  model?: string;
  choices?: {
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: {
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    prompt_cache_hit_tokens?: number;
  };
}

function mapFinishReason(reason: string | null, hasTools: boolean): string {
  if (reason === "tool_calls") return "tool_use";
  if (reason === "length") return "max_tokens";
  if (reason === "stop") return "end_turn";
  if (hasTools) return "tool_use";
  return "end_turn";
}

function usageFromOpenAI(usage: OpenAIStreamChunk["usage"]): UsageInfo {
  if (!usage) return {};
  const cached =
    usage.prompt_tokens_details?.cached_tokens ??
    usage.prompt_cache_hit_tokens ??
    0;
  const prompt = usage.prompt_tokens ?? 0;
  return {
    input_tokens: Math.max(0, prompt - cached),
    output_tokens: usage.completion_tokens ?? 0,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
}

export async function assembleOpenAIStream(
  events: AsyncGenerator<string>,
  onText: (delta: string) => void,
): Promise<StreamResult> {
  let text = "";
  let reasoning = "";
  let model: string | null = null;
  let usage: UsageInfo = {};
  let finishReason: string | null = null;
  const toolCalls = new Map<
    number,
    { id?: string; name?: string; arguments: string }
  >();
  let emittedText = false;

  try {
    for await (const data of events) {
      if (data === "[DONE]") break;
      let chunk: OpenAIStreamChunk & { error?: unknown };
      try {
        chunk = JSON.parse(data) as OpenAIStreamChunk & { error?: unknown };
      } catch {
        continue;
      }
      if (chunk.error) {
        throw new Error(`stream error: ${JSON.stringify(chunk.error)}`);
      }
      if (chunk.model) model = chunk.model;
      if (chunk.usage) usage = usageFromOpenAI(chunk.usage);
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta;
      if (!delta) continue;
      if (typeof delta.content === "string" && delta.content.length > 0) {
        text += delta.content;
        emittedText = true;
        onText(delta.content);
      }
      const thought = delta.reasoning_content ?? delta.reasoning;
      if (typeof thought === "string" && thought.length > 0) {
        reasoning += thought;
      }
      for (const call of delta.tool_calls ?? []) {
        const index = call.index ?? 0;
        const current = toolCalls.get(index) ?? { arguments: "" };
        if (call.id) current.id = call.id;
        if (call.function?.name) current.name = call.function.name;
        if (call.function?.arguments) {
          current.arguments += call.function.arguments;
        }
        toolCalls.set(index, current);
      }
    }
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw err;
    if (emittedText) throw new MidStreamError(err);
    throw err;
  }

  const content: ContentBlock[] = [];
  if (reasoning) {
    content.push({ type: "thinking", thinking: reasoning });
  }
  if (text) content.push({ type: "text", text });
  for (const [index, call] of [...toolCalls.entries()].sort(
    ([a], [b]) => a - b,
  )) {
    let input: Record<string, unknown> = {};
    if (call.arguments) {
      try {
        input = JSON.parse(call.arguments) as Record<string, unknown>;
      } catch {
        input = { __malformed_json: call.arguments };
      }
    }
    content.push({
      type: "tool_use",
      id: call.id ?? `call_${index}`,
      name: call.name ?? "",
      input,
    });
  }

  return {
    content,
    stopReason: mapFinishReason(finishReason, toolCalls.size > 0),
    usage,
    model,
  };
}

interface OpenAIResponse {
  model?: string;
  choices?: {
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: {
        id?: string;
        function?: { name?: string; arguments?: string };
      }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: OpenAIStreamChunk["usage"];
}

function resultFromJson(
  body: OpenAIResponse,
  onText: (delta: string) => void,
): StreamResult {
  const choice = body.choices?.[0];
  const message = choice?.message;
  const text = typeof message?.content === "string" ? message.content : "";
  if (text) onText(text);
  const content: ContentBlock[] = [];
  if (message?.reasoning_content) {
    content.push({ type: "thinking", thinking: message.reasoning_content });
  }
  if (text) content.push({ type: "text", text });
  for (const [index, call] of (message?.tool_calls ?? []).entries()) {
    let input: Record<string, unknown>;
    try {
      input = JSON.parse(call.function?.arguments ?? "{}") as Record<
        string,
        unknown
      >;
    } catch {
      input = { __malformed_json: call.function?.arguments ?? "" };
    }
    content.push({
      type: "tool_use",
      id: call.id ?? `call_${index}`,
      name: call.function?.name ?? "",
      input,
    });
  }
  return {
    content,
    stopReason: mapFinishReason(
      choice?.finish_reason ?? null,
      (message?.tool_calls?.length ?? 0) > 0,
    ),
    usage: usageFromOpenAI(body.usage),
    model: body.model ?? null,
  };
}

export async function streamOpenAI(
  cfg: TransportConfig,
  req: MessagesRequest,
  onText: (delta: string) => void,
  signal?: AbortSignal,
): Promise<StreamResult> {
  const base = cfg.baseUrl.replace(/\/$/, "");
  // Same auth and attribution contract as the Messages transport
  // (requestHeaders in anthropic.ts): a bearer credential from either variable,
  // and the headers a local proxy uses to label the agent and the session.
  const credential = cfg.apiKey || cfg.authToken;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
    "user-agent": userAgent(),
    "x-aap-client": "stackpilot",
    ...(cfg.sessionId ? { "x-stackpilot-session": cfg.sessionId } : {}),
    ...(credential ? { authorization: `Bearer ${credential}` } : {}),
  };

  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    signal,
    headers,
    body: JSON.stringify(toOpenAIRequest(cfg, req)),
  });

  if (!res.ok || !res.body) {
    throw new ApiError(
      res.status,
      await res.text(),
      parseRetryAfter(res.headers.get("retry-after")),
    );
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return resultFromJson((await res.json()) as OpenAIResponse, onText);
  }
  return assembleOpenAIStream(sseData(res.body), onText);
}

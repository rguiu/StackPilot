// Scripted tool-calling stream: the model half of a code-mode benchmark.
//
// `scriptedStream()` in report.ts proves the turn loop runs, but it never emits
// a tool_use block, so it cannot compare two *strategies* — one direct tool
// call per turn versus one script that does several. This one plays back a
// fixed plan of assistant turns, tool calls included, so the same task can be
// measured performed both ways against the real repository, offline, for free.
//
// Token accounting is an ESTIMATE and says so. There is no provider here to
// report usage, so instead of inventing counters the stream measures the
// request it was actually handed — the exact system + tools + messages bytes
// that would go on the wire — and divides by CHARS_PER_TOKEN. The same
// estimator applies to every arm, so the comparison is fair; the absolute
// numbers are not a bill and must not be quoted as one.

import type { TurnDeps } from "../core/loop.js";
import type { MessagesRequest, StreamResult } from "../transport/stream.js";
import type { ContentBlock } from "../types.js";

// Rough English+code ratio. Deliberately a constant rather than a tokenizer:
// adding one is a new dependency, and a provider tokenizer would still be the
// wrong one for a scripted transport that has no provider.
export const CHARS_PER_TOKEN = 4;

export function tokensForChars(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function estimateTokens(text: string): number {
  return tokensForChars(text.length);
}

export interface ScriptToolCall {
  name: string;
  input: Record<string, unknown>;
}

// One assistant turn. `toolCalls` present → the loop continues with a
// tool_result and asks again. Absent → end_turn, the turn is over.
export interface ScriptStep {
  text?: string;
  toolCalls?: readonly ScriptToolCall[];
}

// What one request actually cost to send. Recorded per request so a report can
// show where the tokens went (schema vs conversation) instead of only a total.
export interface RequestPayload {
  // 1-based request number within the turn.
  index: number;
  systemChars: number;
  toolsChars: number;
  messagesChars: number;
  promptChars: number;
  promptTokens: number;
  outputChars: number;
  outputTokens: number;
}

const jsonChars = (value: unknown): number => {
  const text = JSON.stringify(value);
  return typeof text === "string" ? text.length : 0;
};

export function measureRequest(
  index: number,
  req: MessagesRequest,
  content: readonly ContentBlock[],
): RequestPayload {
  const systemChars = jsonChars(req.system);
  const toolsChars = jsonChars(req.tools);
  const messagesChars = jsonChars(req.messages);
  const promptChars = systemChars + toolsChars + messagesChars;
  const outputChars = jsonChars(content);
  return {
    index,
    systemChars,
    toolsChars,
    messagesChars,
    promptChars,
    promptTokens: tokensForChars(promptChars),
    outputChars,
    outputTokens: tokensForChars(outputChars),
  };
}

export interface ScriptedStreamOptions {
  // Called once per request, after the response is shaped. Side-effect only:
  // the stream's content and usage do not depend on it.
  onRequest?: (payload: RequestPayload) => void;
}

// Playback notice when the plan runs out of steps. Named here so the test can
// assert on it, and so a report that shows this text means "the plan was too
// short for the task", not "the model answered".
export const SCRIPT_EXHAUSTED = "(scripted plan exhausted)";

// Deterministic: ids depend only on the call index and the block index, never
// on time or randomness. Cycle-safe: running past the end of `steps` returns a
// plain end_turn answer, which is exactly what the loop treats as "done".
export function scriptedToolStream(
  steps: readonly ScriptStep[],
  opts: ScriptedStreamOptions = {},
): TurnDeps["stream"] {
  let call = 0;
  // async is required by the StreamFn contract even though nothing is awaited.
  // eslint-disable-next-line @typescript-eslint/require-await
  return async (_cfg, req, onText): Promise<StreamResult> => {
    const index = call++;
    const step = steps[index];
    const blocks: ContentBlock[] = [];

    if (step?.text) {
      onText(step.text);
      blocks.push({ type: "text", text: step.text });
    }

    const calls = step?.toolCalls ?? [];
    if (calls.length === 0 && !step?.text) {
      onText(SCRIPT_EXHAUSTED);
      blocks.push({ type: "text", text: SCRIPT_EXHAUSTED });
    }

    for (let i = 0; i < calls.length; i++) {
      const c = calls[i];
      if (!c) continue;
      blocks.push({
        type: "tool_use",
        id: `toolu_scripted_${index}_${i}`,
        name: c.name,
        input: c.input,
      });
    }

    const payload = measureRequest(index + 1, req, blocks);
    opts.onRequest?.(payload);

    return {
      content: blocks,
      stopReason: calls.length > 0 ? "tool_use" : "end_turn",
      // No cache counters: a provider reports those, and there is no provider.
      // Reporting 0 is honest (nothing was cached); it must not be read as
      // "caching was measured and did not help".
      usage: {
        input_tokens: payload.promptTokens,
        output_tokens: payload.outputTokens,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      model: "scripted",
    };
  };
}

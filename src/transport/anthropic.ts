// Anthropic Messages transport (SSE) + the provider router.
//
// The streaming core, types, and retry helpers live in stream.ts (shared with
// the Bedrock transport). This file keeps the Anthropic SSE request/parse and
// re-exports the shared surface so existing imports from "./anthropic.js"
// keep working unchanged.

import {
  ApiError,
  assembleStream,
  parseRetryAfter,
  sseData,
  withRetry,
  type MessagesRequest,
  type StreamFn,
  type StreamResult,
  type TransportConfig,
} from "./stream.js";
import { streamBedrock } from "./bedrock.js";
import { streamOpenAI } from "./openai.js";
import { userAgent } from "../util/ua.js";

// Re-export the shared transport surface (back-compat: callers import these
// from "./anthropic.js").
export {
  ApiError,
  NetworkError,
  MidStreamError,
  DEFAULT_RETRY,
  isRetryable,
  parseRetryAfter,
  assembleStream,
  sseData,
} from "./stream.js";
export type {
  UsageInfo,
  StreamResult,
  RetryConfig,
  TransportConfig,
  MessagesRequest,
  StreamFn,
  Provider,
} from "./stream.js";

const EXTENDED_CACHE_TTL_BETA = "extended-cache-ttl-2025-04-11";

// Anthropic authenticates with x-api-key; OAuth credentials and gateways
// authenticate with a bearer. The two are mutually exclusive here because a
// proxy that sets ANTHROPIC_AUTH_TOKEN blanks ANTHROPIC_API_KEY on purpose.
function authHeaders(cfg: TransportConfig): Record<string, string> {
  if (!cfg.apiKey && cfg.authToken) {
    return { authorization: `Bearer ${cfg.authToken}` };
  }
  return { "x-api-key": cfg.apiKey };
}

// Header set for every Messages request. x-aap-client and
// x-stackpilot-session are the attribution contract of a local proxy: the first
// labels the agent, the second keeps one conversation in one trace. StackPilot
// gets its own session header because a proxy that fronts Ollama drops the
// generic x-aap-session (it does not trust an arbitrary app to name a session),
// but keeps per-agent ids. Both are inert against Anthropic and Ollama.
export function requestHeaders(cfg: TransportConfig): Record<string, string> {
  return {
    "content-type": "application/json",
    ...authHeaders(cfg),
    "anthropic-version": "2023-06-01",
    "user-agent": userAgent(),
    "x-aap-client": "stackpilot",
    ...(cfg.sessionId ? { "x-stackpilot-session": cfg.sessionId } : {}),
    ...(cfg.cacheTtl === "1h"
      ? { "anthropic-beta": EXTENDED_CACHE_TTL_BETA }
      : {}),
  };
}

// POST /v1/messages with stream:true. Emits text deltas through onText as
// they arrive; resolves with the fully assembled assistant turn.
export async function streamMessage(
  cfg: TransportConfig,
  req: MessagesRequest,
  onText: (delta: string) => void,
  signal?: AbortSignal,
): Promise<StreamResult> {
  const res = await fetch(`${cfg.baseUrl}/v1/messages?beta=true`, {
    method: "POST",
    signal,
    headers: requestHeaders(cfg),
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: cfg.maxTokens,
      stream: true,
      system: req.system,
      tools: req.tools,
      messages: req.messages,
      ...(cfg.thinkingBudgetTokens
        ? {
            thinking: {
              type: "enabled" as const,
              budget_tokens: cfg.thinkingBudgetTokens,
            },
          }
        : {}),
    }),
  });

  if (!res.ok || !res.body) {
    throw new ApiError(
      res.status,
      await res.text(),
      parseRetryAfter(res.headers.get("retry-after")),
    );
  }

  return assembleStream(sseData(res.body), onText);
}

// Pick the raw (un-retried) transport for the configured provider.
function transportFor(cfg: TransportConfig): StreamFn {
  if (cfg.provider === "bedrock") return streamBedrock;
  if (cfg.provider === "openai") return streamOpenAI;
  return streamMessage;
}

// Build the retrying stream function for this config's provider.
export function streamWithRetry(cfg: TransportConfig): StreamFn {
  return withRetry(transportFor(cfg), cfg);
}

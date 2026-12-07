import { describe, expect, it } from "vitest";
import {
  ApiError,
  MidStreamError,
  withRetry,
  type StreamFn,
  type TransportConfig,
} from "./stream.js";

const cfg: TransportConfig = {
  baseUrl: "http://unused",
  apiKey: "test",
  model: "primary",
  maxTokens: 100,
  // No waiting between attempts in tests.
  retry: { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 1 },
  fallbackModels: ["backup"],
};

const req = { system: "s", tools: [], messages: [] };
const ok = (model: string) => ({
  content: [{ type: "text" as const, text: "hi" }],
  stopReason: "end_turn",
  usage: { input_tokens: 1, output_tokens: 1 },
  model,
});

// Records which model each attempt asked for.
function recording(behaviour: (model: string, attempt: number) => unknown) {
  const calls: string[] = [];
  const impl: StreamFn = async (c) => {
    calls.push(c.model);
    const attempt = calls.filter((m) => m === c.model).length - 1;
    const outcome = behaviour(c.model, attempt);
    if (outcome instanceof Error) throw outcome;
    return ok(c.model);
  };
  return { impl, calls };
}

describe("withRetry model fallback", () => {
  it("falls back to the next model when the primary is rate-limited", async () => {
    const { impl, calls } = recording((model) =>
      model === "primary" ? new ApiError(429, "slow down") : null,
    );
    const result = await withRetry(impl, cfg)(cfg, req, () => {});
    expect(result.model).toBe("backup");
    // primary tried twice (1 + maxRetries 1), then one backup attempt.
    expect(calls).toEqual(["primary", "primary", "backup"]);
  });

  it("falls back on overloaded (5xx) and on network errors", async () => {
    const five = recording(() => new ApiError(503, "overloaded"));
    await expect(
      withRetry(five.impl, cfg)(cfg, req, () => {}),
    ).rejects.toThrow();
    expect(five.calls).toEqual(["primary", "primary", "backup", "backup"]);

    const net = recording((model) =>
      model === "primary" ? new Error("connect ECONNREFUSED") : null,
    );
    const result = await withRetry(net.impl, cfg)(cfg, req, () => {});
    expect(result.model).toBe("backup");
  });

  it("does not fall back on a bad request — another model would fail too", async () => {
    const { impl, calls } = recording(() => new ApiError(400, "bad request"));
    await expect(withRetry(impl, cfg)(cfg, req, () => {})).rejects.toThrow(
      /400/,
    );
    expect(calls).toEqual(["primary"]);
  });

  it("does not fall back after output was already streamed", async () => {
    // Mid-stream failures are non-retryable *and* non-fallback: the caller has
    // already echoed text, so a second attempt would duplicate it.
    const { impl, calls } = recording(() => new MidStreamError(new Error("x")));
    await expect(withRetry(impl, cfg)(cfg, req, () => {})).rejects.toThrow();
    expect(calls).toEqual(["primary"]);
  });

  it("does not fall back when the user aborted", async () => {
    const abort = new Error("aborted");
    abort.name = "AbortError";
    const { impl, calls } = recording(() => abort);
    await expect(withRetry(impl, cfg)(cfg, req, () => {})).rejects.toThrow();
    expect(calls).toEqual(["primary"]);
  });

  it("keeps the primary when no fallback models are configured", async () => {
    const noChain = { ...cfg, fallbackModels: [] };
    const { impl, calls } = recording(() => new ApiError(429, "slow down"));
    await expect(
      withRetry(impl, noChain)(noChain, req, () => {}),
    ).rejects.toThrow();
    expect(calls).toEqual(["primary", "primary"]);
  });

  it("ignores a chain that repeats the primary", async () => {
    const dup = { ...cfg, fallbackModels: ["primary", "backup"] };
    const { impl, calls } = recording((model) =>
      model === "primary" ? new ApiError(429, "slow") : null,
    );
    await withRetry(impl, dup)(dup, req, () => {});
    expect(calls).toEqual(["primary", "primary", "backup"]);
  });
});

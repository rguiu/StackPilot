// The wire identity StackPilot presents to a recording proxy. Without these
// headers the proxy sees `user-agent: node` and no session id, which is what
// made StackPilot's traffic look duplicated and expensive in aap: one
// conversation split across two sessions at an idle gap, and unrelated runs
// merged into one. See docs/FAILURES_2026-12-07.md §2.
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamMessage } from "./anthropic.js";
import { streamOpenAI } from "./openai.js";
import { attributionHeaders, type TransportConfig } from "./stream.js";

const baseCfg: TransportConfig = {
  baseUrl: "http://localhost:8080",
  apiKey: "k",
  model: "claude-haiku-4-5",
  maxTokens: 16,
};

function captureHeaders(): { headers: Record<string, string> } {
  const seen = { headers: {} as Record<string, string> };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      seen.headers = init.headers as Record<string, string>;
      // Minimal SSE body the parsers accept: no deltas, just a clean end.
      return new Response("", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }),
  );
  return seen;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const req = { system: "s", tools: [], messages: [] as [] };

describe("attributionHeaders", () => {
  it("is empty when nothing is configured, so a plain run is unchanged", () => {
    expect(attributionHeaders({})).toEqual({});
  });

  it("sends the user agent and the session id under their wire names", () => {
    expect(
      attributionHeaders({ userAgent: "stackpilot/0.1.0", sessionId: "ses-1" }),
    ).toEqual({
      "user-agent": "stackpilot/0.1.0",
      "x-aap-session": "ses-1",
    });
  });

  it("sends whichever one is set", () => {
    expect(attributionHeaders({ userAgent: "stackpilot/0.1.0" })).toEqual({
      "user-agent": "stackpilot/0.1.0",
    });
    expect(attributionHeaders({ sessionId: "ses-1" })).toEqual({
      "x-aap-session": "ses-1",
    });
  });
});

describe("transports send the attribution headers", () => {
  it("anthropic", async () => {
    const seen = captureHeaders();
    await streamMessage(
      { ...baseCfg, userAgent: "stackpilot/0.1.0", sessionId: "ses-1" },
      req,
      () => {},
    ).catch(() => {});
    expect(seen.headers["user-agent"]).toBe("stackpilot/0.1.0");
    expect(seen.headers["x-aap-session"]).toBe("ses-1");
  });

  it("openai-compatible", async () => {
    const seen = captureHeaders();
    await streamOpenAI(
      {
        ...baseCfg,
        provider: "openai",
        userAgent: "stackpilot/0.1.0",
        sessionId: "ses-1",
      },
      req,
      () => {},
    ).catch(() => {});
    expect(seen.headers["user-agent"]).toBe("stackpilot/0.1.0");
    expect(seen.headers["x-aap-session"]).toBe("ses-1");
  });

  it("leaves the headers off when no identity is configured", async () => {
    const seen = captureHeaders();
    await streamOpenAI({ ...baseCfg, provider: "openai" }, req, () => {}).catch(
      () => {},
    );
    expect(seen.headers["user-agent"]).toBeUndefined();
    expect(seen.headers["x-aap-session"]).toBeUndefined();
  });
});

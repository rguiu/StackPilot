import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SessionStore } from "../session/store.js";
import { createRegistry } from "../tools/index.js";
import type { StreamResult, TransportConfig } from "../transport/anthropic.js";
import { PocRuntime } from "./poc.js";
import { startPocServer } from "./poc-server.js";

const home = mkdtempSync(join(tmpdir(), "sp-poc-server-"));
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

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
    usage: { input_tokens: 4, output_tokens: 2 },
    model: "test-model",
  };
}

function makeRuntime(): PocRuntime {
  const store = SessionStore.create("/fake/cwd", home);
  return new PocRuntime({
    cwd: "/fake/cwd",
    config,
    registry: createRegistry(),
    system: "test",
    stream: async (_cfg, _req, onText) => {
      onText("hello from the server test");
      return textResponse("hello from the server test");
    },
    store,
    home,
    logPath: join(home, `${store.sessionId}.events.jsonl`),
  });
}

async function waitForIdle(serverUrl: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const res = await fetch(new URL(`/api/state?token=tok`, serverUrl));
    const state = (await res.json()) as { running: boolean };
    if (!state.running) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("runtime did not become idle");
}

describe("PocServer", () => {
  it("serves the page, accepts a prompt, and exposes state", async () => {
    const runtime = makeRuntime();
    const server = await startPocServer(runtime, { port: 0, token: "tok" });
    try {
      const page = await fetch(server.url);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("investigation console");

      const stateUrl = new URL("/api/state?token=tok", server.url);
      const before = (await (await fetch(stateUrl)).json()) as {
        sessionId: string;
        running: boolean;
        agents: unknown[];
      };
      expect(before.sessionId).toBe(runtime.main.id);
      expect(before.running).toBe(false);
      expect(before.agents).toHaveLength(1);

      const prompt = await fetch(new URL("/api/prompt?token=tok", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-poc-token": "tok" },
        body: JSON.stringify({ text: "investigate" }),
      });
      expect(prompt.status).toBe(202);
      await waitForIdle(server.url);

      const after = (await (await fetch(stateUrl)).json()) as {
        running: boolean;
        agents: unknown[];
      };
      expect(after.running).toBe(false);
      expect(after.agents).toHaveLength(1);

      const messagesUrl = new URL(
        `/api/sessions/${runtime.main.id}?token=tok`,
        server.url,
      );
      const messages = (await (await fetch(messagesUrl)).json()) as {
        messages: unknown[];
      };
      expect(messages.messages.length).toBeGreaterThanOrEqual(2);
    } finally {
      await server.close();
    }
  });

  it("rejects requests without the token", async () => {
    const runtime = makeRuntime();
    const server = await startPocServer(runtime, { port: 0, token: "tok" });
    try {
      const res = await fetch(new URL("/api/state", server.url));
      expect(res.status).toBe(401);
    } finally {
      await server.close();
    }
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SessionStore } from "../session/store.js";
import { createRegistry } from "../tools/index.js";
import type { StreamResult, TransportConfig } from "../transport/anthropic.js";
import { PocRuntime } from "./poc.js";

const home = mkdtempSync(join(tmpdir(), "sp-poc-"));
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

const config: TransportConfig = {
  baseUrl: "http://unused",
  apiKey: "test",
  model: "test-model",
  maxTokens: 100,
};

const pricing = {
  "test-model": {
    inputPerMTok: 1,
    outputPerMTok: 5,
    cacheInputPerMTok: 0.1,
    cacheWritePerMTok: 1.25,
  },
};

function textResponse(text: string, model = "test-model"): StreamResult {
  return {
    content: [{ type: "text", text }],
    stopReason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5 },
    model,
  };
}

function makeRuntime(stream: PocRuntimeOptions["stream"]): PocRuntime {
  const store = SessionStore.create("/fake/cwd", home);
  const registry = createRegistry();
  return new PocRuntime({
    cwd: "/fake/cwd",
    config,
    registry,
    system: "test",
    stream,
    pricing,
    store,
    home,
    logPath: join(home, `${store.sessionId}.events.jsonl`),
  });
}

type PocRuntimeOptions = ConstructorParameters<typeof PocRuntime>[0];

describe("PocRuntime", () => {
  it("runs a prompt, emits events, persists the turn, and prices usage", async () => {
    const runtime = makeRuntime(async (_cfg, _req, onText) => {
      onText("hello");
      return textResponse("hello");
    });
    const stats = await runtime.prompt("hi");

    expect(stats.requests).toBe(1);
    expect(runtime.running).toBe(false);
    expect(runtime.main.status).toBe("idle");
    expect(runtime.main.usage.input_tokens).toBe(10);
    expect(runtime.main.usage.output_tokens).toBe(5);
    expect(runtime.main.costUsd).toBeGreaterThan(0);

    const types = runtime.history(0).map((e) => e.type);
    expect(types).toContain("session.created");
    expect(types).toContain("turn.started");
    expect(types).toContain("text.delta");
    expect(types).toContain("usage");
    expect(types).toContain("turn.finished");

    const messages = runtime.main.store.all();
    expect(messages[0]?.type).toBe("user");
    expect(messages[1]?.type).toBe("assistant");
    expect(runtime.snapshot().agents).toHaveLength(1);
  });

  it("runs an explore child as a persisted session with its own usage/cost", async () => {
    const runtime = makeRuntime(async (_cfg, _req, onText) => {
      onText("child answer");
      return textResponse("child answer");
    });
    const result = await runtime.runAgent({
      description: "explore auth",
      prompt: "find auth",
      subagentType: "explore",
    });

    expect(result.text).toBe("child answer");
    expect(result.abort).toBeNull();
    expect(result.costUsd).toBeGreaterThan(0);

    const snapshot = runtime.snapshot();
    expect(snapshot.agents).toHaveLength(2);
    const child = snapshot.agents.find((a) => a.agentType === "explore");
    expect(child).toBeDefined();
    expect(child?.status).toBe("done");
    expect(child?.usage.input_tokens).toBe(10);
    expect(child?.costUsd).toBeGreaterThan(0);

    const messages = runtime.sessionMessages(child?.id ?? "");
    expect(messages).not.toBeNull();
    expect(Array.isArray(messages?.messages)).toBe(true);

    const types = runtime.history(0).map((e) => e.type);
    expect(types).toContain("agent.spawned");
    expect(types).toContain("agent.finished");
    expect(runtime.totalCostUsd).toBeGreaterThan(0);
  });

  it("spawns multiple explore agents concurrently from one turn", async () => {
    let mainCalls = 0;
    const stream: PocRuntimeOptions["stream"] = async (_cfg, req, onText) => {
      const system = JSON.stringify(req.system);
      if (system.includes("specialized in codebase exploration")) {
        onText("child");
        return textResponse("child finding");
      }
      mainCalls++;
      if (mainCalls === 1) {
        return {
          content: [
            {
              type: "tool_use",
              id: "a1",
              name: "Agent",
              input: {
                description: "auth",
                prompt: "find auth",
                subagent_type: "explore",
              },
            },
            {
              type: "tool_use",
              id: "a2",
              name: "Agent",
              input: {
                description: "billing",
                prompt: "find billing",
                subagent_type: "explore",
              },
            },
          ],
          stopReason: "tool_use",
          usage: { input_tokens: 10, output_tokens: 5 },
          model: "test-model",
        };
      }
      onText("final answer");
      return textResponse("final answer");
    };

    const store = SessionStore.create("/fake/cwd", home);
    const holder: { runtime?: PocRuntime } = {};
    const registry = createRegistry(undefined, undefined, undefined, {
      config,
      stream,
      cwd: "/fake/cwd",
      runAgent: (sub, signal) => {
        const active = holder.runtime;
        if (!active) throw new Error("runtime not ready");
        return active.runAgent(sub, signal);
      },
      allowedSubagentTypes: ["explore"],
      maxResultChars: 1000,
      permitless: true,
      parallelSafe: true,
    });
    registry.setEnabled(["Read", "Grep", "Glob", "Agent"]);
    registry.setActive(null);
    const runtime = new PocRuntime({
      cwd: "/fake/cwd",
      config,
      registry,
      system: "test",
      stream,
      pricing,
      store,
      home,
      logPath: join(home, `${store.sessionId}.parallel.jsonl`),
    });
    holder.runtime = runtime;

    await runtime.prompt("investigate auth and billing");

    const snapshot = runtime.snapshot();
    expect(snapshot.agents).toHaveLength(3);
    const children = snapshot.agents.filter((a) => a.agentType === "explore");
    expect(children).toHaveLength(2);
    expect(children.every((a) => a.status === "done")).toBe(true);
    expect(children.every((a) => a.costUsd !== null)).toBe(true);

    const events = runtime.history(0);
    const firstSpawn = events.findIndex((e) => e.type === "agent.spawned");
    const firstFinish = events.findIndex((e) => e.type === "agent.finished");
    expect(firstSpawn).toBeGreaterThan(-1);
    expect(firstFinish).toBeGreaterThan(firstSpawn);
    expect(events.filter((e) => e.type === "agent.spawned").length).toBe(2);
    expect(runtime.totalCostUsd).toBeGreaterThan(0);
  });

  it("rejects general subagents in the POC", async () => {
    const runtime = makeRuntime(async () => textResponse("nope"));
    await expect(
      runtime.runAgent({
        description: "write",
        prompt: "edit files",
        subagentType: "general",
      }),
    ).rejects.toThrow("explore");
  });
});

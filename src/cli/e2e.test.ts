// End-to-end across the CLI boundary: a real registry, a real session store and
// the real headless driver, with only the transport faked. This is the layer
// every wiring bug so far has lived in (flag ordering, session ordering,
// snapshot status) and the one the loop-level tests cannot see.
//
// The TUI and `serve` paths are still manual; see docs/KNOWN_ISSUES.md.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { runHeadless, type RunDeps } from "./io.js";
import { SessionStore } from "../session/store.js";
import { createRegistry } from "../tools/index.js";
import { CacheLedger } from "../core/cache.js";
import { createModeState } from "../core/mode.js";
import type { StreamResult } from "../transport/anthropic.js";

const home = mkdtempSync(join(tmpdir(), "sp-e2e-"));
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});
afterEach(() => vi.restoreAllMocks());

const config = {
  baseUrl: "http://unused",
  apiKey: "test",
  model: "test-model",
  maxTokens: 256,
};

const pricing = { "test-model": { inputPerMTok: 3, outputPerMTok: 15 } };

function makeDeps(
  cwd: string,
  store: SessionStore,
  stream: RunDeps["stream"],
): RunDeps {
  return {
    cwd,
    store,
    registry: createRegistry(),
    config,
    system: "you are a test agent",
    ledger: new CacheLedger(),
    pricing,
    stream,
    hooks: {},
    sessionState: { pagedOutputs: new Map(), readCache: new Map() },
    maxToolResultChars: 10_000,
    autoCompactAtTokens: 0,
    cachePrewarmIdleMs: 0,
    maxIterations: 5,
    mode: createModeState("build"),
  };
}

// Captures everything the CLI prints so a test can assert on the wire format.
function captureStdout(): { lines: () => string[] } {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  return {
    lines: () =>
      chunks
        .join("")
        .split("\n")
        .filter((l) => l.trim().length > 0),
  };
}

describe("headless CLI end to end", () => {
  it("runs one turn with a tool call and writes a paired session tree", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "sp-e2e-cwd-"));
    const store = SessionStore.create(cwd, home);
    const target = join(cwd, "hello.txt");
    writeFileSync(target, "the answer is 42\n");

    let call = 0;
    const deps = makeDeps(cwd, store, async () => {
      call++;
      if (call === 1) {
        const use: StreamResult = {
          content: [
            {
              type: "tool_use",
              id: "tu_1",
              name: "Read",
              input: { file_path: target },
            },
          ],
          stopReason: "tool_use",
          usage: { input_tokens: 100, output_tokens: 20 },
          model: "test-model",
        };
        return use;
      }
      return {
        content: [{ type: "text", text: "The answer is 42." }],
        stopReason: "end_turn",
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 500,
        },
        model: "test-model",
      };
    });

    const out = captureStdout();
    await runHeadless(deps, "what is the answer?", true, true);

    // 1. The JSON stream the CLI emits: text deltas + turn_end with cost.
    const lines = out
      .lines()
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const turnEnd = lines.find((l) => l.type === "turn_end");
    expect(turnEnd).toBeDefined();
    expect(turnEnd?.requests).toBe(2);
    expect(turnEnd?.toolCalls).toBe(1);
    expect(turnEnd?.model).toBe("test-model");
    // 3 in + 15 out per MTok over 2 requests -> a real, non-zero number.
    expect(turnEnd?.costUsd as number).toBeGreaterThan(0);

    // 2. The persisted session: one user prompt, one assistant turn, one tool
    // result, chained by uuid -> parentUuid, with the tool_use paired.
    const events = store.all();
    expect(events.map((e) => e.type)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    const [userEv, assistant1, toolResultEv, assistant2] = events;
    expect(assistant1?.parentUuid).toBe(userEv?.uuid);
    expect(toolResultEv?.parentUuid).toBe(assistant1?.uuid);
    expect(assistant2?.parentUuid).toBe(toolResultEv?.uuid);

    const toolUse = (assistant1?.message?.content ?? []).find(
      (b) => b.type === "tool_use",
    );
    const toolResult = (toolResultEv?.message?.content ?? []).find(
      (b) => b.type === "tool_result",
    );
    expect(toolUse?.type).toBe("tool_use");
    expect(toolResult?.type).toBe("tool_result");
    if (toolUse?.type === "tool_use" && toolResult?.type === "tool_result") {
      expect(toolResult.tool_use_id).toBe(toolUse.id);
      // The real Read tool ran and its output reached the transcript.
      expect(toolResult.content).toContain("the answer is 42");
      expect(toolResult.is_error).toBeUndefined();
    }

    // 3. Usage is recorded on the assistant events, which is what the cost
    // meter and any external profiler read.
    expect(assistant2?.message?.usage?.cache_read_input_tokens).toBe(500);

    // 4. The on-disk JSONL is parseable and matches the in-memory tree.
    const raw = readFileSync(
      SessionStore.summariesFor(cwd, home)[0]?.path ?? "",
      "utf8",
    );
    expect(raw.trim().split("\n")).toHaveLength(events.length);

    rmSync(cwd, { recursive: true, force: true });
  });

  it("stops the turn when the budget is already spent, without a request", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "sp-e2e-cwd-"));
    const store = SessionStore.create(cwd, home);
    let calls = 0;
    const deps = {
      ...makeDeps(cwd, store, async () => {
        calls++;
        return {
          content: [{ type: "text" as const, text: "should not run" }],
          stopReason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
          model: "test-model",
        };
      }),
      maxCostUsd: 0.01,
      // Pretend an earlier turn already spent the whole budget.
      spentUsd: 0.01,
    };

    const out = captureStdout();
    await runHeadless(deps, "hello", true, true);
    expect(calls).toBe(0);
    expect(store.all()).toHaveLength(0);
    const lines = out
      .lines()
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const turnEnd = lines.find((l) => l.type === "turn_end");
    expect(turnEnd?.requests).toBe(0);

    rmSync(cwd, { recursive: true, force: true });
  });
});

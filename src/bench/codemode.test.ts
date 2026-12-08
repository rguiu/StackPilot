// The code-mode fixture is data plus one script. These tests keep both honest:
// the plans have to be shaped as described in the comparison (N direct calls vs
// one Run call), and the Run script has to actually work against this repo in
// hard mode — which is also the regression test for the hard-mode namespace.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CODEMODE, type CodeModeConfig } from "../config.js";
import type { SandboxProvider } from "../runtime/sandbox.js";
import type { TransportConfig } from "../transport/stream.js";
import {
  applyCodeMode,
  createRegistry,
  createRunTool,
} from "../tools/index.js";
import {
  CODEMODE_ANSWER,
  CODEMODE_TASK,
  M0_PLAN,
  M2_PLAN,
  RUN_SCRIPT,
  planFor,
} from "./codemode.js";

const dir = mkdtempSync(join(tmpdir(), "sp-codemode-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const transport: TransportConfig = {
  baseUrl: "http://unused",
  apiKey: "unused",
  model: "unused",
  maxTokens: 1,
};

function hardMode(): CodeModeConfig {
  return { ...DEFAULT_CODEMODE, enabled: true, mode: "hard" };
}

// A registry wired the way the CLI wires it: [codemode] at construction, then
// applyCodeMode last. No sandbox override, so the script really runs.
function hardRegistry() {
  const cm = hardMode();
  const registry = createRegistry(
    undefined,
    undefined,
    { pagedOutputs: new Map(), readCache: new Map() },
    {
      config: transport,
      stream: () => Promise.reject(new Error("no transport in tests")),
      codeMode: cm,
    },
  );
  applyCodeMode(registry, cm);
  return registry;
}

const toolNames = (step: (typeof M0_PLAN)[number]): string[] =>
  (step.toolCalls ?? []).map((c) => c.name);

describe("code-mode fixture plans", () => {
  it("asks one question", () => {
    expect(CODEMODE_TASK.id).toBe("locate-loop-policies");
    expect(CODEMODE_TASK.prompt).toContain("turn loop");
  });

  it("M0 is one direct tool call per turn, then the answer", () => {
    const toolSteps = M0_PLAN.filter((s) => (s.toolCalls ?? []).length > 0);
    expect(toolSteps).toHaveLength(4);
    for (const step of toolSteps) expect(step.toolCalls).toHaveLength(1);
    expect(M0_PLAN.at(-1)).toEqual({ text: CODEMODE_ANSWER });
    expect(toolNames(M0_PLAN[0]!)).toEqual(["Glob"]);
  });

  it("M2 is one Run call, then the same answer", () => {
    const toolSteps = M2_PLAN.filter((s) => (s.toolCalls ?? []).length > 0);
    expect(toolSteps).toHaveLength(1);
    expect(toolNames(toolSteps[0]!)).toEqual(["Run"]);
    expect(M2_PLAN.at(-1)).toEqual({ text: CODEMODE_ANSWER });
  });

  it("selects the plan from the mode, and hard is the only M2", () => {
    expect(planFor("off").steps).toBe(M0_PLAN);
    expect(planFor("soft").steps).toBe(M0_PLAN);
    expect(planFor("hard").steps).toBe(M2_PLAN);
  });

  it("keeps every direct tool call inside the read-only set", () => {
    const allowed = new Set(["Glob", "Grep", "Read"]);
    for (const step of M0_PLAN) {
      for (const call of step.toolCalls ?? [])
        expect(allowed).toContain(call.name);
    }
  });
});

describe("Run script against the real repository", () => {
  it("hard mode still gives Run a namespace (Read/Grep/Glob)", async () => {
    // Regression: applyCodeMode disables the direct-call surface, and the
    // namespace used to be gated on registry.isEnabled — leaving a Run tool
    // that could call nothing in the one mode built around it.
    const registry = hardRegistry();
    let seen: string[] = [];
    const capture: SandboxProvider = {
      run(_code, ns) {
        seen = Object.keys(ns).sort();
        return Promise.resolve({ value: "", ms: 0, calls: 0 });
      },
    };
    // Built against the same registry, with the sandbox stubbed so the
    // namespace is observable without executing anything.
    const run = createRunTool(registry, { sandbox: capture });
    const res = await run.execute({ code: "return 1" }, dir);
    expect(res.isError).toBeUndefined();
    // The namespace is [codemode].allow ∩ registry.defs — WebFetch is in the
    // default allow list too, even though this fixture never calls it.
    expect(seen).toEqual(["Glob", "Grep", "Read", "WebFetch"]);
  });

  it("returns the loop file and the policy functions in one call", async () => {
    const registry = hardRegistry();
    const run = registry.get("Run");
    const res = await run!.execute({ code: RUN_SCRIPT }, process.cwd());

    expect(res.isError).toBeUndefined();
    const out = res.output;
    expect(out).toContain('"loopPath": "src/core/loop.ts"');
    expect(out).toContain("pageToolResults");
    expect(out).toContain("deduplicateReadResult");
    expect(out).toContain("evictOldResults");
    expect(out).toContain("turnsExceeded");
    // The point of the exercise: the return is compact, not the raw files.
    expect(out.length).toBeLessThan(2_000);
  });
});

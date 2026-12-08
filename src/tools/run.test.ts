import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CODEMODE, type CodeModeConfig } from "../config.js";
import {
  applyCodeMode,
  createRegistry,
  createRunTool,
  funnelValue,
} from "./index.js";
import type { SandboxProvider } from "../runtime/sandbox.js";
import type { TransportConfig } from "../transport/stream.js";
import type { ToolDef } from "./types.js";

const dir = mkdtempSync(join(tmpdir(), "sp-run-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Minimal transport stub: creating the Agent tool requires one, the tests
// never reach it.
const transport: TransportConfig = {
  baseUrl: "http://unused",
  apiKey: "unused",
  model: "unused",
  maxTokens: 1,
};
const noStream = () => Promise.reject(new Error("no transport in tests"));

function codeMode(overrides: Partial<CodeModeConfig>): CodeModeConfig {
  return { ...DEFAULT_CODEMODE, ...overrides };
}

function names(registry: ReturnType<typeof createRegistry>): string[] {
  return registry.schemas().map((s) => s.name);
}

describe("Run namespace construction", () => {
  it("only exposes allowlisted, enabled tools", async () => {
    const registry = createRegistry();
    registry.setEnabled(["Read", "Grep", "Bash"]); // Bash not allowlisted
    let seen: string[] = [];
    const capture: SandboxProvider = {
      run(_code, ns) {
        seen = Object.keys(ns);
        return Promise.resolve({ value: "ok", ms: 0, calls: 0 });
      },
    };

    const tool = createRunTool(registry, {
      allow: ["Read", "Grep"],
      sandbox: capture,
    });
    const res = await tool.execute({ code: "return 1" }, dir);

    expect(res.isError).toBeUndefined();
    expect(res.output).toBe("ok");
    expect(seen).toEqual(["Read", "Grep"]);
  });

  it("keeps [tools].enabled exclusions out of the script namespace", async () => {
    const registry = createRegistry();
    registry.setEnabled(["Read", "Grep"]); // the user disabled WebFetch
    let seen: string[] = [];
    const capture: SandboxProvider = {
      run(_code, ns) {
        seen = Object.keys(ns);
        return Promise.resolve({ value: "ok", ms: 0, calls: 0 });
      },
    };

    const tool = createRunTool(registry, {
      allow: ["Read", "Grep", "WebFetch"],
      sandbox: capture,
    });
    await tool.execute({ code: "return 1" }, dir);

    expect(seen).toEqual(["Read", "Grep"]);
  });

  it("hard mode intersects the allow list with what [tools].enabled permitted", async () => {
    const cm = codeMode({
      enabled: true,
      mode: "hard",
      allow: ["Read", "Grep", "WebFetch"],
    });
    const registry = createRegistry();
    registry.setEnabled(["Read", "Grep"]); // WebFetch was never enabled
    applyCodeMode(registry, cm);

    let seen: string[] = [];
    const capture: SandboxProvider = {
      run(_code, ns) {
        seen = Object.keys(ns);
        return Promise.resolve({ value: "ok", ms: 0, calls: 0 });
      },
    };

    const tool = createRunTool(registry, { allow: cm.allow, sandbox: capture });
    await tool.execute({ code: "return 1" }, dir);

    expect(seen).toEqual(["Read", "Grep"]);
  });

  it("never exposes Run itself, even if allowlisted", async () => {
    const registry = createRegistry(undefined, undefined, undefined, {
      config: transport,
      stream: noStream,
      codeMode: codeMode({ enabled: true, mode: "soft" }),
    });
    let seen: string[] = [];
    const tool = createRunTool(registry, {
      allow: ["Run", "Read"],
      sandbox: {
        run(_code, ns) {
          seen = Object.keys(ns);
          return Promise.resolve({ value: "", ms: 0, calls: 0 });
        },
      },
    });
    await tool.execute({ code: "return 1" }, dir);
    expect(registry.get("Run")).toBeDefined();
    expect(seen).toEqual(["Read"]);
  });

  it("rejects empty code without touching the sandbox", async () => {
    let ran = false;
    const tool = createRunTool(createRegistry(), {
      sandbox: {
        run() {
          ran = true;
          return Promise.resolve({ value: null, ms: 0, calls: 0 });
        },
      },
    });
    // Thrown like any other ToolInputError; executeTool turns it into an
    // error result on the normal dispatch path.
    await expect(tool.execute({ code: "   " }, dir)).rejects.toThrow(/code/);
    expect(ran).toBe(false);
  });
});

describe("Run execution", () => {
  it("composes real tool calls in one script", async () => {
    const f = join(dir, "compose.txt");
    writeFileSync(f, "alpha\nbeta\n");
    const tool = createRunTool(createRegistry(), { allow: ["Read"] });

    const res = await tool.execute(
      {
        code: [
          `const r = await ns.Read({ file_path: ${JSON.stringify(f)} });`,
          `return r.output.trim().toUpperCase();`,
        ].join("\n"),
      },
      dir,
    );

    expect(res.isError).toBeUndefined();
    expect(res.output).toContain("ALPHA");
    expect(res.output).not.toContain('"output"'); // the value, not the ToolResult
  });

  it("hands the script { output, isError } and keeps going on a failed call", async () => {
    const tool = createRunTool(createRegistry(), { allow: ["Read"] });
    const res = await tool.execute(
      {
        code: [
          `const miss = await ns.Read({ file_path: ${JSON.stringify(join(dir, "nope"))} });`,
          `const ok = await ns.Read({ file_path: ${JSON.stringify(join(dir, "compose.txt"))} });`,
          `return { miss: miss.isError, ok: ok.isError ?? false };`,
        ].join("\n"),
      },
      dir,
    );
    expect(res.isError).toBeUndefined();
    expect(res.output).toBe('{\n  "miss": true,\n  "ok": false\n}');
  });

  it("reports a thrown script as an error result", async () => {
    const tool = createRunTool(createRegistry());
    const res = await tool.execute({ code: `throw new Error("boom")` }, dir);
    expect(res.isError).toBe(true);
    expect(res.output).toContain("boom");
  });
});

describe("Run return-value funnel", () => {
  it("passes strings through untouched", () => {
    expect(funnelValue("plain text", 100)).toBe("plain text");
  });

  it("JSON-encodes non-strings", () => {
    expect(funnelValue({ a: 1 }, 100)).toBe('{\n  "a": 1\n}');
  });

  it("says so when the script returned nothing", () => {
    expect(funnelValue(undefined, 100)).toBe("(script returned no value)");
  });

  it("survives a circular return value", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => funnelValue(cyclic, 100)).not.toThrow();
  });

  it("truncates with a Run-specific marker", () => {
    const out = funnelValue("x".repeat(20), 5);
    expect(out.slice(0, 5)).toBe("xxxxx");
    expect(out).toContain("[run: truncated 15 of 20 chars]");
  });

  it("applies maxReturnChars to the real output", async () => {
    const tool = createRunTool(createRegistry(), { maxReturnChars: 16 });
    const res = await tool.execute({ code: `return "y".repeat(400)` }, dir);
    expect(res.output).toContain("y".repeat(16));
    expect(res.output).toContain("[run: truncated 384 of 400 chars]");
  });
});

describe("Run usage aggregation", () => {
  const priced: ToolDef = {
    name: "Priced",
    description: "fake tool that reports usage",
    inputSchema: { type: "object", properties: {} },
    runPermitless: true,
    execute: () =>
      Promise.resolve({
        output: "ok",
        usage: {
          input_tokens: 10,
          output_tokens: 2,
          cache_read_input_tokens: 3,
        },
        costUsd: 0.25,
      }),
  };

  it("sums usage and cost across inner calls", async () => {
    const registry = createRegistry(undefined, undefined, undefined, {
      config: transport,
      stream: noStream,
      extraTools: [priced],
    });
    const tool = createRunTool(registry, { allow: ["Priced"] });

    const res = await tool.execute(
      {
        code: `await ns.Priced(); await ns.Priced(); await ns.Priced(); return "done";`,
      },
      dir,
    );

    expect(res.output).toBe("done");
    expect(res.usage).toEqual({
      input_tokens: 30,
      output_tokens: 6,
      cache_read_input_tokens: 9,
      cache_creation_input_tokens: 0,
    });
    expect(res.costUsd).toBeCloseTo(0.75);
  });

  it("omits usage when no inner tool reported any", async () => {
    const tool = createRunTool(createRegistry(), { allow: ["Read"] });
    const res = await tool.execute({ code: `return 1` }, dir);
    expect(res.usage).toBeUndefined();
    expect(res.costUsd).toBeUndefined();
  });

  it("keeps the totals of calls made before a script failed", async () => {
    const registry = createRegistry(undefined, undefined, undefined, {
      config: transport,
      stream: noStream,
      extraTools: [priced],
    });
    const tool = createRunTool(registry, { allow: ["Priced"] });
    const res = await tool.execute(
      { code: `await ns.Priced(); throw new Error("late");` },
      dir,
    );
    expect(res.isError).toBe(true);
    expect(res.usage?.input_tokens).toBe(10);
    expect(res.costUsd).toBeCloseTo(0.25);
  });
});

describe("Run wiring", () => {
  const base = createRegistry(undefined, undefined, undefined, {
    config: transport,
    stream: noStream,
  });

  it("is absent when code mode is off (the default)", () => {
    const registry = createRegistry(undefined, undefined, undefined, {
      config: transport,
      stream: noStream,
      codeMode: DEFAULT_CODEMODE,
    });
    expect(registry.get("Run")).toBeUndefined();
    expect(names(registry)).toEqual(names(base));
    expect(DEFAULT_CODEMODE.enabled).toBe(false);
  });

  it("soft mode adds Run and leaves every other tool alone", () => {
    const registry = createRegistry(undefined, undefined, undefined, {
      config: transport,
      stream: noStream,
      codeMode: codeMode({ enabled: true, mode: "soft" }),
    });
    expect(names(registry)).toEqual([...names(base), "Run"]);
    expect(registry.isEnabled("Bash")).toBe(true);
    applyCodeMode(registry, codeMode({ enabled: true, mode: "soft" }));
    expect(registry.isEnabled("Bash")).toBe(true);
  });

  it("hard mode reduces the active set to Run plus keep_tools", () => {
    const cm = codeMode({ enabled: true, mode: "hard", keepTools: ["Edit"] });
    const registry = createRegistry(undefined, undefined, undefined, {
      config: transport,
      stream: noStream,
      codeMode: cm,
    });
    applyCodeMode(registry, cm);

    expect(names(registry)).toEqual(["Edit", "Run"]); // canonical order
    expect(registry.isEnabled("Bash")).toBe(false);
    expect(registry.deferredTools()).toEqual([]); // nothing left to advertise
  });

  it("hard mode does not resurrect an unknown keep_tools entry", () => {
    const cm = codeMode({ enabled: true, mode: "hard", keepTools: ["Nope"] });
    const registry = createRegistry(undefined, undefined, undefined, {
      config: transport,
      stream: noStream,
      codeMode: cm,
    });
    applyCodeMode(registry, cm);
    expect(names(registry)).toEqual(["Run"]);
  });

  it("applyCodeMode is a no-op when code mode is disabled", () => {
    const registry = createRegistry(undefined, undefined, undefined, {
      config: transport,
      stream: noStream,
    });
    applyCodeMode(registry, codeMode({ enabled: false, mode: "hard" }));
    expect(names(registry)).toEqual(names(base));
  });
});

import { describe, expect, it } from "vitest";
import {
  createVmSandbox,
  MAX_SCRIPT_CEILING_MS,
  SandboxTimeoutError,
} from "./sandbox.js";

const sandbox = createVmSandbox();

function run(code: string, maxMs = 1000) {
  return sandbox.run(code, {}, { maxMs });
}

describe("createVmSandbox", () => {
  it("returns the script's value", async () => {
    const res = await run(`return 1 + 1;`);
    expect(res.value).toBe(2);
  });

  it("supports top-level await over an async namespace", async () => {
    const res = await sandbox.run(
      `const a = await ns.Double(2); const b = await ns.Double(a); return b;`,
      { Double: (n: number) => Promise.resolve(n * 2) },
      { maxMs: 1000 },
    );
    expect(res.value).toBe(8);
    expect(res.calls).toBe(2);
  });

  it("freezes the namespace", async () => {
    // Strict mode makes the assignment throw rather than silently no-op, and
    // the tool is still the original function afterwards.
    await expect(
      sandbox.run(
        `ns.Tool = null;`,
        { Tool: () => Promise.resolve(1) },
        {
          maxMs: 1000,
        },
      ),
    ).rejects.toThrow();
    const res = await sandbox.run(
      `return typeof ns.Tool;`,
      { Tool: () => Promise.resolve(1) },
      { maxMs: 1000 },
    );
    expect(res.value).toBe("function");
  });

  it("has no process, require, fetch or console", async () => {
    const res = await run(
      `return [typeof process, typeof require, typeof fetch, typeof console].join(",");`,
    );
    expect(res.value).toBe("undefined,undefined,undefined,undefined");
  });

  it("counts tool calls", async () => {
    const res = await sandbox.run(
      `await ns.Noop(); await ns.Noop(); return "done";`,
      { Noop: () => Promise.resolve(undefined) },
      { maxMs: 1000 },
    );
    expect(res.calls).toBe(2);
  });

  it("kills a synchronous infinite loop", async () => {
    await expect(run(`while (true) {}`, 50)).rejects.toThrow();
  });

  it("kills a script that awaits forever", async () => {
    await expect(
      run(`await new Promise(() => {}); return 1;`, 50),
    ).rejects.toThrow(SandboxTimeoutError);
  });

  it("caps the timeout at the hard ceiling", async () => {
    const started = Date.now();
    // Ask for an absurd limit; the provider must clamp rather than honour it.
    // The script finishes immediately, so this only asserts the clamp is not
    // observable as a broken promise — the guard itself is MAX_SCRIPT_CEILING_MS.
    const res = await sandbox.run(
      `return "ok";`,
      {},
      {
        maxMs: MAX_SCRIPT_CEILING_MS * 10,
      },
    );
    expect(res.value).toBe("ok");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("propagates a script error", async () => {
    await expect(run(`throw new Error("kaboom")`)).rejects.toThrow("kaboom");
  });

  // Deliberately pins the documented limitation: vm is not a security
  // boundary, and a host function in the namespace leaks the host realm's
  // Function constructor. The mitigation is the allowlist (read-only tools by
  // default) plus the Run permission prompt — not this provider. If someone
  // ever "hardens" this, they should delete this test and rewrite the header
  // in sandbox.ts.
  it("does not isolate the script from the host realm", async () => {
    const res = await sandbox.run(
      `return typeof ns.Tool.constructor("return process")();`,
      { Tool: () => Promise.resolve(1) },
      { maxMs: 1000 },
    );
    expect(res.value).toBe("object");
  });
});

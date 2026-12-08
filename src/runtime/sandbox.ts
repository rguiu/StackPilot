// Script sandbox for code mode.
//
// SECURITY — read this before extending the namespace.
//
// `node:vm` is NOT a security boundary. It is a separate global object in the
// same process and the same isolate: the script shares the heap, the event
// loop, and (through the host functions we hand it) the host realm's
// `Function` constructor. `ns.Read.constructor("return process")()` reaches
// `process` from inside the context, and no number of frozen objects closes
// that hole. Node documents vm as "not a mechanism for running untrusted
// code" and we are not claiming isolation here.
//
// The mitigations, in order of importance:
//   1. The namespace only exposes tools the operator explicitly allowlisted
//      (`[codemode].allow`). No `require`, `process`, `fs`, `fetch`, or
//      `console` exists in the context.
//   2. `Run` itself is not permitless, so a human sees and approves the
//      script before it executes (and hooks fire around it).
//   3. The mutating tools (shell/Bash/Edit/Write/Patch) are excluded from the
//      default allow list, so the blast radius is the read-only tools.
// If you ever need to run genuinely untrusted code, swap this provider for a
// real isolate (worker + resource limits, or a separate process) rather than
// adding more hardening here.

import { createContext, runInContext } from "node:vm";

export interface SandboxLimits {
  maxMs: number;
}

export interface SandboxRunResult {
  value: unknown;
  ms: number;
  calls: number;
}

export type SandboxNamespace = Record<string, unknown>;

export interface SandboxProvider {
  run(
    code: string,
    ns: SandboxNamespace,
    limits: SandboxLimits,
  ): Promise<SandboxRunResult>;
}

// Absolute ceiling regardless of what the config asks for: a single script
// may not hold a turn open for longer than a minute.
export const MAX_SCRIPT_CEILING_MS = 60_000;

export class SandboxTimeoutError extends Error {
  constructor(ms: number) {
    super(`script exceeded ${ms}ms`);
    this.name = "SandboxTimeoutError";
  }
}

// Errors thrown inside a vm context come from another realm, so they are not
// `instanceof Error` here. Copy the message across rather than flattening
// every failure to a generic string.
function asError(err: unknown): Error {
  if (err instanceof Error) return err;
  if (typeof err === "object" && err !== null && "message" in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string") return new Error(message);
  }
  return new Error("script failed");
}

// Wall-clock deadline for the awaited part of the run. The synchronous part is
// already bounded by the vm `timeout` option. Note the limit of this: if the
// script enters a synchronous loop *after* its first await, the event loop is
// blocked and neither timer can fire — nothing in-process can interrupt that.
function withDeadline(promise: Promise<unknown>, ms: number): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new SandboxTimeoutError(ms));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(asError(err));
      },
    );
  });
}

export function createVmSandbox(): SandboxProvider {
  return {
    async run(code, ns, limits) {
      const maxMs = Math.min(
        Math.max(1, Math.floor(limits.maxMs)),
        MAX_SCRIPT_CEILING_MS,
      );
      const started = Date.now();
      let calls = 0;

      // Null-prototype so `ns.constructor` is undefined (one fewer hop back to
      // the host realm) and frozen so the script cannot swap a tool out for
      // another one mid-run. Neither makes this a boundary — see the header.
      const tools: Record<string, unknown> = Object.create(null) as Record<
        string,
        unknown
      >;
      for (const [name, fn] of Object.entries(ns)) {
        if (typeof fn !== "function") continue;
        tools[name] = (...args: unknown[]): unknown => {
          calls++;
          return (fn as (...a: unknown[]) => unknown)(...args);
        };
      }
      const frozen = Object.freeze(tools);

      const context = createContext(
        {
          ns: frozen,
          // The context would otherwise get its own console, which writes
          // straight to stdout and corrupts the TUI's streamed output.
          // Scripts return values instead.
          console: undefined,
        },
        {
          name: "stackpilot-run",
          // No eval / wasm from strings *in this context*. This is a speed
          // bump only: the host functions in `ns` still hand the script the
          // host realm's Function constructor, which is the hole described in
          // the header comment.
          codeGeneration: { strings: false, wasm: false },
        },
      );

      // The script is the body of an async function, so top-level `await` and
      // `return` both work and the namespace is a plain global lookup. The
      // invocation is compiled and called *inside* runInContext so the vm
      // timeout covers synchronous runaway before the first await.
      const source = `(async function () { "use strict";\n${code}\n})()`;
      const pending: unknown = runInContext(source, context, {
        filename: "run.js",
        timeout: maxMs,
      });

      const value = await withDeadline(Promise.resolve(pending), maxMs);
      return { value, ms: Date.now() - started, calls };
    },
  };
}

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { acquireSessionLock, SessionLockedError } from "./lock.js";

const home = mkdtempSync(join(tmpdir(), "sp-lock-"));
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("acquireSessionLock", () => {
  it("rejects a second writer and allows a new one after release", () => {
    const path = join(home, "session.jsonl");
    const release = acquireSessionLock(path);
    expect(() => acquireSessionLock(path)).toThrow(SessionLockedError);
    release();
    const second = acquireSessionLock(path);
    second();
  });

  it("reclaims a stale lock whose PID is dead", () => {
    const path = join(home, "stale.jsonl");
    const release = acquireSessionLock(path);
    release();
    // Simulate a stale lock with a non-existent PID. The lock file was
    // removed by release, so write one directly with a dead PID.
    const lockPath = `${path}.lock`;
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999_999, host: "stale-host", startedAt: "" }),
    );
    // Different host cannot be verified; it is reclaimed rather than treated
    // as an active writer on this host.
    const reclaimed = acquireSessionLock(path);
    reclaimed();
  });
});

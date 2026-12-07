// Single-writer session lock. Append-only JSONL is only safe when one process
// owns the file; a stale lock from a crashed process is reclaimed when its PID
// is no longer alive on this host.

import {
  closeSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";

export class SessionLockedError extends Error {}

interface LockInfo {
  pid: number;
  host: string;
  startedAt: string;
}

function isAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function acquireSessionLock(sessionPath: string): () => void {
  const lockPath = `${sessionPath}.lock`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      const info: LockInfo = {
        pid: process.pid,
        host: hostname(),
        startedAt: new Date().toISOString(),
      };
      writeSync(fd, JSON.stringify(info));
      closeSync(fd);

      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        try {
          unlinkSync(lockPath);
        } catch {
          // already gone
        }
      };
      process.once("exit", release);
      return release;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let info: LockInfo | null = null;
      try {
        info = JSON.parse(readFileSync(lockPath, "utf8")) as LockInfo;
      } catch {
        // malformed lock: reclaim below
      }
      if (info && info.host === hostname() && isAlive(info.pid)) {
        throw new SessionLockedError(
          `session is already open by pid ${info.pid}: ${sessionPath}`,
        );
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // someone else reclaimed it; retry once
      }
    }
  }
  throw new SessionLockedError(
    `could not acquire session lock: ${sessionPath}`,
  );
}

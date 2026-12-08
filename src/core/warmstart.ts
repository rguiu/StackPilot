// Warm-start tool set: activate *predictable* tool schemas at turn 1 instead of
// waiting for the model to call them.
//
// Why this is not just "activate everything": with progressive loading the tool
// block is part of the cached prefix, so activating a schema mid-session changes
// the cache key and re-writes the whole prefix. Measured on a real 14-request
// session (docs/SESSION_REVIEW_2026-12-07.md), one mid-session `Bash` activation
// recomputed 11,744 tokens — 21.5% of that session's entire spend. Activating
// the same schema at turn 1 is free, because turn 1 writes the prefix anyway.
//
// So the rule is: pay for a schema once, in the request that was going to write
// the prefix regardless. Which schemas? The ones this repo's recent sessions
// actually used — learned from the transcript tree, not guessed.

import { readFileSync } from "node:fs";
import { SessionStore } from "../session/store.js";
import { parseEventLines } from "../session/events.js";

// How many of this project's most recent sessions to learn from. Three keeps
// the read to a few hundred KB on a typical transcript while still smoothing
// out a one-off session (e.g. the one where you only read two files).
export const WARM_START_SAMPLE_SESSIONS = 3;

// A tool counts as predictable when it appeared in at least this share of the
// sampled sessions. 0.5 means "used in 2 of the last 3" — a tool that shows up
// every other session is not worth a schema in the prefix of the ones it misses.
export const WARM_START_MIN_SHARE = 0.5;

export interface DeriveWarmStartArgs {
  cwd: string;
  // Tools that are activated unconditionally already (CORE_TOOLS); never
  // returned here so the caller can simply union the two lists.
  alwaysActive?: readonly string[];
  // Every tool that is currently allowed, i.e. the universe to choose from.
  // Keeps the result from naming a tool the registry would refuse to activate.
  available: readonly string[];
  sampleSessions?: number;
  minShare?: number;
  home?: string;
  // Injectable for tests.
  readFile?: (path: string) => string;
  listSessions?: (cwd: string, home?: string) => { path: string }[];
}

// Collect the distinct tool names used in one transcript. Only `assistant`
// events carry tool_use blocks, and a malformed line must never abort the scan
// (a live session's final line is routinely half-written).
export function toolsUsedInTranscript(raw: string): Set<string> {
  const used = new Set<string>();
  for (const event of parseEventLines(raw)) {
    if (event.type !== "assistant") continue;
    for (const block of event.message?.content ?? []) {
      if (block.type === "tool_use" && block.name) used.add(block.name);
    }
  }
  return used;
}

// Tools worth activating up front: used in enough of the recent sessions, still
// allowed by config, and not already active.
export function deriveWarmStart(args: DeriveWarmStartArgs): string[] {
  const {
    cwd,
    alwaysActive = [],
    available,
    sampleSessions = WARM_START_SAMPLE_SESSIONS,
    minShare = WARM_START_MIN_SHARE,
    home,
    readFile = (p: string) => readFileSync(p, "utf8"),
    listSessions = (c, h) => SessionStore.summariesFor(c, h),
  } = args;

  const always = new Set(alwaysActive);
  const candidates = available.filter((name) => !always.has(name));
  if (candidates.length === 0) return [];

  const paths = listSessions(cwd, home)
    .slice(0, sampleSessions)
    .map((s) => s.path);
  if (paths.length === 0) return [];

  const counts = new Map<string, number>();
  let sampled = 0;
  for (const path of paths) {
    let used: Set<string>;
    try {
      used = toolsUsedInTranscript(readFile(path));
    } catch {
      continue; // unreadable transcript: skip, don't shrink the denominator
    }
    sampled++;
    for (const name of used) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (sampled === 0) return [];

  return candidates.filter(
    (name) => (counts.get(name) ?? 0) / sampled >= minShare,
  );
}

// The code-mode fixture: one question, performed two ways.
//
// M0 — the default tool set — answers it the way a chatty agent does: one
// direct tool call per assistant turn, so four tool round-trips plus a final
// answer. M2 — `[codemode] mode = "hard"` — answers it in one `Run` script that
// calls the same tools inside the sandbox, filters the results itself and
// returns a compact object, so one tool round-trip plus a final answer.
//
// Both arms read the same real files (src/core/loop.ts, src/core/policies.ts)
// and produce the same answer text, so the only difference the numbers can
// reflect is the mechanism. Keep it that way: if you change one plan, change
// the other.

import type { ScriptStep } from "./scripted.js";

export const CODEMODE_TASK = {
  id: "locate-loop-policies",
  prompt:
    "Find the file that implements the agent turn loop and list the context " +
    "policy functions it calls.",
};

// The answer both arms reach. Identical on purpose: the answer is not what is
// being measured, and a longer answer in one arm would silently move the
// output-token and final-context numbers.
export const CODEMODE_ANSWER =
  "src/core/loop.ts implements the turn loop. It calls pageToolResults, " +
  "deduplicateReadResult, evictOldResults and turnsExceeded from " +
  "src/core/policies.ts.";

// M0: the realistic one-call-per-turn pattern. Each entry is one API
// round-trip that carries one tool_use block.
export const M0_PLAN: readonly ScriptStep[] = [
  {
    toolCalls: [
      { name: "Glob", input: { pattern: "**/loop.ts", path: "src" } },
    ],
  },
  {
    toolCalls: [
      { name: "Read", input: { file_path: "src/core/loop.ts", limit: 40 } },
    ],
  },
  {
    toolCalls: [
      {
        name: "Grep",
        input: {
          pattern: "^export (function|const)",
          path: "src/core/policies.ts",
          output_mode: "content",
          head_limit: 20,
        },
      },
    ],
  },
  {
    toolCalls: [
      { name: "Read", input: { file_path: "src/core/policies.ts", limit: 30 } },
    ],
  },
  { text: CODEMODE_ANSWER },
];

// The script the model would have to write in hard mode. Kept as its own
// constant so the test suite can execute it through the real Run tool and fail
// loudly if a refactor breaks it.
export const RUN_SCRIPT = String.raw`
const g = await ns.Glob({ pattern: "**/loop.ts", path: "src" });
const rel = g.output.split("\n").map((s) => s.trim()).filter(Boolean)[0];
const loopPath = "src/" + rel;

const loop = await ns.Read({ file_path: loopPath, limit: 40 });
const strip = (line) => line.replace(/^\s*\d+:\s*/, "").trim();
const imports = loop.output
  .split("\n")
  .map(strip)
  .filter((line) => line.includes('from "./'))
  .slice(0, 6);

const pol = await ns.Grep({
  pattern: "^export (function|const)",
  path: "src/core/policies.ts",
  output_mode: "content",
  head_limit: 20,
});
const policies = pol.output.split("\n").map(strip).filter(Boolean);

return { loopPath, imports, policies };
`;

// M2: one tool round-trip (the Run script), then the answer.
export const M2_PLAN: readonly ScriptStep[] = [
  { toolCalls: [{ name: "Run", input: { code: RUN_SCRIPT } }] },
  { text: CODEMODE_ANSWER },
];

export type CodeModeFlag = "off" | "soft" | "hard";

export interface CodeModePlan {
  mode: CodeModeFlag;
  steps: readonly ScriptStep[];
}

// `soft` is the default tool set plus a Run tool nobody is obliged to use, so
// the scripted plan for it is the direct-call one: that is what an agent that
// keeps calling tools directly costs.
export function planFor(mode: CodeModeFlag): CodeModePlan {
  return mode === "hard" ? { mode, steps: M2_PLAN } : { mode, steps: M0_PLAN };
}

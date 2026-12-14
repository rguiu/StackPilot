// `stackpilot audit`: assemble the same prompt/tool/config a real session
// would use, then report static harness findings. No session is opened and no
// API call is made.

import { homedir } from "node:os";
import process from "node:process";
import { loadAppConfig } from "../config.js";
import { buildSystemPrompt, getGitContext } from "../core/prompt.js";
import { loadInstructions, findGitRoot } from "../core/instructions.js";
import { createRegistry, CORE_TOOLS } from "../tools/index.js";
import { discoverSkills, formatAvailableSkills } from "../tools/skill.js";
import {
  auditExitCode,
  auditHarness,
  formatAuditReport,
} from "../core/audit.js";
import type { Database } from "better-sqlite3";
import type { SessionState } from "../core/policies.js";

export interface AuditArgs {
  json: boolean;
  strict: boolean;
  model?: string;
}

export function runAudit(args: AuditArgs): number {
  const appConfig = loadAppConfig(process.env, {
    model: args.model,
    requireApiKey: false,
  });
  const cwd = process.cwd();
  const skills = discoverSkills(homedir(), findGitRoot(cwd));
  const instructions = loadInstructions(cwd, homedir());
  const skillsText = formatAvailableSkills(skills);

  // The audit wants the full tool pool (Agent, memory tools, ReadMore), not
  // just the core prefix. The database and stream are never touched — they
  // only satisfy createRegistry's conditional construction.
  const registry = createRegistry(
    skills,
    {} as unknown as Database,
    { pagedOutputs: new Map(), readCache: new Map() } satisfies SessionState,
    {
      config: appConfig.transport,
      stream: undefined as never,
      cwd,
      maxToolResultChars: appConfig.maxToolResultChars,
      subagentMaxIterations: appConfig.subagentMaxIterations,
    },
  );

  if (appConfig.enabledTools !== null) {
    registry.setEnabled(appConfig.enabledTools);
  }
  if (appConfig.progressiveTools) {
    registry.setActive(CORE_TOOLS);
  }

  const system = buildSystemPrompt(
    cwd,
    appConfig.transport.model,
    instructions,
    skillsText,
    getGitContext(cwd),
    registry.deferredTools(),
    {
      maxIterations: appConfig.maxIterations,
      autoCompactAtTokens: appConfig.autoCompactAtTokens,
    },
  );

  const report = auditHarness({
    system,
    instructions,
    skills: skillsText,
    tools: registry.defs
      .filter((d) => registry.isEnabled(d.name))
      .map((d) => ({
        name: d.name,
        description: d.description,
        inputSchema: d.inputSchema,
      })),
    config: {
      maxIterations: appConfig.maxIterations,
      autoCompactAtTokens: appConfig.autoCompactAtTokens,
      progressiveTools: appConfig.progressiveTools,
      toolContractionRounds: appConfig.toolContractionRounds,
    },
  });

  if (args.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(formatAuditReport(report) + "\n");
  }
  return auditExitCode(report, args.strict);
}

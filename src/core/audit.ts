// Static harness audit. Pure functions over the assembled prompt, tool
// metadata, instructions, and config — no I/O. The CLI and the TUI both feed
// it what they already have, so the rules stay testable in isolation.

export type AuditSeverity = "high" | "medium" | "low";

export interface AuditFinding {
  rule: string;
  severity: AuditSeverity;
  title: string;
  detail: string;
}

export interface AuditTool {
  name: string;
  description: string;
  inputSchema?: unknown;
}

export interface AuditConfig {
  maxIterations?: number;
  autoCompactAtTokens?: number;
  progressiveTools?: boolean;
  toolContractionRounds?: number;
}

export interface AuditInput {
  system: string;
  instructions?: string;
  skills?: string;
  tools: readonly AuditTool[];
  config?: AuditConfig;
}

export interface AuditMetrics {
  systemChars: number;
  systemTokensApprox: number;
  instructionsChars: number;
  skillsChars: number;
  ruleLines: number;
  toolCount: number;
  toolSchemaChars: number;
  toolDescriptionChars: number;
}

export interface AuditReport {
  metrics: AuditMetrics;
  findings: AuditFinding[];
}

const SEVERITY_ORDER: Record<AuditSeverity, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

const approxTokens = (chars: number): number => Math.ceil(chars / 4);

function matches(text: string, re: RegExp): string[] {
  return [...text.matchAll(re)].map((m) => m[0]);
}

function count(text: string, re: RegExp): number {
  return matches(text, re).length;
}

function sample(values: string[], max = 5): string {
  const unique = [...new Set(values.map((v) => v.trim()))];
  const shown = unique.slice(0, max);
  return (
    shown.join(", ") + (unique.length > max ? ` (+${unique.length - max})` : "")
  );
}

function schemaChars(tool: AuditTool): number {
  if (tool.inputSchema === undefined) return 0;
  try {
    return JSON.stringify(tool.inputSchema).length;
  } catch {
    return 0;
  }
}

function findOverlappingTools(tools: readonly AuditTool[]): string[] {
  const names = new Set(tools.map((t) => t.name));
  const pairs: readonly (readonly [string, string])[] = [
    ["Edit", "Patch"],
    ["Grep", "Bash"],
    ["Glob", "Bash"],
    ["Read", "ReadMore"],
    ["SearchMemory", "SearchFiles"],
    ["SearchMemory", "SearchHistory"],
    ["SearchFiles", "SearchHistory"],
  ];
  return pairs
    .filter(([a, b]) => names.has(a) && names.has(b))
    .map(([a, b]) => `${a} + ${b}`);
}

function findDuplicatedDescriptionLines(tools: readonly AuditTool[]): string[] {
  const owners = new Map<string, Set<string>>();
  for (const tool of tools) {
    for (const rawLine of tool.description.split("\n")) {
      const line = rawLine
        .trim()
        .toLowerCase()
        .replace(/[.。]$/, "");
      if (line.length < 24) continue;
      const set = owners.get(line) ?? new Set<string>();
      set.add(tool.name);
      owners.set(line, set);
    }
  }
  return [...owners.entries()]
    .filter(([, set]) => set.size > 1)
    .map(([line, set]) => `"${line.slice(0, 60)}…" in ${[...set].join(", ")}`);
}

export function auditHarness(input: AuditInput): AuditReport {
  const { system, tools } = input;
  const instructions = input.instructions ?? "";
  const skills = input.skills ?? "";
  const config = input.config ?? {};
  const toolText = tools.map((t) => `${t.name}\n${t.description}`).join("\n");
  const allText = `${system}\n${toolText}\n${instructions}\n${skills}`;

  const ruleLines = count(system, /^\s*[-*]\s+.+$/gm);
  const toolSchemaChars = tools.reduce((sum, t) => sum + schemaChars(t), 0);
  const toolDescriptionChars = tools.reduce(
    (sum, t) => sum + t.description.length,
    0,
  );

  const metrics: AuditMetrics = {
    systemChars: system.length,
    systemTokensApprox: approxTokens(system.length),
    instructionsChars: instructions.length,
    skillsChars: skills.length,
    ruleLines,
    toolCount: tools.length,
    toolSchemaChars,
    toolDescriptionChars,
  };

  const findings: AuditFinding[] = [];
  const add = (
    rule: string,
    severity: AuditSeverity,
    title: string,
    detail: string,
  ): void => {
    findings.push({ rule, severity, title, detail });
  };

  const boosters = matches(
    allText,
    /\b(?:IMPORTANT|CRITICAL)\b|be (?:extra|very) careful/gi,
  );
  if (boosters.length > 0) {
    add(
      "boosters",
      "medium",
      `Effort boosters (${boosters.length})`,
      `Found: ${sample(boosters)}. These are uncalibrated effort signals. Replace with scope, reasons, and completion criteria; use the effort parameter instead.`,
    );
  }

  const absolutes = matches(system, /\b(?:MUST|NEVER|ALWAYS)\b/g);
  if (absolutes.length > 6) {
    add(
      "absolutes",
      "low",
      `Many absolute rules (${absolutes.length})`,
      `Found: ${sample(absolutes)}. Absolutes are often wrong for some subset of tasks. Keep them only where a boundary must be enforced (secrets, destructive ops).`,
    );
  }

  const rituals = matches(
    system,
    /double[- ]check|re-?check|verify (?:your|the) work|look .{0,24}again|confirm .{0,24}again/gi,
  );
  if (rituals.length > 0) {
    add(
      "verification-rituals",
      "medium",
      `Verification rituals (${rituals.length})`,
      `Found: ${sample(rituals)}. Newer models check their own work. Keep one completion-criteria instruction; remove repeated "check again" instructions.`,
    );
  }

  const reasoning = matches(
    system,
    /think step[- ]by[- ]step|brainstorm|reason out loud|write out your reasoning|chain[- ]of[- ]thought/gi,
  );
  if (reasoning.length > 0) {
    add(
      "scripted-reasoning",
      "high",
      `Scripted reasoning (${reasoning.length})`,
      `Found: ${sample(reasoning)}. Interleaved thinking is native; scripted reasoning can constrain exploration or cause refusals on newer models.`,
    );
  }

  const delegation = matches(
    system,
    /^[-*].*\buse Agent\b|\b(?:you (?:must|should)|always) (?:use|delegate)\b|\bdelegate (?:all|any|every|fact)\b/gim,
  );
  if (delegation.length > 0) {
    add(
      "mandatory-delegation",
      "medium",
      `Prescribed delegation (${delegation.length})`,
      `Found: ${sample(delegation)}. Mandatory delegation measured +55% cost. Offer subagents; say when delegation is worthwhile; let the model choose.`,
    );
  }

  const routing = matches(
    system,
    /^[-*].*\b(?:Use|Prefer|Never use)\s+(?:Glob|Grep|Read|Write|Edit|Patch|Bash)\b.*$/gim,
  );
  if (routing.length >= 3) {
    add(
      "tool-routing",
      "low",
      `Tool-routing rules in the system prompt (${routing.length})`,
      `Found: ${sample(routing)}. Put usage guidance in the tool description instead; duplicated instructions can conflict and cost tokens.`,
    );
  }

  if (ruleLines > 20) {
    add(
      "rule-count",
      "medium",
      `Large static rule set (${ruleLines} bullets)`,
      `Every rule encodes an assumption about what the model cannot do. Keep only rules whose order or completeness matters; let the model use judgment elsewhere.`,
    );
  } else if (ruleLines > 12) {
    add(
      "rule-count",
      "low",
      `Moderate static rule set (${ruleLines} bullets)`,
      `Consider whether each rule still pays for itself on the current model. Rules accumulate faster than they are removed.`,
    );
  }

  if (instructions.length > 12_000) {
    add(
      "instruction-size",
      "high",
      `Very large instructions (${instructions.length} chars)`,
      `~${approxTokens(instructions.length)} tokens. Longer instruction files reduce adherence. Keep gotchas and link to files for detail.`,
    );
  } else if (instructions.length > 6_000) {
    add(
      "instruction-size",
      "medium",
      `Large instructions (${instructions.length} chars)`,
      `~${approxTokens(instructions.length)} tokens. Prefer a short index plus progressive disclosure over a monolithic file.`,
    );
  } else if (instructions.length > 3_000) {
    add(
      "instruction-size",
      "low",
      `Instructions are getting long (${instructions.length} chars)`,
      `Check that the content is repo-specific gotchas, not general guidance the model already has.`,
    );
  }

  if (skills.length > 8_000) {
    add(
      "skill-size",
      "medium",
      `Large skill index (${skills.length} chars)`,
      `Keep SKILL.md files as short indexes and move detail into linked files the model can load on demand.`,
    );
  } else if (skills.length > 4_000) {
    add(
      "skill-size",
      "low",
      `Skill index is getting long (${skills.length} chars)`,
      `Progressive disclosure usually beats a long skill list in the system prompt.`,
    );
  }

  if (metrics.systemTokensApprox > 6_000) {
    add(
      "system-size",
      "medium",
      `Large system prompt (~${metrics.systemTokensApprox} tokens)`,
      `The measured direction of travel is smaller, not larger. Re-test each section on the target model.`,
    );
  } else if (metrics.systemTokensApprox > 3_000) {
    add(
      "system-size",
      "low",
      `System prompt is ~${metrics.systemTokensApprox} tokens`,
      `Worth an A/B removal test per section before adding anything new.`,
    );
  }

  if (tools.length > 20) {
    add(
      "tool-count",
      "medium",
      `Large tool set (${tools.length})`,
      `More tools create ambiguous decisions and token overhead. Keep a few high-use tools loaded; defer the rest.`,
    );
  } else if (tools.length > 12) {
    add(
      "tool-count",
      "low",
      `Broad tool set (${tools.length})`,
      `Audit whether every tool is used often enough to justify its schema.`,
    );
  }

  if (toolSchemaChars > 40_000) {
    add(
      "tool-schema-size",
      "medium",
      `Large tool schemas (${toolSchemaChars} chars)`,
      `Schemas are part of the cached prefix. Simplifying parameters or deferring rarely used tools lowers cold-start cost.`,
    );
  } else if (toolSchemaChars > 20_000) {
    add(
      "tool-schema-size",
      "low",
      `Tool schemas are ${toolSchemaChars} chars`,
      `Check the biggest schemas for parameters the model rarely needs.`,
    );
  }

  const overlap = findOverlappingTools(tools);
  if (overlap.length > 0) {
    add(
      "overlapping-tools",
      "low",
      `Potentially overlapping tools (${overlap.length})`,
      `${overlap.join("; ")}. Verify with an eval that both are needed; otherwise consolidate or namespace.`,
    );
  }

  const duplicates = findDuplicatedDescriptionLines(tools);
  if (duplicates.length > 0) {
    add(
      "duplicated-tool-text",
      "low",
      `Duplicated tool descriptions (${duplicates.length})`,
      `${duplicates.join("; ")}. One owner per instruction avoids conflicting guidance.`,
    );
  }

  if (config.maxIterations === undefined) {
    add(
      "hidden-iteration-budget",
      "low",
      "No visible iteration budget",
      `The model cannot plan around an invisible limit. Pass maxIterations explicitly and expose elapsed time or remaining budget when it matters.`,
    );
  } else if (config.maxIterations < 20) {
    add(
      "small-iteration-budget",
      "medium",
      `Small iteration budget (${config.maxIterations})`,
      `An undersized budget makes the model wrap up early. Size it to the task, not to the cheapest case.`,
    );
  }

  if (!/\b(?:time|token|budget|elapsed|remaining)\b/i.test(system)) {
    add(
      "no-resource-signal",
      "low",
      "No resource signal in the system prompt",
      `Show a real limit when one exists; hiding it makes pacing and subagent decisions worse. Do not show a tiny countdown.`,
    );
  }

  if (config.autoCompactAtTokens === 0) {
    add(
      "compaction-off",
      "low",
      "Auto-compaction is off",
      `Long sessions will hit the context cliff. Enable compaction or a reset/handoff path.`,
    );
  }

  if (config.progressiveTools === false && tools.length > 10) {
    add(
      "progressive-tools-off",
      "low",
      "Progressive tool loading is off",
      `With ${tools.length} tools, the full schema set is paid on every cold prefix.`,
    );
  }

  if (!tools.some((t) => /report/i.test(t.name))) {
    add(
      "no-report-tool",
      "low",
      "No harness-problem report tool",
      `Unattended runs have no channel for "missing file", "credential broken", or "tool failed silently". Add one and collect the reports.`,
    );
  }

  findings.sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
  );

  return { metrics, findings };
}

export function auditExitCode(report: AuditReport, strict: boolean): number {
  if (!strict) return 0;
  return report.findings.some((f) => f.severity === "high") ? 1 : 0;
}

export function formatAuditReport(report: AuditReport): string {
  const { metrics, findings } = report;
  const bySeverity = { high: 0, medium: 0, low: 0 };
  for (const f of findings) bySeverity[f.severity]++;

  const lines: string[] = [
    "StackPilot harness audit",
    "",
    "Context (approximate):",
    `  system        ${metrics.systemChars} chars (~${metrics.systemTokensApprox} tok)`,
    `  instructions  ${metrics.instructionsChars} chars`,
    `  skills        ${metrics.skillsChars} chars`,
    `  tools         ${metrics.toolCount} · ${metrics.toolSchemaChars} schema chars · ${metrics.toolDescriptionChars} description chars`,
    `  rules         ${metrics.ruleLines} bullet lines`,
    "",
  ];

  if (findings.length === 0) {
    lines.push(
      "No findings. Re-run after each harness change and compare cost.",
    );
    return lines.join("\n");
  }

  lines.push(
    `Findings: ${bySeverity.high} high · ${bySeverity.medium} medium · ${bySeverity.low} low`,
    "",
  );
  for (const f of findings) {
    lines.push(
      `[${f.severity.toUpperCase()}] ${f.rule}: ${f.title}`,
      `  ${f.detail}`,
    );
  }
  return lines.join("\n");
}

import { execFileSync } from "node:child_process";
export interface GitContext {
  gitRoot: string;
  currentBranch: string;
  mainBranch: string;
  gitUser: string;
  status: string;
  recentCommits: string;
}

export interface ResourceSignals {
  maxIterations?: number;
  autoCompactAtTokens?: number;
}

function execGit(args: string[], cwd: string): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
  } catch {
    return "";
  }
}

export function getGitContext(cwd: string): GitContext | null {
  try {
    execFileSync("git", ["rev-parse", "--git-dir"], {
      cwd,
      encoding: "utf8",
      stdio: "ignore",
    });
  } catch {
    return null;
  }

  const currentBranch = execGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  const shortBranch =
    currentBranch && !currentBranch.startsWith("refs/")
      ? currentBranch
      : "(detached)";

  const gitUser =
    execGit(["config", "user.name"], cwd) ||
    execGit(["config", "user.email"], cwd) ||
    "(unknown)";

  const status = execGit(["status", "--short"], cwd) || "(clean)";

  const recentCommits = execGit(["log", "--oneline", "--max-count=5"], cwd);

  return {
    gitRoot: execGit(["rev-parse", "--show-toplevel"], cwd),
    currentBranch: shortBranch,
    mainBranch: "main",
    gitUser,
    status,
    recentCommits,
  };
}

export function buildSystemPrompt(
  cwd: string,
  model: string,
  instructions: string,
  skillsText: string,
  gitCtx: GitContext | null,
  deferredTools: { name: string; description: string }[] = [],
  resources?: ResourceSignals,
): string {
  const sections: string[] = [];

  sections.push(
    "You are stackpilot, a lean coding agent operating in a terminal.",
    "",
    `Working directory: ${cwd}`,
    `Platform: ${process.platform}`,
    `Shell: ${process.env.SHELL ?? "unknown"}`,
    `Model: ${model}`,
  );

  if (gitCtx) {
    sections.push(
      "",
      `Git root: ${gitCtx.gitRoot}`,
      `Current branch: ${gitCtx.currentBranch}`,
      `Main branch: ${gitCtx.mainBranch}`,
      `Git user: ${gitCtx.gitUser}`,
      "",
      "Status (snapshot — may be stale):",
      gitCtx.status || "(clean)",
    );
    if (gitCtx.recentCommits) {
      sections.push("", "Recent commits:", gitCtx.recentCommits);
    }
  }

  sections.push(
    "",
    "# Security and safety",
    "- Carefully consider reversibility and blast radius before acting.",
    "- For destructive or hard-to-reverse operations (rm -rf, force-push, deleting branches, dropping tables), ask the user to confirm first.",
    "- Before any command that could discard uncommitted work (git checkout/reset/clean), run `git status` first.",
    "- Never expose secrets, keys, or tokens in code or output.",
    "- If you discover unexpected files, branches, or config, investigate before deleting.",
    "- When in doubt about whether to keep something, move it aside rather than delete it.",
    "",
    "# Verification",
    "- For a bug with an observable failure, reproduce it before diagnosing.",
    '- Know what "done" means before you start. Verify the finished result against it and report the exact failing check.',
    "",
    "# Tool usage",
    "- Read before you write. Never guess file contents.",
    "- Make independent tool calls in parallel to maximize efficiency.",
    "- Keep answers short; this is a CLI.",
    "- When referencing code, use the pattern file_path:line_number.",
    "- Subagent results are text-only — delegate research, don't duplicate it.",
  );

  if (resources) {
    const lines: string[] = [];
    if (resources.maxIterations !== undefined) {
      lines.push(
        `- This turn allows up to ${resources.maxIterations} tool iterations. Use what the task needs; do not stop early just because the limit is visible.`,
      );
    }
    if (
      resources.autoCompactAtTokens !== undefined &&
      resources.autoCompactAtTokens > 0
    ) {
      lines.push(
        `- The conversation compacts automatically around ${resources.autoCompactAtTokens} tokens, so long work can continue.`,
      );
    }
    if (lines.length > 0) {
      sections.push("", "# Resources", ...lines);
    }
  }

  if (deferredTools.length > 0) {
    sections.push(
      "",
      "# Additional tools (loaded on demand)",
      "These tools are available but their full schemas are not yet loaded, to keep the context small. Call one by name when you need it — its schema activates automatically for subsequent calls. Use them exactly as the equivalently-named Claude Code tools.",
      "",
      ...deferredTools.map((t) => `- ${t.name}: ${t.description}`),
    );
  }

  if (skillsText.length > 0) {
    sections.push("", skillsText);
  }

  if (instructions.length > 0) {
    sections.push(
      "",
      "# Project and user instructions",
      "The following instructions apply. More specific (deeper directory) instructions take precedence over more general (project root) ones.",
      "",
      instructions,
    );
  }

  return sections.join("\n");
}

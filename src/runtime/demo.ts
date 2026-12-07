// Scripted stream for `stackpilot serve --demo`. It lets the UI be tried
// without an API key: one main turn fans out three explore agents, each
// streams a short finding, then the main agent summarizes.

import type {
  MessagesRequest,
  StreamResult,
  TransportConfig,
} from "../transport/anthropic.js";
import type { ContentBlock } from "../types.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function chunks(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    out.push(text.slice(i, i + size));
  }
  return out;
}

function result(
  content: ContentBlock[],
  stopReason: string,
  input: number,
  output: number,
): StreamResult {
  return {
    content,
    stopReason,
    usage: { input_tokens: input, output_tokens: output },
    model: "demo-model",
  };
}

export function createDemoStream(): (
  cfg: TransportConfig,
  req: MessagesRequest,
  onText: (delta: string) => void,
  signal?: AbortSignal,
) => Promise<StreamResult> {
  let mainCalls = 0;
  return async (_cfg, req, onText) => {
    const system = JSON.stringify(req.system);
    const conversation = JSON.stringify(req.messages);

    if (system.includes("specialized in codebase exploration")) {
      const topic = conversation.includes("billing")
        ? "billing"
        : conversation.includes("jobs")
          ? "jobs"
          : "auth";
      const text = [
        `## ${topic} findings`,
        `- Demo trace: the ${topic} path is initialized in \`src/${topic}/index.ts\`.`,
        `- It calls a shared service and returns a typed result.`,
        `- No blocking issue found in this scripted run.`,
      ].join("\n");
      await delay(500 + Math.floor(Math.random() * 400));
      for (const part of chunks(text, 28)) {
        onText(part);
        await delay(18);
      }
      return result([{ type: "text", text }], "end_turn", 1200, 180);
    }

    mainCalls++;
    if (mainCalls === 1) {
      const intro =
        "I'll fan out three read-only explorers for auth, billing and jobs, then synthesize.\n";
      onText(intro);
      await delay(250);
      return result(
        [
          { type: "text", text: intro },
          {
            type: "tool_use",
            id: "demo_auth",
            name: "Agent",
            input: {
              description: "explore auth",
              prompt: "Map how authentication works. Be concise.",
              subagent_type: "explore",
            },
          },
          {
            type: "tool_use",
            id: "demo_billing",
            name: "Agent",
            input: {
              description: "explore billing",
              prompt: "Map how billing works. Be concise.",
              subagent_type: "explore",
            },
          },
          {
            type: "tool_use",
            id: "demo_jobs",
            name: "Agent",
            input: {
              description: "explore jobs",
              prompt: "Map how background jobs work. Be concise.",
              subagent_type: "explore",
            },
          },
        ],
        "tool_use",
        3000,
        120,
      );
    }

    const text = [
      "## Demo summary",
      "",
      "- **auth**: initialized in `src/auth/index.ts`, delegates to a shared service.",
      "- **billing**: initialized in `src/billing/index.ts`, returns a typed result.",
      "- **jobs**: initialized in `src/jobs/index.ts`, runs through the job queue.",
      "",
      "This is the scripted `--demo` stream. Run `stackpilot serve` with a real",
      "API key to use the live model.",
    ].join("\n");
    for (const part of chunks(text, 24)) {
      onText(part);
      await delay(25);
    }
    return result([{ type: "text", text }], "end_turn", 6000, 320);
  };
}

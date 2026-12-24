import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let cached: string | null = null;

// Product token for the User-Agent header. A local observability proxy (aap)
// labels a session's client from it when the agent sends no explicit
// x-aap-client. Read once: package.json sits at the package root, two levels
// above both `dist/util/` and `src/util/`.
export function userAgent(): string {
  if (cached !== null) return cached;
  let version = "0.0.0";
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(
      readFileSync(join(here, "..", "..", "package.json"), "utf8"),
    ) as { version?: string };
    if (pkg.version) version = pkg.version;
  } catch {
    // A packaged build without package.json next to dist: the product token
    // still identifies the client, which is what the proxy needs.
  }
  cached = `stackpilot/${version}`;
  return cached;
}

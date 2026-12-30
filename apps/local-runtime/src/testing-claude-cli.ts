import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * The real Claude Code for tests that need its own behaviour: the one that comes with the pinned SDK, or the binary in
 * `OCW_TEST_CLAUDE_BIN` (docs/workzone/runtime-controls-inventory.md, "Refreshing after a runtime upgrade"). It throws
 * rather than let such a test skip itself.
 */
export function realClaudeCli(): string {
  if (process.env.OCW_TEST_CLAUDE_BIN) return process.env.OCW_TEST_CLAUDE_BIN;
  const require = createRequire(import.meta.url);
  const sdk = createRequire(require.resolve("@anthropic-ai/claude-agent-sdk"));
  const bin = process.platform === "win32" ? "claude.exe" : "claude";
  for (const variant of ["", "-musl"]) {
    const name = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${variant}`;
    try {
      const path = join(dirname(sdk.resolve(`${name}/package.json`)), bin);
      if (existsSync(path)) return path;
    } catch {
      // Not the package of this platform.
    }
  }
  throw new Error(
    "the Claude Code of the pinned SDK is not installed; run pnpm install with optional packages",
  );
}

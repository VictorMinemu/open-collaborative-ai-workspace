import type { Spending } from "./claude-answer.ts";

/** What one `codex exec --json` call spent and did. The answer itself is in the file Codex was told to write. */

const WITHOUT = [
  "shell_tool",
  "unified_exec",
  "apps",
  "plugins",
  "browser_use",
  "browser_use_external",
  "in_app_browser",
  "computer_use",
  "image_generation",
  "view_image",
];

/** No shell, browser, connected service, web search or helper. A few of Codex's own tools cannot be taken away. */
export const codexArgs = (model: string | undefined): string[] => [
  ...["exec", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--sandbox", "read-only"],
  ...["--web-search", "disabled", "--no-subagents", ...WITHOUT.flatMap((f) => ["--disable", f])],
  ...(model ? ["--model", model] : []),
  ...["--json", "--output-schema", "schema.json", "--output-last-message", "answer.json", "-"],
];

interface Event {
  type?: string;
  item?: { type?: string };
  usage?: { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number };
  message?: string;
  error?: { message?: string };
}

export function readCodex(out: string): {
  spent: Omit<Spending, "listPrice">;
  limit: string | null;
  failed: boolean;
} {
  const events = out
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as Event);
  const did = events
    .map((e) => e.item?.type)
    .filter((t) => t && !["agent_message", "reasoning", "error"].includes(t));
  // Its answer is not the model's own reading of the case any more.
  if (did.length) throw new Error(`it used a tool: ${did[0]}`);
  const errors = events.filter((e) => e.type === "error" || e.type === "turn.failed");
  const said = errors.map((e) => e.message ?? e.error?.message ?? "").join(" ");
  const u = events.filter((e) => e.type === "turn.completed").at(-1)?.usage;
  // Codex counts the cached ones inside the input; Claude Code apart.
  const cached = u?.cached_input_tokens ?? 0;
  return {
    spent: { input: (u?.input_tokens ?? 0) - cached, cached, output: u?.output_tokens ?? 0 },
    limit: /usage limit|rate limit|\b429\b/iu.test(said) ? said.slice(0, 200) : null,
    failed: !u,
  };
}

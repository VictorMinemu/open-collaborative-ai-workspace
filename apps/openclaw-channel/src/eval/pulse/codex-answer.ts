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
  /** How many times Codex asked again by itself inside this call, and how long the service told it to wait. */
  retried: number;
  wait: number | null;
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
  const seconds = /(?:try again in|retry after)\s*(\d+(?:\.\d+)?)\s*(ms|s|m)?/iu.exec(said);
  const unit = { ms: 1, s: 1_000, m: 60_000 }[(seconds?.[2]?.toLowerCase() ?? "s") as "ms" | "s" | "m"];
  return {
    spent: { input: (u?.input_tokens ?? 0) - cached, cached, output: u?.output_tokens ?? 0 },
    limit: /usage limit/iu.test(said) ? said.slice(0, 200) : null,
    failed: !u,
    retried: errors.filter((e) => /^reconnecting/iu.test(e.message ?? "")).length,
    wait: seconds ? Math.ceil(Number(seconds[1]) * unit) : null,
  };
}

/** One question at a time, with a pause that grows after each 429 and never shrinks. */
export const PACE = { pause: 3_000, inARow: 0, retried: 0, stop: false };
const PAUSE_MAX = 180_000;
const IN_A_ROW = 3;
export function slower(p: typeof PACE, call: { retried: number; wait: number | null }): typeof PACE {
  if (!call.retried) return { ...p, inARow: 0 };
  const inARow = p.inARow + 1;
  return {
    pause: Math.max(call.wait ?? 0, Math.min(p.pause * 2, PAUSE_MAX)),
    inARow,
    retried: p.retried + 1,
    stop: inARow >= IN_A_ROW,
  };
}

interface Window {
  usedPercent?: number;
}
/** What `account/rateLimits/read` of Codex says. An answer that cannot be read counts as nothing left. */
export function planOf(answer: unknown): { used: number | null; over: boolean } {
  const limits = (
    answer as {
      rateLimits?: { primary?: Window; secondary?: Window; rateLimitReachedType?: string | null };
    } | null
  )?.rateLimits;
  const used = [limits?.primary, limits?.secondary].flatMap((w) =>
    typeof w?.usedPercent === "number" ? [w.usedPercent / 100] : [],
  );
  const most = used.length ? Math.max(...used) : null;
  return { used: most, over: most === null || most >= 1 || !!limits?.rateLimitReachedType };
}

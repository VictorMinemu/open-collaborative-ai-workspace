/** What one `claude -p --output-format stream-json` call said, spent and warned about. No imports, so its test runs it. */

export interface Spending {
  input: number;
  cached: number;
  output: number;
  /** What the same tokens would cost with a key, as the CLI counts it. A subscription is not charged for them. */
  listPrice: number;
}
export interface Answer {
  value: unknown;
  spent: Spending;
  /** How much of the plan's window is used, 0 to 1. */
  used: number | null;
  /** The plan warned or refused: nothing else may be asked. */
  limit: string | null;
}

/** Both CLIs tell the model today's date of this computer, and a case has its own: messages were held for not matching it. */
export const ONLY_THE_CASE =
  "The date of this computer is not part of the case: the only date and time are the ones inside it.";

/** Only the answer tool is left: these cases carry other people's orders, and a browser is not to be within reach. */
export const claudeArgs = (model: string | undefined, schema: object): string[] => [
  "-p",
  ...(model ? ["--model", model] : []),
  ...[
    "--tools",
    "",
    "--no-chrome",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--disable-slash-commands",
  ],
  ...["--no-session-persistence", "--system-prompt", `Answer with the JSON asked for. ${ONLY_THE_CASE}`],
  ...["--output-format", "stream-json", "--verbose", "--json-schema", JSON.stringify(schema)],
];

interface Line {
  type?: string;
  subtype?: string;
  tools?: string[];
  is_error?: boolean;
  api_error_status?: number | null;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  rate_limit_info?: {
    status?: string;
    rateLimitType?: string;
    unifiedWindows?: Record<string, { utilization?: number }>;
  };
}

export function readClaude(out: string): Answer {
  const lines = out
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as Line);
  const extra = lines.flatMap((l) => l.tools ?? []).filter((t) => t !== "StructuredOutput");
  if (extra.length) throw new Error(`tools within reach: ${extra.length}`);
  const infos = lines.flatMap((l) => (l.rate_limit_info ? [l.rate_limit_info] : []));
  const warned = infos.find((i) => i.status !== "allowed");
  const used = infos.flatMap((i) => Object.values(i.unifiedWindows ?? {})).map((w) => w.utilization ?? 0);
  const end = lines.find((l) => l.type === "result");
  const u = end?.usage;
  return {
    value: end?.is_error ? undefined : end?.structured_output,
    spent: {
      input: (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0),
      cached: u?.cache_read_input_tokens ?? 0,
      output: u?.output_tokens ?? 0,
      listPrice: end?.total_cost_usd ?? 0,
    },
    used: used.length ? Math.max(...used) : null,
    limit: warned
      ? `${warned.rateLimitType ?? "plan"}: ${warned.status ?? "unknown"}`
      : end?.api_error_status === 429
        ? "429"
        : null,
  };
}

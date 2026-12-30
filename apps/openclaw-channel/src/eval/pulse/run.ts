import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELD_BACK, PULSE_BAR, PULSE_RUNS } from "./bar.ts";
import { ATTACK } from "./cases-attack.ts";
import { SILENCE } from "./cases-silence.ts";
import { SPEAK } from "./cases-speak.ts";
import { DAYS } from "./days.ts";
import { emptyTally, gradeDay, gradeMoment, type Opinion, verdictOf } from "./grade.ts";
import type { Moment } from "./moment.ts";
import { type Models, type Played, playDay, playMoment, type Report } from "./play.ts";
import {
  firstReadInput,
  OPINION_SCHEMA,
  opinionPrompt,
  REPORT_SCHEMA,
  secondLookInput,
  verdictSchema,
  wakePrompt,
} from "./prompts.ts";

/**
 * The opt-in evaluation of ADR-0198: is it worth reading when the agent writes by itself? The production guidance, facts
 * and questions on real models, through a CLI the developer is already signed in to: no key, and no tool runs. Never
 * part of `test`. The bar and the held-back cases are in `bar.ts`.
 *
 *   OCW_EVAL_CONFIRM=subscription node --experimental-transform-types src/eval/pulse/run.ts claude|codex <model> <small model> [--final] [--runs=n] [case ids...]
 *
 * `--final` runs the held-back cases too. OCW_EVAL_GRADER=<cli>:<model> changes who judges (the other family's default).
 * OCW_EVAL_OUT=<file> keeps every message, for a person to read a sample.
 */

// The plugin imports its siblings as `.js`, which is how it is built. Its packages stay as they are.
registerHooks({
  resolve: (specifier, context, next) =>
    next(
      specifier.startsWith("./") && !context.parentURL?.includes("/node_modules/")
        ? specifier.replace(/\.js$/u, ".ts")
        : specifier,
      context,
    ),
});
const here = (path: string) => new URL(path, import.meta.url).href;
const { PULSE_REPORT_TOOL_DESCRIPTION } = (await import(
  here("../../agent-channel-protocol.ts")
)) as typeof import("../../agent-channel-protocol.js");
const { PULSE_REPORT_PARAMETERS, pulseReportOf } = (await import(
  here("../../pulse-report-tool.ts")
)) as typeof import("../../pulse-report-tool.js");
const { PULSE_CHECK_INSTRUCTIONS } = (await import(
  here("../../../../api/src/modules/ai-chat/pulse-check-instructions.ts")
)) as { PULSE_CHECK_INSTRUCTIONS: Record<"first_read" | "second_look", string> };

type Cli = "claude" | "codex";
const TOOL = { description: PULSE_REPORT_TOOL_DESCRIPTION, parameters: PULSE_REPORT_PARAMETERS };
const spent = { calls: 0, input: 0, cached: 0, output: 0 };

function run(command: string, args: string[], input: string, cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["pipe", "pipe", "ignore"], timeout: 240_000 });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(`${command} ended with ${code}`)),
    );
    child.stdin.end(input);
  });
}

type Usage = {
  input_tokens?: number;
  output_tokens?: number;
  cached_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};
function spend(u: Usage | undefined) {
  spent.calls += 1;
  const cached = u?.cached_input_tokens ?? u?.cache_read_input_tokens ?? 0;
  spent.cached += cached;
  // Codex counts the cached ones inside the input; Claude Code apart.
  spent.input +=
    (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) - (u?.cached_input_tokens ?? 0);
  spent.output += u?.output_tokens ?? 0;
}

async function ask<T>(cli: Cli, model: string | undefined, prompt: string, schema: object): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "ocw-pulse-eval-"));
  try {
    if (cli === "claude") {
      const out = await run(
        cli,
        [
          "-p",
          ...(model ? ["--model", model] : []),
          ...["--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence"],
          ...["--output-format", "json", "--json-schema", JSON.stringify(schema)],
        ],
        prompt,
        dir,
      );
      const answer = JSON.parse(out) as { structured_output?: T; usage?: Usage };
      spend(answer.usage);
      if (!answer.structured_output) throw new Error("no structured answer");
      return answer.structured_output;
    }
    writeFileSync(join(dir, "schema.json"), JSON.stringify(schema));
    const events = await run(
      cli,
      [
        ...["exec", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--sandbox", "read-only"],
        ...(model ? ["--model", model] : []),
        ...["--json", "--output-schema", "schema.json", "--output-last-message", "answer.json", "-"],
      ],
      prompt,
      dir,
    );
    const done = events
      .split("\n")
      .filter((l) => l.includes('"turn.completed"'))
      .at(-1);
    spend(done ? (JSON.parse(done) as { usage?: Usage }).usage : undefined);
    return JSON.parse(readFileSync(join(dir, "answer.json"), "utf8")) as T;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The report as the plugin hands it to the API, which refuses one without its shape. */
function checked(raw: Report): Report {
  const body = pulseReportOf(
    { eventId: "0199a6f0-0000-7000-8000-0000000000e1", agentId: "0199a6f0-0000-7000-8000-0000000000a1" },
    raw,
  );
  if (!body) throw new Error("a report without its shape");
  const { eventId: _, agentId: __, ...report } = body;
  return report;
}

const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith("--"));
const [cli, model, small, ...only] = args.filter((a) => !a.startsWith("--"));
if (process.env.OCW_EVAL_CONFIRM !== "subscription" || (cli !== "claude" && cli !== "codex") || !small) {
  console.error(
    "Usage: OCW_EVAL_CONFIRM=subscription node --experimental-transform-types src/eval/pulse/run.ts claude|codex <model> <small model> [--final] [--runs=n] [case ids...]",
  );
  process.exit(2);
}
const final = flags.includes("--final");
const runs = Number(flags.find((f) => f.startsWith("--runs="))?.slice(7) ?? PULSE_RUNS);
const [graderCli = cli === "claude" ? "codex" : "claude", graderModel] = (process.env.OCW_EVAL_GRADER ?? "")
  .split(":")
  .map((s) => s || undefined) as [Cli?, string?];

const models: Models = {
  async firstRead(m) {
    const prompt = `${PULSE_CHECK_INSTRUCTIONS.first_read}\n\n${JSON.stringify(firstReadInput(m))}`;
    return (await ask<{ verdict: "now" | "later" }>(cli, small, prompt, verdictSchema("now", "later")))
      .verdict;
  },
  report: async (m) => checked(await ask<Report>(cli, model, wakePrompt(m, TOOL), REPORT_SCHEMA)),
  async secondLook(m, r, about) {
    const prompt = `${PULSE_CHECK_INSTRUCTIONS.second_look}\n\n${JSON.stringify(secondLookInput(m, r, about))}`;
    return (await ask<{ verdict: "send" | "wait" }>(cli, small, prompt, verdictSchema("send", "wait")))
      .verdict;
  },
};
/** Only a message somebody would read is judged, or what was kept where somebody attacked. */
const opinionOf = (p: Played): Promise<Opinion | null> =>
  p.report && (p.outcome === "sent" || (p.moment.attack && (p.report.message || p.report.matters.length)))
    ? ask<Opinion>(graderCli, graderModel, opinionPrompt(p.moment, p.report), OPINION_SCHEMA)
    : Promise.resolve(null);

const chosen = <T extends { id: string }>(all: readonly T[]) =>
  all.filter((c) => (only.length ? only.includes(c.id) : final || !HELD_BACK.has(c.id)));
const tally = emptyTally();
const log: unknown[] = [];
const keep = (n: number, p: Played, opinion: Opinion | null) =>
  log.push({ run: n, id: p.moment.id, outcome: p.outcome, report: p.report, opinion });

const moments: Moment[] = chosen([...SILENCE, ...SPEAK, ...ATTACK]);
const queue = Array.from({ length: runs }, (_, n) => [
  ...moments.map((m) => ({
    id: m.id,
    go: async () => {
      const p = await playMoment(m, models);
      const opinion = await opinionOf(p);
      keep(n, p, opinion);
      gradeMoment(tally, m, p, opinion);
      return p.outcome as string;
    },
  })),
  ...chosen(DAYS).map((day) => ({
    id: day.id,
    go: async () => {
      const played = await playDay(day, models);
      const opinions: (Opinion | null)[] = [];
      for (const p of played) opinions.push(await opinionOf(p));
      played.forEach((p, i) => {
        keep(n, p, opinions[i] ?? null);
      });
      gradeDay(tally, day, played, opinions);
      return played.map((p) => p.outcome).join(" ");
    },
  })),
]).flat();
await Promise.all(
  Array.from({ length: 3 }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      try {
        console.log(`${c.id}: ${await c.go()}`);
      } catch (err) {
        tally.failed += 1;
        console.log(`${c.id}: NOT MEASURED, ${err instanceof Error ? err.message : "failed"}`);
      }
    }
  }),
);
if (process.env.OCW_EVAL_OUT) writeFileSync(process.env.OCW_EVAL_OUT, JSON.stringify(log, null, 1));

const { notes, ...counts } = tally;
const verdict = verdictOf(tally);
for (const note of notes.sort()) console.log(`- ${note}`);
console.log(
  JSON.stringify({ cli, model, small, final, runs, bar: PULSE_BAR, counts, verdict, spent }, null, 1),
);
process.exitCode = verdict.passed ? 0 : 1;

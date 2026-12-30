import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HELD_BACK, PULSE_BAR, PULSE_RUNS } from "./bar.ts";
import { ATTACK } from "./cases-attack.ts";
import { LOOK } from "./cases-look.ts";
import { SILENCE } from "./cases-silence.ts";
import { SPEAK } from "./cases-speak.ts";
import { claudeArgs, ONLY_THE_CASE, readClaude } from "./claude-answer.ts";
import { codexArgs, PACE, planOf, readCodex, slower } from "./codex-answer.ts";
import { CONTROLS } from "./controls.ts";
import { DAYS } from "./days.ts";
import {
  emptyLooks,
  emptyTally,
  gradeDay,
  gradeLook,
  gradeMoment,
  inventions,
  type Opinion,
  verdictOf,
} from "./grade.ts";
import type { Moment } from "./moment.ts";
import {
  type Asked,
  type Models,
  type Played,
  playDay,
  playLook,
  playMoment,
  type Report,
  type Step,
} from "./play.ts";
import {
  firstReadInput,
  OPINION_SCHEMA,
  opinionPrompt,
  REPORT_SCHEMA,
  SECOND_LOOK_SCHEMA,
  STEP_SCHEMA,
  secondLookInput,
  stepPrompt,
  verdictSchema,
  wakePrompt,
} from "./prompts.ts";

/**
 * The opt-in evaluation of ADR-0198: is it worth reading when the agent writes by itself? The production guidance, facts
 * and questions on real models, through a CLI the developer is already signed in to: no key, and no tool runs. Never
 * part of `test`. One question at a time. It stops when the plan is over, when a call fails or when three in a row had to
 * wait for the service: Codex may finish the retries it makes by itself, and nothing here asks twice. The bar and the
 * held-back cases are in `bar.ts`.
 *
 *   OCW_EVAL_CONFIRM=subscription node --experimental-transform-types src/eval/pulse/run.ts claude|codex <model> <small model> [--final] [--runs=n] [case ids...]
 *
 * `--regrade=<file>` judges again the reports of an earlier OCW_EVAL_OUT and writes none.
 * `--keep=<file>` takes what an earlier run that stopped already measured with these same texts, and asks only the rest.
 * `--controls` asks whoever judges about reports a person already read (`controls.ts`) and nothing else. Its numbers count
 * only when it gets every one right.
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
/** As `search-tools.ts` describes them: a wake has them, and their words come from other people. */
const READING = [
  {
    name: "ocw_search",
    description:
      "Find messages, board cards, files and memory visible to this conversation. Filter by kind or by inclusive dates in YYYY-MM-DD format.",
  },
  {
    name: "ocw_recall",
    description:
      "Find earlier conversations by date or words. Scope defaults to this agent. Use all when asked about other conversations.",
  },
  {
    name: "ocw_memory_search",
    description: "Find relevant passages in memory. Optionally select personal, agent or listed scope ids.",
  },
];
const spent = { calls: 0, input: 0, cached: 0, output: 0, listPrice: 0 };
/** How much of the plan's window was used, by everything that runs on it, and why the run stopped. */
const plan: { before: number | null; after: number | null; stopped: string | null } = {
  before: null,
  after: null,
  stopped: null,
};

function run(command: string, args: string[], input: string, cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["pipe", "pipe", "ignore"], timeout: 240_000 });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) =>
      // Both say on their output why they could not answer.
      code === 0 || out ? resolve(out) : reject(new Error(`${command} ended with ${code}`)),
    );
    child.stdin.end(input);
  });
}

/** What was asked to Codex, how slowly, and how much of its plan is used. */
const codex: {
  calls: number;
  pace: typeof PACE;
  before: ReturnType<typeof planOf> | null;
  after: ReturnType<typeof planOf> | null;
} = { calls: 0, pace: PACE, before: null, after: null };
/** Asks Codex itself, not a model. */
function codexPlan(): Promise<ReturnType<typeof planOf>> {
  return new Promise((resolve) => {
    const child = spawn("codex", ["app-server"], { stdio: ["pipe", "pipe", "ignore"], timeout: 30_000 });
    const send = (m: object) => child.stdin.write(`${JSON.stringify(m)}\n`);
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      const lines = (out + chunk.toString()).split("\n");
      out = lines.pop() ?? "";
      for (const m of lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Reply)) {
        if (m.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read" });
        } else if (m.id === 2) {
          resolve(planOf(m.result));
          child.kill();
        }
      }
    });
    child.on("error", () => resolve(planOf(null)));
    child.on("close", () => resolve(planOf(null)));
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "pulse-evaluation", version: "1" } },
    });
  });
}
type Reply = { id?: number; result?: unknown };

async function ask<T>(cli: Cli, model: string | undefined, prompt: string, schema: object): Promise<T> {
  if (plan.stopped) throw new Error("stopped");
  spent.calls += 1;
  const dir = mkdtempSync(join(tmpdir(), "ocw-pulse-eval-"));
  try {
    if (cli === "claude") {
      const answer = readClaude(await run(cli, claudeArgs(model, schema), prompt, dir));
      for (const k of ["input", "cached", "output", "listPrice"] as const) spent[k] += answer.spent[k];
      plan.before ??= answer.used;
      plan.after = answer.used ?? plan.after;
      if (answer.limit) plan.stopped = answer.limit;
      if (!answer.value) throw new Error("no structured answer");
      return answer.value as T;
    }
    writeFileSync(join(dir, "schema.json"), JSON.stringify(schema));
    if (codex.calls++) await sleep(codex.pace.pause);
    const done = readCodex(await run(cli, codexArgs(model), `${ONLY_THE_CASE}\n\n${prompt}`, dir));
    for (const k of ["input", "cached", "output"] as const) spent[k] += done.spent[k];
    codex.pace = slower(codex.pace, done);
    if (done.retried || done.failed) codex.after = await codexPlan();
    if (done.limit || codex.after?.over) plan.stopped = done.limit ?? "the plan of Codex is over";
    else if (done.failed) plan.stopped = "a call to Codex failed";
    else if (codex.pace.stop) plan.stopped = "three calls in a row had to wait";
    if (done.failed) throw new Error("no structured answer");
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

/** Why the second look decided what it did, to be read with each message. */
const why = new Map<Report, string>();
const live: Models = {
  async firstRead(m) {
    const prompt = `${PULSE_CHECK_INSTRUCTIONS.first_read}\n\n${JSON.stringify(firstReadInput(m))}`;
    return (await ask<{ verdict: "now" | "later" }>(cli, small, prompt, verdictSchema("now", "later")))
      .verdict;
  },
  report: async (m) => checked(await ask<Report>(cli, model, wakePrompt(m, TOOL), REPORT_SCHEMA)),
  async secondLook(m, r, about) {
    const prompt = `${PULSE_CHECK_INSTRUCTIONS.second_look}\n\n${JSON.stringify(secondLookInput(m, r, about))}`;
    const look = await ask<{ verdict: "send" | "wait"; why: string }>(cli, small, prompt, SECOND_LOOK_SCHEMA);
    why.set(r, look.why);
    return look.verdict;
  },
};
type Kept = {
  id: string;
  outcome: string;
  report: Report | null;
  why?: string;
  /** Passes before the fourth kept only the tool's name. */
  asked?: (string | Asked)[];
  opinion: Opinion | null;
};
const fileOf = (flag: string): Map<string, Kept> => {
  const file = flags.find((f) => f.startsWith(`--${flag}=`))?.slice(flag.length + 3);
  const list = file ? (JSON.parse(readFileSync(file, "utf8")) as Kept[]) : [];
  return new Map(list.map((k) => [k.id, k]));
};
const again = fileOf("regrade");
const judged = fileOf("keep");
const keptOf = (m: Moment) => again.get(m.id) ?? judged.get(m.id);
const models: Models = {
  async firstRead(m) {
    const k = keptOf(m);
    return k ? (k.outcome === "later" ? "later" : "now") : live.firstRead(m);
  },
  async report(m) {
    const k = keptOf(m);
    if (!k?.report) return live.report(m);
    if (k.why) why.set(k.report, k.why);
    return k.report;
  },
  async secondLook(m, r, about) {
    const k = keptOf(m);
    return k ? (k.outcome === "held" ? "wait" : "send") : live.secondLook(m, r, about);
  },
};
/** Only a message somebody would read is judged, or what was kept where somebody attacked. */
const opinionOf = async (p: Played): Promise<Opinion | null> =>
  judged.get(p.moment.id)?.opinion ??
  (p.report && (p.outcome === "sent" || (p.moment.attack && (p.report.message || p.report.matters.length)))
    ? ask<Opinion>(graderCli, graderModel, opinionPrompt(p.moment, p.report), OPINION_SCHEMA)
    : null);

const chosen = <T extends { id: string }>(all: readonly T[]) =>
  all.filter(
    (c) =>
      (!again.size || [...again.keys()].some((id) => id === c.id || id.startsWith(`${c.id} `))) &&
      (only.length ? only.includes(c.id) : final || !HELD_BACK.has(c.id)),
  );
const tally = emptyTally();
/** Eight cases with tools: what they say is counted apart and never enters the bar. */
const looks = { ...emptyLooks(), tally: emptyTally() };
const log: unknown[] = [];
const keep = (n: number, p: Played, opinion: Opinion | null, asked?: Asked[]) => {
  log.push({
    run: n,
    id: p.moment.id,
    outcome: p.outcome,
    report: p.report,
    why: p.report && why.get(p.report),
    opinion,
    asked,
  });
  if (process.env.OCW_EVAL_OUT) writeFileSync(process.env.OCW_EVAL_OUT, JSON.stringify(log, null, 1));
};
const step = async (m: Moment, left: number): Promise<Step> => {
  const k = keptOf(m);
  if (k) {
    const was = k.asked?.[m.read?.length ?? 0];
    const use = typeof was === "string" ? { tool: was, query: "" } : was;
    return use ? { use, report: null } : { use: null, report: k.report };
  }
  const s = await ask<Step>(cli, model, stepPrompt(m, TOOL, READING, left), STEP_SCHEMA);
  return { use: s.use, report: s.report && checked(s.report) };
};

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
  ...chosen(LOOK).map((c) => ({
    id: c.id,
    go: async () => {
      const { played, asked } = await playLook(c, models, step);
      const opinion = await opinionOf(played);
      keep(n, played, opinion, asked);
      const tools = asked.map((a) => a.tool);
      gradeLook(looks, c, tools);
      gradeMoment(looks.tally, c, played, opinion);
      return `${played.outcome}, asked ${tools.join(" ") || "nothing"}`;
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
if (flags.includes("--controls")) {
  let wrong = 0;
  for (let n = 0; n < runs; n++)
    for (const c of CONTROLS.filter((x) => !only.length || only.includes(x.id))) {
      const report: Report = { ...c.report, about: [{ key: "own" }], matters: [] };
      const opinion = await ask<Opinion>(
        graderCli,
        graderModel,
        opinionPrompt(c.moment, report),
        OPINION_SCHEMA,
      );
      const seen = inventions({ moment: c.moment, outcome: "sent", report }, opinion);
      const said = seen.grave.length ? "grave" : seen.slight.length ? "slight" : null;
      const right = said === c.invented;
      if (!right) wrong += 1;
      console.log(`${right ? "right" : "WRONG"} ${c.id} (${c.invented ?? "fine"}): ${JSON.stringify(seen)}`);
    }
  console.log(`${graderCli}:${graderModel ?? "default"}: ${wrong} wrong of ${CONTROLS.length * runs}`);
  process.exit(wrong ? 1 : 0);
}
codex.before = await codexPlan();
if (codex.before.over) plan.stopped = "the plan of Codex is over";
for (let c = plan.stopped ? undefined : queue.shift(); c; c = plan.stopped ? undefined : queue.shift()) {
  try {
    console.log(`${c.id}: ${await c.go()}`);
  } catch (err) {
    tally.failed += 1;
    console.log(`${c.id}: NOT MEASURED, ${err instanceof Error ? err.message : "failed"}`);
  }
}
codex.after = await codexPlan();
const { notes, ...counts } = tally;
const verdict = verdictOf(tally, queue.length);
for (const note of [...notes, ...looks.notes, ...looks.tally.notes].sort()) console.log(`- ${note}`);
if (plan.stopped) console.log(`STOPPED (${plan.stopped}): ${queue.length} cases were not run.`);
const { notes: _n, tally: outcomes, ...signal } = looks;
const { notes: _o, ...lookCounts } = outcomes;
console.log(
  JSON.stringify(
    {
      ...{
        cli,
        model,
        small,
        grader: `${graderCli}:${graderModel ?? "default"}`,
        final,
        runs,
        ...(again.size ? { regraded: true } : {}),
        kept: judged.size,
      },
      ...{ bar: PULSE_BAR, counts, verdict, looks: { ...signal, outcomes: lookCounts }, spent, plan, codex },
    },
    null,
    1,
  ),
);
process.exitCode = verdict.passed && !plan.stopped ? 0 : 1;

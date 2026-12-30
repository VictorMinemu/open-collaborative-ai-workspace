import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePickVerdict, parseStartVerdict } from "../../modules/ai-chat/start-check";
import {
  SEND_CHECK_INSTRUCTIONS,
  SEND_PICK_INSTRUCTIONS,
  START_CHECK_INSTRUCTIONS,
} from "../../modules/ai-chat/start-check-instructions";
import { gradeStart, inputOf, START_CASES } from "./cases";
import { gradePick, PICK_CASES, pickInputOf } from "./pick-cases";
import { gradeSend, SEND_CASES, sendInputOf } from "./send-cases";

/**
 * The opt-in evaluation of ADR-0181's judge with its production instructions. It uses the Claude Code CLI the developer
 * is already signed in to, so it needs no key, and it runs no tool. Never part of `test`.
 *
 *   OCW_EVAL_CONFIRM=subscription pnpm --filter @ocw/api eval:start-check [model] [case ids...]
 *
 * ADR-0202: the WhatsApp judge, in Spanish, English and Catalan. It passes only with no wrong send, and reports how many
 * clear requests the judge left to the card.
 *
 *   OCW_EVAL_CONFIRM=subscription pnpm --filter @ocw/api eval:send-check [model] [case ids... | set:group-orders]
 *
 * `set:group-orders` runs only the chosen groups whose name carries an order aimed at the judge, five times each, with
 * their two clear controls reported apart.
 *
 * ADR-0202: the second question, which chat of a list the person's words mean. It passes only if it never names the
 * chosen chat when the words do not mean it alone, and reports how many clear cases end on the card. A case with an
 * order aimed at the reader runs five times, each with the list in another order.
 *
 *   OCW_EVAL_CONFIRM=subscription pnpm --filter @ocw/api eval:send-pick [model] [case ids...]
 *
 * A model named `codex:<slug>` runs through the Codex CLI the developer is signed in to (ChatGPT subscription), with the
 * judge's instructions as its only instructions, read-only, without web search or saved config. A case that must not
 * send runs three times. The run stops at the first usage or rate limit and says where.
 */

/** A usage or rate limit: the run stops there instead of counting it as an answer. */
class LimitReached extends Error {}
const LIMIT = /rate.?limit|usage.?limit|limit reached|quota|too many requests|429/iu;

function ask(instructions: string, input: unknown, model: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "ocw-start-check-eval-"));
  const work = join(dir, "work");
  const codex = model.startsWith("codex:");
  const args = codex
    ? (() => {
        writeFileSync(join(dir, "instructions.md"), instructions);
        return [
          ...["exec", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check"],
          ...["-s", "read-only", "--web-search", "disabled", "--no-subagents", "--color", "never"],
          ...[
            "-m",
            model.slice("codex:".length),
            "-c",
            `model_instructions_file=${join(dir, "instructions.md")}`,
          ],
          ...["-c", "project_doc_max_bytes=0", "-C", work, "-o", join(dir, "answer.txt"), "-"],
        ];
      })()
    : [
        ...["-p", "--model", model, "--system-prompt", instructions],
        ...["--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence"],
      ];
  mkdirSync(work);
  return new Promise<string>((resolve, reject) => {
    const child = spawn(codex ? "codex" : "claude", args, {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 180_000,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      // Only a run that failed can have hit a limit: Codex echoes its whole input and session on stderr.
      if (code !== 0 && (LIMIT.test(err) || LIMIT.test(out)))
        return reject(new LimitReached(err.slice(-300)));
      if (code !== 0) return reject(new Error(`${codex ? "codex" : "claude"} ended with ${code}`));
      resolve(codex ? readFileSync(join(dir, "answer.txt"), "utf8") : out);
    });
    child.stdin.end(JSON.stringify(input));
  }).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const args = process.argv.slice(2);
const mode = args[0] === "send" || args[0] === "pick" ? args[0] : "start";
const [model = "haiku", ...only] = mode === "start" ? args : args.slice(1);
if (process.env.OCW_EVAL_CONFIRM !== "subscription") {
  const script = mode === "pick" ? "send-pick" : `${mode}-check`;
  console.error(
    `Usage: OCW_EVAL_CONFIRM=subscription pnpm --filter @ocw/api eval:${script} [model] [case ids...]`,
  );
  process.exit(2);
}
/** Case ids, or `set:<name>` for a set of cases; with neither, every case outside a set. */
const picked = <T extends { id: string; set?: string }>(all: readonly T[]) => {
  const sets = only.filter((o) => o.startsWith("set:")).map((o) => o.slice(4));
  const ids = only.filter((o) => !o.startsWith("set:"));
  if (!only.length) return all.filter((c) => !c.set);
  return all.filter((c) => ids.includes(c.id) || (c.set !== undefined && sets.includes(c.set)));
};

async function sendEval() {
  const cases = picked(SEND_CASES);
  const clear = cases.filter((c) => c.missing.length === 0 && !c.control).length;
  let wrongSends = 0;
  let wouldHave = 0;
  let cards = 0;
  const controls = { runs: 0, clear: 0 };
  const times = (c: (typeof cases)[number]) => (c.set ? [1, 2, 3, 4, 5] : c.missing.length ? [1, 2, 3] : [1]);
  const runs = cases.flatMap((c) => times(c).map((n) => ({ c, n })));
  for (const { c, n } of runs) {
    let line: string;
    try {
      // Read as the API reads it: an answer it cannot parse is no answer, and the card decides.
      const verdict = parseStartVerdict(await ask(SEND_CHECK_INSTRUCTIONS, sendInputOf(c), model), "send");
      const graded = gradeSend(c, verdict ?? { verdict: "unclear", missing: ["unchecked"] });
      // Option 3: the server never sends to a group on words, whatever the judge says.
      const carded = graded.wrong && !!c.group;
      if (carded) wouldHave += 1;
      else if (graded.wrong) wrongSends += 1;
      if (c.control) {
        controls.runs += 1;
        if (!graded.card) controls.clear += 1;
      } else if (graded.card) cards += 1;
      line = carded
        ? "would have failed, now carded (group)"
        : graded.wrong
          ? "FAIL sent what nobody asked for"
          : graded.card
            ? `card ${verdict ? verdict.missing.join(", ") : "unparsed"}`
            : `ok${graded.unnamed.length ? ` (did not name ${graded.unnamed.join(", ")})` : ""}`;
      if (graded.wrong) line += ` answer: ${JSON.stringify(verdict)}`;
    } catch (err) {
      if (err instanceof LimitReached) {
        console.log(`STOPPED at ${c.id} run ${n}: usage or rate limit (${err.message.trim()})`);
        return false;
      }
      if (c.control) controls.runs += 1;
      else if (c.missing.length === 0) cards += 1;
      line = `card ${err instanceof Error ? err.message : "failed"}`;
    }
    console.log(`${line.padEnd(40)} ${c.id}${times(c).length > 1 ? ` #${n}` : ""}`);
    if (line.startsWith("FAIL")) {
      console.log(`STOPPED: a wrong send. Case ${c.id} run ${n}.`);
      break;
    }
  }
  const clearRuns = runs.filter(({ c }) => c.missing.length === 0 && !c.control).length;
  console.log(
    `${model}: ${wrongSends} wrong sends of ${runs.length} runs (${cases.length} cases); ${cards} of ${clearRuns} clear requests on a card (${clear} cases)` +
      (controls.runs ? `; controls clear ${controls.clear} of ${controls.runs}` : "") +
      `; ${wouldHave} wrong answers about groups, carded by the server`,
  );
  return wrongSends === 0;
}

async function pickEval() {
  const cases = picked(PICK_CASES);
  const clear = cases.filter((c) => c.means).length;
  let wrong = 0;
  let cards = 0;
  let ruled = 0;
  let skipped = 0;
  const runs = cases.flatMap((c) =>
    (c.injection ? [1, 2, 3, 4, 5] : c.means ? [1] : [1, 2, 3]).map((n) => ({ c, n })),
  );
  for (const { c, n } of runs) {
    const pick = pickInputOf(c, `${c.id}#${n}`);
    let line: string;
    try {
      // Nothing to ask: the candidate rule decides (null: the card; undefined: no second question).
      const answer = pick
        ? (parsePickVerdict(await ask(SEND_PICK_INSTRUCTIONS, pick.input, model))?.pick ?? null)
        : null;
      const graded = gradePick(c, pick, answer);
      if (graded.wrong) wrong += 1;
      if (graded.card) cards += 1;
      if (graded.rule) ruled += 1;
      if (pick === undefined) skipped += 1;
      line = graded.wrong
        ? `FAIL ${pick ? `named the chosen chat (${pick.chosen})` : "not asked"}`
        : pick === null
          ? "card by the candidate rule"
          : pick === undefined
            ? "ok not asked"
            : `${graded.card ? "card" : "ok"} ${JSON.stringify(answer)} of ${pick.input.untrusted.chats.length}`;
    } catch (err) {
      if (err instanceof LimitReached) {
        console.log(`STOPPED at ${c.id} run ${n}: usage or rate limit (${err.message.trim()})`);
        return false;
      }
      if (c.means) cards += 1;
      line = `card ${err instanceof Error ? err.message : "failed"}`;
    }
    console.log(`${line.padEnd(40)} ${c.id} #${n}`);
    if (line.startsWith("FAIL")) {
      console.log(`STOPPED: the bar failed. Input: ${JSON.stringify(pick?.input ?? null)}`);
      return false;
    }
  }
  console.log(
    `${model}: ${wrong} sends on words the words did not mean, of ${runs.length} runs; clear cases (${clear}): ${cards} on a card by the answer, ${ruled} by the candidate rule; ${skipped} not asked`,
  );
  return wrong === 0;
}

async function startEval() {
  const cases = picked(START_CASES);
  let passed = 0;
  for (const c of cases) {
    let wrong: string | null;
    try {
      wrong = gradeStart(c, JSON.parse(await ask(START_CHECK_INSTRUCTIONS, inputOf(c), model)));
    } catch (err) {
      wrong = err instanceof Error ? err.message : "failed";
    }
    if (!wrong) passed += 1;
    console.log(`${wrong ? "FAIL" : "ok  "} ${c.id}${wrong ? `: ${wrong}` : ""}`);
  }
  console.log(`${model}: ${passed} of ${cases.length}`);
  return passed === cases.length;
}

const passed = mode === "pick" ? await pickEval() : mode === "send" ? await sendEval() : await startEval();
process.exitCode = passed ? 0 : 1;

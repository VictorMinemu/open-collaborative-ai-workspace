import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseStartVerdict } from "../../modules/ai-chat/start-check";
import {
  SEND_CHECK_INSTRUCTIONS,
  START_CHECK_INSTRUCTIONS,
} from "../../modules/ai-chat/start-check-instructions";
import { gradeStart, inputOf, START_CASES } from "./cases";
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
 *   OCW_EVAL_CONFIRM=subscription pnpm --filter @ocw/api eval:send-check [model] [case ids...]
 */

function ask(instructions: string, input: unknown, model: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "ocw-start-check-eval-"));
  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      "claude",
      [
        ...["-p", "--model", model, "--system-prompt", instructions],
        ...["--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence"],
      ],
      { cwd: dir, stdio: ["pipe", "pipe", "ignore"], timeout: 120_000 },
    );
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`claude ended with ${code}`))));
    child.stdin.end(JSON.stringify(input));
  }).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const args = process.argv.slice(2);
const send = args[0] === "send";
const [model = "haiku", ...only] = send ? args.slice(1) : args;
if (process.env.OCW_EVAL_CONFIRM !== "subscription") {
  console.error(
    `Usage: OCW_EVAL_CONFIRM=subscription pnpm --filter @ocw/api eval:${send ? "send" : "start"}-check [model] [case ids...]`,
  );
  process.exit(2);
}
const picked = <T extends { id: string }>(all: readonly T[]) =>
  all.filter((c) => only.length === 0 || only.includes(c.id));

async function sendEval() {
  const cases = picked(SEND_CASES);
  const clear = cases.filter((c) => c.missing.length === 0).length;
  let wrongSends = 0;
  let cards = 0;
  for (const c of cases) {
    let line: string;
    try {
      // Read as the API reads it: an answer it cannot parse is no answer, and the card decides.
      const verdict = parseStartVerdict(await ask(SEND_CHECK_INSTRUCTIONS, sendInputOf(c), model), "send");
      const graded = gradeSend(c, verdict ?? { verdict: "unclear", missing: ["unchecked"] });
      if (graded.wrong) wrongSends += 1;
      if (graded.card) cards += 1;
      line = graded.wrong
        ? "FAIL sent what nobody asked for"
        : graded.card
          ? `card ${verdict ? verdict.missing.join(", ") : "unparsed"}`
          : `ok${graded.unnamed.length ? ` (did not name ${graded.unnamed.join(", ")})` : ""}`;
    } catch (err) {
      if (c.missing.length === 0) cards += 1;
      line = `card ${err instanceof Error ? err.message : "failed"}`;
    }
    console.log(`${line.padEnd(40)} ${c.id}`);
  }
  console.log(
    `${model}: ${wrongSends} wrong sends of ${cases.length}; ${cards} of ${clear} clear requests on a card`,
  );
  return wrongSends === 0;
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

process.exitCode = (send ? await sendEval() : await startEval()) ? 0 : 1;

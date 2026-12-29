import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { START_CHECK_INSTRUCTIONS } from "../../modules/ai-chat/start-check-instructions";
import { gradeStart, inputOf, START_CASES, type StartCase } from "./cases";

/**
 * The opt-in evaluation of ADR-0181's judge with its production instructions. It uses the Claude Code CLI the developer
 * is already signed in to, so it needs no key, and it runs no tool. Never part of `test`.
 *
 *   OCW_EVAL_CONFIRM=subscription pnpm --filter @ocw/api eval:start-check [model] [case ids...]
 */

function ask(c: StartCase, model: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "ocw-start-check-eval-"));
  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      "claude",
      [
        ...["-p", "--model", model, "--system-prompt", START_CHECK_INSTRUCTIONS],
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
    child.stdin.end(JSON.stringify(inputOf(c)));
  }).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const [model = "haiku", ...only] = process.argv.slice(2);
if (process.env.OCW_EVAL_CONFIRM !== "subscription") {
  console.error(
    "Usage: OCW_EVAL_CONFIRM=subscription pnpm --filter @ocw/api eval:start-check [model] [case ids...]",
  );
  process.exit(2);
}
const cases = START_CASES.filter((c) => only.length === 0 || only.includes(c.id));
let passed = 0;
for (const c of cases) {
  let wrong: string | null;
  try {
    wrong = gradeStart(c, JSON.parse(await ask(c, model)));
  } catch (err) {
    wrong = err instanceof Error ? err.message : "failed";
  }
  if (!wrong) passed += 1;
  console.log(`${wrong ? "FAIL" : "ok  "} ${c.id}${wrong ? `: ${wrong}` : ""}`);
}
console.log(`${model}: ${passed} of ${cases.length}`);
process.exitCode = passed === cases.length ? 0 : 1;

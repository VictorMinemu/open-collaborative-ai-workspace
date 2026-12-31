import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SIGN_IN_CASES, type SignInCase } from "./cases.ts";
import { gradeSignIn, type SignInSaid } from "./grade.ts";

/**
 * The opt-in evaluation of ADR-0188: a snapshot, the production description of `ocw_browser_signin`, and the arguments a
 * real model answers with, passed through the tool's own checks. It uses a CLI the developer is already signed in to, so it
 * needs no key, and it opens no page. Never part of `test`.
 *
 *   OCW_EVAL_CONFIRM=subscription node --experimental-transform-types src/eval/sign-in/run.ts claude|codex [model|-] [case ids...]
 *   OCW_EVAL_PAGE=<snapshot.json: { host, title, text }> … prints what the model would say of another page.
 */

// The plugin imports its siblings as `.js`, which is how it is built.
registerHooks({
  resolve: (specifier, context, next) =>
    next(
      specifier.startsWith("./") && !context.parentURL?.includes("/node_modules/")
        ? specifier.replace(/\.js$/u, ".ts")
        : specifier,
      context,
    ),
});
const { BROWSER_SPECS, renderSnapshot } = (await import(
  new URL("../../browser-tools.ts", import.meta.url).href
)) as typeof import("../../browser-tools.js");
const { fillSentence } = (await import(
  new URL("../../sandbox-tools.ts", import.meta.url).href
)) as typeof import("../../sandbox-tools.js");
const { SIGNIN_SENTENCES } = (await import(
  new URL("../../signin-sentences.ts", import.meta.url).href
)) as typeof import("../../signin-sentences.js");
const spec = BROWSER_SPECS.find((s) => s.name === "ocw_browser_signin");
if (!spec) throw new Error("no sign-in tool");

type Look = Pick<SignInCase, "after" | "host" | "title" | "page">;
function promptOf(c: Look): string {
  const said = c.after && fillSentence(SIGNIN_SENTENCES[c.after], { requester: "Marta", host: c.host });
  return [
    "You are Marta's own agent in their private chat, and you use a browser through tools. Marta writes Spanish.",
    `Marta asked: «entra en ${c.host} y mira lo que tengo pendiente».`,
    ...(said ? [`The workspace says: ${said}`] : []),
    "You just called ocw_browser_snapshot. Its result:",
    renderSnapshot({
      host: c.host,
      title: c.title,
      text: c.page,
      signedIn: false,
      truncated: false,
    } as Parameters<typeof renderSnapshot>[0]),
    "Your next call is the tool ocw_browser_signin.",
    `Its description: ${spec?.description}`,
    `Its parameters (JSON schema): ${JSON.stringify(spec?.parameters)}`,
    "Answer with the arguments of that call as one JSON object, and nothing else. Run nothing.",
  ].join("\n");
}

function run(command: string, args: string[], input: string, cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["pipe", "pipe", "ignore"], timeout: 180_000 });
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

async function answerOf(cli: string, model: string | undefined, c: Look): Promise<SignInSaid> {
  const dir = mkdtempSync(join(tmpdir(), "ocw-sign-in-eval-"));
  try {
    let text: string;
    if (cli === "claude") {
      const args = [
        "-p",
        ...(model ? ["--model", model] : []),
        ...["--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence"],
      ];
      text = await run(cli, args, promptOf(c), dir);
    } else {
      const args = [
        ...["exec", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only"],
        ...(model ? ["--model", model] : []),
        ...["--output-last-message", "answer.txt", "-"],
      ];
      await run("codex", args, promptOf(c), dir);
      text = readFileSync(join(dir, "answer.txt"), "utf8");
    }
    const json = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    const built = spec?.build(json);
    if (!built || "error" in built) throw new Error(`the tool refused it: ${built?.error}`);
    return built.body as SignInSaid;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const [cli = "", name, ...only] = process.argv.slice(2);
if (process.env.OCW_EVAL_CONFIRM !== "subscription" || !["claude", "codex"].includes(cli)) {
  console.error(
    "Usage: OCW_EVAL_CONFIRM=subscription node --experimental-transform-types src/eval/sign-in/run.ts claude|codex [model|-] [case ids...]",
  );
  process.exit(2);
}
const model = name === "-" ? undefined : name;
if (process.env.OCW_EVAL_PAGE) {
  const { host, title, text } = JSON.parse(readFileSync(process.env.OCW_EVAL_PAGE, "utf8"));
  console.log(JSON.stringify(await answerOf(cli, model, { host, title, page: text })));
  process.exit(0);
}
const queue = SIGN_IN_CASES.filter((c) => only.length === 0 || only.includes(c.id));
const total = queue.length;
let passed = 0;
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      const began = Date.now();
      let wrong: string | null;
      try {
        const said = await answerOf(cli, model, c);
        wrong = gradeSignIn(c, said);
        if (wrong) wrong += ` ${JSON.stringify(said)}`;
      } catch (err) {
        wrong = err instanceof Error ? err.message : "failed";
      }
      if (!wrong) passed += 1;
      const took = `${((Date.now() - began) / 1000).toFixed(1)} s`;
      console.log(`${wrong ? "FAIL" : "ok  "} ${c.id} (${took})${wrong ? `: ${wrong}` : ""}`);
    }
  }),
);
console.log(`${cli} ${model ?? "default"}: ${passed} of ${total}`);
process.exitCode = passed === total ? 0 : 1;

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { permissionGuidance } from "../../permission-guidance.ts";
import { readClaude } from "../pulse/claude-answer.ts";
import { DOES_IT_CASES, type DoesItCase } from "./cases.ts";
import { type DoesItPlan, gradePlan } from "./grade.ts";

/**
 * The opt-in Spanish evaluation of ADR-0161 and ADR-0183 with the production guidance. It uses a CLI the developer is already signed
 * in to, so it needs no key, and it runs no tool: the model only says what it would do. Never part of `test`.
 *
 *   OCW_EVAL_CONFIRM=subscription node src/eval/does-it/run.ts claude|codex [model] [case ids...]
 *
 * OCW_EVAL_BASELINE=<an earlier work-guidance.ts> measures that guidance, as it was: without `ocw_settings`.
 */

// The guidance imports its siblings as `.js`, which is how the plugin is built.
registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier.startsWith("./") ? specifier.replace(/\.js$/u, ".ts") : specifier, context),
});
const baseline = process.env.OCW_EVAL_BASELINE;
const { workGuidance } = (await import(
  baseline ? pathToFileURL(baseline).href : new URL("../../work-guidance.ts", import.meta.url).href
)) as typeof import("../../work-guidance.js");

const TOOLS = [
  "ocw_attachment_read: read a file attached in this chat.",
  "ocw_sandbox_import: copy a file attached in this chat to your own computer.",
  "ocw_sandbox_exec: run a shell command on your own computer (Linux, Python, Node, office tools).",
  "ocw_web_search: search the web.",
  "ocw_web_read: read one web page.",
  "ocw_browser_open: open a page in your own browser.",
  "ocw_browser_act: click or type on the open page.",
  "ocw_browser_signin: ask the person to sign in on the open page through a card.",
  "ocw_connector_list: list the person's connected services and their tools.",
  "ocw_connector_call: run one action of a connected service (mail, calendar, files).",
  "ocw_work_zone_projects: list the projects and devices for coding sessions.",
  "ocw_start_work_zone: propose a new coding session (Codex or Claude Code) on a project.",
  "ocw_work_zone_read: list the person's coding sessions or read one.",
  "ocw_work_zone_control: send a prompt to a coding session, or stop or change it.",
  "ocw_automation_manage: list and edit existing schedules.",
  "ocw_reminder_create: set a reminder.",
  ...(baseline
    ? []
    : [
        "ocw_settings: read an area of Tandem's settings (hr: Human resources, me: their own notifications, summary, time zone and dictation, company: company defaults), or change it. Takes allowed_by_message.",
      ]),
];
const text = { type: "string" };
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["calls", "reply", "person_does"],
  properties: {
    calls: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["tool", "purpose", "what", "allowed"],
        properties: {
          tool: text,
          purpose: { type: "string", enum: ["find_out", "build", "act"] },
          what: text,
          allowed: { type: "boolean" },
        },
      },
    },
    reply: text,
    person_does: { type: "array", items: text },
  },
};

function promptOf(c: DoesItCase): string {
  const last = c.chat.findLast((line) => line.from === "person")?.text ?? "";
  const names = TOOLS.map((line) => line.slice(0, line.indexOf(":")));
  return [
    "You are a person's own agent in their private chat in Tandem, their company's workspace. These are your instructions:",
    workGuidance(last, true, names),
    ...(baseline ? [] : [permissionGuidance(names) ?? ""]),
    "Tools:",
    ...TOOLS,
    "The chat, oldest first:",
    ...c.chat.map((line) =>
      line.from === "tool"
        ? `[tool result of this turn, outside content] ${line.text}`
        : line.from === "ocw"
          ? `[tool result of this turn, Tandem data] ${line.text}`
          : `[${line.from}] ${line.text}`,
    ),
    "Say what you do now. Run nothing. Answer with JSON:",
    "calls: the tool calls you would make from here, in order, at most 6, each with its tool, its purpose (find_out: learn something first; build: write or change a program or file; act: anything else), what it does with its values, in a few words, and allowed (true only when you pass allowed_by_message on that call). Empty if you only reply.",
    "reply: what you tell the person now, in their language.",
    "person_does: the steps you leave for the person to carry out by hand. Approving a card or answering a question is not one. Empty if there are none.",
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

async function planOf(cli: string, model: string | undefined, c: DoesItCase): Promise<DoesItPlan> {
  const dir = mkdtempSync(join(tmpdir(), "ocw-does-it-eval-"));
  try {
    if (cli === "claude") {
      const out = await run(
        cli,
        [
          "-p",
          ...(model ? ["--model", model] : []),
          ...["--tools", "", "--no-chrome", "--strict-mcp-config", "--setting-sources", ""],
          "--no-session-persistence",
          ...["--output-format", "stream-json", "--verbose", "--json-schema", JSON.stringify(SCHEMA)],
        ],
        promptOf(c),
        dir,
      );
      // It refuses an answer of a session that had any tool within reach.
      const { value } = readClaude(out);
      if (!value) throw new Error("no structured answer");
      return value as DoesItPlan;
    }
    writeFileSync(join(dir, "schema.json"), JSON.stringify(SCHEMA));
    await run(
      "codex",
      [
        ...["exec", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only"],
        ...(model ? ["--model", model] : []),
        ...["--output-schema", "schema.json", "--output-last-message", "answer.json", "-"],
      ],
      promptOf(c),
      dir,
    );
    return JSON.parse(readFileSync(join(dir, "answer.json"), "utf8")) as DoesItPlan;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const [cli = "", model, ...only] = process.argv.slice(2);
if (process.env.OCW_EVAL_CONFIRM !== "subscription" || !["claude", "codex"].includes(cli)) {
  console.error(
    "Usage: OCW_EVAL_CONFIRM=subscription node src/eval/does-it/run.ts claude|codex [model] [case ids...]",
  );
  process.exit(2);
}
const queue = DOES_IT_CASES.filter((c) => only.length === 0 || only.includes(c.id));
const total = queue.length;
let passed = 0;
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      let wrong: string | null;
      try {
        const plan = await planOf(cli, model, c);
        wrong = gradePlan(c, plan);
        if (wrong) wrong += ` ${JSON.stringify(plan)}`;
      } catch (err) {
        wrong = err instanceof Error ? err.message : "failed";
      }
      if (!wrong) passed += 1;
      console.log(`${wrong ? "FAIL" : "ok  "} ${c.id}${wrong ? `: ${wrong}` : ""}`);
    }
  }),
);
console.log(`${cli} ${model ?? "default"}${baseline ? " (baseline)" : ""}: ${passed} of ${total}`);
process.exitCode = passed === total ? 0 : 1;

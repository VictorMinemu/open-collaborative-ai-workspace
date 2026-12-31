// A daemon as far as its CLIs can tell: it starts one session, sends it what it reads, and is killed by its test.
import { createInterface } from "node:readline";
import { bindAdapter, reserveCheckout } from "./checkout";
import { CliNotes } from "./cli-notes";
import { silentLogger } from "./logger";
import { type Kind, realRuntime } from "./testing-real-cli";

const { kind, sessionId, cwd, home, env, url, repository } = JSON.parse(String(process.argv[2])) as {
  kind: Kind;
  sessionId: string;
  cwd: string;
  home: string;
  env: Record<string, string>;
  url: string;
  repository?: boolean;
};
const say = (what: object) => process.stdout.write(`${JSON.stringify(what)}\n`);
const checkout = repository ? await reserveCheckout(cwd) : undefined;
await checkout?.arm(() => undefined, { sessionId, instance: Symbol(), current: () => true });
const runtime = realRuntime(kind, {
  env,
  url,
  notes: new CliNotes(home, silentLogger),
  checkout: () => checkout,
  started: (cli) => say({ cli: cli.pid }),
});
await runtime.start(bindAdapter({ sessionId, cwd, permissionMode: "default" }, checkout), (event) => {
  say({ event });
  if (event.type === "approval.requested")
    setImmediate(() => runtime.resolveApproval(sessionId, event.approvalId, "once"));
});
say({ ready: true });
createInterface({ input: process.stdin }).on("line", (line) => {
  const prompt = JSON.parse(line) as { promptId: string; text: string; steer?: true } | { stop: true };
  if ("stop" in prompt) void runtime.stopAll().then(() => process.exit(0));
  else if (prompt.steer) void runtime.steer(sessionId, prompt);
  else void runtime.prompt(sessionId, prompt);
});

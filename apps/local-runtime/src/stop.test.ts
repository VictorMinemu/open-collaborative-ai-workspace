import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { BACKGROUND_ENDED_MESSAGE, MESSAGE_SKIPPED_MESSAGE, type SessionEvent } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { bindAdapter, type CheckoutBinding, reserveCheckout } from "./checkout";
import { ClaudeCodeRuntime, type QueryFn } from "./claude/claude-runtime";
import { STOP_TIMES } from "./cli-run";
import { type AppServerProcess, CodexRuntime } from "./codex/codex-runtime";
import { makeOfflineDirs, offlineRecorderEnv } from "./fixtures/offline-env";
import { realClaudeCli } from "./testing-claude-cli";
import { CLI_MARK } from "./turn-processes";

/**
 * ADR-0203, asked of the real CLIs with a fake model: a stopped turn ends, nothing that it started is left, and what
 * earlier turns left in the background goes on. Claude Code comes with the pinned SDK. Codex is not a dependency: give
 * its binary in `OCW_TEST_CODEX_BIN` after changing its adapter or its version. Every case then also runs in a
 * repository, below the native supervisor.
 */
const codexBin = process.env.OCW_TEST_CODEX_BIN;
const TIMES = { ...STOP_TIMES, confirm: 3_000, term: 1_500, kill: 1_500 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let fake: Server;
let tmp = "";
beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "ocw-stop-")));
  // The fake numbers its answers only while it captures requests. Claude Code runs a command id once.
  process.env.FAKE_MODEL_CAPTURE_DIR = join(tmp, "requests");
  const { createFakeModelServer } = await import("../../../infra/fake-model/server.mjs");
  fake = createFakeModelServer({});
  await new Promise<void>((done) => fake.listen(0, "127.0.0.1", done));
});
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});
afterAll(async () => {
  fake.closeAllConnections();
  await new Promise((done) => fake.close(done));
  delete process.env.FAKE_MODEL_CAPTURE_DIR;
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).startsWith("Z");
  } catch {
    return false;
  }
};
const alive = (pids: number[]) => pids.some(running);
const holding = (word: string) =>
  execFileSync("ps", ["-Awwo", "pid=,command="], { encoding: "utf8", maxBuffer: 1 << 26 })
    .split("\n")
    .filter((line) => line.includes(word))
    .map((line) => Number.parseInt(line, 10));
async function until(what: string, done: () => boolean, ms = 20_000) {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error(`never: ${what}`);
    await sleep(20);
  }
}

/** The fake model, which can also keep a request waiting for ever. */
async function model() {
  const state = { silent: null as RegExp | null, asked: [] as string[] };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString();
      if (req.method === "POST" && /messages(\?|$)|responses/u.test(req.url ?? "")) {
        state.asked.push(body);
        if (state.silent?.test(body)) return;
      }
      const port = (fake.address() as AddressInfo).port;
      const headers = { ...req.headers, host: `127.0.0.1:${port}` };
      const up = httpRequest(
        { host: "127.0.0.1", port, path: req.url, method: req.method, headers },
        (from) => {
          res.writeHead(from.statusCode ?? 502, from.headers);
          from.pipe(res);
        },
      );
      up.on("error", () => res.destroy());
      up.end(Buffer.concat(chunks));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const codexArgs = (url: string) =>
  [
    'model_provider="ocw_fake"',
    'model_providers.ocw_fake.name="OCW fake"',
    `model_providers.ocw_fake.base_url="${url}/v1"`,
    'model_providers.ocw_fake.wire_api="responses"',
    'model_providers.ocw_fake.env_key="OCW_FAKE_MODEL_KEY"',
    'model="fake-model"',
    "features.plugins=false",
    "features.remote_plugin=false",
    "features.apps=false",
  ].flatMap((x) => ["-c", x]);

type Kind = "claude" | "codex";
/** `repository`: the CLI runs below the native supervisor, as in every Git repository. */
type Place = "folder" | "repository";
async function session(kind: Kind, place: Place = "folder") {
  const dir = mkdtempSync(join(tmp, "s-"));
  const front = await model();
  // Refuses an endpoint that is not on this computer, and any credential but the fake one.
  const offline = offlineRecorderEnv({ env: process.env, tmp: dir, fakeUrl: front.url });
  makeOfflineDirs(offline);
  const cwd = join(dir, "repo");
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q"], { cwd, env: offline });
  const clis: ChildProcess[] = [];
  let checkout: CheckoutBinding | undefined;
  const reserve = async () => {
    if (place === "folder") return;
    const lease = await reserveCheckout(cwd);
    await lease.arm(() => undefined, { sessionId: "s", instance: Symbol(), current: () => true });
    cleanups.push(() => lease.release());
    checkout = lease;
  };
  await reserve();
  const queryFn = ((p: Parameters<QueryFn>[0]) => {
    const { spawnClaudeCodeProcess: start, env } = p.options;
    return query({
      ...p,
      options: {
        ...p.options,
        env: { ...offline, [CLI_MARK]: env?.[CLI_MARK] },
        model: "fake-model",
        spawnClaudeCodeProcess: (request) => {
          const child = start!(request);
          clis.push(child as unknown as ChildProcess);
          return child;
        },
      },
    });
  }) as unknown as QueryFn;
  // The adapter reads what is saved in this process's own configuration.
  const configured = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = offline.CLAUDE_CONFIG_DIR;
  const runtime =
    kind === "claude"
      ? new ClaudeCodeRuntime({ claudePath: realClaudeCli(), queryFn, stopTimes: TIMES })
      : new CodexRuntime({
          codexPath: codexBin!,
          stopTimes: TIMES,
          spawnAppServer: ({ cwd: at, args, env }) => {
            const all = [...(args ?? ["app-server"]), ...codexArgs(front.url)];
            const own = { cwd: at, env: { ...offline, [CLI_MARK]: env[CLI_MARK] } };
            const child = checkout
              ? checkout.spawn({ command: codexBin!, args: all, ...own })
              : spawn(codexBin!, all, { ...own, stdio: ["pipe", "pipe", "pipe"] });
            clis.push(child);
            return child as unknown as AppServerProcess;
          },
        });
  const events: SessionEvent[] = [];
  const allow = { all: true };
  const pids: number[] = [];
  cleanups.push(async () => {
    for (const cli of clis)
      if (cli.exitCode === null && cli.pid && running(cli.pid)) process.kill(cli.pid, "SIGCONT");
    await runtime.stopAll();
    for (const pid of pids) if (running(pid)) process.kill(pid, "SIGKILL");
    if (configured === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = configured;
  });
  const sink = (event: SessionEvent) => {
    events.push(event);
    if (event.type === "approval.requested" && allow.all)
      setImmediate(() => runtime.resolveApproval("s", event.approvalId, "once"));
  };
  const start = (extra: { resumeRuntimeSessionId?: string } = {}, to = sink) =>
    runtime.start(bindAdapter({ sessionId: "s", cwd, permissionMode: "default", ...extra }, checkout), to);
  await start();
  /** The same conversation in a new process. */
  const resume = async () => {
    const told = events.find((e) => e.type === "session.started")!;
    await runtime.stop("s");
    await start({ resumeRuntimeSessionId: told.runtimeSessionId });
  };
  const end = (id: string) =>
    events.find((e) => e.type === "prompt.completed" && e.promptId === id) as
      | Extract<SessionEvent, { type: "prompt.completed" }>
      | undefined;
  const ended = async (id: string, ms?: number) => {
    await until("the turn's end", () => !!end(id), ms);
    return end(id)!;
  };
  const say = async (text: string) => {
    const promptId = randomUUID();
    await runtime.prompt("s", { promptId, text });
    return promptId;
  };
  /** A turn whose command stays; its processes are found by a word in their arguments (Codex lets it write no file). */
  const work = async (command: (word: string) => string, extra: object = {}) => {
    const word = `ocw-${randomUUID()}`;
    const cmd = command(word);
    const id = await say(call(kind, cmd, extra));
    let found: number[] = [];
    await until("the command", () => {
      found = holding(word);
      return found.length > 0;
    });
    pids.push(...found);
    return { id, pids: found };
  };
  /** The CLI's own process: the supervisor has it as its only child. 0 = not yet. */
  const pid = () => {
    const root = clis.at(-1)!.pid!;
    if (place === "folder") return root;
    const all = execFileSync("ps", ["-Ao", "pid=,ppid="], { encoding: "utf8" }).split("\n");
    return Number(
      all.map((line) => line.trim().split(/\s+/u)).find(([, parent]) => parent === String(root))?.[0] ?? 0,
    );
  };
  return { runtime, start, resume, pid, events, clis, front, allow, say, work, ended, end };
}

const call = (kind: Kind, cmd: string, extra: object = {}) =>
  kind === "claude"
    ? `[[call Bash ${JSON.stringify({ command: cmd, ...extra })}]]`
    : `[[call exec_command ${JSON.stringify({ cmd })}]]`;
const stay = (word: string) => `while :; do sleep 1; done # ${word}`;
/** Ignores every polite signal. */
const stubborn = (word: string) => `trap '' TERM INT HUP; while :; do sleep 1; done # ${word}`;
/** Detached for good, in a program whose environment the system shows. Only the detached one has the whole word. */
const server = (word: string) =>
  `node -e 'require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1e3)","${word.slice(0, 9)}"+"${word.slice(9)}"],{detached:true,stdio:"ignore"}).unref()'`;

const kinds: Kind[] = codexBin ? ["claude", "codex"] : ["claude"];
const places: Place[] = codexBin ? ["folder", "repository"] : ["folder"];
const cases = kinds.flatMap((kind) => places.map((place) => [kind, place] as const));
describe.skipIf(process.platform === "win32").each(cases)("Stop with the real %s in a %s", (kind, place) => {
  it("ends the running command before it ends the turn, and keeps what an earlier turn left", {
    timeout: 60_000,
  }, async () => {
    const s = await session(kind, place);
    const earlier = await s.work(server);
    expect(await s.ended(earlier.id)).not.toHaveProperty("interrupted");
    const { id, pids } = await s.work(stay);
    let aliveAtEnd: boolean | undefined;
    const watch = setInterval(() => {
      if (s.end(id) && aliveAtEnd === undefined) aliveAtEnd = alive(pids);
    }, 1);
    await s.runtime.interrupt("s");
    expect(await s.ended(id)).toMatchObject({ interrupted: true });
    await sleep(20);
    clearInterval(watch);
    expect(aliveAtEnd).toBe(false);
    expect(alive(earlier.pids)).toBe(true);
    // The same process answers the next message.
    expect(await s.ended(await s.say("And now?"))).not.toHaveProperty("interrupted");
    expect(s.clis).toHaveLength(1);
    expect(s.events.filter((e) => e.type === "session.error")).toEqual([]);
  });

  it("ends a command that ignores signals, and what the turn left in the background", {
    timeout: 60_000,
  }, async () => {
    const s = await session(kind, place);
    await s.ended(await s.say("Say hazel."));
    const back = await s.work((word) => `${server(word)}; sleep 60`);
    await s.runtime.interrupt("s");
    expect(await s.ended(back.id)).toMatchObject({ interrupted: true });
    expect(alive(back.pids)).toBe(false);
    // The fake asks for no command while the last thing it reads is a command's result.
    await s.ended(await s.say("Say hazel."));
    const { id, pids } = await s.work(stubborn);
    await s.runtime.interrupt("s");
    expect(await s.ended(id)).toMatchObject({ interrupted: true });
    expect(alive(pids)).toBe(false);
    expect(s.clis).toHaveLength(1);
  });

  it("leaves nothing of a first turn, and the conversation goes on", { timeout: 60_000 }, async () => {
    const s = await session(kind, place);
    const { id, pids } = await s.work((word) => `${stay(word)} # chestnut`);
    await s.runtime.interrupt("s");
    expect(await s.ended(id)).toMatchObject({ interrupted: true });
    expect(alive(pids)).toBe(false);
    expect(s.events.filter((e) => e.type === "session.error")).toEqual([]);
    expect(await s.ended(await s.say("And now?"))).not.toHaveProperty("interrupted");
    expect(s.front.state.asked.at(-1)).toContain("chestnut");
  });

  it("stops a message that is on its way, and never sends one that was not", {
    timeout: 60_000,
  }, async () => {
    const s = await session(kind, place);
    await s.ended(await s.say("Say hazel."));
    s.front.state.silent = /walnut/u;
    const after = await s.say("walnut one");
    await s.runtime.interrupt("s");
    expect(await s.ended(after)).toMatchObject({ interrupted: true });
    const promptId = randomUUID();
    const before = s.runtime.prompt("s", { promptId, text: "walnut two" });
    await s.runtime.interrupt("s");
    await before;
    expect(await s.ended(promptId)).toMatchObject({ interrupted: true });
    s.front.state.silent = null;
    expect(await s.ended(await s.say("And now?"))).not.toHaveProperty("interrupted");
    expect(s.front.state.asked.join()).not.toContain("walnut two");
  });

  it("closes a frozen CLI with all it had started, says so, and the next message goes on", {
    timeout: 60_000,
  }, async () => {
    const s = await session(kind, place);
    const earlier = await s.work(server);
    await s.ended(earlier.id);
    const { id, pids } = await s.work(stay);
    process.kill(s.pid(), "SIGSTOP");
    await s.runtime.interrupt("s");
    expect(s.end(id)).toBeUndefined();
    expect(await s.ended(id)).toMatchObject({ interrupted: true });
    expect([alive(pids), alive(earlier.pids)]).toEqual([false, false]);
    expect(s.events).toContainEqual({ type: "session.error", message: BACKGROUND_ENDED_MESSAGE });
    expect(await s.ended(await s.say("And now?"))).not.toHaveProperty("interrupted");
    expect(s.clis).toHaveLength(2);
  });

  it("does not wait any longer when Stop is pressed again", { timeout: 60_000 }, async () => {
    const s = await session(kind, place);
    await s.ended(await s.say("Say hazel."));
    const { id } = await s.work(stay);
    process.kill(s.pid(), "SIGSTOP");
    await s.runtime.interrupt("s");
    const pressed = Date.now();
    await s.runtime.interrupt("s");
    await s.ended(id);
    // SIGTERM waits in a frozen process: what is left is the time until SIGKILL.
    expect(Date.now() - pressed).toBeLessThan(TIMES.confirm);
  });

  it("closes a session whose CLI is frozen, with what the turn had started", {
    timeout: 60_000,
  }, async () => {
    const s = await session(kind, place);
    await s.ended(await s.say("Say hazel."));
    const { id, pids } = await s.work(stay);
    process.kill(s.pid(), "SIGSTOP");
    const from = Date.now();
    await s.runtime.stop("s");
    expect(Date.now() - from).toBeLessThan(9_000);
    expect(s.end(id)).toMatchObject({ interrupted: true });
    expect(alive(pids)).toBe(false);
  });

  it.each(["Stop", "close"])(
    "asks the model nothing more when a command waits for permission: %s",
    {
      timeout: 60_000,
    },
    async (how) => {
      const s = await session(kind, place);
      await s.ended(await s.say("Say hazel."));
      s.allow.all = false;
      const id = await s.say(call(kind, stay("never")));
      await until("the question", () => s.events.some((e) => e.type === "approval.requested"));
      const asked = s.front.state.asked.length;
      if (how === "Stop") await s.runtime.interrupt("s");
      else await s.runtime.stop("s");
      expect(await s.ended(id)).toMatchObject({ interrupted: true });
      await sleep(1_500);
      expect(s.front.state.asked).toHaveLength(asked);
    },
  );

  it("starts nothing by itself when what a stopped turn left in the background ends", {
    timeout: 60_000,
  }, async () => {
    const s = await session(kind, place);
    await s.ended(await s.say("Say hazel."));
    s.front.state.silent = /tool_result|function_call_output/u;
    const { id, pids } = await s.work(stay, { run_in_background: true });
    await sleep(500);
    await s.runtime.interrupt("s");
    expect(await s.ended(id)).toMatchObject({ interrupted: true });
    expect(alive(pids)).toBe(false);
    s.front.state.silent = null;
    const asked = s.front.state.asked.length;
    await sleep(3_000);
    expect(s.front.state.asked).toHaveLength(asked);
    expect(await s.ended(await s.say("And now?"))).not.toHaveProperty("interrupted");
    expect(s.events.filter((e) => e.type === "prompt.completed")).toHaveLength(3);
  });

  it.each(["its session closes", "the daemon ends"])(
    "ends a start that waits for a CLI that does not answer when %s",
    { timeout: 60_000 },
    async (why) => {
      const s = await session(kind, place);
      await s.ended(await s.say("Say hazel."));
      const resumeRuntimeSessionId = s.events.flatMap((e) =>
        e.type === "session.started" && e.runtimeSessionId ? [e.runtimeSessionId] : [],
      )[0]!;
      await s.runtime.stop("s");
      const before = s.clis.length;
      const starting = s.start({ resumeRuntimeSessionId }, () => {});
      starting.catch(() => {});
      await until("the process", () => s.clis.length > before);
      let pid = 0;
      await until("the CLI", () => {
        pid = s.pid();
        return pid > 0;
      });
      process.kill(pid, "SIGSTOP");
      await sleep(500);
      const from = Date.now();
      await (why === "the daemon ends" ? s.runtime.stopAll() : s.runtime.stop("s"));
      await expect(starting).rejects.toThrow();
      expect(Date.now() - from).toBeLessThan(3_000);
      expect(running(pid)).toBe(false);
    },
  );
});

it.each(["in the same process", "in a resumed one"])(
  "a message that the real Claude Code skips %s ends its turn with a reason, and the next one runs",
  { timeout: 60_000 },
  async (where) => {
    const s = await session("claude");
    const promptId = randomUUID();
    await s.runtime.prompt("s", { promptId, text: "Say hazel." });
    await s.ended(promptId);
    if (where === "in a resumed one") await s.resume();
    const asked = s.front.state.asked.length;
    // It drops a second message with an id that it has already had. The platform never repeats one.
    await s.runtime.prompt("s", { promptId, text: "Say walnut." });
    await until("both ends", () => s.events.filter((e) => e.type === "prompt.completed").length === 2);
    expect(s.events.findLast((e) => e.type === "prompt.completed")).toMatchObject({
      promptId,
      isError: true,
    });
    expect(s.events).toContainEqual({ type: "session.error", message: MESSAGE_SKIPPED_MESSAGE });
    expect(s.front.state.asked).toHaveLength(asked);
    expect(await s.ended(await s.say("And now?"))).not.toMatchObject({ isError: true });
  },
);

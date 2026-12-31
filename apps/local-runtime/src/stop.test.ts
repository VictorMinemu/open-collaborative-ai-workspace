import { type ChildProcess, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_ENDED_MESSAGE, MESSAGE_SKIPPED_MESSAGE, type SessionEvent } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { bindAdapter, type CheckoutBinding, reserveCheckout } from "./checkout";
import { CliNotes } from "./cli-notes";
import { makeOfflineDirs, offlineRecorderEnv } from "./fixtures/offline-env";
import { silentLogger } from "./logger";
import { codexBin, type Kind, realRuntime, TIMES } from "./testing-real-cli";
import {
  alive,
  call,
  cleanups,
  holding,
  model,
  running,
  server,
  stay,
  stubborn,
  tmp,
  until,
} from "./testing-real-model";
import { terminalAt } from "./testing-terminal";

/**
 * ADR-0207, asked of the real CLIs with a fake model: a stopped turn ends, nothing that it started is left, and what
 * earlier turns left in the background goes on. Claude Code comes with the pinned SDK. Codex is not a dependency: give
 * its binary in `OCW_TEST_CODEX_BIN` after changing its adapter or its version. Every case then also runs in a
 * repository, below the native supervisor.
 */
process.env.FAKE_MODEL_CAPTURE_DIR = join(tmp, "requests");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  // The adapter reads what is saved in this process's own configuration.
  const configured = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = offline.CLAUDE_CONFIG_DIR;
  const notes = new CliNotes(join(dir, "home"), silentLogger);
  const runtime = realRuntime(kind, {
    env: offline,
    url: front.url,
    notes,
    checkout: () => checkout,
    started: (cli) => clis.push(cli),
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
  return {
    runtime,
    notes,
    home: join(dir, "home"),
    cwd,
    start,
    resume,
    pid,
    events,
    clis,
    front,
    allow,
    say,
    work,
    ended,
    end,
  };
}

/** A turn that ends and leaves a server running. On Linux, Codex ends by itself what a command leaves behind. */
async function background(s: Awaited<ReturnType<typeof session>>, kind: Kind): Promise<number[]> {
  const leaves = kind === "claude" || process.platform !== "linux";
  const { id, pids } = leaves ? await s.work(server) : { id: await s.say("Say hazel."), pids: [] };
  expect(await s.ended(id)).not.toHaveProperty("interrupted");
  return pids;
}

const kinds: Kind[] = codexBin ? ["claude", "codex"] : ["claude"];
const places: Place[] = codexBin ? ["folder", "repository"] : ["folder"];
const cases = kinds.flatMap((kind) => places.map((place) => [kind, place] as const));
describe.skipIf(process.platform === "win32").each(cases)("Stop with the real %s in a %s", (kind, place) => {
  it("ends the running command before it ends the turn, and keeps what an earlier turn left", {
    timeout: 60_000,
  }, async () => {
    const s = await session(kind, place);
    const earlier = await background(s, kind);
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
    expect(earlier.every(running)).toBe(true);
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
    const earlier = await background(s, kind);
    const { id, pids } = await s.work(stay);
    process.kill(s.pid(), "SIGSTOP");
    await s.runtime.interrupt("s");
    expect(s.end(id)).toBeUndefined();
    expect(await s.ended(id)).toMatchObject({ interrupted: true });
    expect(alive([...pids, ...earlier])).toBe(false);
    expect(s.events).toContainEqual({ type: "session.error", message: BACKGROUND_ENDED_MESSAGE });
    expect(await s.ended(await s.say("And now?"))).not.toHaveProperty("interrupted");
    expect(s.clis).toHaveLength(2);
  });

  it("ends the running command when the CLI dies by itself, and keeps what an earlier turn left (ADR-0209)", {
    timeout: 60_000,
  }, async () => {
    const s = await session(kind, place);
    const earlier = await background(s, kind);
    const { id, pids } = await s.work(stay);
    // Its processes are written down a moment after the command was announced.
    await sleep(600);
    process.kill(s.pid(), "SIGKILL");
    expect(await s.ended(id)).toMatchObject({ isError: true });
    expect(alive(pids)).toBe(false);
    // The supervisor of a repository holds it until nothing of the CLI runs, so there all of it ends, and it is said.
    expect(earlier.some(running)).toBe(place === "folder" && earlier.length > 0);
    const told = s.events.some((e) => e.type === "session.error" && e.message === BACKGROUND_ENDED_MESSAGE);
    expect(told).toBe(place === "repository");
    expect(s.events.at(-1)).toMatchObject({ type: "session.state", status: "failed" });
    expect(await s.notes.admit("s", s.home)).toBe("gone");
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

/**
 * With what a steer moved to the background and the turns that Claude Code begins by itself (ADR-0202). A message goes
 * unread only in a turn of its own, which a background command begins when it ends.
 */
describe.skipIf(process.platform === "win32")("Stop, steers and Claude Code's own turns", () => {
  type Real = Awaited<ReturnType<typeof session>>;
  const completions = (s: Real, id: string) =>
    s.events.filter((e) => e.type === "prompt.completed" && e.promptId === id);
  const errors = (s: Real) => s.events.filter((e) => e.type === "session.error");
  /** A turn whose command a steer moves to the background; the model has read the steer and does not answer yet. */
  async function moved(s: Real) {
    const { id, pids } = await s.work(stay);
    s.front.state.silent = /hazelnut/u;
    const steer = randomUUID();
    await s.runtime.steer("s", { promptId: steer, text: "hazelnut" });
    await until("the steer at the model", () => !!s.front.state.asked.at(-1)?.includes("hazelnut"));
    expect(alive(pids)).toBe(true);
    return { id, pids, steer };
  }
  /** Whether the note that outlives this daemon says that a turn is at work (ADR-0209). */
  const atWork = (s: Real) => {
    const runs = join(s.home, "runs");
    const [name] = readdirSync(runs).filter((file) => file.endsWith(".json"));
    return JSON.parse(readFileSync(join(runs, name!), "utf8")).before !== null;
  };
  /** Claude Code works on a turn of its own, whose answer the model holds back. */
  async function ownTurn(s: Real) {
    await s.ended(await s.say(call("claude", "sleep 1", { run_in_background: true })));
    s.front.state.silent = /./u;
    const asked = s.front.state.asked.length;
    await until("its own turn", () => s.front.state.asked.length > asked);
  }

  it("ends a command that a steer moved, and keeps what an earlier turn left", {
    timeout: 60_000,
  }, async () => {
    const s = await session("claude");
    const earlier = await background(s, "claude");
    const { id, pids, steer } = await moved(s);
    await s.runtime.interrupt("s");
    expect(await s.ended(id)).toMatchObject({ interrupted: true });
    expect(alive(pids)).toBe(false);
    expect(earlier.every(running)).toBe(true);
    expect(completions(s, steer)).toHaveLength(1);
    s.front.state.silent = null;
    expect(await s.ended(await s.say("And now?"))).not.toHaveProperty("interrupted");
    expect(s.clis).toHaveLength(1);
    expect(errors(s)).toEqual([]);
  });

  it("ends in a later turn a command that was moved before", { timeout: 60_000 }, async () => {
    const s = await session("claude");
    const earlier = await background(s, "claude");
    const { id, pids } = await moved(s);
    // The model answers the steer after all: the turn ends, and its command goes on.
    s.front.answer();
    expect(await s.ended(id)).not.toHaveProperty("interrupted");
    expect(alive(pids)).toBe(true);
    expect(s.runtime.activeTurns()).toBe(1);
    await sleep(300);
    expect(atWork(s)).toBe(true);
    s.front.state.silent = /walnut/u;
    const next = await s.say("walnut");
    await until("the message at the model", () => !!s.front.state.asked.at(-1)?.includes("walnut"));
    await s.runtime.interrupt("s");
    expect(await s.ended(next)).toMatchObject({ interrupted: true });
    expect(alive(pids)).toBe(false);
    expect(earlier.every(running)).toBe(true);
    expect(s.runtime.activeTurns()).toBe(0);
    await until("the note at rest", () => !atWork(s), 3_000);
    expect(errors(s)).toEqual([]);
  });

  // Two things may end such a message, in either order: its withdrawal and the end of the CLI's own turn.
  it("cancels once a message that Claude Code has not read, and takes the next one", {
    timeout: 60_000,
    repeats: 4,
  }, async () => {
    const s = await session("claude");
    await ownTurn(s);
    const unread = await s.say("walnut");
    await sleep(500);
    await s.runtime.interrupt("s");
    expect(await s.ended(unread)).toMatchObject({ interrupted: true });
    s.front.state.silent = null;
    expect(await s.ended(await s.say("And now?"))).not.toHaveProperty("interrupted");
    expect(completions(s, unread)).toHaveLength(1);
    expect(s.front.state.asked.join()).not.toContain("walnut");
    expect(errors(s)).toEqual([]);
  });

  it.each(["for the first time", "again, after it was taken back"])(
    "answers a message sent during such a turn %s: it neither waits for ever nor ends with that turn",
    { timeout: 60_000 },
    async (how) => {
      const s = await session("claude");
      await ownTurn(s);
      const id = randomUUID();
      if (how !== "for the first time") {
        // Claude Code never takes an id twice: a message that it gave back goes out under another one.
        await s.runtime.prompt("s", { promptId: id, text: "walnut" });
        await sleep(500);
        await s.runtime.interrupt("s");
        await s.ended(id);
        (s.runtime as unknown as { get(id: string): { withdrawn: Set<string> } }).get("s").withdrawn.add(id);
        s.front.state.silent = null;
        await ownTurn(s);
      }
      const before = completions(s, id).length;
      await s.runtime.prompt("s", { promptId: id, text: "walnut" });
      await sleep(500);
      const others = s.events.filter((e) => e.type === "prompt.completed").length;
      s.front.state.silent = /walnut/u;
      s.front.answer();
      await until("the end of its own turn", () => {
        return s.events.filter((e) => e.type === "prompt.completed").length > others;
      });
      expect(completions(s, id)).toHaveLength(before);
      await until("the message at the model", () => !!s.front.state.asked.at(-1)?.includes("walnut"));
      s.front.state.silent = null;
      s.front.answer();
      await until("its answer", () => completions(s, id).length === before + 1);
      expect(completions(s, id).at(-1)).not.toHaveProperty("isError");
      expect(errors(s)).toEqual([]);
    },
  );

  it("leaves the person's terminals alone, also when all of the CLI is closed (ADR-0203)", {
    timeout: 60_000,
  }, async () => {
    const s = await session("claude");
    const mine = await terminalAt(s.cwd);
    const first = await s.work(stay);
    await s.runtime.interrupt("s");
    await s.ended(first.id);
    const second = await s.work(stay);
    process.kill(s.pid(), "SIGSTOP");
    await s.runtime.interrupt("s");
    await s.ended(second.id);
    expect(alive([...first.pids, ...second.pids])).toBe(false);
    expect(mine.every(running)).toBe(true);
  });
});

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { SessionEvent } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { reserveCheckout } from "./checkout";
import { CliNotes } from "./cli-notes";
import { makeOfflineDirs, offlineRecorderEnv } from "./fixtures/offline-env";
import { silentLogger } from "./logger";
import { codexBin, type Kind, TIMES } from "./testing-real-cli";
import {
  alive,
  call,
  cleanups,
  holding,
  model,
  running,
  server,
  stay,
  tmp,
  until,
} from "./testing-real-model";
import { terminalAt } from "./testing-terminal";

/**
 * ADR-0209, asked of the real CLIs: in a folder without Git nobody but this daemon ends what a turn started. The daemon
 * here is a process of its own, so that it can die.
 */
process.env.FAKE_MODEL_CAPTURE_DIR = join(tmp, "requests");
const HOST = join(import.meta.dirname, "testing-session-host.ts");

async function daemon(kind: Kind, at?: { dir: string; cwd: string }, repository = false) {
  const dir = at?.dir ?? mkdtempSync(join(tmp, "o-"));
  const front = await model();
  const env = offlineRecorderEnv({ env: process.env, tmp: dir, fakeUrl: front.url });
  makeOfflineDirs(env);
  const cwd = at?.cwd ?? join(dir, "folder");
  const home = join(dir, "home");
  mkdirSync(cwd, { recursive: true });
  if (repository) execFileSync("git", ["init", "-q"], { cwd });
  const sessionId = randomUUID();
  const host = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      HOST,
      JSON.stringify({ kind, sessionId, cwd, home, env, url: front.url, repository }),
    ],
    { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR } },
  );
  const clis: number[] = [];
  const events: SessionEvent[] = [];
  let ready = false;
  createInterface({ input: host.stdout }).on("line", (line) => {
    const said = JSON.parse(line) as { cli?: number; event?: SessionEvent; ready?: boolean };
    if (said.cli) clis.push(said.cli);
    if (said.event) events.push(said.event);
    if (said.ready) ready = true;
  });
  const pids: number[] = [];
  cleanups.push(() => {
    host.kill("SIGKILL");
    for (const pid of [...clis, ...pids]) if (running(pid)) process.kill(pid, "SIGKILL");
  });
  await until("the session", () => ready, 30_000);
  const say = (text: string, how: { steer?: true } = {}) => {
    const promptId = randomUUID();
    host.stdin.write(`${JSON.stringify({ promptId, text, ...how })}\n`);
    return () => events.find((e) => e.type === "prompt.completed" && e.promptId === promptId);
  };
  const work = async (command: (word: string) => string) => {
    const word = `ocw-${randomUUID()}`;
    const end = say(call(kind, command(word)));
    let found: number[] = [];
    await until("the command", () => {
      found = holding(word);
      return found.length > 0;
    });
    pids.push(...found);
    return { pids: found, end };
  };
  const die = async () => {
    const gone = new Promise((done) => host.once("exit", done));
    host.kill("SIGKILL");
    await gone;
  };
  const stop = async () => {
    const gone = new Promise((done) => host.once("exit", done));
    host.stdin.write(`${JSON.stringify({ stop: true })}\n`);
    await gone;
  };
  const notes = () => (existsSync(join(home, "runs")) ? readdirSync(join(home, "runs")) : []);
  const next = () => new CliNotes(home, silentLogger, { times: { term: TIMES.term, kill: TIMES.kill } });
  return { dir, cwd, home, sessionId, clis, events, front, say, work, die, stop, notes, next };
}

/** A program of the person's own, started in the folder and held by nobody. */
async function own(cwd: string): Promise<number> {
  const word = `ocw-${randomUUID()}`;
  execFileSync("/bin/sh", ["-c", `nohup sh -c '${stay(word)}' >/dev/null 2>&1 &`], { cwd });
  let found: number[] = [];
  await until("the person's program", () => {
    found = holding(word);
    return found.length > 0;
  });
  cleanups.push(() => {
    for (const pid of found) if (running(pid)) process.kill(pid, "SIGKILL");
  });
  return found.at(-1)!;
}

const kinds: Kind[] = codexBin ? ["claude", "codex"] : ["claude"];
describe.skipIf(process.platform === "win32").each(kinds)(
  "what the real %s left when its daemon died",
  (kind) => {
    it("ends with the CLI before the session starts again; an earlier server and the person's program stay", {
      timeout: 90_000,
    }, async () => {
      const d = await daemon(kind);
      // On Linux, Codex ends by itself what a command leaves in the background.
      const leaves = kind === "claude" || process.platform !== "linux";
      const earlier = leaves ? await d.work(server) : { pids: [], end: d.say("Say hazel.") };
      await until("the first turn's end", () => !!earlier.end());
      const { pids } = await d.work(stay);
      await d.die();
      const mine = [await own(d.cwd), ...(await terminalAt(d.cwd))];
      const after = d.next();
      await after.sweep();
      expect(alive([...pids, ...d.clis])).toBe(false);
      expect(earlier.pids.every(running)).toBe(true);
      expect(mine.every(running)).toBe(true);
      expect(await after.admit(d.sessionId, d.cwd)).not.toBe("alive");
      // Said at most once.
      expect(await after.admit(d.sessionId, d.cwd)).toBe("gone");
      expect(d.notes()).toEqual([]);
    });

    it("stops a CLI that would go on asking the model, though nobody opens its session", {
      timeout: 90_000,
    }, async () => {
      const d = await daemon(kind);
      await d.work((word) => `for i in 1 2 3 4; do sleep 1; done # ${word}`);
      await d.die();
      await d.next().sweep();
      const asked = d.front.state.asked.length;
      await new Promise((r) => setTimeout(r, 6_000));
      expect(d.front.state.asked).toHaveLength(asked);
      expect(d.notes()).toEqual([]);
    });

    it("leaves the other session of the folder alone", { timeout: 90_000 }, async () => {
      const a = await daemon(kind);
      const b = await daemon(kind, { dir: mkdtempSync(join(tmp, "o-")), cwd: a.cwd });
      const [ofA, ofB] = [await a.work(stay), await b.work(stay)];
      await a.die();
      await a.next().sweep();
      expect(alive([...ofA.pids, ...a.clis])).toBe(false);
      expect(ofB.pids.every(running) && b.clis.every(running)).toBe(true);
    });

    it("leaves no note when the daemon stops in an orderly way, at rest or with a turn at work", {
      timeout: 90_000,
    }, async () => {
      const rest = await daemon(kind);
      const said = rest.say("Say hazel.");
      await until("the turn's end", () => !!said());
      expect(rest.notes()).toHaveLength(1);
      await rest.stop();
      expect(rest.notes()).toEqual([]);
      const busy = await daemon(kind);
      const { pids } = await busy.work(stay);
      await busy.stop();
      expect(busy.notes()).toEqual([]);
      expect(alive([...pids, ...busy.clis])).toBe(false);
    });
  },
);

// ADR-0210: the supervisor of a repository outlives its daemon, and holds the folder while anything of the CLI runs.
describe.skipIf(process.platform === "win32").each(kinds)(
  "a repository after the daemon of %s died",
  (kind) => {
    it("is free again, with nothing of the old agent at work and the person's program untouched", {
      timeout: 90_000,
    }, async () => {
      const d = await daemon(kind, undefined, true);
      const leaves = kind === "claude" || process.platform !== "linux";
      const earlier = leaves ? await d.work(server) : { pids: [], end: d.say("Say hazel.") };
      await until("the first turn's end", () => !!earlier.end());
      const { pids } = await d.work(stay);
      await d.die();
      const mine = await own(d.cwd);
      const after = d.next();
      await after.sweep();
      await after.ended(d.sessionId);
      const lease = await reserveCheckout(d.cwd);
      await lease.release();
      expect(alive([...pids, ...earlier.pids])).toBe(false);
      expect(running(mine)).toBe(true);
      expect(d.notes()).toEqual([]);
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "what Claude Code left with a command that a steer moved",
  () => {
    it.each(["while its turn runs", "after its turn"])(
      "ends when the daemon died %s",
      {
        timeout: 90_000,
      },
      async (when) => {
        const d = await daemon("claude");
        const earlier = await d.work(server);
        await until("the first turn's end", () => !!earlier.end());
        const { pids, end } = await d.work(stay);
        if (when === "while its turn runs") d.front.state.silent = /hazelnut/u;
        d.say("hazelnut", { steer: true });
        await until("the steer at the model", () => !!d.front.state.asked.at(-1)?.includes("hazelnut"));
        if (when === "after its turn") await until("the turn's end", () => !!end());
        // ADR-0202: the turn ended, its command did not.
        expect(alive(pids)).toBe(true);
        await d.die();
        await d.next().sweep();
        expect(alive([...pids, ...d.clis])).toBe(false);
        expect(earlier.pids.every(running)).toBe(true);
        expect(d.notes()).toEqual([]);
      },
    );
  },
);

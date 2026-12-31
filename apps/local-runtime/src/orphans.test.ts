import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { SessionEvent } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { CliNotes } from "./cli-notes";
import { makeOfflineDirs, offlineRecorderEnv } from "./fixtures/offline-env";
import { silentLogger } from "./logger";
import { codexBin, type Kind } from "./testing-real-cli";
import { alive, call, cleanups, holding, model, running, stay, tmp, until } from "./testing-real-model";

/**
 * ADR-0205, asked of the real CLIs: in a folder without Git nobody but the next daemon ends a CLI whose daemon died. The
 * daemon here is a process of its own, so that it can die.
 */
process.env.FAKE_MODEL_CAPTURE_DIR = join(tmp, "requests");
const HOST = join(import.meta.dirname, "testing-session-host.ts");

async function daemon(kind: Kind, folder?: string) {
  const dir = mkdtempSync(join(tmp, "o-"));
  const front = await model();
  const env = offlineRecorderEnv({ env: process.env, tmp: dir, fakeUrl: front.url });
  makeOfflineDirs(env);
  const cwd = folder ?? join(dir, "folder");
  const home = join(dir, "home");
  mkdirSync(cwd, { recursive: true });
  const sessionId = randomUUID();
  const host = spawn(
    process.execPath,
    ["--import", "tsx", HOST, JSON.stringify({ kind, sessionId, cwd, home, env, url: front.url })],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR },
      windowsHide: true,
    },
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
  const say = (text: string) => {
    const promptId = randomUUID();
    host.stdin.write(`${JSON.stringify({ promptId, text })}\n`);
    return () => events.find((e) => e.type === "prompt.completed" && e.promptId === promptId);
  };
  const work = async (command: (word: string) => string) => {
    const word = `ocw-${randomUUID()}`;
    say(call(kind, command(word)));
    let found: number[] = [];
    await until("the command", () => {
      found = holding(word);
      return found.length > 0;
    });
    pids.push(...found);
    return found;
  };
  const gone = new Promise((done) => host.once("exit", done));
  const die = () => {
    host.kill("SIGKILL");
    return gone;
  };
  const stop = () => {
    host.stdin.write(`${JSON.stringify({ stop: true })}\n`);
    return gone;
  };
  const notes = () => (existsSync(join(home, "runs")) ? readdirSync(join(home, "runs")) : []);
  return { cwd, sessionId, clis, front, say, work, die, stop, notes, next: new CliNotes(home, silentLogger) };
}

const kinds: Kind[] = codexBin ? ["claude", "codex"] : ["claude"];
describe.skipIf(process.platform === "win32").each(kinds)("a real %s whose daemon died", (kind) => {
  it("ends before any session starts, and asks the model nothing more", { timeout: 90_000 }, async () => {
    const d = await daemon(kind);
    // It would go on with the model four seconds later.
    const pids = await d.work((word) => `for i in 1 2 3 4; do sleep 1; done # ${word}`);
    await d.die();
    await d.next.sweep();
    expect(alive(d.clis)).toBe(false);
    if (kind === "claude") expect(alive(pids)).toBe(false);
    const asked = d.front.state.asked.length;
    await new Promise((r) => setTimeout(r, 6_000));
    expect(d.front.state.asked).toHaveLength(asked);
    expect(d.notes()).toEqual([]);
  });

  it("leaves the other session of the folder alone", { timeout: 90_000 }, async () => {
    const a = await daemon(kind);
    const b = await daemon(kind, a.cwd);
    await a.work(stay);
    const ofB = await b.work(stay);
    await a.die();
    await a.next.sweep();
    expect(alive(a.clis)).toBe(false);
    expect(ofB.every(running) && b.clis.every(running)).toBe(true);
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
    await busy.work(stay);
    await busy.stop();
    expect(busy.notes()).toEqual([]);
    expect(alive(busy.clis)).toBe(false);
  });
});

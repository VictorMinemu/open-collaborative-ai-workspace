import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { type Json, type Lab, running, startLab } from "../../testing-real-computer";

/**
 * ADR-0210, the promise to a person: close the app or the computer, open it again, and every session is where it was. The
 * real API, daemon and Claude Code, with a day's work open: a parent and its children, several sessions of one
 * repository, a folder without Git, turns at work, messages that wait and sessions with nothing to do.
 */

let lab: Lab;
beforeAll(async () => {
  lab = await startLab();
}, 180_000);
afterEach(() => lab.endComputers());
afterAll(() => lab?.stop());

type Computer = ReturnType<Lab["computer"]>;
const isIdle = (id: string) => async () => (await lab.session(id)).status === "idle";
const work = (word: string) =>
  `Say ${word}. [[call Bash ${JSON.stringify({ command: `touch began-${word}; sleep 60; touch ended-${word}` })}]]`;

/** The computer with everything open, up to the moment in which it is closed. */
async function openDay(name: string) {
  const pc = lab.computer(name, { repo: { git: true }, plain: { git: false } });
  pc.boot();
  const [repo, plain] = [await pc.projectId("repo"), await pc.projectId("plain")];
  const parent = await lab.start({ projectId: repo });
  await eventually(isIdle(parent), 40_000);

  // The parent's agent starts two children: one ends its task, the other is at work when the computer closes.
  const task = (title: string, words: string) =>
    lab.send(parent, `[[call mcp__ocw_session__start_child ${JSON.stringify({ title, task: words })}]]`);
  const childWord = randomUUID();
  await lab.done(await task("Quick", "Say hazel."));
  // What a child answers is a turn of its parent.
  await eventually(async () => (await lab.events(parent, "prompt.completed")).length === 2, 40_000);
  await lab.done(await task("Long", work(childWord)));
  const children = await eventually(async () => {
    const found = await lab.rows(
      "select id, title from app.work_sessions where parent_session_id = $1",
      parent,
    );
    return found.length === 2 && found;
  }, 20_000);
  const child = (title: string) => children.find((c) => c.title === title)!.id as string;
  const [quick, long] = [child("Quick"), child("Long")];
  await lab.allow(long);
  await eventually(isIdle(quick), 40_000);

  const beside = await lab.start({ projectId: repo, worktree: true });
  const loose = await lab.start({ projectId: plain });
  const quiet = await lab.start({ projectId: plain });
  for (const id of [beside, loose, quiet]) await eventually(isIdle(id), 40_000);
  await lab.done(await lab.send(quiet, "Say hazel."));

  const cut: { id: string; prompt: string; word: string }[] = [];
  for (const id of [parent, beside, loose]) {
    const word = randomUUID();
    const prompt = await lab.send(id, work(word));
    await lab.allow(id);
    cut.push({ id, prompt, word });
  }
  // Written while the agent works, so it waits for its turn.
  const waiting = [];
  for (const id of [parent, beside]) {
    const word = randomUUID();
    waiting.push({ id, word, prompt: await lab.send(id, `Then say ${word}.`) });
  }
  const [longPrompt] = await lab.rows("select id from app.work_prompts where work_session_id = $1", long);
  cut.push({ id: long, prompt: longPrompt!.id, word: childWord });
  const all = [parent, quick, long, beside, loose, quiet];
  for (const { id } of cut) await eventually(async () => (await lab.session(id)).status === "running");
  const before = new Map<string, Json>();
  for (const id of all) before.set(id, await lab.session(id));
  return { pc, all, cut, waiting, before, quick, quiet };
}
type Day = Awaited<ReturnType<typeof openDay>>;

/** The tools that an agent had, each time it was asked with this text as the newest message of the person. */
const askedWith = (word: string) =>
  lab.fake.requests("anthropic").flatMap((r) => {
    const { messages, tools } = r.body as { messages: Json[]; tools?: Json[] };
    if (!tools?.length) return [];
    const last = messages.findLast(
      (m) => m.role === "user" && !JSON.stringify(m.content).includes('"tool_result"'),
    );
    if (!JSON.stringify(last?.content ?? "").includes(word)) return [];
    return [
      tools
        .map((t) => String(t.name))
        .sort()
        .join(),
    ];
  });

async function everythingIsBack({ pc, all, cut, waiting, before, quick, quiet }: Day) {
  for (const { prompt } of [...cut, ...waiting]) await lab.done(prompt, 90_000);
  // The parent has the answer of the child that went on, too.
  const parent = all[0]!;
  await eventually(async () => {
    const [row] = await lab.rows(
      `select count(*) filter (where body like '“Long” finished%' and status = 'completed')::int as told,
              count(*) filter (where status not in ('completed', 'cancelled'))::int as left
         from app.work_prompts where work_session_id = any($1)`,
      all,
    );
    return row!.told === 1 && row!.left === 0;
  }, 40_000);
  expect(await lab.events(parent, "prompt.completed")).toHaveLength(6);
  for (const id of all) await eventually(isIdle(id), 40_000);
  // One agent at a time in each session: nothing of the old daemon was there when a new one started.
  expect(pc.beside).toEqual([]);
  for (const id of all) {
    const now = await lab.session(id);
    expect(now).toMatchObject({ lastError: null, queuedCount: 0, pendingApprovals: 0, resuming: null });
    // Nothing went up, and nothing moved.
    const then = before.get(id)!;
    for (const key of ["permissionMode", "projectId", "parentSessionId", "worktree", "runtime", "settledAt"])
      expect(now[key], key).toEqual(then[key]);
    expect(await lab.events(id, "session.error")).toEqual([]);
    // Every turn ended once.
    const ended = (await lab.events(id, "prompt.completed"))
      .filter((e) => !e.paused && !e.isError)
      .map((e) => e.promptId);
    expect(new Set(ended).size).toBe(ended.length);
  }
  // What only waited ran once. What was at work never ends its old command.
  for (const { word } of waiting) expect(askedWith(word)).toHaveLength(1);
  for (const { word } of cut) {
    const files = ["repo", "plain"].map((folder) => join(pc.tree(folder), `ended-${word}`));
    expect(files.filter(existsSync)).toEqual([]);
  }
  for (const id of [quick, quiet])
    expect((await lab.session(id)).updatedAt, "a quiet session keeps its place").toBe(
      before.get(id)!.updatedAt,
    );
  // And each of them answers what is written now.
  const words = all.map((id) => ({ id, word: randomUUID() }));
  const asked = [];
  for (const { id, word } of words) asked.push(await lab.send(id, `Say ${word}.`));
  for (const prompt of asked) await lab.done(prompt, 60_000);
  for (const { id, word } of words) {
    const now = askedWith(word);
    expect(now).toHaveLength(1);
    // With the same tools as before, those of the workspace included. A child's own task came from its parent's agent.
    const earlier = cut.find((c) => c.id === id && !before.get(id)!.parentSessionId);
    if (earlier) expect(now[0]).toBe(askedWith(earlier.word)[0]);
  }
}

/** The new daemon has begun to bring sessions back. */
const returning = (pc: Computer, clis: number) => eventually(async () => pc.clis.length > clis, 40_000);

describe("the app or the computer is closed with a day's work open, and opened again", () => {
  it.each<[string, string, (pc: Computer) => Promise<unknown>]>([
    [
      "it is closed as a person closes it",
      "quit",
      async (pc) => {
        await pc.quit();
        expect(pc.clis.filter(running)).toEqual([]);
        pc.boot();
      },
    ],
    [
      "it is killed, and killed again while the sessions come back",
      "twice",
      async (pc) => {
        await pc.kill();
        const had = pc.clis.length;
        pc.boot();
        await returning(pc, had);
        await pc.kill();
        pc.boot();
      },
    ],
    [
      "it is killed, and the network drops while the sessions come back",
      "drop",
      async (pc) => {
        await pc.kill();
        const had = pc.clis.length;
        pc.boot();
        await returning(pc, had);
        pc.drop();
      },
    ],
  ])(
    "%s: all of it goes on by itself",
    async (_how, name, close) => {
      const day = await openDay(name);
      await close(day.pc);
      await everythingIsBack(day);
    },
    300_000,
  );
});

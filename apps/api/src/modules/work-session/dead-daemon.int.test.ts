import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { type Lab, running, startLab } from "../../testing-real-computer";

/**
 * ADR-0209 with nothing faked but the model: the real API, the real daemon in a process of its own and the real Claude
 * Code. The daemon is killed with a turn at work. ADR-0200 brings the session back by itself, and the Claude Code of
 * before must not work beside the new one.
 */

let lab: Lab;
beforeAll(async () => {
  lab = await startLab();
}, 180_000);
afterEach(() => lab.endComputers());
afterAll(() => lab?.stop());

/** A session whose turn is running a command, with its daemon killed under it. */
async function killedAtWork(name: string, git: boolean) {
  const pc = lab.computer(name, { tree: { git } });
  pc.boot();
  const id = await lab.start({ projectId: await pc.projectId("tree") });
  await eventually(async () => (await lab.session(id)).status === "idle", 40_000);
  await lab.done(await lab.send(id, "Say hazel."), 20_000);

  // The command ends some seconds after the new daemon is there. The old agent would then ask the model again.
  const word = randomUUID();
  const command = `touch began-${word}; sleep 10; touch ended-${word}`;
  const prompt = await lab.send(id, `Say ${word}. [[call Bash ${JSON.stringify({ command })}]]`);
  await lab.allow(id);
  const file = (what: string) => existsSync(join(pc.tree("tree"), `${what}-${word}`));
  await eventually(async () => file("began"), 20_000);
  const over = Date.now() + 12_000;
  const asked = () => lab.fake.requests().filter((r) => JSON.stringify(r).includes(word)).length;
  expect(asked()).toBe(1);
  const notes = pc.notes();
  await pc.kill();
  // It outlives its daemon: this is what the next one finds.
  expect(pc.clis.map(running)).toEqual([true]);
  pc.boot();
  return {
    ...pc,
    id,
    prompt,
    asked,
    notes,
    /** The old command would have ended by now. */
    commandOver: () => new Promise((done) => setTimeout(done, over - Date.now())),
    ended: () => file("ended"),
  };
}

describe("the daemon is killed with a turn at work", () => {
  // In a repository the old one's native supervisor would hold the folder until its command ends (ADR-0210).
  it.each([
    ["a folder without Git", "plain", false],
    ["a repository", "repo", true],
  ])(
    "in %s the session goes on by itself, with one agent, and the old one asks nothing more",
    async (_where, name, git) => {
      const pc = await killedAtWork(name, git);
      expect(pc.notes).toHaveLength(1);
      await lab.done(pc.prompt);
      expect(pc.clis).toHaveLength(2);
      expect(pc.beside).toEqual([]);
      expect(running(pc.clis[0]!)).toBe(false);
      await pc.commandOver();
      // Once more, by the new one, to go on.
      expect(pc.asked()).toBe(2);
      expect(pc.ended()).toBe(false);
      expect(await lab.events(pc.id, "session.error")).toEqual([]);
      await lab.done(await lab.send(pc.id, "And now?"), 20_000);
    },
    180_000,
  );
});

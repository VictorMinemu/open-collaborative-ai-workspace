// node --test scripts/verify-queue.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { laneBusy, laneFor, takeTurn } from "./verify-queue.mjs";

const folder = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ocw-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const quick = (dir, extra = {}) => ({ dir, pollMs: 10, settleMs: 5, say: () => {}, ...extra });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("long runs go one at a time, in order, and say who they wait for", async (t) => {
  const dir = folder(t);
  const order = [];
  const said = [];
  const first = await takeTurn("long", quick(dir, { label: "tree-one" }));
  const run = async (name) => {
    const release = await takeTurn("long", quick(dir, { say: (line) => said.push(line) }));
    order.push(name);
    await wait(20);
    order.push(`${name} done`);
    release();
  };
  const second = run("second");
  await wait(15);
  const third = run("third");
  await wait(40);
  assert.deepEqual(order, []);
  assert.match(said[0], /waiting.*tree-one/);
  first();
  await Promise.all([second, third]);
  assert.deepEqual(order, ["second", "second done", "third", "third done"]);
  assert.deepEqual(readdirSync(dir), []);
});

test("a short run never waits for a long one", async (t) => {
  const dir = folder(t);
  const long = await takeTurn("long", quick(dir));
  assert.equal(laneBusy("long", dir), true);
  const short = await takeTurn("short", quick(dir));
  short();
  long();
  assert.equal(laneBusy("long", dir), false);
  assert.equal(laneFor(60), "short");
  assert.equal(laneFor(61), "long");
});

test("a run that was killed gives up its turn", async (t) => {
  const dir = folder(t);
  const code = `import { takeTurn } from ${JSON.stringify(new URL("./verify-queue.mjs", import.meta.url).href)};
    await takeTurn("long", { dir: ${JSON.stringify(dir)}, settleMs: 1 }); console.log("held"); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  assert.equal(laneBusy("long", dir), true);
  const gone = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await gone;
  (await takeTurn("long", quick(dir)))();
});

test("a turn never blocks for ever: a stale one is ignored and a long wait ends", async (t) => {
  const dir = folder(t);
  // A live process id left by an old run (process ids are reused after a restart).
  const old = join(dir, `long.${String(Date.now() - 5 * 3_600_000).padStart(15, "0")}.${process.ppid}.x`);
  writeFileSync(old, "old");
  utimesSync(old, 1, 1);
  (await takeTurn("long", quick(dir)))();

  const held = await takeTurn("long", quick(dir));
  const said = [];
  (await takeTurn("long", quick(dir, { maxWaitMs: 40, say: (line) => said.push(line) })))();
  assert.match(said.at(-1), /going ahead/);
  held();
});

test("the turn ends with the process that held it", (t) => {
  const dir = folder(t);
  const code = `import { takeTurn } from ${JSON.stringify(new URL("./verify-queue.mjs", import.meta.url).href)};
    await takeTurn("long", { dir: ${JSON.stringify(dir)}, settleMs: 1 }); process.exit(0);`;
  assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", code]).status, 0);
  assert.deepEqual(readdirSync(dir), []);
});

test("a queue folder others can write to, or a link, is not used", async (t) => {
  const dir = folder(t);
  chmodSync(dir, 0o777);
  (await takeTurn("long", quick(dir)))();
  assert.deepEqual(readdirSync(dir), []);
  const link = join(folder(t), "link");
  const target = folder(t);
  symlinkSync(target, link);
  const said = [];
  const release = await takeTurn("long", quick(link, { say: (line) => said.push(line) }));
  assert.deepEqual(readdirSync(target), []);
  assert.match(said[0], /not a private folder/);
  release();
});

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const LIB = fileURLToPath(new URL("./e2e-lock.sh", import.meta.url));
const RUNNER = readFileSync(new URL("./e2e-isolated.sh", import.meta.url), "utf8");

function locks(t) {
  const dir = mkdtempSync(join(tmpdir(), "ocw-locks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const script = (body) => ["-euc", `. "${LIB}"\n${body}`];
const envOf = (dir, extra = {}) => ({ PATH: process.env.PATH, E2E_LOCK_DIR: dir, ...extra });

/** A run that holds what `body` takes until it is ended. Resolves with its first line. */
async function holder(t, dir, body) {
  const child = spawn("bash", script(`${body}\nread -r _ || true\nrelease_lock`), {
    env: envOf(dir),
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  const line = await new Promise((resolve) => child.stdout.once("data", (d) => resolve(String(d).trim())));
  const end = () =>
    new Promise((resolve) => {
      child.once("exit", resolve);
      child.stdin.end("\n");
    });
  return { line, end };
}
const slotOf = 'claim_slot 3\necho "$E2E_SLOT"';

test("runs at the same time take different stacks, and a finished one is free again", async (t) => {
  const dir = locks(t);
  const first = await holder(t, dir, slotOf);
  const second = await holder(t, dir, slotOf);
  const third = await holder(t, dir, slotOf);
  assert.deepEqual([first.line, second.line, third.line], ["1", "2", "3"]);
  const full = await holder(t, dir, slotOf);
  assert.match(full.line, /all 3 stacks are in use/);
  await second.end();
  assert.equal((await holder(t, dir, 'claim_slot 2\necho "$E2E_SLOT"')).line, "2");
});

test("slot 1 is the machine lock the fixed-name proofs hold, so they never share the default stack", async (t) => {
  const dir = locks(t);
  const proof = await holder(t, dir, `wait_lock "${dir}/ocw-e2e.lock" 9 "the shared stack"\necho held`);
  assert.equal(proof.line, "held");
  assert.equal((await holder(t, dir, slotOf)).line, "2");
});

test("a run killed without cleaning up does not keep its stack", async (t) => {
  const dir = locks(t);
  const out = spawnSync("bash", script(slotOf), { env: envOf(dir), encoding: "utf8" });
  assert.equal(out.stdout.trim(), "1");
  // macOS's shlock leaves a lock alone for its first two seconds, even when its process is gone.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.equal((await holder(t, dir, slotOf)).line, "1");
});

test("releases every lock it took", async (t) => {
  const dir = locks(t);
  const run = await holder(t, dir, `wait_lock "${dir}/checkout.lock" 7 x\n${slotOf}`);
  await run.end();
  const after = spawnSync(
    "bash",
    script(`try_lock "${dir}/checkout.lock" 7 && try_lock "${dir}/ocw-e2e.lock" 9 && echo free`),
    { env: envOf(dir), encoding: "utf8" },
  );
  assert.equal(after.stdout.trim(), "free", readdirSync(dir).join());
});

test("only a run that shares nothing with the default stack gets a lock of its own", (t) => {
  const dir = locks(t);
  const file = join(dir, "setup");
  const probe = (text, env = {}) => {
    writeFileSync(file, text);
    const r = spawnSync("bash", script(`dedicated_stack "${file}" || echo shared`), {
      env: envOf(dir, { OCW_E2E_ENV_FILE: file, OCW_E2E_API_PORT: "7890", ...env }),
      encoding: "utf8",
    });
    return r.stdout.trim();
  };
  const own = "COMPOSE_PROJECT_NAME=ocwphone\nOCW_POSTGRES_PORT=7802\n";
  assert.equal(probe(own), "ocwphone");
  assert.equal(probe("OCW_POSTGRES_PORT=7802\n", { COMPOSE_PROJECT_NAME: "named" }), "named");
  for (const [text, env] of [
    [own, { OCW_E2E_API_PORT: "" }],
    [own, { OCW_E2E_API_PORT: "4290" }],
    [own, { OCW_E2E_STORAGE_PROJECT: "ocw-e2e-storage" }],
    [own, { OCW_E2E_ENV_FILE: "" }],
    ["COMPOSE_PROJECT_NAME=ocwphone\nOCW_POSTGRES_PORT=54329\n", {}],
    ["COMPOSE_PROJECT_NAME=ocwphone\n", {}],
    ["OCW_POSTGRES_PORT=7802\n", {}],
    ["COMPOSE_PROJECT_NAME=ocw-e2e-slot-2\nOCW_POSTGRES_PORT=7802\n", {}],
    ['COMPOSE_PROJECT_NAME=$(touch "/tmp/x")\nOCW_POSTGRES_PORT=7802\n', {}],
  ])
    assert.equal(probe(text, env), "shared", JSON.stringify([text, env]));
});

/** The runner's own choice, with the locks recorded instead of taken. */
function choice(t, { env = {}, vars = "", taken = 1 } = {}) {
  const dir = locks(t);
  const from = RUNNER.indexOf("ordinary=1 dedicated=");
  const to = RUNNER.indexOf(
    "# ---------------------------------------------------------------- keep the Mac awake",
  );
  assert.ok(from > 0 && to > from);
  const body = `
    LOCK=machine slot=1 artifact=0 artifact_compose=0 sandbox=0 mail=0 background_proof=0 messaging=0
    packaged_folders=0 keep_db=0 cmd="" args=() API_PORT=4290 WEB_PORT=3290
    E2E_ENV_FILE="\${OCW_E2E_ENV_FILE:-none}"
    ${vars}
    wait_lock() { echo "lock $1"; }
    claim_slot() { echo "slots $1"; E2E_SLOT=${taken}; }
    ${RUNNER.slice(from, to)}
    echo "api $API_PORT web $WEB_PORT"`;
  const r = spawnSync("bash", script(`set -o pipefail\n${body}`), { env: envOf(dir, env), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split("\n");
}

test("the runner gives spec runs a slot with its own ports and keeps fixed-name proofs on the machine lock", (t) => {
  assert.deepEqual(choice(t), ["slots 4", "api 4290 web 3290"]);
  assert.deepEqual(choice(t, { taken: 3, env: { OCW_E2E_SLOTS: "6" } }), [
    "slots 6",
    "e2e-isolated: slot 3, API 127.0.0.1:4490, web 127.0.0.1:4489",
    "api 4490 web 4489",
  ]);
  for (const vars of [
    "sandbox=1",
    "mail=1",
    "artifact=1",
    "background_proof=1",
    "messaging=1",
    "packaged_folders=1",
    "keep_db=1",
    'cmd="true"',
    "args=(e2e/tests/chmu-agent.spec.ts)",
  ])
    assert.equal(choice(t, { vars })[0], "lock machine", vars);
  for (const env of [{ OCW_KEYS_PRIVATE: "1" }, { OCW_E2E_API_PORT: "5290" }, { COMPOSE_PROJECT_NAME: "x" }])
    assert.equal(choice(t, { env })[0], "lock machine", JSON.stringify(env));
});

test("a dedicated stack never waits for the machine, not even with a long command", (t) => {
  const file = join(locks(t), "setup");
  writeFileSync(file, "COMPOSE_PROJECT_NAME=ocwphone\nOCW_POSTGRES_PORT=7802\n");
  const env = { OCW_E2E_ENV_FILE: file, OCW_E2E_API_PORT: "7890" };
  assert.match(choice(t, { env, vars: 'cmd="bash loop.sh"' })[0], /^lock .*ocw-e2e\.project-ocwphone\.lock$/);
});

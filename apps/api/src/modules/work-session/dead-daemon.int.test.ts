import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { type FakeModel, startFakeModel } from "../../testing-ai";
import { eventually } from "../../testing-device";
import { approveTestDevice } from "../../testing-device-grant";
import { modelProxyTestEnv } from "../../testing-model-proxy";
import { ok } from "../../testing-sandbox";

/**
 * ADR-0209 with nothing faked but the model: the real API, the real daemon in a process of its own and the real Claude
 * Code. The daemon is killed with a turn at work. ADR-0200 brings the session back by itself, and the Claude Code of
 * before must not work beside the new one.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const RUNTIME = join(import.meta.dirname, "../../../../local-runtime");
const token = ["sk", "ant", "oat01", "D".repeat(48)].join("-");
let fake: FakeModel;
let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let root: string;
const ending: (() => Promise<unknown> | void)[] = [];

beforeAll(async () => {
  fake = await startFakeModel();
  stack = await startTestStack({
    useListenerOrigin: true,
    env: modelProxyTestEnv(new URL(fake.baseUrl).port),
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Operator",
      email: "ops@dead-daemon.test",
      password: "a-test-only-password",
      orgName: "Lab",
    }),
  );
  await ok(admin.request("POST", "/api/v1/account-pool/claude/accounts", { label: "A", token }));
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-dead-")));
}, 180_000);
afterEach(async () => {
  for (const end of ending.splice(0).reverse()) await end();
});
afterAll(async () => {
  await su?.end();
  await stack?.stop();
  await fake?.stop();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
      windowsHide: true,
    });
    return !state.startsWith("Z");
  } catch {
    return false;
  }
};

/** One computer with one folder. `boot` starts its daemon, `kill` ends that process as a crash does. */
function computer(name: string, git: boolean) {
  const home = join(root, name);
  const tree = join(home, `tree-${name}`);
  // The CLI reads nothing of the person who runs this test. Its model is the proxy of the stack above.
  const env: Record<string, string> = {
    PATH: String(process.env.PATH),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
  };
  for (const key of ["TMPDIR", "OCW_TEST_CLAUDE_BIN"]) if (process.env[key]) env[key] = process.env[key];
  for (const [key, dir] of Object.entries({
    HOME: "home",
    CLAUDE_CONFIG_DIR: "claude",
    XDG_CONFIG_HOME: "config",
    XDG_DATA_HOME: "data",
    XDG_CACHE_HOME: "cache",
  })) {
    env[key] = join(home, dir);
    mkdirSync(env[key]!, { recursive: true });
  }
  mkdirSync(tree);
  if (git) {
    const run = (...args: string[]) => execFileSync("git", args, { cwd: tree, env, windowsHide: true });
    run("init", "-q", "-b", "main");
    run("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "x");
  }
  /** The processes of each daemon's CLIs, and which of the earlier ones still ran when each one started. */
  const clis: number[] = [];
  const beside: number[] = [];
  let project = "";
  let host: ReturnType<typeof spawn> | undefined;
  const boot = () => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        join(RUNTIME, "src/testing-daemon-host.ts"),
        JSON.stringify({ home, tree, serverUrl: stack.baseUrl }),
      ],
      { cwd: RUNTIME, env, stdio: ["pipe", "pipe", "inherit"], windowsHide: true },
    );
    host = child;
    createInterface({ input: child.stdout }).on("line", (line) => {
      const said = JSON.parse(line) as { userCode?: string; project?: string; cli?: number };
      if (said.userCode) void approveTestDevice(admin, said.userCode, "Lab");
      if (said.project) project = said.project;
      if (said.cli) {
        beside.push(...clis.filter(running));
        clis.push(said.cli);
      }
    });
  };
  const kill = async () => {
    const gone = new Promise((done) => host!.once("exit", done));
    host!.kill("SIGKILL");
    await gone;
  };
  ending.push(async () => {
    if (host?.exitCode === null && host.signalCode === null) await kill();
    for (const pid of clis) if (running(pid)) process.kill(pid, "SIGKILL");
  });
  const projectId = () =>
    eventually(async () => {
      const { projects } = await ok(admin.request("GET", "/api/v1/projects"));
      return (projects as Json[]).find((p) => p.name === project)?.id as string;
    }, 40_000);
  const runs = join(home, "profile/runs");
  const notes = () => (existsSync(runs) ? readdirSync(runs) : []);
  return { tree, clis, beside, boot, kill, projectId, notes };
}

const rows = async (text: string, ...values: unknown[]) => (await su.query(text, values)).rows as Json[];
const promptStatus = async (id: string) =>
  (await rows("select status from app.work_prompts where id = $1", id))[0]!.status as string;
const sessionStatus = async (id: string) =>
  (await rows("select status from app.work_sessions where id = $1", id))[0]!.status as string;
const told = (id: string) =>
  rows(
    `select payload->'event'->>'message' message from app.stream_events
      where stream_id = $1 and payload->'event'->>'type' = 'session.error'`,
    `ws:${id}`,
  );

/** A session whose turn is running a command, with its daemon killed under it. */
async function killedAtWork(name: string, git: boolean) {
  const pc = computer(name, git);
  pc.boot();
  const { id } = await ok(
    admin.request("POST", "/api/v1/work-sessions", {
      projectId: await pc.projectId(),
      runtime: "claude-code",
    }),
  );
  await eventually(async () => (await sessionStatus(id)) === "idle", 40_000);
  const send = (body: string) => ok(admin.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body }));
  const first = await send("Say hazel.");
  await eventually(async () => (await promptStatus(first.id)) === "completed", 20_000);

  // The command ends some seconds after the new daemon is there. The old agent would then ask the model again.
  const word = randomUUID();
  const command = `touch began-${word}; sleep 10; touch ended-${word}`;
  const prompt = await send(`Say ${word}. [[call Bash ${JSON.stringify({ command })}]]`);
  const [approval] = await eventually(async () => {
    const waiting = await rows(
      "select id from app.work_approvals where work_session_id = $1 and status = 'pending'",
      id,
    );
    return waiting.length === 1 && waiting;
  }, 20_000);
  await ok(
    admin.request("POST", `/api/v1/work-sessions/${id}/approvals/${approval!.id}`, { decision: "once" }),
  );
  await eventually(async () => existsSync(join(pc.tree, `began-${word}`)), 20_000);
  const over = Date.now() + 12_000;
  const asked = () => fake.requests().filter((r) => JSON.stringify(r).includes(word)).length;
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
    send,
    asked,
    notes,
    /** The old command would have ended by now. */
    commandOver: () => new Promise((done) => setTimeout(done, over - Date.now())),
    ended: () => existsSync(join(pc.tree, `ended-${word}`)),
  };
}

describe("the daemon is killed with a turn at work", () => {
  it("in a folder without Git the session goes on by itself, with one agent, and the old one asks nothing more", async () => {
    const pc = await killedAtWork("plain", false);
    expect(pc.notes).toHaveLength(1);
    await eventually(async () => (await promptStatus(pc.prompt.id)) === "completed", 40_000);
    expect(pc.clis).toHaveLength(2);
    expect(pc.beside).toEqual([]);
    expect(running(pc.clis[0]!)).toBe(false);
    await pc.commandOver();
    // Once more, by the new one, to go on.
    expect(pc.asked()).toBe(2);
    expect(pc.ended()).toBe(false);
    expect(await told(pc.id)).toEqual([]);
    const next = await pc.send("And now?");
    await eventually(async () => (await promptStatus(next.id)) === "completed", 20_000);
  }, 180_000);

  // Its native supervisor holds the folder until the old one's command has ended; the old one then asks nothing more.
  it("in a repository no other starts beside the old one, and the session goes on by itself once that is over", async () => {
    const pc = await killedAtWork("repo", true);
    expect(pc.notes).toEqual([]);
    const wait = async () =>
      (await rows("select status, start_wait from app.work_sessions where id = $1", pc.id))[0]!;
    await eventually(async () => (await wait()).start_wait?.code === "checkout_busy", 40_000);
    expect((await wait()).status).toBe("provisioning");
    expect(await promptStatus(pc.prompt.id)).toBe("queued");
    expect(pc.clis.map(running)).toEqual([true]);
    await pc.commandOver();
    await eventually(async () => !running(pc.clis[0]!), 20_000);
    expect(pc.clis).toHaveLength(1);
    expect(pc.asked()).toBe(1);

    // The minute until the next try is over.
    await rows(
      "update app.work_sessions set start_wait = jsonb_set(start_wait, '{at}', to_jsonb(now()::text)) where id = $1",
      pc.id,
    );
    const { db, jobs } = stack.built.core;
    const [{ organization_id: organizationId }] = (await rows(
      "select organization_id from app.work_sessions",
    )) as [Json];
    await db.withTenant({ organizationId, userId: null }, (tx) =>
      jobs.sendInTx(tx, "work_session.pause_scan", {}),
    );
    await jobs.drain("work_session.pause_scan");
    await eventually(async () => (await promptStatus(pc.prompt.id)) === "completed", 40_000);
    expect(pc.clis).toHaveLength(2);
    expect(pc.beside).toEqual([]);
    expect(pc.asked()).toBe(2);
    expect(await told(pc.id)).toEqual([]);
  }, 180_000);
});

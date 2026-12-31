import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import pg from "pg";
import { startTestStack, TEST_SETUP_TOKEN, TestClient } from "./testing";
import { startFakeModel } from "./testing-ai";
import { eventually } from "./testing-device";
import { approveTestDevice } from "./testing-device-grant";
import { modelProxyTestEnv } from "./testing-model-proxy";
import { ok } from "./testing-sandbox";

/**
 * Nothing faked but the model: the real API, the real daemon in a process of its own and the real Claude Code. A test
 * starts, stops and kills that daemon as a person's computer does.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
export type Json = Record<string, any>;
/** The folders of the computer, by name: whether each one is a Git repository. */
type Folders = Readonly<Record<string, { git: boolean }>>;

const RUNTIME = join(import.meta.dirname, "../../local-runtime");
const token = ["sk", "ant", "oat01", "D".repeat(48)].join("-");

export const running = (pid: number) => {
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

export type Lab = Awaited<ReturnType<typeof startLab>>;

export async function startLab() {
  const fake = await startFakeModel();
  const stack = await startTestStack({
    useListenerOrigin: true,
    env: modelProxyTestEnv(new URL(fake.baseUrl).port),
  });
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const admin = new TestClient(stack.baseUrl);
  await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Operator",
      email: "ops@real-computer.test",
      password: "a-test-only-password",
      orgName: "Lab",
    }),
  );
  await ok(admin.request("POST", "/api/v1/account-pool/claude/accounts", { label: "A", token }));
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-computer-")));
  const ending: (() => Promise<unknown>)[] = [];

  // The API's own clock: what a child answered goes to its parent, and the minute's scan (here every ten seconds).
  const { jobs, db } = stack.built.core;
  const org = (await su.query("select id from auth.organization limit 1")).rows[0].id as string;
  const clock = new AbortController();
  const ticking = (async () => {
    for (let tick = 1; !clock.signal.aborted; tick++) {
      if (tick % 20 === 0) {
        await db.withTenant({ organizationId: org, userId: null }, (tx) =>
          jobs.sendInTx(tx, "work_session.pause_scan", {}),
        );
        await jobs.drain("work_session.pause_scan");
      }
      await jobs.drain("work_session.child_result");
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  })();

  /** One computer. `boot` starts its daemon, `quit` ends it as the app does and `kill` as a crash does. */
  function computer(name: string, folders: Folders) {
    const home = join(root, name);
    // The CLI reads nothing of the person who runs this test. Its model is the proxy of the stack above.
    const env: Record<string, string> = {
      PATH: String(process.env.PATH),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
    };
    for (const key of ["TMPDIR", "OCW_TEST_CLAUDE_BIN", "OCW_CHECKOUT_TEST_SPACE"])
      if (process.env[key]) env[key] = process.env[key];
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
    const trees = Object.entries(folders).map(([folder, { git }]) => {
      const tree = join(home, `${folder}-${name}`);
      mkdirSync(tree);
      if (!git) return tree;
      const run = (...args: string[]) => execFileSync("git", args, { cwd: tree, env, windowsHide: true });
      run("init", "-q", "-b", "main");
      run("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "x");
      return tree;
    });
    /** The processes of each daemon's CLIs, and which of an earlier daemon's still ran in the folder of a new one. */
    const clis: number[] = [];
    const beside: number[] = [];
    const folderOf = new Map<number, string>();
    let earlier: number[] = [];
    let host: ReturnType<typeof spawn> | undefined;
    const boot = () => {
      earlier = [...clis];
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          join(RUNTIME, "src/testing-daemon-host.ts"),
          JSON.stringify({ home, trees, serverUrl: stack.baseUrl }),
        ],
        { cwd: RUNTIME, env, stdio: ["pipe", "pipe", "inherit"], windowsHide: true },
      );
      host = child;
      createInterface({ input: child.stdout }).on("line", (line) => {
        const said = JSON.parse(line) as { userCode?: string; cli?: number; cwd?: string };
        if (said.userCode) void approveTestDevice(admin, said.userCode, "Lab");
        if (said.cli) {
          beside.push(...earlier.filter((pid) => folderOf.get(pid) === said.cwd && running(pid)));
          folderOf.set(said.cli, String(said.cwd));
          clis.push(said.cli);
        }
      });
    };
    const alive = () => host?.exitCode === null && host.signalCode === null;
    const gone = async (end: () => void) => {
      const exit = new Promise((done) => host!.once("exit", done));
      end();
      await exit;
    };
    const kill = () => gone(() => host!.kill("SIGKILL"));
    const quit = () => gone(() => host!.stdin!.end());
    /** The network drops under a daemon that goes on. */
    const drop = () => void host!.stdin!.write("drop\n");
    ending.push(async () => {
      if (alive()) await quit();
      for (const pid of clis) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // It ended, as it should.
        }
      }
    });
    const projectId = (folder: string) =>
      eventually(async () => {
        // The first time, what the agents offer follows a moment after the computer itself.
        const [known] = await rows(
          "select 1 from app.devices where jsonb_array_length(coalesce(runtime_catalog, '[]')) > 0 limit 1",
        );
        if (!known) return false;
        const { projects } = await ok(admin.request("GET", "/api/v1/projects"));
        return (projects as Json[]).find((p) => p.name === `${folder}-${name}`)?.id as string;
      }, 40_000);
    const runs = join(home, "profile/runs");
    /** What the daemon wrote down about the CLIs it has running. */
    const notes = () => (existsSync(runs) ? readdirSync(runs) : []);
    const tree = (folder: string) => join(home, `${folder}-${name}`);
    return { tree, clis, beside, boot, kill, quit, drop, projectId, notes };
  }

  const rows = async (text: string, ...values: unknown[]) => (await su.query(text, values)).rows as Json[];
  const session = async (id: string) =>
    (await ok(admin.request("GET", `/api/v1/work-sessions/${id}`))).session as Json;
  const start = async (body: Json) => {
    const { id } = await ok(
      admin.request("POST", "/api/v1/work-sessions", { runtime: "claude-code", ...body }),
    );
    return id as string;
  };
  const send = async (id: string, body: string) =>
    (await ok(admin.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body }))).id as string;
  const promptStatus = async (id: string) =>
    (await rows("select status from app.work_prompts where id = $1", id))[0]!.status as string;
  const done = (promptId: string, within = 40_000) =>
    eventually(async () => (await promptStatus(promptId)) === "completed", within);
  /** The person allows, once, the one thing that the session asks. */
  const allow = async (id: string) => {
    const approval = await eventually(async () => {
      const waiting = await rows(
        "select id from app.work_approvals where work_session_id = $1 and status = 'pending'",
        id,
      );
      return waiting.length === 1 && waiting[0]!;
    }, 20_000);
    await ok(
      admin.request("POST", `/api/v1/work-sessions/${id}/approvals/${approval.id}`, { decision: "once" }),
    );
  };
  /** The timeline of a session: its events of one type, in order. */
  const events = async (id: string, type: string) =>
    (
      await rows(
        `select payload->'event' event from app.stream_events
          where stream_id = $1 and payload->'event'->>'type' = $2 order by seq`,
        `ws:${id}`,
        type,
      )
    ).map((r) => r.event as Json);

  return {
    fake,
    stack,
    admin,
    computer,
    rows,
    session,
    start,
    send,
    promptStatus,
    done,
    allow,
    events,
    async endComputers() {
      for (const end of ending.splice(0).reverse()) await end();
    },
    async stop() {
      clock.abort();
      await ticking;
      await su.end();
      await stack.stop();
      await fake.stop();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

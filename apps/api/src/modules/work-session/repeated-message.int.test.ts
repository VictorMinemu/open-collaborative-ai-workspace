import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PINNED_RUNTIME_VERSIONS } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ClaudeCodeRuntime, Daemon } from "../../../../local-runtime/src/index";
import { type PairingReview, pairByDeviceCode } from "../../../../local-runtime/src/pair";
import { realClaudeCli } from "../../../../local-runtime/src/testing-claude-cli";
import { testDeviceSupervisor } from "../../../../local-runtime/src/testing-signed-device";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { type FakeModel, startFakeModel } from "../../testing-ai";
import { eventually } from "../../testing-device";
import { approveTestDevice } from "../../testing-device-grant";
import { modelProxyTestEnv } from "../../testing-model-proxy";
import { ok } from "../../testing-sandbox";

/**
 * A turn that is sent again (ADR-0178) with nothing faked between the person and the model: the real API, daemon and
 * adapter, and the real Claude Code that comes with the SDK, behind the model proxy and the in-process fake provider.
 * Claude Code drops, without a word, a message whose id it has already had; a fake runtime takes it, so only this
 * shows whether the turn goes on.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const token = ["sk", "ant", "oat01", "R".repeat(48)].join("-");

let fake: FakeModel;
let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let org: string;
let home: string;
let daemon: Daemon | undefined;
/** A new process of the same computer. */
let bootDaemon: () => Promise<Daemon>;
let projectId: string;

beforeAll(async () => {
  fake = await startFakeModel();
  stack = await startTestStack({
    useListenerOrigin: true,
    env: modelProxyTestEnv(new URL(fake.baseUrl).port),
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Operator",
      email: "ops@repeated.test",
      password: "a-test-only-password",
      orgName: "Lab",
    }),
  );
  org = setup.organization.id;
  await ok(admin.request("POST", "/api/v1/account-pool/claude/accounts", { label: "A", token }));
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-repeated-")));
  // The CLI reads nothing of the person who runs this test. Its model endpoint is the proxy of the stack above.
  for (const [key, dir] of Object.entries({
    HOME: "home",
    CLAUDE_CONFIG_DIR: "claude",
    XDG_CONFIG_HOME: "config",
    XDG_DATA_HOME: "data",
    XDG_CACHE_HOME: "cache",
  })) {
    mkdirSync(join(home, dir), { recursive: true });
    vi.stubEnv(key, join(home, dir));
  }
  for (const key of Object.keys(process.env))
    if (/^(ANTHROPIC|CLAUDE_CODE)_/u.test(key)) vi.stubEnv(key, undefined);
  vi.stubEnv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
  vi.stubEnv("DISABLE_AUTOUPDATER", "1");
  daemon = await signedDaemon();
}, 180_000);

afterAll(async () => {
  await daemon?.stop();
  vi.unstubAllEnvs();
  await su?.end();
  await stack?.stop();
  await fake?.stop();
  if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function signedDaemon() {
  const authority = testDeviceSupervisor(stack.baseUrl);
  let approval: Promise<unknown> | undefined;
  const enrollment = {
    home: join(home, "profile"),
    serverUrl: stack.baseUrl,
    authority,
    name: "Lab",
    onReview: ({ userCode }: PairingReview) => {
      approval = approveTestDevice(admin, userCode, "Lab");
      void approval.catch(() => {});
    },
    out() {},
    warn() {},
    sleep: async (ms: number) => {
      await approval;
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
  };
  const { deviceId } = await pairByDeviceCode(enrollment);
  bootDaemon = () =>
    Daemon.create({
      home: join(home, "profile"),
      env: { CODEX_HOME: join(home, "codex") },
      authority,
      config: { serverUrl: stack.baseUrl, deviceId, deviceKeyRef: authority.context.reference },
      controlSocket: false,
      runtimes: [
        new ClaudeCodeRuntime({
          claudePath: realClaudeCli(),
          detect: async () => ({
            id: "claude-code",
            installed: true,
            version: PINNED_RUNTIME_VERSIONS["claude-code"].cli,
            loggedIn: false,
          }),
        }),
      ],
      logger: { info() {}, warn() {}, debug() {}, error() {} },
      link: { backoffMinMs: 50, backoffMaxMs: 100 },
    });
  const made = await bootDaemon();
  const tree = join(home, `tree-${randomUUID()}`);
  mkdirSync(tree);
  const local = await made.registry.add(tree);
  await made.start();
  projectId = await eventually(async () => {
    const { projects } = await ok(admin.request("GET", "/api/v1/projects"));
    return (projects as Json[]).find((p) => p.name === local.name)?.id as string;
  });
  return made;
}

const rows = async (text: string, ...values: unknown[]) => (await su.query(text, values)).rows as Json[];
const promptRow = async (id: string) => (await rows("select * from app.work_prompts where id = $1", id))[0]!;
const status = (id: string, wanted: string) =>
  eventually(async () => (await promptRow(id)).status === wanted, 12_000);
type Cut = "usage" | "access";
/**
 * From now on each turn is refused by the model the moment it is on its way: the accounts have no usage left, or the
 * credential its process was started with is no longer the session's, so the next one is a new process.
 */
const cutTurns = (by: Cut) =>
  su.query(`
    create or replace function public.cut_turn() returns trigger language plpgsql security definer as $$
    begin
      ${
        by === "usage"
          ? "update app.account_pool_accounts set cooldown_until = now() + interval '1 hour';"
          : "update app.work_sessions set proxy_epoch = uuidv7() where id = new.work_session_id;"
      }
      return null;
    end $$;
    create or replace trigger cut_turn after update on app.work_prompts for each row
      when (old.status = 'queued' and new.status = 'dispatched') execute function public.cut_turn();`);
const letTurnsRun = () => su.query("drop trigger cut_turn on app.work_prompts");
/** The accounts have usage, and the API's own scan of every minute finds the turn that waits. */
async function goOn() {
  await su.query("update app.account_pool_accounts set cooldown_until = null");
  await su.query(
    "update app.work_prompts set pause = pause || '{\"retryAt\":null}' where status = 'queued' and pause is not null",
  );
  const { db, jobs } = stack.built.core;
  await db.withTenant({ organizationId: org, userId: null }, (tx) =>
    jobs.sendInTx(tx, "work_session.pause_scan", {}),
  );
  await jobs.drain("work_session.pause_scan");
}

async function openSession() {
  const { id } = await ok(
    admin.request("POST", "/api/v1/work-sessions", { projectId, runtime: "claude-code" }),
  );
  await eventually(
    async () => (await rows("select status from app.work_sessions where id = $1", id))[0]?.status === "idle",
    30_000,
  );
  return id as string;
}

it.each<Cut>(["usage", "access"])(
  "a turn cut twice (%s) goes on in the same conversation and ends once",
  async (cut) => {
    const id = await openSession();
    await cutTurns(cut);
    const body = "Say the word walnut.";
    const prompt = await ok(admin.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body }));
    // The second time, the message sent again is itself one the CLI already had.
    for (const count of [1, 2]) {
      await eventually(async () => {
        const row = await promptRow(prompt.id);
        return row.status === "queued" && row.pause?.count === count;
      }, 20_000);
      expect((await promptRow(prompt.id)).pause).toMatchObject({ reason: cut });
      if (count === 2) {
        await letTurnsRun();
        fake.reset();
      }
      await goOn();
    }
    await status(prompt.id, "completed");
    expect((await promptRow(prompt.id)).pause).toMatchObject({ reason: null });

    // One conversation, one message in the history, one end and one record of what the model answered.
    const events = (type: string) =>
      rows(
        "select payload->'event' e from app.stream_events where stream_id = $1 and payload->'event'->>'type' = $2 order by seq",
        `ws:${id}`,
        type,
      );
    const conversations = new Set((await events("session.started")).map((r) => r.e.runtimeSessionId));
    expect(conversations.size).toBe(1);
    const ends = (await events("prompt.completed")).map((r) => r.e);
    expect(ends.map((e) => [e.promptId, e.paused ?? null])).toEqual([
      [prompt.id, cut],
      [prompt.id, cut],
      [prompt.id, null],
    ]);
    expect(await rows("select id from app.work_prompts where work_session_id = $1", id)).toHaveLength(1);
    const turns = fake.requests().filter((r) => JSON.stringify(r).includes("walnut"));
    expect(turns).toHaveLength(1);
    const usage = await rows("select kind from app.ai_usage_records where work_session_id = $1", id);
    expect(usage).toHaveLength(1);

    // The session is free: an ordinary message runs next.
    const next = await ok(admin.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "And now?" }));
    await status(next.id, "completed");
  },
  120_000,
);

it("a turn cut by a restart of the computer goes on in the same conversation and ends once (ADR-0200)", async () => {
  const id = await openSession();
  // Something is saved before the cut, as in every session but a brand-new one.
  const first = await ok(
    admin.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "Say hazel." }),
  );
  await status(first.id, "completed");
  fake.reset();
  // It waits for a person at a command, so the computer restarts with the turn at work.
  const body = 'Say the word walnut. [[call Bash {"command":"echo walnut > note.txt"}]]';
  const prompt = await ok(admin.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body }));
  const asked = () => fake.requests().filter((r) => JSON.stringify(r).includes("walnut")).length;
  const approvals = (state: string) =>
    rows("select id from app.work_approvals where work_session_id = $1 and status = $2", id, state);
  await eventually(async () => (await approvals("pending")).length === 1, 20_000);
  expect(asked()).toBe(1);
  expect((await promptRow(prompt.id)).status).toBe("running");
  await daemon!.stop();
  daemon = await bootDaemon();
  await daemon.start();
  await eventually(async () => (await promptRow(prompt.id)).status === "completed", 40_000);
  // The model is asked once more, in the conversation that has the request; the command never ran.
  expect(asked()).toBe(2);
  expect(await approvals("pending")).toEqual([]);
  expect(await approvals("expired")).toHaveLength(1);
  const seen = await rows(
    `select payload->'event'->>'type' type, payload->'event'->>'runtimeSessionId' conversation,
            payload->'event'->>'promptId' prompt from app.stream_events
      where stream_id = $1 and payload->'event'->>'type' in ('session.started', 'prompt.completed') order by seq`,
    `ws:${id}`,
  );
  expect(new Set(seen.filter((e) => e.type === "session.started").map((e) => e.conversation)).size).toBe(1);
  expect(seen.filter((e) => e.prompt === prompt.id)).toHaveLength(1);
  expect(await rows("select id from app.work_prompts where work_session_id = $1", id)).toHaveLength(2);
  const next = await ok(admin.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "And now?" }));
  await status(next.id, "completed");
}, 120_000);

it("a first turn that was cut before Claude Code saved anything goes on in a new conversation with its request", async () => {
  const id = await openSession();
  const body = 'Say the word chestnut. [[call Bash {"command":"echo chestnut > note.txt"}]]';
  const prompt = await ok(admin.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body }));
  /** Carried by the message that goes on, never by the first one or by the request for a title. */
  const again = () => fake.requests().filter((r) => JSON.stringify(r).includes("The request was:")).length;
  const pending = () =>
    rows("select id from app.work_approvals where work_session_id = $1 and status = 'pending'", id);
  await eventually(async () => (await pending()).length === 1, 20_000);
  const [cut] = await pending();
  await daemon!.stop();
  // The cut came first: Claude Code has nothing on disk to resume.
  rmSync(join(home, "claude", "projects"), { recursive: true });
  daemon = await bootDaemon();
  await daemon.start();
  // The model reads the whole request again, so it asks for its command again. Nobody has to write it twice.
  await eventually(async () => {
    const [now] = await pending();
    return now !== undefined && now.id !== cut?.id;
  }, 40_000);
  expect(again()).toBe(1);
  const [approval] = await pending();
  await ok(
    admin.request("POST", `/api/v1/work-sessions/${id}/approvals/${approval!.id}`, { decision: "once" }),
  );
  await status(prompt.id, "completed");
  const conversations = await rows(
    `select distinct payload->'event'->>'runtimeSessionId' id from app.stream_events
      where stream_id = $1 and payload->'event'->>'type' = 'session.started'`,
    `ws:${id}`,
  );
  expect(conversations).toHaveLength(2);
  const next = await ok(admin.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "And now?" }));
  await status(next.id, "completed");
  expect(await rows("select id from app.work_prompts where work_session_id = $1", id)).toHaveLength(2);
}, 120_000);

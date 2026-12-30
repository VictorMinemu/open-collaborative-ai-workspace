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
  const runtime = new ClaudeCodeRuntime({
    claudePath: realClaudeCli(),
    detect: async () => ({
      id: "claude-code",
      installed: true,
      version: PINNED_RUNTIME_VERSIONS["claude-code"].cli,
      loggedIn: false,
    }),
  });
  const made = await Daemon.create({
    home: join(home, "profile"),
    env: { CODEX_HOME: join(home, "codex") },
    authority,
    config: { serverUrl: stack.baseUrl, deviceId, deviceKeyRef: authority.context.reference },
    controlSocket: false,
    runtimes: [runtime],
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    link: { backoffMinMs: 50, backoffMaxMs: 100 },
  });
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

it.each<Cut>(["usage", "access"])(
  "a turn cut twice (%s) goes on in the same conversation and ends once",
  async (cut) => {
    const { id } = await ok(
      admin.request("POST", "/api/v1/work-sessions", { projectId, runtime: "claude-code" }),
    );
    await eventually(
      async () =>
        (await rows("select status from app.work_sessions where id = $1", id))[0]?.status === "idle",
      30_000,
    );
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

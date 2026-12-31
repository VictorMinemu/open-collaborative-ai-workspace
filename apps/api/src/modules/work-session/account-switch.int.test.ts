import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, sentAgain } from "../../testing-device";
import { afterPromptDenial, prepareSessionActions } from "../../testing-work-session-core";
import { invite, pairDevice, workPromptIntent } from "../../testing-workzone";

/**
 * Phase 07.18-10, the phase's API end to end (D-06, D-07, D-08, D-13; PD-05, PD-08, PD-14, PD-15, PD-16, PD-20; E4,
 * E11, E12, E17) on a real PostgreSQL + Redis and the full API: a pool account that reaches its limit mid-turn cools
 * until its reset, and the same turn (same prompt id) re-runs on the next usable account, at most three times, shown in
 * the session and audited. A device acts only on the account its own live session uses.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

/** Token-shaped values joined at runtime, so no credential-shaped literal sits whole in the repository. */
const setupToken = (fill: string) => ["sk", "ant", "oat01", fill.repeat(48)].join("-");
const TA = setupToken("A");
const TB = setupToken("B");
const TC = setupToken("C");
const TD = setupToken("D");
const TOKENS = [TA, TB, TC, TD];

let stack: TestStack;
let su: pg.Client;
let victor: TestClient; // admin
let sam: TestClient; // developer, owner of the devices
let controlsReady = false;

interface Dev {
  device: FakeDevice;
  deviceId: string;
  projectId: string;
}
let pool: Dev; // hello.accountPool = 1, Claude signed in
let other: Dev; // hello.accountPool = 1, Claude signed in (another device of Sam's)
let noLogin: Dev; // hello.accountPool = 1, Claude not signed in

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

async function connectDevice(
  name: string,
  project: string,
  opts: Parameters<typeof FakeDevice.connect>[3],
): Promise<Dev> {
  const paired = await pairDevice(stack, sam, name);
  const device = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, opts);
  device.send({
    type: "projects.sync",
    projects: [{ localId: `lp_${project}`, name: project, gitRemote: null, defaultBranch: "main" }],
  });
  await device.next((f) => f.type === "projects.ack");
  const projects = (await ok(sam.request("GET", "/api/v1/projects"))).projects as Json[];
  return { device, deviceId: paired.deviceId, projectId: projects.find((p) => p.name === project)!.id };
}

const addToken = async (label: string, token: string) =>
  (await ok(victor.request("POST", "/api/v1/account-pool/claude/accounts", { label, token }))).id as string;

const setPolicy = (body: Json) => ok(victor.request("PUT", "/api/v1/account-pool/claude/policy", body));

const startOn = (dev: Dev) =>
  sam.request("POST", "/api/v1/work-sessions", { projectId: dev.projectId, runtime: "claude-code" });

/** Start on `dev`, take its `session.start` frame, and bring the session to idle as the daemon does. */
async function startIdle(dev: Dev) {
  const session = await ok(startOn(dev));
  const id = session.id as string;
  const frame = await dev.device.command("session.start", id);
  dev.device.ack(frame.id);
  dev.device.event(id, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: `rt-${id}`,
    model: "claude-opus-5-5",
    permissionMode: "default",
  });
  dev.device.event(id, { type: "session.state", status: "idle" });
  await eventually(async () => (await sessionOf(id)).status === "idle");
  // Seed only Sam on the first live session, after the account was selected.
  if (!controlsReady) {
    await prepareSessionActions(stack, victor, sam, id, [G.PROMPT, G.QUEUE, G.STEER]);
    controlsReady = true;
  }
  return { id, session, frame };
}

const sessionOf = async (id: string) =>
  (await ok(sam.request("GET", `/api/v1/work-sessions/${id}`))).session as Json;

const sessionRow = async (id: string) =>
  (await su.query("select pool_account_id, last_error, status from app.work_sessions where id = $1", [id]))
    .rows[0] as Json;

const accountRow = async (id: string) =>
  (await su.query("select * from app.account_pool_accounts where id = $1", [id])).rows[0] as Json;

const promptRow = async (id: string) =>
  (await su.query("select status, account_switches from app.work_prompts where id = $1", [id]))
    .rows[0] as Json;

const auditOf = async (action: string, sessionId: string) =>
  (
    await su.query(
      "select metadata, device_id, actor_kind from app.audit_events where action = $1 and session_id = $2 order by occurred_at, id",
      [action, sessionId],
    )
  ).rows as Array<{ metadata: Json; device_id: string | null; actor_kind: string }>;

const switchedEvents = async (id: string) =>
  (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'work_session.event' and payload->'event'->>'type' = 'account.switched' order by seq",
      [`ws:${id}`],
    )
  ).rows.map((r) => r.payload.event as Json);

const prompt = async (id: string, body = "Fix the rounding error") =>
  (await ok(sam.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body }))).id as string;

/** The device reports that the session's account reached its limit (PD-05: before the turn's `prompt.completed`). */
function limited(
  dev: Dev,
  sessionId: string,
  f: { promptId: string | null; accountId: string | null; reason?: string; resetsAt?: Date | null },
) {
  dev.device.send({
    type: "session.account_limited",
    sessionId,
    promptId: f.promptId,
    accountId: f.accountId,
    reason: f.reason ?? "five_hour",
    resetsAt: f.resetsAt === undefined || f.resetsAt === null ? null : f.resetsAt.toISOString(),
    at: new Date().toISOString(),
  });
}

/** The turn's end as the device reports it after a limit: the prompt failed. */
function failTurn(dev: Dev, sessionId: string, promptId: string) {
  dev.device.event(sessionId, {
    type: "prompt.completed",
    promptId,
    usage: { inputTokens: 1, outputTokens: 0 },
    isError: true,
  });
}

/** Answer the prompt's turn as the daemon does, so the session is idle again. */
async function finishTurn(dev: Dev, id: string, frame: { id: string; payload: Json }) {
  dev.device.ack(frame.id);
  dev.device.event(id, { type: "prompt.started", promptId: frame.payload.promptId });
  dev.device.event(id, {
    type: "prompt.completed",
    promptId: frame.payload.promptId,
    usage: { inputTokens: 1, outputTokens: 1 },
  });
  await eventually(async () => (await promptRow(frame.payload.promptId as string)).status === "completed");
}

/** The prompt was dispatched with `frame`; the device starts it, then its account reaches the limit. */
async function limitTurn(
  dev: Dev,
  id: string,
  frame: { id: string; payload: Json },
  f: { accountId: string | null; reason?: string; resetsAt?: Date | null },
) {
  const promptId = frame.payload.promptId as string;
  dev.device.ack(frame.id);
  dev.device.event(id, { type: "prompt.started", promptId });
  limited(dev, id, { promptId, ...f });
  failTurn(dev, id, promptId);
}

beforeAll(async () => {
  vi.stubEnv("OCW_DEVICE_OFFLINE_GRACE_MS", "300");
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  victor = new TestClient(stack.baseUrl);
  await ok(
    victor.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  ({ client: sam } = await invite(stack, victor, "sam@example.test", "Sam", "developer"));
  pool = await connectDevice("Pool Mac", "pool-repo", { accountPool: 1, steer: 1 });
  other = await connectDevice("Other Mac", "other-repo", { accountPool: 1 });
  noLogin = await connectDevice("Fresh Mac", "fresh-repo", { accountPool: 1, claudeLoggedIn: false });
}, 180_000);

afterAll(async () => {
  for (const d of [pool, other, noLogin]) await d?.device.close().catch(() => {});
  await su?.end();
  await stack?.stop();
  vi.unstubAllEnvs();
});

/** Every test starts from an empty pool with the default policy. */
beforeEach(async () => {
  await su.query("update app.account_pool_accounts set removed_at = now() where removed_at is null");
  await su.query("delete from app.account_pool_policies");
});

describe("a limit mid-turn cools the account and the same turn re-runs on the next one (D-07, D-08, PD-05, PD-14)", () => {
  it("A reaches its limit: A cools until its reset, P is sent again with B's token, shown and audited", async () => {
    const a = await addToken("A", TA);
    const b = await addToken("B", TB);
    const { id } = await startIdle(pool);
    expect((await sessionRow(id)).pool_account_id).toBe(a);
    const sent = await ok(
      afterPromptDenial(victor, sam, id, () =>
        sam.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "Fix the rounding error" }),
      ),
    );
    const p = sent.id as string;
    const first = await pool.device.command("prompt", id);
    expect(first.payload).toMatchObject({ promptId: p, account: { accountId: a, oauthToken: TA } });

    const resetsAt = new Date(Date.now() + 2 * 3_600_000);
    await limitTurn(pool, id, first, { accountId: a, resetsAt });

    const again = await pool.device.command("prompt", id);
    expect(again.payload.promptId).toEqual(sentAgain(p));
    expect(again.payload.account).toEqual({ kind: "token", accountId: b, label: "B", oauthToken: TB });
    const row = await accountRow(a);
    expect(new Date(row.cooldown_until).toISOString()).toBe(resetsAt.toISOString());
    expect(row.limit_reason).toBe("five_hour");
    expect(await promptRow(p)).toMatchObject({ account_switches: 1 });
    expect((await sessionRow(id)).pool_account_id).toBe(b);
    expect(await switchedEvents(id)).toEqual([
      {
        type: "account.switched",
        fromLabel: "A",
        toLabel: "B",
        reason: "limit",
        until: resetsAt.toISOString(),
      },
    ]);
    const s = await sessionOf(id);
    expect(s.poolAccount).toEqual({ id: b, label: "B", provider: "claude" });
    expect(s.lastError).toBeNull();

    const [lim, ...moreLimited] = await auditOf("account_pool.limited", id);
    expect(moreLimited).toHaveLength(0);
    expect(lim!.device_id).toBe(pool.deviceId);
    expect(lim!.metadata).toMatchObject({
      accountId: a,
      reason: "five_hour",
      cooldownUntil: resetsAt.toISOString(),
    });
    const [sw, ...moreSwitched] = await auditOf("account_pool.switched", id);
    expect(moreSwitched).toHaveLength(0);
    expect(sw!.metadata).toMatchObject({ fromAccountId: a, toAccountId: b, reason: "limit" });

    await finishTurn(pool, id, again);
    expect((await promptRow(p)).status).toBe("completed");
  });

  it("the same frame replayed (offline log) changes nothing more", async () => {
    const a = await addToken("A", TA);
    await addToken("B", TB);
    const { id } = await startIdle(pool);
    await prompt(id);
    const first = await pool.device.command("prompt", id);
    const p = first.payload.promptId as string;
    const resetsAt = new Date(Date.now() + 3_600_000);
    const attempt = async () => {
      const row = await su.query(
        "select execution_grant->>'id' grant_id from app.work_prompts where work_session_id=$1 and id=$2",
        [id, p],
      );
      expect(row.rows[0].grant_id).toEqual(expect.any(String));
      return row.rows[0].grant_id as string;
    };
    const original = await attempt();
    await limitTurn(pool, id, first, { accountId: a, resetsAt });
    const again = await pool.device.command("prompt", id);

    const replacement = await attempt();
    expect(replacement).not.toBe(original);
    limited(pool, id, { promptId: p, accountId: a, resetsAt });
    await finishTurn(pool, id, again);
    expect(await promptRow(p)).toMatchObject({ status: "completed", account_switches: 1 });
    expect(await switchedEvents(id)).toHaveLength(1);
    expect(await auditOf("account_pool.limited", id)).toHaveLength(1);
    expect(await auditOf("account_pool.switched", id)).toHaveLength(1);
    expect(pool.device.pending("prompt").filter((f) => f.sessionId === id)).toHaveLength(0);
    const actions = async (action: string) =>
      (await auditOf(`work_prompt.${action}`, id)).map((e) => e.metadata);
    expect((await actions("dispatched")).map((e) => e.attemptId)).toEqual([original, replacement]);
    expect(await actions("requeued")).toMatchObject([
      { promptId: p, attemptId: original, reason: "account_replaced", status: "queued" },
    ]);
    expect(await actions("completed")).toMatchObject([
      { promptId: p, attemptId: replacement, status: "completed" },
    ]);
    const charges = await su.query(
      "select subject_id from app.ai_usage_records where work_session_id=$1 and kind='work_zone'",
      [id],
    );
    expect(charges.rows).toEqual([{ subject_id: replacement }]);
  });
});

const hours = (n: number) => new Date(Date.now() + n * 3_600_000);
const setEnabled = (id: string, enabled: boolean) =>
  ok(victor.request("PATCH", `/api/v1/account-pool/accounts/${id}`, { enabled }));

describe("a turn sent again is a new message for the runtime and the same prompt for everybody else", () => {
  const TARGET = { attemptId: expect.any(String) };

  it("the end of its first delivery, told late, does not end the second one", async () => {
    const a = await addToken("A", TA);
    await addToken("B", TB);
    const paired = await pairDevice(stack, sam, "Flaky Mac");
    const opts = { accountPool: 1 } as const;
    const flaky: Dev = {
      ...paired,
      device: await FakeDevice.connect(stack.baseUrl, paired.token, undefined, opts),
      projectId: "",
    };
    flaky.device.send({
      type: "projects.sync",
      projects: [{ localId: "lp_flaky", name: "flaky-repo", gitRemote: null, defaultBranch: "main" }],
    });
    await flaky.device.next((f) => f.type === "projects.ack");
    const projects = (await ok(sam.request("GET", "/api/v1/projects"))).projects as Json[];
    flaky.projectId = projects.find((p) => p.name === "flaky-repo")!.id;
    const { id } = await startIdle(flaky);
    const p = await prompt(id);
    const first = await flaky.device.command("prompt", id);
    flaky.device.ack(first.id);
    flaky.device.event(id, { type: "prompt.started", promptId: p });
    limited(flaky, id, { promptId: p, accountId: a, resetsAt: hours(1) });
    await eventually(async () => (await promptRow(p)).status === "queued");
    // The link is lost for long before the turn's end is told. The process lives on.
    await flaky.device.close();
    await eventually(async () => (await sessionRow(id)).status === "host_offline");
    flaky.device = await FakeDevice.connect(stack.baseUrl, paired.token, [id], opts);
    const again = await flaky.device.command("prompt", id);
    expect(again.payload.promptId).toEqual(sentAgain(p));
    // The tools of the turn that runs now stay with it.
    const retired: unknown[] = [];
    const retire = (...of: unknown[]) => retired.push(of.at(-1));
    const relay = vi
      .spyOn(stack.built.deviceHub, "connectorsOn")
      .mockReturnValue({ retire } as unknown as ReturnType<typeof stack.built.deviceHub.connectorsOn>);
    flaky.device.lateEvent(id, {
      type: "prompt.completed",
      promptId: p,
      usage: { inputTokens: 1, outputTokens: 0 },
      isError: true,
    });
    flaky.device.ack(again.id);
    flaky.device.event(id, { type: "prompt.started", promptId: p });
    await eventually(async () => (await promptRow(p)).status === "running");
    expect(retired).toEqual([]);
    await finishTurn(flaky, id, again);
    await eventually(async () => retired.length > 0);
    expect(retired).toEqual([p]);
    relay.mockRestore();
    await flaky.device.close();
  });

  it("the runtime's own frames, a steer and Stop all name it as that delivery wrote it", async () => {
    const a = await addToken("A", TA);
    await addToken("B", TB);
    const { id } = await startIdle(pool);
    const p = await prompt(id);
    const first = await pool.device.command("prompt", id);
    expect(first.payload).toMatchObject({ promptId: p, controlTarget: { ...TARGET, promptId: p } });
    await limitTurn(pool, id, first, { accountId: a, resetsAt: hours(1) });

    const again = await pool.device.command("prompt", id);
    const p2 = again.payload.promptId as string;
    expect(p2).toEqual(sentAgain(p));
    expect(again.payload.controlTarget).toEqual({ ...TARGET, promptId: p2 });
    expect(Object.keys(again.payload).filter((k) => /delivery/iu.test(k))).toEqual([]);
    pool.device.ack(again.id);
    pool.device.event(id, { type: "prompt.started", promptId: p2 });
    await eventually(async () => (await promptRow(p)).status === "running");

    const added = await prompt(id, "And the tests");
    await ok((await workPromptIntent(sam, id, { steer: added })).send());
    const steer = await pool.device.command("prompt", id);
    expect(steer.payload).toMatchObject({
      delivery: "steer",
      promptId: added,
      controlTarget: { ...TARGET, promptId: p2 },
    });
    pool.device.ack(steer.id);
    pool.device.event(id, { type: "prompt.steered", promptId: added, intoPromptId: p2 });
    await eventually(async () => (await promptRow(added)).status === "running");

    await ok(sam.request("POST", `/api/v1/work-sessions/${id}/interrupt`));
    const stop = await pool.device.command("interrupt", id);
    expect(stop.payload.controlTarget).toEqual({ ...TARGET, promptId: p2 });
    pool.device.ack(stop.id);
    for (const promptId of [added, p2])
      pool.device.event(id, {
        type: "prompt.completed",
        promptId,
        usage: { inputTokens: 1, outputTokens: 1 },
        interrupted: true,
      });
    await eventually(async () => (await sessionOf(id)).status === "idle");
    expect((await promptRow(p)).status).toBe("cancelled");

    // Nobody but the device ever sees the other writing.
    const seen = await su.query(
      `select (select count(*)::int from app.stream_events where strpos(payload::text, $1) > 0)
            + (select count(*)::int from app.audit_events where strpos(metadata::text, $1) > 0) other,
              (select count(*)::int from app.stream_events where stream_id = $3
                and payload->'event'->>'type' = 'prompt.completed' and payload->'event'->>'promptId' = $2) ended,
              (select count(*)::int from app.work_prompts where work_session_id = $4) prompts`,
      [p2, p, `ws:${id}`, id],
    );
    expect(seen.rows[0]).toEqual({ other: 0, ended: expect.any(Number), prompts: 2 });
    expect(seen.rows[0].ended).toBeGreaterThan(0);
  });

  it("every delivery has its own writing, and a replay after a reconnect keeps the one it had", async () => {
    const [a, b] = [await addToken("A", TA), await addToken("B", TB)];
    await addToken("C", TC);
    const paired = await pairDevice(stack, sam, "Replay Mac");
    const device = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, { accountPool: 1 });
    device.send({
      type: "projects.sync",
      projects: [{ localId: "lp_replay", name: "replay-repo", gitRemote: null, defaultBranch: "main" }],
    });
    await device.next((f) => f.type === "projects.ack");
    const projects = (await ok(sam.request("GET", "/api/v1/projects"))).projects as Json[];
    const dev = {
      device,
      deviceId: paired.deviceId,
      projectId: projects.find((x) => x.name === "replay-repo")!.id,
    };
    const { id } = await startIdle(dev);
    const p = await prompt(id);
    await limitTurn(dev, id, await dev.device.command("prompt", id), { accountId: a, resetsAt: hours(1) });
    const second = await dev.device.command("prompt", id);
    await limitTurn(dev, id, second, { accountId: b, resetsAt: hours(1) });
    const third = await dev.device.command("prompt", id);
    expect([second.payload.promptId, third.payload.promptId]).toEqual([sentAgain(p), sentAgain(p)]);
    expect(third.payload.promptId).not.toBe(second.payload.promptId);

    // The link is lost before the device confirms the command.
    await dev.device.close();
    dev.device = await FakeDevice.openPaired(stack.baseUrl, paired.token);
    dev.device.send({
      type: "hello",
      protocolVersion: 1,
      resume: 1,
      accountPool: 1,
      device: { name: "Replay Mac", platform: "darwin" },
      runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
    });
    await dev.device.next((f) => f.type === "welcome");
    dev.device.send({ type: "resume", sessions: [id] });
    const replay = await dev.device.command("prompt", id);
    expect([replay.id, replay.payload.promptId]).toEqual([third.id, third.payload.promptId]);
    await finishTurn(dev, id, replay);
    await dev.device.close();
  });

  it("a turn that has used every writing fails with a reason, and the next message runs", async () => {
    const a = await addToken("A", TA);
    await addToken("B", TB);
    const { id } = await startIdle(pool);
    const p = await prompt(id);
    const first = await pool.device.command("prompt", id);
    const letters = p.replace(/[^a-f]/gu, "").length;
    // Earlier deliveries, all confirmed: the one that runs stays the last.
    await su.query(
      `insert into app.device_commands (organization_id, device_id, work_session_id, kind, status, created_at, acked_at, payload)
       select organization_id, device_id, work_session_id, kind, 'acked', created_at - interval '1 day', now(),
              jsonb_build_object('promptId', $2::text)
         from app.device_commands, generate_series(2, $3::int) where id = $1`,
      [first.id, p, 2 ** letters],
    );
    await limitTurn(pool, id, first, { accountId: a, resetsAt: hours(1) });
    await eventually(async () => (await promptRow(p)).status === "failed");
    expect(await sessionOf(id)).toMatchObject({
      status: "idle",
      lastError: expect.stringContaining("too many times"),
    });
    expect(await auditOf("work_prompt.refused", id)).toMatchObject([
      { metadata: { promptId: p, reason: "sent_too_often" } },
    ]);
    const next = await prompt(id, "Go on");
    const sent = await pool.device.command("prompt", id);
    expect(sent.payload.promptId).toBe(next);
    await finishTurn(pool, id, sent);
  });
});

describe("every limit case ends in a defined outcome (D-06, D-08, PD-15, PD-16, E3, E4, E17)", () => {
  it("three switches at most: A → B → C → D, the fourth limit cools D and the turn waits for the first reset (E4, ADR-0178)", async () => {
    await setPolicy({ fallbackToDeviceLogin: false });
    const ids = [
      await addToken("A", TA),
      await addToken("B", TB),
      await addToken("C", TC),
      await addToken("D", TD),
    ];
    const resets = [hours(1), hours(2), hours(3), hours(4)];
    const { id } = await startIdle(pool);
    const p = await prompt(id);
    for (let i = 0; i < 4; i++) {
      const frame = await pool.device.command("prompt", id);
      expect(frame.payload.promptId).toEqual(i === 0 ? p : sentAgain(p));
      expect((frame.payload.account as Json).accountId).toBe(ids[i]);
      await limitTurn(pool, id, frame, { accountId: ids[i]!, resetsAt: resets[i]! });
    }
    // Its attempts start again when it goes on.
    await eventually(async () => (await promptRow(p)).status === "queued");
    expect(await promptRow(p)).toMatchObject({ account_switches: 0 });
    expect(new Date((await accountRow(ids[3]!)).cooldown_until).toISOString()).toBe(resets[3]!.toISOString());
    expect((await sessionRow(id)).pool_account_id).toBe(ids[3]);
    expect((await switchedEvents(id)).map((e) => [e.fromLabel, e.toLabel])).toEqual([
      ["A", "B"],
      ["B", "C"],
      ["C", "D"],
    ]);
    expect(await auditOf("account_pool.limited", id)).toHaveLength(4);
    expect(await auditOf("account_pool.switched", id)).toHaveLength(3);
    expect(await sessionOf(id)).toMatchObject({
      status: "idle",
      lastError: null,
      waiting: { reason: "usage", until: resets[0]!.toISOString(), promptId: p },
    });
    expect(pool.device.pending("prompt").filter((f) => f.sessionId === id)).toHaveLength(0);
  });

  it("after three switches with fallback on, the turn goes on with the device's own login (ADR-0178)", async () => {
    const ids = [
      await addToken("A", TA),
      await addToken("B", TB),
      await addToken("C", TC),
      await addToken("D", TD),
    ];
    const { id } = await startIdle(pool);
    const p = await prompt(id);
    for (const accountId of ids)
      await limitTurn(pool, id, await pool.device.command("prompt", id), { accountId, resetsAt: hours(1) });
    const own = await pool.device.command("prompt", id);
    expect(own.payload).toMatchObject({ promptId: sentAgain(p), account: null });
    await finishTurn(pool, id, own);
    expect(await promptRow(p)).toMatchObject({ status: "completed" });
  });

  it("no usable account after a limit, fallback on: the turn re-runs on the device's own login", async () => {
    const a = await addToken("A", TA);
    const b = await addToken("B", TB);
    const { id } = await startIdle(pool);
    const p = await prompt(id);
    await limitTurn(pool, id, await pool.device.command("prompt", id), { accountId: a, resetsAt: hours(1) });
    const onB = await pool.device.command("prompt", id);
    const untilB = hours(2);
    await limitTurn(pool, id, onB, { accountId: b, resetsAt: untilB });
    const onLogin = await pool.device.command("prompt", id);
    expect(onLogin.payload.promptId).toEqual(sentAgain(p));
    expect(onLogin.payload.account).toBeNull();
    expect((await switchedEvents(id))[1]).toEqual({
      type: "account.switched",
      fromLabel: "B",
      toLabel: null,
      reason: "limit",
      until: untilB.toISOString(),
    });
    expect((await sessionOf(id)).poolAccount).toBeNull();
    await finishTurn(pool, id, onLogin);
    expect(await promptRow(p)).toMatchObject({ status: "completed", account_switches: 2 });
  });

  it("no usable account after a limit, fallback off: the turn waits for the first reset (ADR-0178)", async () => {
    const a = await addToken("A", TA);
    const b = await addToken("B", TB);
    await setPolicy({ fallbackToDeviceLogin: false });
    const { id } = await startIdle(pool);
    const p = await prompt(id);
    const untilA = hours(1);
    await limitTurn(pool, id, await pool.device.command("prompt", id), { accountId: a, resetsAt: untilA });
    await limitTurn(pool, id, await pool.device.command("prompt", id), { accountId: b, resetsAt: hours(2) });
    await eventually(async () => (await promptRow(p)).status === "queued");
    expect(await sessionOf(id)).toMatchObject({
      status: "idle",
      lastError: null,
      waiting: { reason: "usage", until: untilA.toISOString(), promptId: p },
    });
    expect(await switchedEvents(id)).toHaveLength(1);
    expect(pool.device.pending("prompt").filter((f) => f.sessionId === id)).toHaveLength(0);
  });

  it("auth_failed: A needs a new sign-in (no cooldown) and the turn re-runs on B", async () => {
    const a = await addToken("A", TA);
    const b = await addToken("B", TB);
    const { id } = await startIdle(pool);
    const p = await prompt(id);
    await limitTurn(pool, id, await pool.device.command("prompt", id), {
      accountId: a,
      reason: "auth_failed",
      resetsAt: null,
    });
    const again = await pool.device.command("prompt", id);
    expect(again.payload).toMatchObject({
      promptId: sentAgain(p),
      account: { accountId: b, oauthToken: TB },
    });
    const row = await accountRow(a);
    expect(row.credential_state).toBe("needs_sign_in");
    expect(row.cooldown_until).toBeNull();
    expect(await switchedEvents(id)).toEqual([
      { type: "account.switched", fromLabel: "A", toLabel: "B", reason: "unavailable", until: null },
    ]);
    const [lim] = await auditOf("account_pool.limited", id);
    expect(lim!.metadata).toMatchObject({ accountId: a, reason: "auth_failed", cooldownUntil: null });
    const view = await ok(victor.request("GET", "/api/v1/account-pool"));
    expect((view.claude.accounts as Json[]).find((x) => x.id === a)?.status).toBe("needs_sign_in");
    await finishTurn(pool, id, again);
  });

  it("a limit on the device's own login moves the session to a ready pool account (E17)", async () => {
    const b = await addToken("B", TB);
    await setEnabled(b, false);
    const { id } = await startIdle(pool);
    expect((await sessionRow(id)).pool_account_id).toBeNull();
    await setEnabled(b, true);
    const p = await prompt(id);
    const first = await pool.device.command("prompt", id);
    expect(first.payload.account).toBeNull();
    const resetsAt = hours(1);
    await limitTurn(pool, id, first, { accountId: null, resetsAt });
    const again = await pool.device.command("prompt", id);
    expect(again.payload).toMatchObject({
      promptId: sentAgain(p),
      account: { accountId: b, oauthToken: TB },
    });
    expect(await switchedEvents(id)).toEqual([
      {
        type: "account.switched",
        fromLabel: null,
        toLabel: "B",
        reason: "limit",
        until: resetsAt.toISOString(),
      },
    ]);
    expect(await auditOf("account_pool.limited", id)).toHaveLength(0);
    await finishTurn(pool, id, again);
  });

  it("a limit without a reset cools the account for 5 minutes (E3)", async () => {
    const a = await addToken("A", TA);
    await addToken("B", TB);
    const { id } = await startIdle(pool);
    await prompt(id);
    const before = Date.now();
    await limitTurn(pool, id, await pool.device.command("prompt", id), { accountId: a, resetsAt: null });
    const again = await pool.device.command("prompt", id);
    const until = new Date((await accountRow(a)).cooldown_until).getTime();
    expect(until).toBeGreaterThanOrEqual(before + 300_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 300_000);
    await finishTurn(pool, id, again);
  });
});

describe("07.13.1.1.4 review: steers and the session's account (WR-03, WR-06)", () => {
  const steer = (id: string, promptId: string) =>
    sam.request("POST", `/api/v1/work-sessions/${id}/prompts/${promptId}/steer`);

  /** `p` was dispatched with `frame`; the device acks and starts it. */
  async function started(id: string, frame: { id: string; payload: Json }) {
    pool.device.ack(frame.id);
    pool.device.event(id, { type: "prompt.started", promptId: frame.payload.promptId });
    await eventually(async () => (await promptRow(frame.payload.promptId as string)).status === "running");
  }

  /** Queue `body` and steer it; the steer command is acked. */
  async function steered(id: string, body: string): Promise<string> {
    const q = await prompt(id, body);
    await ok(steer(id, q));
    const cmd = await pool.device.command("prompt", id);
    expect(cmd.payload).toMatchObject({ promptId: q, delivery: "steer" });
    pool.device.ack(cmd.id);
    return q;
  }

  it("WR-03: a limit continues the turn first, then its unjoined steer; the joined one is already in the conversation", async () => {
    const a = await addToken("A", TA);
    const b = await addToken("B", TB);
    const { id } = await startIdle(pool);
    const p = await prompt(id, "Main");
    const first = await pool.device.command("prompt", id);
    await started(id, first);
    const joined = await steered(id, "Joined steer");
    pool.device.event(id, { type: "prompt.steered", promptId: joined, intoPromptId: p });
    await eventually(async () => (await promptRow(joined)).status === "running");
    const unjoined = await steered(id, "Unjoined steer");

    limited(pool, id, { promptId: p, accountId: a, resetsAt: hours(1) });
    failTurn(pool, id, p);
    // What the device then says of the steers changes nothing. ADR-0178: the joined one is never sent twice.
    failTurn(pool, id, joined);
    failTurn(pool, id, unjoined);
    const again = await pool.device.command("prompt", id);
    expect(again.payload).toMatchObject({ promptId: sentAgain(p), account: { accountId: b } });
    expect((await promptRow(joined)).status).toBe("completed");
    expect((await promptRow(unjoined)).status).toBe("queued");
    await finishTurn(pool, id, again);
    const next = await pool.device.command("prompt", id);
    expect(next.payload.promptId).toEqual(sentAgain(unjoined));
    expect(next.payload).not.toHaveProperty("delivery");
    expect((next.payload.account as Json).accountId).toBe(b);
    await finishTurn(pool, id, next);
    expect(pool.device.pending("prompt").filter((f) => f.sessionId === id)).toHaveLength(0);
  });

  it("WR-06: no steer onto an account the arbiter would replace: 409 account_unavailable, the prompt stays queued", async () => {
    const a = await addToken("A", TA);
    await addToken("B", TB);
    const { id } = await startIdle(pool);
    await prompt(id, "Main");
    const first = await pool.device.command("prompt", id);
    await started(id, first);
    await setEnabled(a, false);
    const q = await prompt(id, "Steer me");
    const res = await steer(id, q);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect((res.body as Json).error.code).toBe("account_unavailable");
    const row = await su.query("select status, steered_into from app.work_prompts where id = $1", [q]);
    expect(row.rows[0]).toEqual({ status: "queued", steered_into: null });
    expect((await sessionRow(id)).pool_account_id).toBe(a);
    expect(pool.device.pending("prompt").filter((f) => (f.payload as Json).promptId === q)).toHaveLength(0);
  });
});

describe("frames that may not act change nothing (D-13, E10, E11, E12)", () => {
  /** A session on `dev` on account A with its prompt running. */
  async function inFlightOnA(dev: Dev = pool) {
    const a = await addToken("A", TA);
    const b = await addToken("B", TB);
    const { id } = await startIdle(dev);
    const p = await prompt(id);
    const frame = await dev.device.command("prompt", id);
    dev.device.ack(frame.id);
    dev.device.event(id, { type: "prompt.started", promptId: p });
    await eventually(async () => (await promptRow(p)).status === "running");
    return { a, b, id, p, frame };
  }

  /** Nothing happened to the session, its prompt or the accounts; nothing audited. */
  async function expectUntouched(id: string, p: string, accounts: string[]) {
    expect(await promptRow(p)).toMatchObject({ status: "running", account_switches: 0 });
    for (const acc of accounts) {
      const row = await accountRow(acc);
      expect(row.cooldown_until).toBeNull();
      expect(row.credential_state).toBe("ok");
    }
    expect(await switchedEvents(id)).toHaveLength(0);
    expect(await auditOf("account_pool.limited", id)).toHaveLength(0);
  }

  /** Wait until the link applied every frame sent before a marker event (one link, frames in order). */
  async function settle(dev: Dev, id: string) {
    const marker = `marker-${Math.random().toString(36).slice(2)}`;
    dev.device.event(id, { type: "assistant.message", messageId: marker, text: marker });
    await eventually(async () => {
      const r = await su.query(
        "select 1 from app.stream_events where stream_id = $1 and payload->'event'->>'messageId' = $2",
        [`ws:${id}`, marker],
      );
      return r.rows.length > 0;
    });
  }

  it("a frame naming account B while the session uses A", async () => {
    const { a, b, id, p, frame } = await inFlightOnA();
    limited(pool, id, { promptId: p, accountId: b, resetsAt: hours(1) });
    await settle(pool, id);
    await expectUntouched(id, p, [a, b]);
    await finishTurn(pool, id, frame);
  });

  it("a frame for a session of another device", async () => {
    const { a, b, id, p, frame } = await inFlightOnA(other);
    const own = await startIdle(pool);
    limited(pool, id, { promptId: p, accountId: a, resetsAt: hours(1) });
    // The frame went on the pool device's link: a marker on one of its own sessions comes after it.
    await settle(pool, own.id);
    await expectUntouched(id, p, [a, b]);
    await finishTurn(other, id, frame);
  });

  it("a frame naming an account of another organization", async () => {
    const { a, b, id, p, frame } = await inFlightOnA();
    const orgB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
      orgB,
      `other-${orgB}`,
    ]);
    const foreign = (
      await su.query(
        "insert into app.account_pool_accounts (organization_id, provider, kind, label, cell_profile_id) values ($1, 'chatgpt', 'cell_profile', 'Theirs', 'openai:theirs') returning id",
        [orgB],
      )
    ).rows[0].id as string;
    limited(pool, id, { promptId: p, accountId: foreign, resetsAt: hours(1) });
    await settle(pool, id);
    await expectUntouched(id, p, [a, b]);
    expect((await accountRow(foreign)).cooldown_until).toBeNull();
    await finishTurn(pool, id, frame);
  });

  it("a frame for a completed prompt cools the account and switches nothing", async () => {
    const a = await addToken("A", TA);
    await addToken("B", TB);
    const { id } = await startIdle(pool);
    const p = await prompt(id);
    await finishTurn(pool, id, await pool.device.command("prompt", id));
    const resetsAt = hours(1);
    limited(pool, id, { promptId: p, accountId: a, resetsAt });
    await settle(pool, id);
    expect(new Date((await accountRow(a)).cooldown_until).toISOString()).toBe(resetsAt.toISOString());
    expect(await auditOf("account_pool.limited", id)).toHaveLength(1);
    expect(await promptRow(p)).toMatchObject({ status: "completed", account_switches: 0 });
    expect(await switchedEvents(id)).toHaveLength(0);
    expect((await sessionRow(id)).pool_account_id).toBe(a);
    expect(pool.device.pending("prompt").filter((f) => f.sessionId === id)).toHaveLength(0);
  });

  it("an account.switched event a device sends is dropped (E12)", async () => {
    await addToken("A", TA);
    const { id } = await startIdle(pool);
    pool.device.event(id, {
      type: "account.switched",
      fromLabel: "A",
      toLabel: "Mallory",
      reason: "limit",
      until: null,
    });
    await settle(pool, id);
    expect(await switchedEvents(id)).toHaveLength(0);
  });
});

// Kept last: every scenario above has run, so the scan covers them all.
describe("E8: the tokens never reach the database outside the secret store", () => {
  it("no device command, audit row or stream event contains a token", async () => {
    for (const token of TOKENS) {
      const like = `%${token}%`;
      const { rows } = await su.query<{ commands: number; audit: number; events: number }>(
        `select
          (select count(*)::int from app.device_commands where payload::text like $1) as commands,
          (select count(*)::int from app.audit_events where metadata::text like $1) as audit,
          (select count(*)::int from app.stream_events where payload::text like $1) as events`,
        [like],
      );
      expect(rows).toEqual([{ commands: 0, audit: 0, events: 0 }]);
    }
  });
});

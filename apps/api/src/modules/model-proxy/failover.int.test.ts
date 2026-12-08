import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { type ModelProxyStack, startModelProxyStack } from "../../testing-model-proxy";
import { invite, pairDevice } from "../../testing-workzone";

/**
 * Phase 07.18.1-16 (D-09, D-10, PROXY-05, PROXY-06; Pitfalls 4, 5, 6, 7) on a real PostgreSQL + Redis, the full API and
 * the in-process fake upstreams: a pool account that hits its plan limit mid-session is cooled and replaced by the
 * proxy with the 07.18 rules (the `account.switched` line, the `account_pool.switched` / `.limited` audit), before the
 * CLI notices when no byte went downstream yet, and never by retrying a stream already partly sent.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

/** Token-shaped values joined at runtime, so no credential-shaped literal sits whole in the repository. */
const setupToken = (fill: string) => ["sk", "ant", "oat01", fill.repeat(48)].join("-");
const TA = setupToken("A");
const TB = setupToken("B");
const TOKENS = [TA, TB];

let stack: ModelProxyStack;
let su: pg.Client;
let victor: TestClient; // admin
let sam: TestClient; // developer, owner of the device and of the sessions
let device: FakeDevice;
let projectId: string;

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const addToken = async (label: string, token: string) =>
  (await ok(victor.request("POST", "/api/v1/account-pool/claude/accounts", { label, token }))).id as string;

/** Sam starts a session of `runtime` on the proxy device and brings it to idle; its id, proxy JWT and pool account. */
async function startProxied(
  runtime: "claude-code" | "codex" = "claude-code",
): Promise<{ id: string; jwt: string; accountId: string }> {
  const created = await ok(sam.request("POST", "/api/v1/work-sessions", { projectId, runtime }));
  const id = created.id as string;
  const frame = await device.command("session.start", id);
  const account = frame.payload.account as Json;
  expect(account.kind).toBe("proxy");
  device.ack(frame.id);
  device.event(id, {
    type: "session.started",
    runtime,
    runtimeSessionId: `rt-${id}`,
    model: runtime === "codex" ? "gpt-6-astra" : "claude-opus-5-5",
    permissionMode: "default",
  });
  device.event(id, { type: "session.state", status: "idle" });
  await eventually(async () => {
    const d = await sam.request("GET", `/api/v1/work-sessions/${id}`);
    return (d.body?.session as { status?: string } | undefined)?.status === "idle";
  });
  return { id, jwt: account.token as string, accountId: account.accountId as string };
}

const anthropicUrl = (path: string) => `${stack.baseUrl}/api/v1/model-proxy/anthropic${path}`;

const messageBody = (text = "say hello") =>
  JSON.stringify({
    model: "claude-opus-5-5",
    max_tokens: 64,
    stream: true,
    system: [{ type: "text", text: "You are Claude Code." }],
    messages: [{ role: "user", content: text }],
  });

const messages = (jwt: string, body: string = messageBody()) =>
  fetch(anthropicUrl("/v1/messages?beta=true"), {
    method: "POST",
    headers: {
      authorization: `Bearer ${jwt}`,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body,
  });

/** The SSE event names of a stream body, in order. */
const eventNames = (text: string) =>
  text
    .split("\n")
    .filter((l) => l.startsWith("event: "))
    .map((l) => l.slice("event: ".length));

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

const sessionRow = async (id: string) =>
  (await su.query("select pool_account_id, last_error, status from app.work_sessions where id = $1", [id]))
    .rows[0] as Json;

const accountRow = async (id: string) =>
  (await su.query("select * from app.account_pool_accounts where id = $1", [id])).rows[0] as Json;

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

/** The bearers the fake saw on its Anthropic Messages requests since `before`, in order. */
const anthropicBearers = (before: number) =>
  stack.fake
    .requests("anthropic")
    .slice(before)
    .map((r) => r.headers.authorization);

beforeAll(async () => {
  stack = await startModelProxyStack({ env: { LOG_LEVEL: "debug" } });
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
  const paired = await pairDevice(stack, sam, "Fresh Mac");
  device = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, {
    accountPool: 1,
    modelProxy: 1,
    claudeLoggedIn: false,
    codexLoggedIn: false,
  });
  device.send({
    type: "projects.sync",
    projects: [{ localId: "lp_repo", name: "repo", gitRemote: null, defaultBranch: "main" }],
  });
  await device.next((f) => f.type === "projects.ack");
  const projects = (await ok(sam.request("GET", "/api/v1/projects"))).projects as Json[];
  projectId = projects.find((p) => p.name === "repo")!.id as string;
}, 180_000);

afterAll(async () => {
  await device?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

/** Every test starts from an empty pool with the default policy (failover) and no fake behaviour. */
beforeEach(async () => {
  await su.query("update app.account_pool_accounts set removed_at = now() where removed_at is null");
  await su.query("delete from app.account_pool_policies");
  await stack.upstream.reset();
});

describe("tracer: a Claude plan limit before the first byte fails over inside the same request (D-09, PROXY-05)", () => {
  it("cools A until its reset, switches the session to B, re-sends the same bytes there; the CLI sees one 200", async () => {
    const a = await addToken("A", TA);
    const b = await addToken("B", TB);
    const { id, jwt, accountId } = await startProxied();
    expect(accountId).toBe(a);
    await stack.upstream.setBehaviour("anthropic", TA, "limit_429", 1);
    const body = messageBody("limit me");
    const before = stack.fake.requests("anthropic").length;
    const startedAt = Date.now();

    const res = await messages(jwt, body);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const names = eventNames(await res.text());
    expect(names[0]).toBe("message_start");
    expect(names.at(-1)).toBe("message_stop");

    // The fake saw A's token, then B's, with the same bytes both times.
    const seen = stack.fake.requests("anthropic").slice(before);
    expect(seen.map((r) => r.headers.authorization)).toEqual([`Bearer ${TA}`, `Bearer ${TB}`]);
    expect(seen.map((r) => r.rawBodySha256)).toEqual([sha256(body), sha256(body)]);

    // A cools until the reset the upstream named (the fake: about an hour), for its 5-hour window.
    const row = await accountRow(a);
    const until = new Date(row.cooldown_until).getTime();
    expect(until).toBeGreaterThan(startedAt + 3_500_000);
    expect(until).toBeLessThan(startedAt + 3_700_000);
    expect(row.limit_reason).toBe("five_hour");
    expect((await accountRow(b)).cooldown_until).toBeNull();

    // The session runs on B now; members see the 07.18 switch line and it is audited once each.
    expect((await sessionRow(id)).pool_account_id).toBe(b);
    const events = await switchedEvents(id);
    expect(events).toEqual([
      {
        type: "account.switched",
        fromLabel: "A",
        toLabel: "B",
        reason: "limit",
        until: new Date(row.cooldown_until).toISOString(),
      },
    ]);
    const switched = await auditOf("account_pool.switched", id);
    expect(switched).toHaveLength(1);
    expect(switched[0]!.metadata).toMatchObject({
      provider: "claude",
      fromAccountId: a,
      toAccountId: b,
      fromLabel: "A",
      toLabel: "B",
      reason: "limit",
    });
    const limited = await auditOf("account_pool.limited", id);
    expect(limited).toHaveLength(1);
    expect(limited[0]!.metadata).toMatchObject({ accountId: a, label: "A", reason: "five_hour" });
    const stored = JSON.stringify([events, switched, limited]);
    for (const token of [...TOKENS, jwt]) expect(stored).not.toContain(token);
  });

  it("the session's next request goes straight to B (sticky)", async () => {
    await addToken("A", TA);
    const b = await addToken("B", TB);
    const { id, jwt } = await startProxied();
    await stack.upstream.setBehaviour("anthropic", TA, "limit_429", 1);
    await (await messages(jwt)).text();
    expect((await sessionRow(id)).pool_account_id).toBe(b);

    const before = stack.fake.requests("anthropic").length;
    const res = await messages(jwt);
    expect(res.status).toBe(200);
    await res.text();
    expect(anthropicBearers(before)).toEqual([`Bearer ${TB}`]);
    expect(await switchedEvents(id)).toHaveLength(1);
  });
});

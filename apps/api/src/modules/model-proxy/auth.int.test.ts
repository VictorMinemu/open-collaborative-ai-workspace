import { randomUUID } from "node:crypto";
import { MODEL_PROXY_TOKEN_TTL_SECONDS } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { type ModelProxyStack, startModelProxyStack } from "../../testing-model-proxy";
import { invite, pairDevice } from "../../testing-workzone";
import { createTokenService } from "../identity/jwt";

/**
 * Phase 07.18.1-10 (D-04, D-05, D-11, PROXY-04; ADR-0057) on a real PostgreSQL + Redis, the full API and the fake
 * Anthropic upstream: every stale, foreign or misused credential is refused before any upstream call, in the shape
 * Claude Code shows as an error (Anthropic's envelope), and only the documented upstream paths exist.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

/** Token-shaped values joined at runtime, so no credential-shaped literal sits whole in the repository. */
const setupToken = (fill: string) => ["sk", "ant", "oat01", fill.repeat(48)].join("-");
const TA = setupToken("A");

let stack: ModelProxyStack;
let su: pg.Client;
let victor: TestClient; // admin of organization A
let sam: TestClient; // developer of organization A, owner of its devices
let eve: TestClient; // admin of organization B
let orgA: string;
let orgB: string;

interface Dev {
  device: FakeDevice;
  deviceId: string;
  deviceToken: string;
  projectId: string;
}
let fresh: Dev; // proxy device, not signed in (organization A)
let other: Dev; // a second proxy device of organization A
let signed: Dev; // proxy device, Claude signed in on it (organization A)
let foreign: Dev; // proxy device of organization B

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

/** Pair a device for `owner`, connect it as a proxy device and announce one project. */
async function connectDevice(
  owner: TestClient,
  name: string,
  project: string,
  claudeLoggedIn = false,
): Promise<Dev> {
  const paired = await pairDevice(stack, owner, name);
  const device = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, {
    accountPool: 1,
    modelProxy: 1,
    claudeLoggedIn,
    codexLoggedIn: false,
  });
  device.send({
    type: "projects.sync",
    projects: [{ localId: `lp_${project}`, name: project, gitRemote: null, defaultBranch: "main" }],
  });
  await device.next((f) => f.type === "projects.ack");
  const projects = (await ok(owner.request("GET", "/api/v1/projects"))).projects as Json[];
  return {
    device,
    deviceId: paired.deviceId,
    deviceToken: paired.token,
    projectId: projects.find((p) => p.name === project)!.id as string,
  };
}

const addToken = async (label: string, token: string) =>
  (await ok(victor.request("POST", "/api/v1/account-pool/claude/accounts", { label, token }))).id as string;

/** Start a Claude session on `dev` as `as`, bring it to idle; its id and the account of its start frame. */
async function startOn(as: TestClient, dev: Dev): Promise<{ id: string; account: Json | null }> {
  const created = await ok(
    as.request("POST", "/api/v1/work-sessions", { projectId: dev.projectId, runtime: "claude-code" }),
  );
  const id = created.id as string;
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
  await eventually(async () => {
    const d = await as.request("GET", `/api/v1/work-sessions/${id}`);
    return (d.body?.session as { status?: string } | undefined)?.status === "idle";
  });
  return { id, account: (frame.payload.account as Json | null) ?? null };
}

/** A proxy session on the fresh device with its start frame's JWT. */
async function proxied(): Promise<{ id: string; jwt: string }> {
  const { id, account } = await startOn(sam, fresh);
  expect(account?.kind).toBe("proxy");
  return { id, jwt: account!.token as string };
}

/** A model-proxy JWT signed by the API's own key, bound as the test says (the claims a wrong mint would carry). */
const sign = async (input: {
  use?: "session" | "catalog";
  subject: string;
  deviceId: string;
  organizationId: string;
}) =>
  (
    await stack.built.core.identity.signModelProxyToken({
      use: input.use ?? "session",
      subject: input.subject,
      deviceId: input.deviceId,
      organizationId: input.organizationId,
      runtime: "claude-code",
    })
  ).token;

const proxyUrl = (path: string) => `${stack.baseUrl}/api/v1/model-proxy/anthropic${path}`;

const body = JSON.stringify({
  model: "claude-opus-5-5",
  max_tokens: 16,
  stream: true,
  messages: [{ role: "user", content: "hello" }],
});

/** Claude Code's Messages request with `authorization` (omit = no credential). */
const messages = (authorization?: string) =>
  fetch(proxyUrl("/v1/messages?beta=true"), {
    method: "POST",
    headers: {
      ...(authorization ? { authorization } : {}),
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body,
  });

/** Every request the fake upstream saw so far, of any kind. */
const upstreamCount = () => stack.fake.requests().length;

/** The answer is Anthropic's auth error and nothing reached upstream. */
async function expectAuthRefusal(res: Response, before: number): Promise<void> {
  expect(res.status).toBe(401);
  const json = (await res.json()) as Json;
  expect(json.type).toBe("error");
  expect(json.error.type).toBe("authentication_error");
  expect(typeof json.error.message).toBe("string");
  expect(upstreamCount()).toBe(before);
}

/** Organization B: Eve leaves A and becomes the owner of her own organization (the cross-tenant matrix pattern). */
async function moveToOrgB(userId: string): Promise<string> {
  const id = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [id, `o-${id}`]);
  await su.query("delete from auth.member where user_id = $1", [userId]);
  await su.query("delete from app.org_members where user_id = $1", [userId]);
  await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    id,
    userId,
  ]);
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eve', 'admin')",
    [id, userId],
  );
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [id, userId]);
  return id;
}

beforeAll(async () => {
  stack = await startModelProxyStack({ env: { LOG_LEVEL: "info" } });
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
  const invited = await invite(stack, victor, "eve@example.test", "Eve", "developer");
  fresh = await connectDevice(sam, "Fresh Mac", "fresh-repo");
  other = await connectDevice(sam, "Other Mac", "other-repo");
  signed = await connectDevice(sam, "Signed Mac", "signed-repo", true);
  const orgRow = await su.query("select organization_id from app.devices where id = $1", [fresh.deviceId]);
  orgA = orgRow.rows[0].organization_id as string;
  orgB = await moveToOrgB(invited.userId);
  eve = invited.client;
  foreign = await connectDevice(eve, "Eve Mac", "eve-repo");
}, 180_000);

afterAll(async () => {
  for (const d of [fresh, other, signed, foreign]) await d?.device.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

/** Every test starts from an empty pool with the default policy and no fake behaviour. */
beforeEach(async () => {
  await su.query("update app.account_pool_accounts set removed_at = now() where removed_at is null");
  await su.query("delete from app.account_pool_policies");
  await stack.upstream.reset();
});

describe("refusals before any upstream call: 401 authentication_error (D-05, PROXY-04)", () => {
  it("no credential", async () => {
    const before = upstreamCount();
    await expectAuthRefusal(await messages(), before);
  });

  it("a malformed bearer, and a junk x-api-key", async () => {
    const before = upstreamCount();
    await expectAuthRefusal(await messages("Bearer not-a-jwt"), before);
    const res = await fetch(proxyUrl("/v1/messages"), {
      method: "POST",
      headers: { "x-api-key": "sk-ant-junk", "content-type": "application/json" },
      body,
    });
    await expectAuthRefusal(res, before);
  });

  it("a device JWT and a user access JWT never verify as a proxy credential", async () => {
    await addToken("A", TA);
    const before = upstreamCount();
    const deviceJwt = await FakeDevice.exchange(stack.baseUrl, fresh.deviceToken);
    const verified = await stack.built.core.identity.verifyDeviceAccessToken(deviceJwt);
    expect(verified?.deviceId === fresh.deviceId && "keyId" in verified && verified.generation === 1).toBe(
      true,
    );
    await expectAuthRefusal(await messages(`Bearer ${deviceJwt}`), before);
    await expectAuthRefusal(await messages(`Bearer ${await sam.token()}`), before);
  });

  it("an expired proxy JWT", async () => {
    await addToken("A", TA);
    const { id } = await proxied();
    const late = createTokenService({
      auth: stack.built.core.identity.auth,
      env: stack.env,
      now: () => Date.now() - (MODEL_PROXY_TOKEN_TTL_SECONDS + 60) * 1000,
    });
    const expired = await late.signModelProxyToken({
      use: "session",
      subject: id,
      deviceId: fresh.deviceId,
      organizationId: orgA,
      runtime: "claude-code",
    });
    const before = upstreamCount();
    await expectAuthRefusal(await messages(`Bearer ${expired.token}`), before);
  });

  it("a catalog JWT on /v1/messages (inference needs a session credential)", async () => {
    await addToken("A", TA);
    const catalog = await sign({
      use: "catalog",
      subject: fresh.deviceId,
      deviceId: fresh.deviceId,
      organizationId: orgA,
    });
    const before = upstreamCount();
    await expectAuthRefusal(await messages(`Bearer ${catalog}`), before);
  });

  it("a valid JWT after its session was stopped", async () => {
    await addToken("A", TA);
    const { id, jwt } = await proxied();
    const live = await messages(`Bearer ${jwt}`);
    expect(live.status).toBe(200);
    await live.text();
    await ok(sam.request("POST", `/api/v1/work-sessions/${id}/archive`));
    const before = upstreamCount();
    await expectAuthRefusal(await messages(`Bearer ${jwt}`), before);
  });

  it("a valid JWT after its device was revoked", async () => {
    await addToken("A", TA);
    const doomed = await connectDevice(sam, "Doomed Mac", "doomed-repo");
    const { account } = await startOn(sam, doomed);
    const jwt = account!.token as string;
    await ok(victor.request("DELETE", `/api/v1/devices/${doomed.deviceId}`));
    const before = upstreamCount();
    await expectAuthRefusal(await messages(`Bearer ${jwt}`), before);
    await doomed.device.close().catch(() => {});
  });

  it("a JWT naming another device of the same organization for this session", async () => {
    await addToken("A", TA);
    const { id } = await proxied();
    const wrong = await sign({ subject: id, deviceId: other.deviceId, organizationId: orgA });
    const before = upstreamCount();
    await expectAuthRefusal(await messages(`Bearer ${wrong}`), before);
  });

  it("cross-tenant: a JWT of organization B naming organization A's session is refused (RLS hides it)", async () => {
    await addToken("A", TA);
    const { id } = await proxied();
    // B's own live, proxy-capable device: only the session lookup in B's tenant can refuse this.
    const crossed = await sign({ subject: id, deviceId: foreign.deviceId, organizationId: orgB });
    const before = upstreamCount();
    await expectAuthRefusal(await messages(`Bearer ${crossed}`), before);
    // And A's device named under B's organization: the device is not found in B's tenant either.
    const crossedDevice = await sign({ subject: id, deviceId: fresh.deviceId, organizationId: orgB });
    await expectAuthRefusal(await messages(`Bearer ${crossedDevice}`), before);
    // The session itself still works for its own credential (nothing in A changed).
    const row = await su.query("select organization_id, status from app.work_sessions where id = $1", [id]);
    expect(row.rows[0].organization_id).toBe(orgA);
  });

  it("a session that runs on the device's own login (no pool account)", async () => {
    // Empty pool, Claude signed in on the device: the session starts on the device's own login.
    const { id, account } = await startOn(sam, signed);
    expect(account).toBeNull();
    const jwt = await sign({ subject: id, deviceId: signed.deviceId, organizationId: orgA });
    const before = upstreamCount();
    await expectAuthRefusal(await messages(`Bearer ${jwt}`), before);
  });
});

describe("catalog credentials (GET /v1/models only)", () => {
  it("a catalog JWT on GET /v1/models is forwarded with a usable account's token", async () => {
    await addToken("A", TA);
    const catalog = await sign({
      use: "catalog",
      subject: fresh.deviceId,
      deviceId: fresh.deviceId,
      organizationId: orgA,
    });
    const before = stack.fake.requests("anthropic_models").length;
    const res = await fetch(proxyUrl("/v1/models?limit=1000"), {
      headers: { authorization: `Bearer ${catalog}`, "anthropic-version": "2023-06-01" },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as Json;
    expect(Array.isArray(json.data)).toBe(true);
    const seen = stack.fake.requests("anthropic_models").slice(before);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TA}`);
    expect(seen[0]!.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
    expect(seen[0]!.query).toBe("?limit=1000");
    // Read-only: the catalog moved nothing (no audit row of a switch or a selection).
    const audit = await su.query(
      "select count(*)::int as n from app.audit_events where organization_id = $1 and action like 'account_pool.switched'",
      [orgA],
    );
    expect(audit.rows[0].n).toBe(0);
  });

  it("a catalog JWT of a revoked device is refused", async () => {
    await addToken("A", TA);
    const doomed = await connectDevice(sam, "Doomed Catalog Mac", "doomed-catalog-repo");
    const catalog = await sign({
      use: "catalog",
      subject: doomed.deviceId,
      deviceId: doomed.deviceId,
      organizationId: orgA,
    });
    await ok(victor.request("DELETE", `/api/v1/devices/${doomed.deviceId}`));
    const before = upstreamCount();
    const res = await fetch(proxyUrl("/v1/models"), {
      headers: { authorization: `Bearer ${catalog}`, "anthropic-version": "2023-06-01" },
    });
    await expectAuthRefusal(res, before);
    await doomed.device.close().catch(() => {});
  });

  it("HEAD /api/hello answers 204 for a live credential and 401 without one, never upstream", async () => {
    await addToken("A", TA);
    const { jwt } = await proxied();
    const before = upstreamCount();
    const hello = await fetch(proxyUrl("/api/hello"), {
      method: "HEAD",
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(hello.status).toBe(204);
    const anon = await fetch(proxyUrl("/api/hello"), { method: "HEAD" });
    expect(anon.status).toBe(401);
    expect(upstreamCount()).toBe(before);
  });
});

describe("no usable account (D-09, D-11)", () => {
  it("the admin narrows the Claude scope to bots mid-session, fallback off: 429 rate_limit_error with the no-account sentence", async () => {
    await addToken("A", TA);
    const { jwt } = await proxied();
    await ok(
      victor.request("PUT", "/api/v1/account-pool/claude/policy", {
        scope: "bots",
        fallbackToDeviceLogin: false,
      }),
    );
    const before = upstreamCount();
    const res = await messages(`Bearer ${jwt}`);
    expect(res.status).toBe(429);
    const json = (await res.json()) as Json;
    expect(json).toEqual({
      type: "error",
      error: {
        type: "rate_limit_error",
        message:
          "No account in the pool is ready. Add one in Settings › Account pool. This session goes on by itself when an account is ready.",
      },
    });
    const retryAfter = res.headers.get("retry-after");
    if (retryAfter !== null) expect(Number(retryAfter)).toBeLessThanOrEqual(60);
    expect(upstreamCount()).toBe(before);
  });
});

describe("only the documented upstream paths exist (API coverage)", () => {
  it("POST /v1/complete answers 404 not_found_error and never reaches upstream", async () => {
    await addToken("A", TA);
    const { jwt } = await proxied();
    const before = upstreamCount();
    const res = await fetch(proxyUrl("/v1/complete"), {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body,
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as Json).error.type).toBe("not_found_error");
    expect(upstreamCount()).toBe(before);
  });

  it("GET /v1/files and other methods on known paths answer 404 not_found_error, never upstream", async () => {
    await addToken("A", TA);
    const { jwt } = await proxied();
    const before = upstreamCount();
    for (const [method, path] of [
      ["GET", "/v1/files"],
      ["GET", "/v1/messages"],
      ["DELETE", "/v1/models"],
      ["GET", "/v1/messages/batches"],
    ] as const) {
      const res = await fetch(proxyUrl(path), { method, headers: { authorization: `Bearer ${jwt}` } });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(((await res.json()) as Json).error.type).toBe("not_found_error");
    }
    expect(upstreamCount()).toBe(before);
  });
});

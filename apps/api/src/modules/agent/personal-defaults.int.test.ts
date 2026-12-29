import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";

/**
 * ADR-0155: a new personal agent comes with Internet, Sandbox and Browser switched on, and the organization's switches
 * still decide whether any of them works. Agents that existed, and choices a person or an admin made, stay as they are.
 */

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let sam: TestClient;
let samId: string;
let orgId: string;

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;
async function ok(res: Promise<{ status: number; body: unknown }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}
const create = async () => (await ok(sam.request("POST", "/api/v1/agents/personal", {}))).agent.id as string;
const caps = (id: string) => ok(sam.request("GET", `/api/v1/agents/${id}/capabilities`));
const stored = async (id: string) =>
  (await su.query("select capabilities from app.agents where id = $1", [id])).rows[0].capabilities as Json;
/** The policy as an admin saves it: the internet capability changed, everything else as it reads now. */
const setInternet = async (entry: { orgWide: boolean; personal: boolean }) => {
  const {
    availableSearchProviders: _a,
    miniAppsAvailable: _m,
    updatedAt: _u,
    ...policy
  } = await ok(admin.request("GET", "/api/v1/bot-policy"));
  await ok(
    admin.request("PUT", "/api/v1/bot-policy", {
      ...policy,
      maxPersonalBotsPerUser: 10,
      capabilities: { ...policy.capabilities, internet: entry },
    }),
  );
};

beforeAll(async () => {
  stack = await startTestStack({
    env: { OCW_CELL_TOKEN: "ocw-test-cell-token-defaults-0123456789abcdef", OCW_MODEL_PROVIDER: "mock" },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Vera Admin",
      email: "vera@example.test",
      password: "correct-horse-battery",
      orgName: "Defaults Lab",
    }),
  );
  orgId = setup.organization.id;
  const inv = await ok(
    admin.request("POST", "/api/v1/invitations", { email: "sam@example.test", role: "standard" }),
  );
  sam = new TestClient(stack.baseUrl);
  samId = (
    await ok(
      sam.request("POST", `/api/v1/invitations/${inv.id}/accept`, {
        name: "Sam Lee",
        password: "another-long-password",
      }),
    )
  ).user.id;
  await setInternet({ orgWide: true, personal: true });
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("what a new personal agent comes with (ADR-0155)", () => {
  it("switched on, but the organization's Sandbox & Browser switch still keeps both from working", async () => {
    const id = await create();
    expect(await stored(id)).toMatchObject({ internet: true, sandbox: true, browser: true });
    const view = await caps(id);
    expect(view.capabilities).toMatchObject({ internet: true, sandbox: true, browser: true });
    expect(view.confined.sandbox).toMatchObject({ available: false });
    expect(view.confined.browser).toMatchObject({ available: false });
    const [audit] = (
      await su.query(
        "select metadata from app.audit_events where action = 'agent.created' and resource_id = $1",
        [id],
      )
    ).rows;
    expect(audit.metadata.capabilities).toEqual({ internet: true, sandbox: true, browser: true });
  });

  it("an organization that keeps personal agents off the internet gets no browser by default either", async () => {
    await setInternet({ orgWide: true, personal: false });
    try {
      const id = await create();
      expect(await stored(id)).toMatchObject({ sandbox: true, browser: false });
      expect((await caps(id)).effective.internet).toMatchObject({
        effective: false,
        reason: "personal_policy",
      });
    } finally {
      await setInternet({ orgWide: true, personal: true });
    }
  });

  it("a person who is denied the internet by a rule gets no browser by default either", async () => {
    const rule = randomUUID();
    await su.query(
      `insert into app.permission_rules (id, organization_id, subject_kind, subject_id, permission, effect)
       values ($1, $2, 'user', $3, 'bot.internet', 'deny')`,
      [rule, orgId, samId],
    );
    try {
      const id = await create();
      expect(await stored(id)).toMatchObject({ sandbox: true, browser: false });
      expect((await caps(id)).effective.internet).toMatchObject({
        effective: false,
        reason: "denied_for_you",
      });
    } finally {
      await su.query("delete from app.permission_rules where id = $1", [rule]);
    }
  });

  it("an agent from before, with nothing chosen, stays off", async () => {
    const id = randomUUID();
    await su.query(
      `insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, status, created_by, scope, owner_user_id, capabilities)
       values ($1, $2, 'Old', 'old-agent', 'x', 'mock', 'mock-1', 'ready', $3, 'personal', $3, '{}')`,
      [id, orgId, samId],
    );
    expect((await caps(id)).capabilities).toMatchObject({ internet: false, sandbox: false, browser: false });
  });

  it("what the owner turns off stays off", async () => {
    const id = await create();
    await ok(sam.request("PATCH", `/api/v1/agents/${id}/capabilities`, { sandbox: false, internet: false }));
    expect((await caps(id)).capabilities).toMatchObject({ sandbox: false, internet: false, browser: true });
  });
});

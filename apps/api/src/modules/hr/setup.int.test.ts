import { HR_PRESET_A } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import { addMember, type HrStack, startHrStack } from "../../testing-hr";
import { HR_PERSONA_CAPABILITIES, HR_PERSONA_INSTRUCTIONS } from "./persona";

/**
 * 07.19-06 (D-04, D-10, D-29, D-32, PD-24; ADR-0054): `POST /hr/setup` gives the organization its HR agent on the best
 * allowed model (Opus 5.5 when allowed, else the default bot model, else 409 `no_model` and nothing written) with every
 * risky capability off, and applies preset A as configuration only, once. `GET|PATCH /hr/settings` are managers'.
 * The stack runs without the mock model so the allowed list is exactly the providers each case seeds.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let member: TestClient;

const setup = (as: TestClient, body: Json = {}) => as.request("POST", "/api/v1/hr/setup", body);
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const count = async (table: string) =>
  Number((await rows(`select count(*)::int as n from ${table} where organization_id = $1`, [orgId]))[0]!.n);
const hrAgents = () =>
  rows("select * from app.agents where organization_id = $1 and name = 'HR' order by created_at", [orgId]);
const audits = (action: string) =>
  rows("select metadata from app.audit_events where action = $1 order by occurred_at, id", [action]);

/** An enabled provider row with a key reference (the key itself is never resolved here). */
async function seedProvider(provider: string, models: string[]) {
  await su.query(
    `insert into app.model_providers (organization_id, provider, secret_ref, key_hint, allowed_models, enabled)
     values ($1, $2, $3, 'abcd', $4, true)`,
    [orgId, provider, JSON.stringify({ provider: "env", key: "OCW_TEST_UNUSED_KEY" }), models],
  );
}

beforeAll(async () => {
  stack = await startHrStack({ OCW_MODEL_PROVIDER: "" });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({ client: admin, organizationId: orgId } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Works",
  }));
  ({ client: member } = await addMember(stack, admin, "Sam Rivera"));
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("POST /hr/setup", () => {
  it("a member without hr.manage gets 403 and nothing is written", async () => {
    const res = await setup(member);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: { code: "manager_only" } });
    expect(await count("app.hr_settings")).toBe(0);
  });

  it("with no allowed model: 409 no_model and nothing written (D-10)", async () => {
    const res = await setup(admin, { preset: "A" });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({ error: { code: "no_model" } });
    expect(await count("app.hr_settings")).toBe(0);
    expect(await count("app.hr_pay_routes")).toBe(0);
    expect(await hrAgents()).toHaveLength(0);
  });

  it("creates the HR agent on the default bot model with risky capabilities off (D-29, PD-24)", async () => {
    await seedProvider("openrouter", ["openai/gpt-5"]);
    const res = await setup(admin);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [agent] = await hrAgents();
    expect(agent).toMatchObject({
      name: "HR",
      scope: "team",
      model_provider: "openrouter",
      model_id: "openai/gpt-5",
      instructions: HR_PERSONA_INSTRUCTIONS,
      unit_id: null,
      owner_user_id: null,
    });
    expect(agent!.username).toMatch(/^hr(-\d+)?$/);
    expect(agent!.capabilities).toEqual(HR_PERSONA_CAPABILITIES);
    expect(agent!.capabilities).toMatchObject({
      internet: false,
      memory: false,
      sandbox: false,
      browser: false,
      longTasks: false,
    });
    expect(res.body).toMatchObject({ agentId: agent!.id, preset: null, timeZone: "UTC" });
    expect((await audits("agent.created")).some((a) => a.metadata.model === "openrouter/openai/gpt-5")).toBe(
      true,
    );
    const [audit] = await audits("hr.setup");
    expect(audit!.metadata).toEqual({
      agentId: agent!.id,
      agentCreated: true,
      preset: null,
      presetApplied: false,
    });
    const access = await admin.request("GET", "/api/v1/hr/access");
    expect(access.body).toMatchObject({ setUp: true, agentId: agent!.id });
  });

  it("a second setup changes nothing", async () => {
    const before = await hrAgents();
    const res = await setup(admin);
    expect(res.status).toBe(200);
    expect(res.body!.agentId).toBe(before[0]!.id);
    expect(await hrAgents()).toHaveLength(1);
    expect(await count("app.hr_settings")).toBe(1);
    expect(await audits("hr.setup")).toHaveLength(1);
  });

  it("after the HR agent was removed, setup provisions a new one on Opus 5.5 when allowed (D-10)", async () => {
    const [old] = await hrAgents();
    await su.query("update app.agents set deleted_at = now() where id = $1", [old!.id]);
    await seedProvider("anthropic", ["claude-sonnet-5-5", "claude-opus-5-5"]);
    const res = await setup(admin);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const live = (await hrAgents()).filter((a) => a.deleted_at === null);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ model_provider: "anthropic", model_id: "claude-opus-5-5" });
    expect(res.body!.agentId).toBe(live[0]!.id);
    const [settings] = await rows("select agent_id from app.hr_settings where organization_id = $1", [orgId]);
    expect(settings!.agent_id).toBe(live[0]!.id);
  });
});

describe("preset A (D-04, D-32)", () => {
  it("writes the preset's settings, groups and routes, never an amount or a person; again adds nothing", async () => {
    const res = await setup(admin, { preset: "A" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ ...HR_PRESET_A.settings, preset: "A" });

    const routes = await rows("select * from app.hr_pay_routes where organization_id = $1 order by name", [
      orgId,
    ]);
    expect(routes.map((r) => r.name)).toEqual(["Provider", "Spain direct"]);
    expect(routes[0]).toMatchObject({
      kind: "via_intermediary",
      pay_currency: "USD",
      funding_currency: "EUR",
      fx_source: "airwallex",
      commission_percent: "0.5",
      pay_by_day: 28,
      payer_user_id: null,
      intermediary_user_id: null,
    });
    expect(routes[1]).toMatchObject({ kind: "direct", pay_currency: "EUR", payer_user_id: null });

    const groups = await rows("select * from app.hr_groups where organization_id = $1 order by name", [
      orgId,
    ]);
    expect(groups.map((g) => g.name)).toEqual(["LatAm", "Spain"]);
    const byName = Object.fromEntries(routes.map((r) => [r.name, r.id]));
    expect(groups[0]).toMatchObject({
      time_policy: "monitor",
      currency: "USD",
      default_route_id: byName.Provider,
    });
    expect(groups[0]!.ladder).toEqual([
      { name: "Trial", requiresApproval: false },
      { name: "Apprentice", requiresApproval: false },
      { name: "Worker", requiresApproval: false },
      { name: "Expert", requiresApproval: true },
    ]);
    expect(groups[1]).toMatchObject({
      time_policy: "deduct",
      currency: "EUR",
      default_route_id: byName["Spain direct"],
      ladder: [],
    });
    // Configuration only: no person, terms, rule or amount.
    expect(await count("app.hr_people")).toBe(0);
    expect(await count("app.hr_terms")).toBe(0);
    expect(await count("app.hr_raise_rules")).toBe(0);
    expect(routes.every((r) => Number(r.commission_fixed_minor ?? 0) === 0)).toBe(true);
    const [audit] = (await audits("hr.setup")).slice(-1);
    expect(audit!.metadata).toMatchObject({ preset: "A", presetApplied: true });

    expect((await setup(admin, { preset: "A" })).status).toBe(200);
    expect(await count("app.hr_pay_routes")).toBe(2);
    expect(await count("app.hr_groups")).toBe(2);
  });
});

describe("GET|PATCH /hr/settings", () => {
  it("validates days and the time zone and refuses non-managers", async () => {
    const view = await admin.request("GET", "/api/v1/hr/settings");
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ calcDay: 24, timeZone: "Europe/Madrid" });
    expect((await admin.request("PATCH", "/api/v1/hr/settings", { calcDay: 29 })).status).toBe(400);
    expect((await admin.request("PATCH", "/api/v1/hr/settings", { timeZone: "Mars/Base" })).status).toBe(400);
    expect((await admin.request("PATCH", "/api/v1/hr/settings", {})).status).toBe(400);
    expect((await member.request("GET", "/api/v1/hr/settings")).status).toBe(403);
    expect((await member.request("PATCH", "/api/v1/hr/settings", { calcDay: 10 })).status).toBe(403);

    const ok = await admin.request("PATCH", "/api/v1/hr/settings", { calcDay: 10, chaseDay: 31 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ calcDay: 10, chaseDay: 31, timeZone: "Europe/Madrid" });
    const [audit] = (await audits("hr.settings_updated")).slice(-1);
    expect(audit!.metadata).toEqual({ changed: ["calcDay", "chaseDay"] });
  });

  it("code review IN-03: the managers conversation must be a channel; a DM is refused, never stored and ignored", async () => {
    const agentId = ((await admin.request("GET", "/api/v1/hr/settings")).body as Json).agentId as string;
    const dm = await admin.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: agentId }] });
    expect(dm.status, JSON.stringify(dm.body)).toBe(200);
    const refused = await admin.request("PATCH", "/api/v1/hr/settings", {
      managersConversationId: (dm.body as Json).id,
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect(refused.body).toMatchObject({ error: { code: "not_a_channel" } });
    expect(
      ((await admin.request("GET", "/api/v1/hr/settings")).body as Json).managersConversationId,
    ).toBeNull();

    const channel = await admin.request("POST", "/api/v1/channels", {
      name: "hr-managers",
      visibility: "private",
    });
    expect(channel.status, JSON.stringify(channel.body)).toBe(200);
    const stored = await admin.request("PATCH", "/api/v1/hr/settings", {
      managersConversationId: (channel.body as Json).id,
    });
    expect(stored.status, JSON.stringify(stored.body)).toBe(200);
    expect(stored.body).toMatchObject({ managersConversationId: (channel.body as Json).id });
  });
});

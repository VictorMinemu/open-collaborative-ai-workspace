import { AgentCard, ApprovalDetail, BUILTIN_TOOLS, SETTINGS_PROPOSALS_PER_DAY } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns, type TestClient } from "../../testing";
import { eventually } from "../../testing-device";
import { setupAdmin } from "../../testing-dictation";
import { addMember, type HrStack, startHrStack } from "../../testing-hr";

/**
 * ADR-0161: settings by chat. A person asks their own agent; the agent reads the area and proposes a change; the card
 * says exactly what the screen's own functions would do; the person approves and only then it happens, as them. The
 * HR area goes from nothing to configured here without opening its screen.
 */

const token = "ocw-test-cell-token-agent-settings-0123456789";

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;
interface Person {
  client: TestClient;
  userId: string;
  agentId: string;
  dm: string;
}

let stack: HrStack;
let su: pg.Client;
let ada: Person;
let sam: Person;
let lee: Person;
let orgId: string;

const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const audits = (action: string) =>
  rows("select * from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id", [
    orgId,
    action,
  ]);

async function ok(res: Promise<{ status: number; body: Json | null }>): Promise<Json> {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body ?? {};
}

async function person(client: TestClient, userId: string): Promise<Person> {
  const personal = await ok(client.request("POST", "/api/v1/agents/personal", {}));
  const agentId = String(personal.agent.id);
  await su.query("update app.agents set status = 'ready' where id = $1", [agentId]);
  return { client, userId, agentId, dm: String(personal.dmId) };
}

async function turn(p: Person): Promise<string> {
  await finishFixtureTurns(stack, su, p.dm, p.agentId);
  // Every case is another day for the agent: the daily turn limit is not what these tests are about.
  await su.query("delete from app.agent_usage_daily where agent_id = $1", [p.agentId]);
  const m = await ok(
    p.client.request("POST", `/api/v1/conversations/${p.dm}/messages`, {
      body: "¿Puedes configurar recursos humanos?",
    }),
  );
  return eventually(
    async () =>
      (await rows("select event_id from app.agent_turns where message_id = $1", [m.id]))[0]?.event_id as
        | string
        | undefined,
  );
}

async function post(body: Json): Promise<{ status: number; body: Json }> {
  const r = await fetch(`${stack.baseUrl}/agent-channel/v1/settings`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as Json };
}
const call = async (p: Person, body: Json, eventId?: string): Promise<Json> => {
  const r = await post({ agentId: p.agentId, eventId: eventId ?? (await turn(p)), ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const read = async (p: Person, area: string) => {
  const out = await call(p, { action: "read", area });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true, action: "read" });
  return out.settings as Json;
};
const change = (p: Person, ...changes: Json[]) => call(p, { action: "change", changes });

/** The card as its person sees it, and their decision on exactly what it shows. */
async function review(p: Person, answer: Json) {
  expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true, status: "proposed" });
  const id = String(answer.approvalId);
  const detail = ApprovalDetail.parse(await ok(p.client.request("GET", `/api/v1/approvals/${id}`)));
  const [request] = await rows("select card_message_id, event_id from app.approval_requests where id = $1", [
    id,
  ]);
  const card = AgentCard.parse(
    await ok(p.client.request("GET", `/api/v1/cards/${request!.card_message_id as string}`)),
  );
  const shown = Object.fromEntries((card.fields ?? []).map((f) => [f.label, f.value]));
  const decide = (outcome: "approved" | "denied" = "approved", as = p) =>
    as.client.request("POST", `/api/v1/approvals/${id}/decision`, { outcome, actionHash: detail.actionHash });
  const status = async () =>
    (await rows("select status, result_code from app.approval_requests where id = $1", [id]))[0]!;
  return { id, eventId: request!.event_id as string, card, shown, decide, status };
}

beforeAll(async () => {
  stack = await startHrStack({ OCW_CELL_TOKEN: token });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const admin = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Works",
  });
  orgId = admin.organizationId;
  const [me] = await rows("select id from auth.users where email = 'ada.fernhill@example.test'").catch(() =>
    rows("select user_id as id from app.org_members where organization_id = $1", [orgId]),
  );
  ada = await person(admin.client, String(me!.id));
  const invitedSam = await addMember(stack, admin.client, "Sam Rivera");
  sam = await person(invitedSam.client, invitedSam.userId);
  const invitedLee = await addMember(stack, admin.client, "Lee Marsh");
  lee = await person(invitedLee.client, invitedLee.userId);
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("HR from nothing to configured, by chat", () => {
  it("offers the tool on the person's own turn and says what is missing", async () => {
    const eventId = await turn(ada);
    const [row] = await rows("select tools from app.agent_turns where event_id = $1", [eventId]);
    expect(row!.tools).toContain(BUILTIN_TOOLS.settings);
    const hr = await read(ada, "hr");
    expect(hr).toMatchObject({ canChange: true, askInstead: [], current: { setUp: false } });
    expect(hr.missing.join(" ")).toMatch(/not set up/i);
    expect(hr.operations.map((o: Json) => o.op)).toContain("hr.setup");
    expect(await rows("select id from app.hr_settings")).toHaveLength(0);
  });

  it("proposes the starting structure, writes nothing before the person approves, then sets HR up as them", async () => {
    const p = await review(ada, await change(ada, { op: "hr.setup", values: { preset: "A" } }));
    // The client knows it is a settings change: it says so, and never offers another kind's words or choices.
    expect(p.card).toMatchObject({
      kind: "approval",
      status: "pending",
      approval: { kind: "settings.change", display: "exact" },
    });
    expect(p.shown["Group: Spain"]).toMatch(/Deduct missed days/);
    expect(p.shown["Pay route: Provider"]).toMatch(/USD/);
    expect(Object.values(p.shown).join(" ")).toContain("Europe/Madrid");
    // The preview ran the real setup and undid all of it.
    for (const table of ["hr_settings", "hr_groups", "hr_pay_routes", "hr_calendars"])
      expect(await rows(`select id from app.${table}`), table).toHaveLength(0);
    expect(await audits("hr.setup")).toHaveLength(0);
    expect(await rows("select id from app.agents where name = 'HR'")).toHaveLength(0);

    expect([403, 404]).toContain((await p.decide("approved", sam)).status);
    await ok(p.decide());
    expect(await p.status()).toMatchObject({ status: "applied" });
    expect(await rows("select id from app.hr_groups")).toHaveLength(2);
    const [setup] = await audits("hr.setup");
    expect(setup).toMatchObject({ user_id: ada.userId, metadata: { presetApplied: true } });
    expect(await ok(ada.client.request("GET", "/api/v1/hr/access"))).toMatchObject({ setUp: true });

    // The agent hears the decision on a turn where it can go on by itself: it reads what is still missing.
    const woken = await eventually(async () =>
      (
        await rows(
          "select event_id, tools from app.agent_turns where agent_id = $1 order by created_at desc limit 1",
          [ada.agentId],
        )
      ).find((t) => t.event_id !== p.eventId),
    );
    expect(woken.tools).toContain(BUILTIN_TOOLS.settings);
    expect(await call(ada, { action: "read", area: "hr" }, woken.event_id as string)).toMatchObject({
      ok: true,
      settings: { current: { setUp: true } },
    });
  });

  it("sets the calendar, the holidays, the vacation days and the payer in one card, and nothing is left missing", async () => {
    const before = await read(ada, "hr");
    expect(before.missing.join(" ")).toMatch(/vacation/i);
    const spain = before.current.groups.find((g: Json) => g.name === "Spain");
    const route = before.current.payRoutes.find((r: Json) => r.name === "Spain direct");
    const p = await review(
      ada,
      await change(
        ada,
        { op: "hr.settings", values: { calcDay: 25, chaseTime: "10:00" } },
        {
          op: "hr.calendar.update",
          id: spain.calendarId,
          values: {
            addHolidays: [
              { date: "2031-01-01", name: "Año Nuevo" },
              { date: "2031-01-06", name: "Reyes" },
            ],
          },
        },
        { op: "hr.time_off", values: { groupId: spain.id, daysPerYear: 23, carryOverDays: 5 } },
        { op: "hr.pay_route.update", id: route.id, values: { payerUserId: ada.userId } },
      ),
    );
    expect(Object.values(p.shown).join("\n")).toMatch(/24 → 25/);
    expect(p.shown["Holidays: Spain"]).toContain("2031-01-01 Año Nuevo");
    expect(p.shown["Time off: Vacation"]).toContain("Spain, days a year: not set → 23");
    expect(p.shown["Pay route: Spain direct"]).toMatch(/none → Ada Fernhill/);
    await ok(p.decide());
    expect(await p.status()).toMatchObject({ status: "applied" });

    const settings = await ok(ada.client.request("GET", "/api/v1/hr/settings"));
    expect(settings).toMatchObject({ calcDay: 25, chaseTime: "10:00" });
    const holidays = await ok(
      ada.client.request("GET", `/api/v1/hr/calendars/${spain.calendarId as string}/holidays`),
    );
    expect(holidays).toHaveLength(2);
    const [policy] = await rows("select * from app.hr_absence_policies where group_id = $1", [spain.id]);
    expect(policy).toMatchObject({
      days_per_year_halves: 46,
      carry_over_cap_halves: 10,
      updated_by: ada.userId,
    });
    expect((await audits("hr.route_updated")).at(-1)).toMatchObject({ user_id: ada.userId });
  });

  it("creates a group, and changes only what is asked of an existing one", async () => {
    const created = await review(
      ada,
      await change(ada, {
        op: "hr.group.create",
        values: { name: "Design", timePolicy: "monitor", currency: "EUR", ladder: [], defaultRouteId: null },
      }),
    );
    expect(created.shown["Group: Design"]).toMatch(/^New/);
    await ok(created.decide());
    const design = (await read(ada, "hr")).current.groups.find((g: Json) => g.name === "Design");
    const p = await review(
      ada,
      await change(ada, { op: "hr.group.update", id: design.id, values: { dailyMinutes: 420 } }),
    );
    expect(p.shown).toEqual({ "Group: Design": "Day: 8 h → 7 h" });
    await ok(p.decide("denied"));
    expect(
      (await rows("select daily_minutes from app.hr_groups where id = $1", [design.id]))[0],
    ).toMatchObject({ daily_minutes: 480 });
  });
});

describe("what it refuses", () => {
  it("someone who may not change it hears whom to ask, and no card appears", async () => {
    const hr = await read(sam, "hr");
    expect(hr).toMatchObject({ canChange: false, askInstead: ["Ada Fernhill"] });
    expect(hr.current).toEqual({ setUp: true });
    const out = await change(sam, { op: "hr.settings", values: { calcDay: 1 } });
    expect(out).toMatchObject({ ok: false, code: "not_allowed" });
    expect(out.sentence).toContain("Ada Fernhill");
    expect(await change(sam, { op: "company.ai_chat_web", values: { webEnabled: false } })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
    expect(await rows("select id from app.settings_proposals where requested_by = $1", [sam.userId])).toEqual(
      [],
    );
  });

  it("nothing after outside content, from another agent's turn, or for an id of another organization", async () => {
    const eventId = await turn(ada);
    await su.query("update app.agent_turns set tainted = true where event_id = $1", [eventId]);
    const body = { action: "change", changes: [{ op: "hr.settings", values: { calcDay: 3 } }] };
    expect(await call(ada, body, eventId)).toMatchObject({ ok: false, code: "tainted" });
    const other = await post({ ...body, agentId: sam.agentId, eventId: await turn(ada) });
    expect(other.status).toBe(404);
    // A row of another tenant: as invisible as one that never existed.
    const foreignOrg = "0199aaaa-0000-7000-8000-00000000aaaa";
    const foreign = "0199aaaa-0000-7000-8000-00000000bbbb";
    await su.query("set session_replication_role = replica");
    await su.query(
      "insert into app.hr_groups (id, organization_id, name, time_policy, currency, ladder) values ($1, $2, 'Elsewhere', 'monitor', 'EUR', '[]')",
      [foreign, foreignOrg],
    );
    await su.query("set session_replication_role = origin");
    expect(await change(ada, { op: "hr.group.update", id: foreign, values: { name: "Mine" } })).toMatchObject(
      {
        ok: false,
        code: "group_not_found",
      },
    );
    expect((await rows("select name from app.hr_groups where id = $1", [foreign]))[0]).toEqual({
      name: "Elsewhere",
    });
    await su.query("delete from app.hr_groups where id = $1", [foreign]);
  });

  it("a wrong value names its field, and a change that changes nothing posts no card", async () => {
    const bad = await change(ada, { op: "hr.settings", values: { calcDay: 40 } });
    expect(bad).toMatchObject({ ok: false, code: "invalid_values" });
    expect(bad.sentence).toContain("calcDay");
    expect(await change(ada, { op: "hr.settings", values: { calcDay: 25 } })).toMatchObject({
      ok: false,
      code: "nothing_to_change",
    });
    expect(await change(ada, { op: "hr.settings", values: { timeZone: "Mars/Olympus" } })).toMatchObject({
      ok: false,
    });
  });

  it("a setting that moved since the card was shown is not applied", async () => {
    const p = await review(ada, await change(ada, { op: "hr.settings", values: { calcDay: 20 } }));
    await ok(ada.client.request("PATCH", "/api/v1/hr/settings", { calcDay: 26 }));
    await p.decide();
    expect(await p.status()).toMatchObject({ status: "failed", result_code: "settings_changed" });
    expect(await ok(ada.client.request("GET", "/api/v1/hr/settings"))).toMatchObject({ calcDay: 26 });
  });

  it("a manager who stopped being one before approving changes nothing", async () => {
    await ok(ada.client.request("PUT", `/api/v1/hr/managers/${lee.userId}`));
    const p = await review(lee, await change(lee, { op: "hr.settings", values: { calcDay: 12 } }));
    await ok(ada.client.request("DELETE", `/api/v1/hr/managers/${lee.userId}`));
    await p.decide();
    expect(await p.status()).toMatchObject({ status: "failed" });
    expect(await ok(ada.client.request("GET", "/api/v1/hr/settings"))).toMatchObject({ calcDay: 26 });
  });

  it("repeating the same call in a turn shows one card, and a day has a limit", async () => {
    const eventId = await turn(lee);
    const body = { action: "change", changes: [{ op: "me.time_zone", values: { timeZone: "Asia/Tokyo" } }] };
    const first = await call(lee, body, eventId);
    expect(await call(lee, body, eventId)).toEqual(first);
    await su.query(
      `insert into app.approval_requests (organization_id, kind, mode, resource_type, resource_id, action_hash,
         requested_by_agent_id, requested_for_user_id, status, expires_at)
       select organization_id, kind, mode, resource_type, gen_random_uuid(), action_hash,
         requested_by_agent_id, requested_for_user_id, 'denied', expires_at
       from app.approval_requests, generate_series(1, $2) where id = $1`,
      [first.approvalId, SETTINGS_PROPOSALS_PER_DAY],
    );
    expect(await change(lee, { op: "me.time_zone", values: { timeZone: "Europe/Paris" } })).toMatchObject({
      ok: false,
      code: "daily_limit",
    });
  });
});

describe("a person's own settings and the company's", () => {
  it("changes their notices, summary, time zone and dictation language after one yes", async () => {
    const me = await read(sam, "me");
    expect(me).toMatchObject({
      canChange: true,
      current: { summary: { digestEnabled: expect.any(Boolean) } },
    });
    const p = await review(
      sam,
      await change(
        sam,
        { op: "me.notifications", values: { defaultLevel: "mentions", desktopEnabled: false } },
        { op: "me.daily_summary", values: { digestEnabled: true, digestTime: "08:30" } },
        { op: "me.time_zone", values: { timeZone: "America/Bogota" } },
        { op: "me.dictation_language", values: { language: "es" } },
      ),
    );
    expect(Object.values(p.shown).join("\n")).toMatch(/08:30/);
    await ok(p.decide());
    expect(await p.status()).toMatchObject({ status: "applied" });
    expect((await read(sam, "me")).current).toMatchObject({
      notifications: { defaultLevel: "mentions", desktopEnabled: false },
      summary: { digestEnabled: true, digestTime: "08:30" },
      timeZone: "America/Bogota",
      dictationLanguage: "es",
    });
    // Nobody else's changed.
    expect((await read(ada, "me")).current).not.toMatchObject({ timeZone: "America/Bogota" });
  });

  it("an administrator changes the company's, through the same audited writes", async () => {
    const p = await review(
      ada,
      await change(
        ada,
        { op: "company.ai_chat_web", values: { webEnabled: false } },
        { op: "company.work_zone_sessions", values: { completedArchiveDays: 30 } },
      ),
    );
    await ok(p.decide());
    expect(await p.status()).toMatchObject({ status: "applied" });
    expect((await audits("ai_chat.policy_updated")).at(-1)).toMatchObject({
      user_id: ada.userId,
      metadata: { changed: ["webEnabled"] },
    });
    expect((await audits("work_zone_policy.updated")).at(-1)).toMatchObject({
      user_id: ada.userId,
      metadata: { changed: ["completedArchiveDays"] },
    });
  });

  it("the record of a proposal has ids only", async () => {
    const list = await audits("settings.proposed_by_agent");
    expect(list.length).toBeGreaterThan(5);
    const text = JSON.stringify(list.map((a) => a.metadata));
    for (const word of ["Año Nuevo", "America/Bogota", "Design", "Ada"]) expect(text).not.toContain(word);
  });
});

describe("a card never hides part of a change", () => {
  it("two people with one name, a renamed field's key and a long name are all said", async () => {
    const twins = [
      await addMember(stack, ada.client, "Kim Vale"),
      await addMember(stack, ada.client, "Noa Vale"),
    ];
    await su.query("update app.org_members set display_name = 'Kim Vale' where user_id = $1", [
      twins[1]!.userId,
    ]);
    const hr = await read(ada, "hr");
    const named = hr.current.members.filter((m: Json) => m.name.startsWith("Kim Vale"));
    expect(new Set(named.map((m: Json) => m.name)).size).toBe(2);
    const route = hr.current.payRoutes.find((r: Json) => r.name === "Spain direct");
    const pay = (userId: string) => ({
      op: "hr.pay_route.update",
      id: route.id,
      values: { payerUserId: userId },
    });
    await ok((await review(ada, await change(ada, pay(twins[0]!.userId)))).decide());
    const swap = await review(ada, await change(ada, pay(twins[1]!.userId)));
    expect(swap.shown["Pay route: Spain direct"]).toMatch(/^Payer: Kim Vale \(.+@.+\) → Kim Vale \(.+@.+\)$/);
    await ok(swap.decide("denied"));

    const fields = hr.current.settings.profileFields as Json[];
    const renamed = fields.map((f, i) => (i === 0 ? { ...f, key: "another_key" } : f));
    const profile = await review(
      ada,
      await change(ada, { op: "hr.settings", values: { profileFields: renamed } }),
    );
    expect(Object.values(profile.shown).join(" ")).toContain("saved as another_key");
    await ok(profile.decide("denied"));

    const name = "Long name ".repeat(7).trim();
    const long = await review(ada, await change(ada, { op: "hr.calendar.create", values: { name } }));
    expect(Object.values(long.shown).join(" ")).toContain(name);
    await ok(long.decide("denied"));
  });

  it("a day that is already in the calendar is refused, never skipped in silence", async () => {
    const calendar = (await read(ada, "hr")).current.calendars.find((c: Json) => c.name === "Spain");
    const out = await change(ada, {
      op: "hr.calendar.update",
      id: calendar.id,
      values: {
        addHolidays: [
          { date: "2031-01-01", name: "Otro nombre" },
          { date: "2031-05-01", name: "Trabajo" },
        ],
      },
    });
    expect(out).toMatchObject({ ok: false, code: "holiday_exists" });
    expect(out.sentence).toContain("2031-01-01");
    expect(out.sentence).not.toContain("2031-05-01");
  });

  it("a pause reads in the person's own time, with its zone", async () => {
    const p = await review(
      sam,
      await change(
        sam,
        { op: "me.time_zone", values: { timeZone: "America/Bogota" } },
        { op: "me.notifications", values: { dndUntil: "2099-03-02T15:00:00Z" } },
      ),
    );
    expect(p.shown.Notifications).toContain("2 Mar 2099, 10:00 (America/Bogota)");
    await ok(p.decide("denied"));
  });

  it("the approval is applied once, in the session of the person who approved", async () => {
    const before = (await audits("hr.settings_updated")).length;
    const p = await review(ada, await change(ada, { op: "hr.settings", values: { calcDay: 14 } }));
    await ok(p.decide());
    const list = await audits("hr.settings_updated");
    expect(list).toHaveLength(before + 1);
    expect(list.at(-1)!.session_id).not.toBeNull();
    const { webEnabled } = (await read(ada, "company")).current;
    const web = await review(
      ada,
      await change(ada, { op: "company.ai_chat_web", values: { webEnabled: !webEnabled } }),
    );
    await ok(web.decide());
    expect((await audits("ai_chat.policy_updated")).at(-1)!.session_id).not.toBeNull();
  });
});

describe("a company larger than one answer", () => {
  it("says that the list was cut and finds anyone by name", async () => {
    // One turn, opened before the made-up members exist: they have no account to be told anything on.
    const eventId = await turn(ada);
    const hr = async (search?: string) =>
      (await call(ada, { action: "read", area: "hr", ...(search ? { search } : {}) }, eventId)).settings
        .current;
    await su.query("set session_replication_role = replica");
    await su.query(
      `insert into app.org_members (organization_id, user_id, display_name, role)
       select $1, gen_random_uuid(), 'Aaron ' || lpad(n::text, 3, '0'), 'standard' from generate_series(1, 120) n`,
      [orgId],
    );
    await su.query("set session_replication_role = origin");
    const all = await hr();
    expect(all.members).toHaveLength(100);
    expect(all.moreMembers).toMatch(/search/);
    expect(all.members.map((m: Json) => m.name)).not.toContain("Sam Rivera");
    const found = await hr("rívera");
    expect(found.members).toEqual([{ userId: sam.userId, name: "Sam Rivera" }]);
    expect(found.moreMembers).toBeUndefined();
    await su.query("delete from app.org_members where display_name like 'Aaron %'");
  });

  it("someone without the HR module learns nothing about it", async () => {
    await ok(
      ada.client.request("PUT", "/api/v1/module-access", {
        module: "hr",
        scopeUnitId: null,
        subject: { kind: "user", userId: sam.userId },
        enabled: false,
      }),
    );
    expect(await read(sam, "hr")).toMatchObject({
      canChange: false,
      askInstead: [],
      current: {},
      missing: [],
    });
    const out = await change(sam, { op: "hr.settings", values: { calcDay: 1 } });
    expect(out).toMatchObject({ ok: false, code: "not_allowed" });
    expect(out.sentence).toContain("Only HR managers can do this");
  });
});

import { randomUUID } from "node:crypto";
import {
  AgentCard,
  ApprovalDetail,
  BUILTIN_TOOLS,
  CHAT_CONSENT_HEADER,
  SETTINGS_PROPOSALS_PER_DAY,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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

async function turn(p: Person, text = "¿Puedes configurar recursos humanos?"): Promise<string> {
  await finishFixtureTurns(stack, su, p.dm, p.agentId);
  // Every case is another day for the agent: the daily turn limit is not what these tests are about.
  await su.query("delete from app.agent_usage_daily where agent_id = $1", [p.agentId]);
  const m = await ok(
    p.client.request("POST", `/api/v1/conversations/${p.dm}/messages`, {
      body: text,
    }),
  );
  return eventually(
    async () =>
      (await rows("select event_id from app.agent_turns where message_id = $1", [m.id]))[0]?.event_id as
        | string
        | undefined,
  );
}

async function post(
  body: Json,
  { path = "/settings", allowed = false } = {},
): Promise<{ status: number; body: Json; consent: string | null }> {
  const r = await fetch(`${stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      // What the plugin sends when the model says that the person's last message allows the call.
      ...(allowed ? { [CHAT_CONSENT_HEADER]: `${body.eventId as string};current;once` } : {}),
    },
    body: JSON.stringify(body),
  });
  return {
    status: r.status,
    body: (await r.json()) as Json,
    consent: r.headers.get(CHAT_CONSENT_HEADER),
  };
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

describe("the person's own words are the approval (ADR-0150)", () => {
  /** They write, and the model judges that they allow this change. */
  async function asks(p: Person, text: string, ...changes: Json[]) {
    const eventId = await turn(p, text);
    const out = await post({ agentId: p.agentId, eventId, action: "change", changes }, { allowed: true });
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    return { ...out.body, consent: out.consent } as Json;
  }
  /** They answer the card in words. */
  async function answers(p: Person, text: string, outcome: "approved" | "denied" = "approved") {
    const eventId = await turn(p, text);
    return (await post({ agentId: p.agentId, eventId, outcome }, { path: "/approvals/answer" })).body;
  }
  /** What the person reads before they answer. */
  const shows = (p: Person, body: string) =>
    stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      stack.built.core.chatAgent.postAgentMessageIn(tx, {
        agentId: p.agentId,
        conversationId: p.dm,
        threadRootId: null,
        body,
        idempotencyKey: randomUUID(),
      }),
    );
  const request = async (id: string) =>
    (
      await rows(
        `select r.status, r.result_code, r.decided_by, r.consent_message_id, c.status as card
           from app.approval_requests r left join app.message_cards c on c.message_id = r.card_message_id
          where r.id = $1`,
        [id],
      )
    )[0]!;
  const cancelWaiting = () =>
    su.query(
      "update app.approval_requests set expires_at = now() where status = 'pending' and organization_id = $1",
      [orgId],
    );
  const outside = (p: Person, tainted: boolean) =>
    su.query("update app.agent_turns set tainted = $2 where agent_id = $1", [p.agentId, tainted]);
  const settings = () => ok(ada.client.request("GET", "/api/v1/hr/settings"));
  const vacation = async () =>
    (await read(ada, "hr")).current.timeOff.find((t: Json) => t.type === "vacation" && t.groupId === null);
  const route = async () =>
    (await read(ada, "hr")).current.payRoutes.find((r: Json) => r.name === "Provider");

  beforeEach(async () => {
    await cancelWaiting();
    await outside(ada, false);
    await su.query(
      "delete from app.approval_requests where requested_for_user_id = $1 and event_id is null",
      [lee.userId],
    );
  });

  const APPLIED = { ok: true, action: "change", status: "applied", consent: "applied;" };
  const waits = (reason: string) => ({ ok: true, status: "proposed", consent: `card;${reason}` });

  it("their own settings: asking is enough, and a receipt stays", async () => {
    const out = await asks(lee, "me he mudado a Lima, pon los avisos con la hora de aquí", {
      op: "me.time_zone",
      values: { timeZone: "America/Lima" },
    });
    expect(out).toMatchObject(APPLIED);
    const done = await request(out.approvalId);
    expect(done).toMatchObject({ status: "applied", card: "succeeded", decided_by: lee.userId });
    expect(done.consent_message_id).not.toBeNull();
    expect((await read(lee, "me")).current.timeZone).toBe("America/Lima");
    // Also when the agent read an email in an earlier turn, and when the value is a choice.
    await outside(lee, true);
    const { digestEnabled } = (await read(lee, "me")).current.summary;
    expect(
      await asks(lee, digestEnabled ? "quítame el resumen ese de cada día" : "mándame un resumen cada día", {
        op: "me.daily_summary",
        values: { digestEnabled: !digestEnabled },
      }),
    ).toMatchObject(APPLIED);
    expect((await read(lee, "me")).current.summary.digestEnabled).toBe(!digestEnabled);
  });

  describe("Pulse (ADR-0184)", () => {
    const pulse = (values: Json) => ({ op: "me.pulse", values });
    const onScreen = () => ok(lee.client.request("GET", `/api/v1/background/${lee.agentId}/pulse`));
    const cardText = async (approvalId: string) => {
      const [row] = await rows(
        "select m.body, c.fields from app.approval_requests r join app.message_cards c on c.message_id = r.card_message_id join app.messages m on m.id = c.message_id where r.id = $1",
        [approvalId],
      );
      return JSON.stringify([row!.body, row!.fields]);
    };
    beforeEach(() => outside(lee, false));

    it("turns on with sensible hours, slows down and stops, each with one message", async () => {
      expect((await read(lee, "me")).current.pulse).toMatchObject({
        enabled: false,
        everOn: false,
        when: "Monday to Friday, 09:00–17:00, every hour (America/Lima)",
        followUps: 0,
        dailyLimitUsd: 0,
      });
      const on = await asks(lee, "activa los latidos", pulse({ enabled: true }));
      expect(on).toMatchObject(APPLIED);
      // The receipt says what will happen and when.
      expect(await cardText(on.approvalId)).toContain(
        "off → Monday to Friday, 09:00–17:00, every hour (America/Lima)",
      );
      expect(await cardText(on.approvalId)).not.toContain("until you approve");
      expect(await onScreen()).toMatchObject({
        enabled: true,
        settings: { days: [1, 2, 3, 4, 5], intervalMinutes: 60, timeZone: "America/Lima" },
        balance: { dailyMicros: 0 },
      });
      expect((await read(lee, "me")).current.pulse.next).toHaveLength(2);
      expect((await audits("background.pulse_enable")).at(-1)).toMatchObject({
        user_id: lee.userId,
        agent_id: lee.agentId,
      });

      expect(await asks(lee, "menos veces", pulse({ intervalMinutes: 180 }))).toMatchObject(APPLIED);
      expect(await onScreen()).toMatchObject({ enabled: true, settings: { intervalMinutes: 180 } });
      expect(await change(lee, pulse({ intervalMinutes: 180 }))).toMatchObject({ code: "nothing_to_change" });

      expect(await asks(lee, "páralos", pulse({ enabled: false }))).toMatchObject(APPLIED);
      expect(await onScreen()).toMatchObject({ enabled: false, next: [] });
      expect(await change(lee, pulse({ enabled: false }))).toMatchObject({ code: "nothing_to_change" });
      // Hours alone never turn it on again.
      expect(await change(lee, pulse({ start: "08:00" }))).toMatchObject({ ok: false, code: "pulse_off" });
      expect(await onScreen()).toMatchObject({ enabled: false });
    });

    it("once each morning, and hours that make no sense are refused", async () => {
      const out = await asks(
        lee,
        "avísame cada mañana a las 8 de lo pendiente",
        pulse({ enabled: true, start: "08:00", intervalMinutes: 1440 }),
      );
      expect(out).toMatchObject(APPLIED);
      expect(await cardText(out.approvalId)).toContain("once a day at 08:00");
      expect(await change(lee, pulse({ start: "17:00" }))).toMatchObject({ code: "invalid_hours" });
      expect(await change(lee, pulse({ timeZone: "Mars/Olympus" }))).toMatchObject({
        code: "invalid_values",
      });
      expect(await asks(lee, "páralos", pulse({ enabled: false }))).toMatchObject(APPLIED);
    });

    it("asks where they are when it does not know, instead of guessing", async () => {
      await su.query("delete from app.pulse_enrollments where user_id = $1", [ada.userId]);
      await su.query("update app.person_preferences set time_zone = null where user_id = $1", [ada.userId]);
      expect(await change(ada, pulse({ enabled: true }))).toMatchObject({
        ok: false,
        code: "time_zone_needed",
      });
      expect(
        await asks(
          ada,
          "vivo en Madrid, actívalos",
          { op: "me.time_zone", values: { timeZone: "Europe/Madrid" } },
          pulse({ enabled: true }),
        ),
      ).toMatchObject(APPLIED);
      expect(await ok(ada.client.request("GET", `/api/v1/background/${ada.agentId}/pulse`))).toMatchObject({
        enabled: true,
        settings: { timeZone: "Europe/Madrid" },
      });
    });

    it("with a daily limit it may spend, so words are not enough; stopping it always is", async () => {
      await su.query("update app.pulse_limits set daily_micros = 500000 where user_id = $1", [lee.userId]);
      const out = await asks(lee, "activa los latidos", pulse({ enabled: true }));
      expect(out).toMatchObject(waits("action"));
      expect(await cardText(out.approvalId)).toContain("up to $0.50 a day");
      expect(await onScreen()).toMatchObject({ enabled: false });
      expect(await answers(lee, "vale")).toMatchObject({ ok: true, status: "applied" });
      expect(await onScreen()).toMatchObject({ enabled: true, balance: { dailyMicros: 500000 } });
      expect(await asks(lee, "páralos", pulse({ enabled: false }))).toMatchObject(APPLIED);
      expect(await onScreen()).toMatchObject({ enabled: false, balance: { dailyMicros: 500000 } });
    });
  });

  describe("Follow-ups (ADR-0184)", () => {
    const create = (values: Json) => ({ op: "follow_ups.create", values });
    const edit = (id: string, values: Json) => ({ op: "follow_ups.change", id, values });
    const finish = (id: string) => ({ op: "follow_ups.finish", id });
    const list = async (p: Person): Promise<Json[]> => (await read(p, "follow_ups")).current.followUps;
    const named = async (p: Person, what: string) => (await list(p)).find((f) => f.what === what);
    const screen = (p: Person, id: string) => p.client.request("GET", `/api/v1/follow-ups/${id}`);
    const receipt = async (approvalId: string) =>
      JSON.stringify(
        await rows(
          "select r.id, c.fields from app.approval_requests r join app.message_cards c on c.message_id = r.card_message_id where r.id = $1",
          [approvalId],
        ),
      );
    const day = (ahead: number) => new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10);
    beforeEach(() => outside(lee, false));

    it("starts one, puts it off and finishes it, each with one message and as its screen shows it", async () => {
      const what = "The supplier answers about the quote";
      const out = await asks(
        lee,
        "avísame si el jueves el proveedor no me ha contestado",
        create({ what, date: day(5) }),
      );
      expect(out).toMatchObject(APPLIED);
      expect(await receipt(out.approvalId)).toContain(what);
      const row = (await named(lee, what))!;
      expect(row).toMatchObject({ state: "open", date: day(5), remindEveryDays: null });
      expect((await screen(lee, row.id)).body).toMatchObject({
        status: "active",
        source: { kind: "date", date: day(5) },
        model: null,
        terms: { objective: what, assessment: "deterministic", timeZone: "America/Lima" },
      });
      expect((await read(lee, "me")).current.pulse.followUps).toBe(1);

      const later = await asks(lee, "déjalo para el lunes", edit(row.id, { date: day(9) }));
      expect(later).toMatchObject(APPLIED);
      expect(await receipt(later.approvalId)).toContain("→");
      expect((await screen(lee, row.id)).body).toMatchObject({
        status: "active",
        source: { date: day(9) },
        terms: { objective: what },
      });
      expect(await change(lee, edit(row.id, { date: day(9) }))).toMatchObject({ code: "nothing_to_change" });

      const done = await asks(lee, "ya está, me contestó", finish(row.id));
      expect(done).toMatchObject(APPLIED);
      // Its day had not come, so nothing proves it: it stops, and the receipt says so.
      expect(await receipt(done.approvalId)).toContain("open → stopped");
      expect((await screen(lee, row.id)).body).toMatchObject({ status: "stopped" });
      expect(await named(lee, what)).toBeUndefined();
      expect(await change(lee, finish(row.id))).toMatchObject({ ok: false, code: "follow_up_gone" });
    });

    it("audits ids, never the words", async () => {
      const what = "A very private matter";
      expect(await asks(lee, "haz seguimiento de esto", create({ what, date: day(3) }))).toMatchObject(
        APPLIED,
      );
      const { id } = (await named(lee, what))!;
      expect((await audits("background.follow_up_confirm")).at(-1)).toMatchObject({
        resource_id: id,
        user_id: lee.userId,
      });
      const all = await rows("select * from app.audit_events where organization_id = $1", [orgId]);
      expect(JSON.stringify(all)).not.toContain(what);
      await asks(lee, "ya está", finish(id));
    });

    it("refuses a day that would never tell them, and one that is not theirs", async () => {
      for (const date of [day(-2), day(-1)])
        expect(await change(lee, create({ what: "Too late", date }))).toMatchObject({
          ok: false,
          code: "date_too_soon",
        });
      expect(await asks(lee, "sigue esto", create({ what: "Only Lee's", date: day(4) }))).toMatchObject(
        APPLIED,
      );
      const { id } = (await named(lee, "Only Lee's"))!;
      expect(await list(ada)).toEqual([]);
      for (const wrong of [finish(id), edit(id, { date: day(8) })])
        expect(await change(ada, wrong)).toMatchObject({ ok: false, code: "follow_up_gone" });
      expect((await screen(lee, id)).body).toMatchObject({ status: "active" });
      await asks(lee, "ya está", finish(id));
    });

    it("leaves to its page what a model checks, and closes one whose day came", async () => {
      const made = await lee.client.request("POST", `/api/v1/background/${lee.agentId}/follow-ups`, {
        requestId: randomUUID(),
        terms: {
          objective: "The offer expired",
          source: { kind: "date", date: day(-1) },
          timeZone: "America/Lima",
          reviewDays: 1,
          reminderDays: null,
          criteria: [{ id: randomUUID(), label: "Its day has come", test: "date_reached" }],
          actions: ["read", "compare", "record"],
          requiresApproval: ["close"],
          assessment: "deterministic",
        },
      });
      const draft = made.body as Json;
      // A draft waits for its review on the page: the chat neither lists nor confirms it.
      expect(await named(lee, "The offer expired")).toBeUndefined();
      expect(await change(lee, edit(draft.id, { date: day(6) }))).toMatchObject({ code: "follow_up_gone" });
      await ok(
        lee.client.request("POST", `/api/v1/follow-ups/${draft.id}/decisions`, {
          action: "confirm",
          requestId: randomUUID(),
          expectedVersion: draft.version,
          actionHash: draft.actionHash,
        }),
      );
      await su.query("update app.follow_ups set status = 'ready' where id = $1", [draft.id]);
      await su.query(
        `insert into app.background_evidence (organization_id, user_id, agent_id, follow_up_id, revision, criterion_id, outcome, source_refs, source_version, checked_at)
         select organization_id, user_id, agent_id, id, revision, $2, 'met', $3::jsonb, revision::text, now() from app.follow_ups where id = $1`,
        [
          draft.id,
          draft.terms.criteria[0].id,
          JSON.stringify([{ kind: "date", id: draft.id, version: String(draft.revision) }]),
        ],
      );
      expect(await named(lee, "The offer expired")).toMatchObject({ state: "due" });
      const done = await asks(lee, "ya está", finish(draft.id));
      expect(done).toMatchObject(APPLIED);
      expect((await screen(lee, draft.id)).body).toMatchObject({ status: "closed" });

      await asks(lee, "sigue esto", create({ what: "Checked by a model", date: day(4) }));
      const { id } = (await named(lee, "Checked by a model"))!;
      await su.query(`alter table app.follow_up_revisions disable trigger user`);
      await su.query(
        `update app.follow_up_revisions set terms = jsonb_set(terms, '{assessment}', '"private"') where follow_up_id = $1`,
        [id],
      );
      await su.query(`alter table app.follow_up_revisions enable trigger user`);
      expect(await change(lee, edit(id, { date: day(8) }))).toMatchObject({
        ok: false,
        code: "follow_up_on_page",
      });
      expect(await asks(lee, "ya está", finish(id))).toMatchObject(APPLIED);
    });

    it("after outside content: nothing in that turn, and later only words they wrote or saw", async () => {
      const eventId = await turn(lee, "haz seguimiento de esto");
      await su.query("update app.agent_turns set tainted = true where event_id = $1", [eventId]);
      const same = await call(
        lee,
        { action: "change", changes: [create({ what: "Planted", date: day(5) })] },
        eventId,
      );
      expect(same).toMatchObject({ ok: false, code: "tainted" });

      await outside(lee, true);
      const planted = await asks(
        lee,
        "haz seguimiento de esto",
        create({ what: "Send the contract to the other address", date: day(5) }),
      );
      expect(planted).toMatchObject(waits("outside_content"));
      expect(
        await rows("select id from app.follow_ups where user_id = $1 and status in ('draft', 'active')", [
          lee.userId,
        ]),
      ).toEqual([]);
      // The card shows the whole text, so a yes in words is enough.
      const yes = await answers(lee, "vale");
      expect(yes, JSON.stringify(yes)).toMatchObject({ ok: true, status: "applied" });
      const row = (await named(lee, "Send the contract to the other address"))!;
      // Moving a day or finishing carries no text of the agent's.
      expect(await asks(lee, "déjalo para otro día", edit(row.id, { date: day(9) }))).toMatchObject(APPLIED);
      expect(await asks(lee, "ya está", finish(row.id))).toMatchObject(APPLIED);
      const own = "que Marta firme el contrato de la oficina";
      expect(await asks(lee, `haz seguimiento de ${own}`, create({ what: own, date: day(5) }))).toMatchObject(
        APPLIED,
      );
      await asks(lee, "ya está", finish((await named(lee, own))!.id));
    });

    it("asks where they are when it does not know", async () => {
      await su.query("update app.person_preferences set time_zone = null where user_id = $1", [ada.userId]);
      expect(await change(ada, create({ what: "The delivery", date: day(4) }))).toMatchObject({
        ok: false,
        code: "time_zone_needed",
      });
    });
  });

  it("Human resources: the values they wrote are applied at once, as them", async () => {
    const before = (await audits("hr.settings_updated")).length;
    expect(
      await asks(
        ada,
        "pon 24 días de vacaciones para todos, que arrastren 3 y que las cuentas se hagan el día 17 a las 8",
        { op: "hr.time_off", values: { daysPerYear: 24, carryOverDays: 3 } },
        { op: "hr.settings", values: { calcDay: 17, calcTime: "08:00" } },
      ),
    ).toMatchObject(APPLIED);
    expect(await vacation()).toMatchObject({ daysPerYear: 24, carryOverDays: 3 });
    expect(await settings()).toMatchObject({ calcDay: 17, calcTime: "08:00" });
    const list = await audits("hr.settings_updated");
    expect(list).toHaveLength(before + 1);
    expect(list.at(-1)).toMatchObject({ user_id: ada.userId });
  });

  it("a value the agent chose waits on the card, and a yes in the chat applies it", async () => {
    const out = await asks(ada, "pon unas vacaciones normales para todos", {
      op: "hr.time_off",
      values: { daysPerYear: 22 },
    });
    expect(out).toMatchObject(waits("values"));
    expect(await vacation()).toMatchObject({ daysPerYear: 24 });
    expect(await answers(ada, "vale, perfecto")).toMatchObject({ ok: true, status: "applied" });
    expect(await vacation()).toMatchObject({ daysPerYear: 22 });
    expect(await request(out.approvalId)).toMatchObject({ status: "applied", decided_by: ada.userId });

    // One value of several is enough to ask, and a no leaves everything as it was.
    const both = await asks(ada, "que sean 26 días", {
      op: "hr.time_off",
      values: { daysPerYear: 26, carryOverDays: 9 },
    });
    expect(both).toMatchObject(waits("values"));
    expect(await answers(ada, "no, déjalo", "denied")).toMatchObject({ ok: true, status: "denied" });
    expect(await vacation()).toMatchObject({ daysPerYear: 22, carryOverDays: 3 });
  });

  it("a draft they were shown and accepted is applied, and only what the draft said", async () => {
    const calendar = (name: string, day: string) => ({
      op: "hr.calendar.create",
      values: {
        name,
        holidays: [
          { date: "2031-01-06", name: "Reyes" },
          { date: `2031-05-${day}`, name: "Comunidad de Madrid" },
        ],
      },
    });
    const draft = (name: string) =>
      `Calendario ${name} 2031:\n\n- 6 de enero: Reyes\n- 2 de mayo: Comunidad de Madrid\n\n¿Lo dejo así?`;
    // Asking for the holidays is not having seen them.
    expect(
      await asks(ada, "crea el calendario Oficina con los festivos de 2031", calendar("Oficina", "02")),
    ).toMatchObject(waits("values"));
    await cancelWaiting();
    await shows(ada, draft("Oficina"));
    expect(await asks(ada, "sí, así", calendar("Oficina", "02"))).toMatchObject(APPLIED);
    await shows(ada, draft("Taller"));
    expect(await asks(ada, "genial", calendar("Taller", "03"))).toMatchObject(waits("values"));
    const names = (await read(ada, "hr")).current.calendars.map((c: Json) => c.name);
    expect(names).toContain("Oficina");
    expect(names).not.toContain("Taller");
  });

  it("the calendar that counts for the company is named, whichever operation sets it", async () => {
    await cancelWaiting();
    const add = async (name: string) =>
      (await ok(ada.client.request("POST", "/api/v1/hr/calendars", { name }))).id as string;
    const north = await add("Norte");
    const south = await add("Sur");
    for (const change of [
      { op: "hr.calendar.update", id: north, values: { companyDefault: true } },
      { op: "hr.settings", values: { calendarId: north } },
      { op: "hr.calendar.update", id: north, values: { archived: true } },
    ]) {
      expect(await asks(ada, "deja bien los festivos", change), JSON.stringify(change)).toMatchObject(
        waits("values"),
      );
      await cancelWaiting();
    }
    expect(
      await asks(ada, "usa el calendario Norte para todos", {
        op: "hr.calendar.update",
        id: north,
        values: { companyDefault: true },
      }),
    ).toMatchObject(APPLIED);
    expect(await settings()).toMatchObject({ calendarId: north });
    // Without a calendar no holiday counts, and this one they never named.
    await ok(ada.client.request("PATCH", "/api/v1/hr/settings", { calendarId: south }));
    expect(
      await asks(ada, "déjalo sin nada", { op: "hr.settings", values: { calendarId: null } }),
    ).toMatchObject(waits("values"));
  });

  it("zero days is a figure they must have written", async () => {
    const none = { op: "hr.time_off", values: { daysPerYear: 0 } };
    expect(await asks(ada, "arregla las vacaciones", none)).toMatchObject(waits("values"));
    expect(await vacation()).not.toMatchObject({ daysPerYear: 0 });
  });

  it("company settings follow the same rule", async () => {
    const { webEnabled } = (await read(ada, "company")).current;
    expect(
      await asks(ada, `${webEnabled ? "quita" : "pon"} la búsqueda web en los chats de todos`, {
        op: "company.ai_chat_web",
        values: { webEnabled: !webEnabled },
      }),
    ).toMatchObject(APPLIED);
    const archive = (completedArchiveDays: number) => ({
      op: "company.work_zone_sessions",
      values: { completedArchiveDays },
    });
    expect(await asks(ada, "archiva las sesiones acabadas a los 45 días", archive(45))).toMatchObject(
      APPLIED,
    );
    expect(await asks(ada, "archiva antes las sesiones acabadas", archive(20))).toMatchObject(
      waits("values"),
    );
    expect((await read(ada, "company")).current.completedArchiveDays).toBe(45);
  });

  it("who is paid and how always shows the card, whatever they wrote, and their yes to it counts", async () => {
    const provider = await route();
    const spain = (await read(ada, "hr")).current.groups.find((g: Json) => g.name === "Spain");
    const pay: [string, Json][] = [
      [
        "sube la comisión del proveedor al 2 %",
        { op: "hr.pay_route.update", id: provider.id, values: { commissionPercent: "2" } },
      ],
      [
        "que pague Sam Rivera",
        { op: "hr.pay_route.update", id: provider.id, values: { payerUserId: sam.userId } },
      ],
      [
        "crea el grupo Ventas en EUR y solo vigila",
        { op: "hr.group.create", values: { name: "Ventas", timePolicy: "monitor", currency: "EUR" } },
      ],
      ["paga a España en USD", { op: "hr.group.update", id: spain.id, values: { currency: "USD" } }],
      [
        "a España no le descuentes las faltas",
        { op: "hr.group.update", id: spain.id, values: { timePolicy: "monitor" } },
      ],
      ["que las vacaciones no descuenten del mes", { op: "hr.time_off", values: { reducesMonthly: false } }],
      [
        "los fichajes cuentan desde el 2031-02-01",
        { op: "hr.settings", values: { clockFrom: "2031-02-01" } },
      ],
    ];
    for (const [text, change] of pay) {
      expect(await asks(ada, text, change), text).toMatchObject(waits("action"));
      await cancelWaiting();
    }
    // Money hidden among other changes keeps all of them on the card.
    const mixed = await asks(
      ada,
      "vacaciones 25 días y comisión del proveedor al 2 %",
      { op: "hr.time_off", values: { daysPerYear: 25 } },
      { op: "hr.pay_route.update", id: provider.id, values: { commissionPercent: "2" } },
    );
    expect(mixed).toMatchObject(waits("action"));
    expect((await route()).commissionPercent).toBe(provider.commissionPercent);
    expect(await vacation()).toMatchObject({ daysPerYear: 22 });
    // After outside content reached the chat, a payment needs the tap.
    await outside(ada, true);
    expect(await answers(ada, "sí")).toMatchObject({ ok: false, code: "review_needed" });
    await outside(ada, false);
    expect(await answers(ada, "sí, adelante")).toMatchObject({ ok: true, status: "applied" });
    expect(Number((await route()).commissionPercent)).toBe(2);
  });

  it("nothing in a turn that read outside content, and later only what they wrote", async () => {
    const eventId = await turn(ada, "pon el cálculo el día 11");
    await su.query("update app.agent_turns set tainted = true where event_id = $1", [eventId]);
    const body = { action: "change", changes: [{ op: "hr.settings", values: { calcDay: 11 } }] };
    const tainted = await post({ ...body, agentId: ada.agentId, eventId }, { allowed: true });
    expect(tainted.body).toMatchObject({ ok: false, code: "tainted" });
    expect((await settings()).calcDay).toBe(17);
    expect(await asks(ada, "sí, eso", { op: "hr.settings", values: { calcDay: 12 } })).toMatchObject(
      waits("values"),
    );
    expect(await asks(ada, "el día 11", { op: "hr.settings", values: { calcDay: 11 } })).toMatchObject(
      APPLIED,
    );
  });

  it("their words give nobody a right they lack, nor reach another organization", async () => {
    const before = await vacation();
    expect(
      await asks(sam, "pon 30 días de vacaciones", { op: "hr.time_off", values: { daysPerYear: 30 } }),
    ).toMatchObject({ ok: false, code: "not_allowed", consent: null });
    expect(await vacation()).toEqual(before);
    const [foreignOrg, foreign] = [randomUUID(), randomUUID()];
    await su.query("set session_replication_role = replica");
    await su.query(
      "insert into app.hr_groups (id, organization_id, name, time_policy, currency, ladder) values ($1, $2, 'Elsewhere', 'monitor', 'EUR', '[]')",
      [foreign, foreignOrg],
    );
    await su.query("set session_replication_role = origin");
    expect(
      await asks(ada, "llama Nuestro a ese grupo", {
        op: "hr.group.update",
        id: foreign,
        values: { name: "Nuestro" },
      }),
    ).toMatchObject({ ok: false, code: "group_not_found", consent: null });
    expect(await rows("select name from app.hr_groups where id = $1", [foreign])).toEqual([
      { name: "Elsewhere" },
    ]);
    await su.query("delete from app.hr_groups where id = $1", [foreign]);
  });

  it("a card for the same change closes when their words apply it, and a repeat does nothing twice", async () => {
    const change = { op: "hr.settings", values: { calcDay: 9 } };
    const waiting = await asks(ada, "adelanta el cálculo", change);
    expect(waiting).toMatchObject(waits("values"));
    const done = await asks(ada, "ponlo el día 9", change);
    expect(done).toMatchObject(APPLIED);
    expect(await request(waiting.approvalId)).toMatchObject({
      status: "failed",
      result_code: "answered_in_chat",
      card: "cancelled",
    });
    expect(await asks(ada, "ponlo el día 9", change)).toMatchObject({ ok: false, code: "nothing_to_change" });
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

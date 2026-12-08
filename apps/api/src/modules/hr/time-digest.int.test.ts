import { randomUUID } from "node:crypto";
import { hrSettings } from "@ocw/db";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, addTerms, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { dailyDigest } from "./time-digest";
import { absencePolicyText, digestCountText, weekDeviationText } from "./time-text";
import { tickHrTime, tickHrTimeOrg } from "./time-tick";
import { localTimeToInstant } from "./time-zone";

/**
 * 07.20-15 (HRT-04, HRT-05; D-03, D-24, D-41, PD-13, PD-21, PD-27, PD-31; ADR-0055): once per organization-local day,
 * after the check time, the HR agent tells the managers yesterday's time oddities (no entry on a working day, no
 * clock-out, over 12 h, a break over 2 h, entries out of order) and, on Mondays, who worked noticeably more or less than
 * expected last week, in ONE message, with counts only where someone who is not a manager reads. The tick takes an
 * explicit `now`; past taps are seeded by the superuser at local wall times. Real PostgreSQL + pg-boss. Every name is
 * fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const BOGOTA = "America/Bogota";
const MADRID = "Europe/Madrid";

type Person = { client: TestClient; userId: string; personId: string; name: string };

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let adminId: string;
let agentId: string;
let latamId: string;
let spainId: string;

/** LatAm (monitor, Bogotá): Ana works long days, Dara has a holiday on Tue 3 Mar, Eve leaves Wed 4 Mar open. */
let ana: Person;
let dara: Person;
let eve: Person;
/** Spain (deduct, Madrid): Ben skips Tue 3 Mar, Cleo is on approved vacation that day, Ivo is on invoice terms. */
let ben: Person;
let cleo: Person;
let ivo: Person;
let noxId: string;
/** A member who is not an HR manager (and has no HR record). */
let hugo: { client: TestClient; userId: string };

const core = () => stack.built.core;
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const at = (date: string, time: string, tz = MADRID) => new Date(localTimeToInstant(date, time, tz));
const nobodyOnline = { onlineUserIds: async () => new Set<string>() };
const tick = (now: Date) => tickHrTime(core(), { online: nobodyOnline }, now);
const drainNotify = () => core().jobs.drain("hr.time_notify");

const digestJobs = (org: string) =>
  rows(
    "select data from pgboss.job where name = 'hr.time_notify' and data->>'step' = 'anomaly_digest' and data->>'organizationId' = $1",
    [org],
  );
const digestOn = async (org: string) =>
  ((await rows("select time_digest_on::text as d from app.hr_settings where organization_id = $1", [org]))[0]
    ?.d as string | null) ?? null;
/** The HR agent's posts in a conversation, oldest first. */
const agentPostsIn = async (conversationId: string, agent = agentId) =>
  (
    await rows(
      "select m.body from app.messages m where m.conversation_id = $1 and m.author_kind = 'agent' and m.author_id = $2 order by m.seq",
      [conversationId, agent],
    )
  ).map((m) => m.body as string);
const DIGEST = /^Time notices for |^\d+ time notices? yesterday\. See HR → Time\.$/;
const digestsIn = async (conversationId: string, agent = agentId) =>
  (await agentPostsIn(conversationId, agent)).filter((b) => DIGEST.test(b));
/** The 1:1 DM between a user and an HR agent (null when there is none yet). */
async function agentDmOf(userId: string, agent = agentId): Promise<string | null> {
  const [row] = await rows(
    `select c.id from app.conversations c
       join app.conversation_members u on u.conversation_id = c.id and u.member_kind = 'user' and u.member_id = $1
       join app.conversation_members a on a.conversation_id = c.id and a.member_kind = 'agent' and a.member_id = $2
      where c.kind = 'dm'`,
    [userId, agent],
  );
  return (row?.id as string | undefined) ?? null;
}

/** A member linked to an active HR person in `groupId`, in `tz`. */
async function timePerson(name: string, groupId: string, tz: string): Promise<Person> {
  const { client, userId } = await addMember(stack, admin, name);
  const person = await addPerson(admin, {
    displayName: name,
    userId,
    startDate: "2025-01-01",
    groupIds: [groupId],
  });
  await su.query("update app.hr_people set time_zone = $2 where id = $1", [person.id, tz]);
  return { client, userId, personId: person.id as string, name };
}

/** Seeds one past tap at a local wall time as the superuser. */
async function seed(personId: string, kind: string, date: string, time: string, tz: string): Promise<void> {
  await su.query(
    "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source, break_type) values ((select organization_id from app.hr_people where id = $1), $1, $2, $3, $4, 'sidebar', $5)",
    [personId, kind, localTimeToInstant(date, time, tz), date, kind === "break_start" ? "Break" : null],
  );
}
/** A closed day from `from` to `to` (local). */
async function workDay(p: Person, date: string, from: string, to: string, tz: string): Promise<void> {
  await seed(p.personId, "clock_in", date, from, tz);
  await seed(p.personId, "clock_out", date, to, tz);
}

const setClockFrom = (org: string, date: string | null) =>
  su.query("update app.hr_settings set clock_from = $2 where organization_id = $1", [org, date]);

beforeAll(async () => {
  stack = await startHrStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({ client: admin, organizationId: orgId } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Works",
  }));
  await setupHr(admin, "A");
  const [owner] = await rows(
    "select user_id from app.org_members where organization_id = $1 and role = 'admin' limit 1",
    [orgId],
  );
  adminId = owner!.user_id;
  agentId = ((await admin.request("GET", "/api/v1/hr/settings")).body as Json).agentId;
  const groups = (await admin.request("GET", "/api/v1/hr/groups")).body as unknown as Json[];
  const latam = groups.find((g) => g.name === "LatAm")!;
  latamId = latam.id;
  spainId = groups.find((g) => g.name === "Spain")!.id;
  // This organization's allowances are set, so the digest is the only daily post here (Task 2 covers the questions).
  for (const groupId of [latamId, spainId]) {
    const put = await admin.request("PUT", "/api/v1/hr/absence-policies", {
      typeKey: "vacation",
      groupId,
      daysPerYearHalves: 44,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
  }
  await setClockFrom(orgId, "2026-03-01");

  ana = await timePerson("Ana Ruiz", latamId, BOGOTA);
  dara = await timePerson("Dara Finch", latamId, BOGOTA);
  eve = await timePerson("Eve Lark", latamId, BOGOTA);
  ben = await timePerson("Ben Ortiz", spainId, MADRID);
  cleo = await timePerson("Cleo Marsh", spainId, MADRID);
  ivo = await timePerson("Ivo Brandt", spainId, MADRID);
  await addTerms(admin, ivo.personId, { effectiveFrom: "2025-01-01", basis: "invoice", amountMinor: null });
  noxId = (await addPerson(admin, { displayName: "Nox Arden", startDate: "2025-01-01", groupIds: [latamId] }))
    .id as string;
  hugo = await addMember(stack, admin, "Hugo Pell");

  // Tue 3 Mar: a LatAm holiday (Dara), Cleo's approved vacation, Ana 07:50 → 20:30 (12 h 40 min), Eve a normal day.
  await su.query(
    "insert into app.hr_holidays (organization_id, calendar_id, date, name) values ($1, $2, '2026-03-03', 'Founders Day')",
    [orgId, latam.calendarId],
  );
  await su.query(
    `insert into app.hr_absences (organization_id, person_id, type_key, from_date, to_date, status, via,
                                  requested_by_user_id, decided_by_user_id, decided_at)
     values ($1, $2, 'vacation', '2026-03-03', '2026-03-03', 'approved', 'manager', $3, $3, now())`,
    [orgId, cleo.personId, adminId],
  );
  await workDay(ana, "2026-03-03", "07:50", "20:30", BOGOTA);
  await workDay(eve, "2026-03-03", "09:00", "17:00", BOGOTA);
  // Wed 4 Mar: Ana 07:00 → 20:00 (13 h); Eve clocks in at 09:00 and never out.
  await workDay(ana, "2026-03-04", "07:00", "20:00", BOGOTA);
  await seed(eve.personId, "clock_in", "2026-03-04", "09:00", BOGOTA);
  // Mon 9 – Fri 13 Mar: Ana 08:00 → 17:24 (47 h in the week), Ben 09:00 → 15:00 (30 h).
  for (const date of ["2026-03-09", "2026-03-10", "2026-03-11", "2026-03-12", "2026-03-13"]) {
    await workDay(ana, date, "08:00", "17:24", BOGOTA);
    await workDay(ben, date, "09:00", "15:00", MADRID);
  }
  // Mon 16 Mar: Ana and Ben work 8 h; Cleo, Dara and Eve have no entry.
  await workDay(ana, "2026-03-16", "09:00", "17:00", BOGOTA);
  await workDay(ben, "2026-03-16", "09:00", "17:00", MADRID);
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("the managers' morning digest (D-03, D-24, PD-21, PD-27)", () => {
  let managersDm: string;

  it("before the check time nothing is queued and the day is not marked", async () => {
    await tick(at("2026-03-04", "08:59"));
    expect(await digestJobs(orgId)).toEqual([]);
    expect(await digestOn(orgId)).toBeNull();
  });

  it("at 09:00 Madrid: the day is marked and ONE anomaly_digest is queued", async () => {
    const out = await tick(at("2026-03-04", "09:00"));
    expect(out.failed).toBe(0);
    expect(await digestOn(orgId)).toBe("2026-03-04");
    expect((await digestJobs(orgId)).map((j) => j.data)).toEqual([
      {
        organizationId: orgId,
        step: "anomaly_digest",
        questionId: null,
        correctionId: null,
        absenceId: null,
      },
    ]);
  });

  it("draining posts one message in the manager's DM: Ana's long day and Ben's missing entry, nobody else", async () => {
    await drainNotify();
    managersDm = (await agentDmOf(adminId))!;
    expect(managersDm).toBeTruthy();
    expect(await digestsIn(managersDm)).toEqual([
      "Time notices for Tue 3 Mar:\n- Ana Ruiz — worked over 12 h\n- Ben Ortiz — no clock entry on a working day",
    ]);
  });

  it("a tick at 09:15 the same day queues nothing and a re-sent job posts nothing", async () => {
    await tick(at("2026-03-04", "09:15"));
    await tick(at("2026-03-04", "13:00"));
    expect(await digestJobs(orgId)).toHaveLength(1);
    await core().db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      core().jobs.sendInTx(tx, "hr.time_notify", {
        organizationId: orgId,
        step: "anomaly_digest",
        questionId: null,
        correctionId: null,
        absenceId: null,
      }),
    );
    await drainNotify();
    expect(await digestsIn(managersDm)).toHaveLength(1);
  });

  it("PD-31: before counting starts no missing entry is ever posted; no clock-outs and long days still are", async () => {
    await setClockFrom(orgId, null);
    await tick(at("2026-03-05", "09:00"));
    await drainNotify();
    const digests = await digestsIn(managersDm);
    expect(digests).toHaveLength(2);
    expect(digests[1]).toBe(
      "Time notices for Wed 4 Mar:\n- Ana Ruiz — worked over 12 h\n- Eve Lark — no clock-out",
    );
  });

  it("a day without anything odd posts nothing, but the day is still marked", async () => {
    await tick(at("2026-03-06", "09:00"));
    expect(await digestOn(orgId)).toBe("2026-03-06");
    expect(await digestJobs(orgId)).toHaveLength(3);
    await drainNotify();
    expect(await digestsIn(managersDm)).toHaveLength(2);
    await setClockFrom(orgId, "2026-03-01");
  });

  it("on a Monday, last week's over and under hours: 47 h of 40 h is 18 % more, 30 h of 40 h is 25 % less", async () => {
    await tick(at("2026-03-16", "09:00"));
    await drainNotify();
    const digests = await digestsIn(managersDm);
    expect(digests).toHaveLength(3);
    const lines = digests[2]!.split("\n");
    expect(lines[0]).toBe("Time notices for Sun 15 Mar:");
    expect(lines).toContain(`- ${weekDeviationText("Ana Ruiz", 47 * 60, 40 * 60)}`);
    expect(lines).toContain("- Careful: Ana Ruiz worked 18 % more than expected last week (47 h of 40 h)");
    expect(lines).toContain("- Careful: Ben Ortiz worked 25 % less than expected last week (30 h of 40 h)");
    // Nobody worked at all: shown too. Invoice terms and people without an account never are.
    expect(lines).toContain(`- ${weekDeviationText("Cleo Marsh", 0, 40 * 60)}`);
    expect(digests[2]).not.toMatch(/Ivo Brandt|Nox Arden/);
  });

  it("people on invoice terms and people without an account are never in the digest", async () => {
    for (const body of await digestsIn(managersDm)) expect(body).not.toMatch(/Ivo Brandt|Nox Arden/);
    expect(noxId).toBeTruthy();
    expect(ivo.personId).toBeTruthy();
  });

  it("a managers' channel with a reader who is not a manager gets counts only", async () => {
    const ch = await admin.request("POST", "/api/v1/channels", { name: "hr-leads", visibility: "private" });
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    const leads = (ch.body as Json).id as string;
    for (const m of [
      { kind: "agent", id: agentId },
      { kind: "user", id: hugo.userId },
    ]) {
      const add = await admin.request("POST", `/api/v1/channels/${leads}/members`, m);
      expect(add.status, JSON.stringify(add.body)).toBe(200);
    }
    const patch = await admin.request("PATCH", "/api/v1/hr/settings", { managersConversationId: leads });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    try {
      await tick(at("2026-03-17", "09:00"));
      await drainNotify();
      expect(await digestsIn(leads)).toEqual([digestCountText(3)]);
      expect(digestCountText(3)).toBe("3 time notices yesterday. See HR → Time.");
      const read = await hugo.client.request("GET", `/api/v1/conversations/${leads}/messages`);
      expect(read.status, JSON.stringify(read.body)).toBe(200);
      for (const m of (read.body as Json).messages as Json[]) {
        expect(m.body).not.toMatch(/Cleo|Dara|Eve|Ana|Ben|clock entry|clock-out|\d+ h/);
      }
    } finally {
      await admin.request("PATCH", "/api/v1/hr/settings", { managersConversationId: null });
    }
  });

  it("dailyDigest reads the same three people for Mon 16 Mar", async () => {
    const items = await core().db.withTenant({ organizationId: orgId, userId: null }, async (tx) => {
      const [settings] = await tx.select().from(hrSettings).limit(1);
      return (await dailyDigest(tx, settings!, at("2026-03-17", "09:00"))).items;
    });
    expect(items.map((i) => [i.personId, i.code])).toEqual([
      [cleo.personId, "no_entry"],
      [dara.personId, "no_entry"],
      [eve.personId, "no_entry"],
    ]);
  });
});

/** Another organization with HR set up by its own admin (preset A: LatAm and Spain, vacation slots with no allowance). */
async function hrOrg(label: string): Promise<{
  org: string;
  client: TestClient;
  userId: string;
  agentId: string;
  latamId: string;
  spainId: string;
}> {
  const { client, userId } = await addMember(stack, admin, `${label} Admin`);
  const org = await moveToNewOrganization(su, userId, "admin");
  await setupHr(client, "A");
  const [s] = await rows("select agent_id from app.hr_settings where organization_id = $1", [org]);
  const groups = (await client.request("GET", "/api/v1/hr/groups")).body as unknown as Json[];
  return {
    org,
    client,
    userId,
    agentId: s!.agent_id as string,
    latamId: groups.find((g) => g.name === "LatAm")!.id,
    spainId: groups.find((g) => g.name === "Spain")!.id,
  };
}

const policyQuestions = (org: string) =>
  rows(
    "select id, ref, status, text, person_id, target_user_id, asked_by_agent_id, conversation_id, message_id from app.hr_questions where organization_id = $1 and kind = 'absence_policy' order by ref, created_at",
    [org],
  );
const policyJobs = (org: string) =>
  rows(
    "select data from pgboss.job where name = 'hr.time_notify' and data->>'step' = 'absence_policy' and data->>'organizationId' = $1",
    [org],
  );
const POLICY = /vacation allowance/;
const removePolicyRow = (org: string, groupId: string) =>
  su.query("delete from app.hr_absence_policies where organization_id = $1 and group_id = $2", [
    org,
    groupId,
  ]);

describe("missing vacation allowances are asked for, never guessed (D-41, PD-13)", () => {
  let p: Awaited<ReturnType<typeof hrOrg>>;
  let q: Awaited<ReturnType<typeof hrOrg>>;

  beforeAll(async () => {
    p = await hrOrg("Pia");
    q = await hrOrg("Quin");
    for (const o of [p, q]) {
      await addPerson(o.client, { displayName: "Lu Andes", startDate: "2025-01-01", groupIds: [o.latamId] });
      await addPerson(o.client, { displayName: "Sol Ebro", startDate: "2025-01-01", groupIds: [o.spainId] });
    }
    // Quin: the organization's allowance set, LatAm's own row removed (it falls back), Spain's own row left empty.
    const put = await q.client.request("PUT", "/api/v1/hr/absence-policies", {
      typeKey: "vacation",
      groupId: null,
      daysPerYearHalves: 44,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    await removePolicyRow(q.org, q.latamId);
  }, 240_000);

  it("no allowance anywhere: one question per group with active people, posted to the managers", async () => {
    await tick(at("2026-04-01", "09:00"));
    const qs = await policyQuestions(p.org);
    expect(qs.map((x) => [x.ref, x.status])).toEqual(
      [
        [`vacation:${p.latamId}`, "open"],
        [`vacation:${p.spainId}`, "open"],
      ].sort((a, b) => (a[0]! < b[0]! ? -1 : 1)),
    );
    for (const x of qs) {
      expect(x).toMatchObject({ person_id: null, target_user_id: null, asked_by_agent_id: p.agentId });
    }
    expect(await policyJobs(p.org)).toHaveLength(2);
    await drainNotify();
    const dm = (await agentDmOf(p.userId, p.agentId))!;
    expect(dm).toBeTruthy();
    const posts = (await agentPostsIn(dm, p.agentId)).filter((b) => POLICY.test(b));
    expect(posts.sort()).toEqual([absencePolicyText("LatAm"), absencePolicyText("Spain")].sort());
    expect(absencePolicyText("LatAm")).toBe(
      "The vacation allowance for the LatAm group is not set. Please set it in HR → Settings → Time off.",
    );
    for (const x of await policyQuestions(p.org)) {
      expect(x.conversation_id).toBe(dm);
      expect(x.message_id).toBeTruthy();
    }
  });

  it("an organization allowance covers a group without its own row; a group row with none is still asked", async () => {
    expect((await policyQuestions(q.org)).map((x) => [x.ref, x.status])).toEqual([
      [`vacation:${q.spainId}`, "open"],
    ]);
  });

  it("the next day adds nothing while they stay open, and a re-sent job posts nothing", async () => {
    await tick(at("2026-04-02", "09:00"));
    expect(await policyQuestions(p.org)).toHaveLength(2);
    expect(await policyJobs(p.org)).toHaveLength(2);
    const [first] = await policyQuestions(p.org);
    await core().db.withTenant({ organizationId: p.org, userId: null }, (tx) =>
      core().jobs.sendInTx(tx, "hr.time_notify", {
        organizationId: p.org,
        step: "absence_policy",
        questionId: first!.id,
        correctionId: null,
        absenceId: null,
      }),
    );
    await drainNotify();
    const dm = (await agentDmOf(p.userId, p.agentId))!;
    expect((await agentPostsIn(dm, p.agentId)).filter((b) => POLICY.test(b))).toHaveLength(2);
  });

  it("a manager sets LatAm's allowance: that question is answered, Spain's stays open and nothing is asked again", async () => {
    const put = await p.client.request("PUT", "/api/v1/hr/absence-policies", {
      typeKey: "vacation",
      groupId: p.latamId,
      daysPerYearHalves: 30,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const byRef = async () => new Map((await policyQuestions(p.org)).map((x) => [x.ref, x.status]));
    expect((await byRef()).get(`vacation:${p.latamId}`)).toBe("answered");
    expect((await byRef()).get(`vacation:${p.spainId}`)).toBe("open");
    const jobsBefore = (await policyJobs(p.org)).length;
    await tick(at("2026-04-03", "09:00"));
    expect(await policyQuestions(p.org)).toHaveLength(2);
    expect(await policyJobs(p.org)).toHaveLength(jobsBefore);
  });

  it("a question whose group is covered meanwhile by another path is answered by the next daily pass", async () => {
    await removePolicyRow(q.org, q.spainId);
    await tick(at("2026-04-04", "09:00"));
    expect((await policyQuestions(q.org)).map((x) => [x.ref, x.status])).toEqual([
      [`vacation:${q.spainId}`, "answered"],
    ]);
  });
});

/** `n` members of `org` linked to active HR people in no group, in `tz`, written as the superuser (fictional). */
async function orgPeople(org: string, prefix: string, n: number, tz: string | null): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const userId = randomUUID();
    const name = `${prefix} ${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`;
    const email = `${prefix.toLowerCase()}.${i}.${org.slice(0, 8)}@example.test`;
    await su.query("insert into auth.user (id, name, email, email_verified) values ($1, $2, $3, true)", [
      userId,
      name,
      email,
    ]);
    await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'member')", [
      org,
      userId,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role, email) values ($1, $2, $3, 'standard', $4)",
      [org, userId, name, email],
    );
    const [p] = await rows(
      "insert into app.hr_people (organization_id, user_id, display_name, start_date, time_zone) values ($1, $2, $3, '2025-01-01', $4) returning id",
      [org, userId, name, tz],
    );
    out.push(p!.id as string);
  }
  return out;
}

/** PD-22: the one sentence the workers channel ever gets. */
const PRESENCE =
  /^Is @[a-z0-9._-]+ around\? I have no clock-in for .+ today\. If you see them, please let them know HR is looking for them\.$/;

describe("private, bounded and once a day in every zone (PD-27, T-07.20-15-01 … 03)", () => {
  const tickOrg = (org: string, now: Date) => tickHrTimeOrg(core(), { online: nobodyOnline }, org, now);

  it("two organizations in different zones each get exactly one digest on their own morning, across the autumn change", async () => {
    // Madrid leaves summer time on Sun 25 Oct 2026 (03:00 CEST → 02:00 CET); New York stays on EDT that week.
    const zones = [
      { label: "Ria", zone: MADRID },
      { label: "Ned", zone: "America/New_York" },
    ];
    const orgs: { org: string; userId: string; agentId: string; zone: string; marks: string[] }[] = [];
    for (const z of zones) {
      const o = await hrOrg(z.label);
      await su.query(
        "update app.hr_settings set time_zone = $2, clock_from = '2026-10-01', time_digest_on = '2026-10-23' where organization_id = $1",
        [o.org, z.zone],
      );
      const [personId] = await orgPeople(o.org, z.label, 1, null);
      // A 13 h day each of Fri 23, Sat 24 and Sun 25 Oct: one long-day notice every morning.
      for (const date of ["2026-10-23", "2026-10-24", "2026-10-25"]) {
        await seed(personId!, "clock_in", date, "07:00", z.zone);
        await seed(personId!, "clock_out", date, "20:00", z.zone);
      }
      orgs.push({ org: o.org, userId: o.userId, agentId: o.agentId, zone: z.zone, marks: [] });
    }
    const start = Date.parse("2026-10-24T00:00:00.000Z");
    for (let t = start; t < start + 72 * 3_600_000; t += 15 * 60_000) {
      for (const o of orgs) {
        const before = await digestOn(o.org);
        await tickOrg(o.org, new Date(t));
        if ((await digestOn(o.org)) === before) continue;
        o.marks.push(new Date(t).toISOString());
        // The workers run the queued post within seconds; the step reads the day the tick marked.
        await drainNotify();
      }
    }
    const [ria, ned] = orgs;
    expect(ria!.marks).toEqual([
      "2026-10-24T07:00:00.000Z",
      "2026-10-25T08:00:00.000Z",
      "2026-10-26T08:00:00.000Z",
    ]);
    expect(ned!.marks).toEqual([
      "2026-10-24T13:00:00.000Z",
      "2026-10-25T13:00:00.000Z",
      "2026-10-26T13:00:00.000Z",
    ]);
    await drainNotify();
    for (const o of orgs) {
      expect(await digestJobs(o.org)).toHaveLength(3);
      const dm = (await agentDmOf(o.userId, o.agentId))!;
      const digests = await digestsIn(dm, o.agentId);
      expect(digests.map((b) => b.split("\n")[0])).toEqual([
        "Time notices for Fri 23 Oct:",
        "Time notices for Sat 24 Oct:",
        "Time notices for Sun 25 Oct:",
      ]);
      for (const b of digests) expect(b).toMatch(/ — worked over 12 h$/m);
    }
  }, 240_000);

  it("45 notices post 30 lines and '+15 more in HR → Time', well under the chat body limit", async () => {
    const w = await hrOrg("Wren");
    await su.query("update app.hr_settings set clock_from = '2026-05-01' where organization_id = $1", [
      w.org,
    ]);
    await orgPeople(w.org, "Wade", 45, MADRID);
    // Tue 5 May 2026: a working day without a single entry for any of the 45.
    const out = await tickOrg(w.org, at("2026-05-06", "09:00"));
    expect(out.digests).toBe(1);
    await drainNotify();
    const [body] = await digestsIn((await agentDmOf(w.userId, w.agentId))!, w.agentId);
    const lines = body!.split("\n");
    expect(lines[0]).toBe("Time notices for Tue 5 May:");
    expect(lines.filter((l) => l.startsWith("- "))).toHaveLength(30);
    for (const l of lines.slice(1, 31))
      expect(l).toMatch(/^- Wade [A-Z][a-z] — no clock entry on a working day$/);
    expect(lines.at(-1)).toBe("+15 more in HR → Time");
    expect(lines).toHaveLength(32);
    expect(body!.length).toBeLessThan(20_000);
  });

  it("nothing from the digest or the allowance questions is ever posted in any workers channel", async () => {
    const posts = await rows(
      `select m.body, c.message_id as card from app.hr_settings s
         join app.messages m on m.conversation_id = s.workers_conversation_id
         left join app.message_cards c on c.message_id = m.id
        where m.author_kind = 'agent'`,
    );
    for (const p of posts) {
      expect(p.body).toMatch(PRESENCE);
      expect(p.body).not.toMatch(DIGEST);
      expect(p.body).not.toMatch(POLICY);
      expect(p.card).toBeNull();
    }
    // The digests and questions this file produced all went to managers' conversations.
    const workers = new Set(
      (
        await rows(
          "select workers_conversation_id as id from app.hr_settings where workers_conversation_id is not null",
        )
      ).map((r) => r.id as string),
    );
    const policyPosts = await rows(
      "select conversation_id from app.hr_questions where kind = 'absence_policy' and conversation_id is not null",
    );
    expect(policyPosts.length).toBeGreaterThan(0);
    for (const p of policyPosts) expect(workers.has(p.conversation_id as string)).toBe(false);
    const digestPosts = await rows(
      "select conversation_id, body from app.messages where author_kind = 'agent' and (body like 'Time notices for %' or body like '% time notice% yesterday. See HR → Time.')",
    );
    expect(digestPosts.length).toBeGreaterThan(0);
    for (const p of digestPosts) expect(workers.has(p.conversation_id as string)).toBe(false);
  });
});

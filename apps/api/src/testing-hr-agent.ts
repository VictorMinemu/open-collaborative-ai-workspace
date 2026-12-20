import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect } from "vitest";
import { localTimeToInstant } from "./modules/hr/time-zone";
import { finishFixtureTurns, type TestClient } from "./testing";
import { setupAdmin } from "./testing-dictation";
import {
  acceptInvite,
  addMember,
  addPerson,
  addTerms,
  controlFakeFx,
  type HrStack,
  hire,
  LINA_HIRE,
  setupHr,
  startHrStack,
} from "./testing-hr";

/**
 * Phase 07.19-15 fixture (D-30, D-36; ADR-0054): an HR stack with a cell token, preset A, three people and one built
 * month, plus helpers to deliver a person's turn to a bot and call the Agent Channel as the cell. Every name, email and
 * amount here is fictional.
 *
 * - Ada (admin, an HR manager by role), Mara and Xavi (standard members), Iris (the provider's intermediary).
 * - Mara's person: LatAm, monthly 1,240.00 USD on the Provider route from 1 Jan 2026; a confirmed November 2026 with a
 *   paid payout (seeded as stored rows).
 * - Xavi's person: Spain, daily 70.00 EUR on Spain direct, 20 days entered for December 2026.
 * - Kai (no account): LatAm, monthly 950.00 USD on the Provider route.
 * - December 2026 built (proposed), its EUR/USD rate (1.087015) read from the fake FX and frozen.
 *
 * 07.20-14 adds seeders for the time and absence tools (`tap`, `absence`, `allowance`, `zoneOf`): rows written by the
 * superuser, as the clock, a decision or a policy write leave them.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
export type Json = Record<string, any>;
export type Res = { status: number; body: Json | null };

export const HR_CELL_TOKEN = "hr-agent-cell-token-0123456789abcdefghijklmnop";
export const DECEMBER = "2026-12";
export const NOVEMBER = "2026-11";
const RATE_DATE = Date.parse("2026-12-24T08:00:00Z");

export interface HrAgentStack {
  stack: HrStack;
  su: pg.Client;
  orgId: string;
  admin: TestClient;
  adminId: string;
  mara: TestClient;
  maraId: string;
  xavi: TestClient;
  xaviId: string;
  /** The organization's HR agent and its handle. */
  agentId: string;
  agentHandle: string;
  /** Person ids: Mara's, Xavi's and Kai's (no account). */
  people: { mara: string; xavi: string; kai: string };
  routes: { provider: string; spain: string };
  groups: { latam: string; spain: string };
  /** POST to the Agent Channel as the cell. */
  cell(path: string, body: unknown): Promise<Res>;
  /** `who` writes `body` in `conversationId`; returns `agentId`'s delivered `agent.mention.v1` payload. */
  turnOf(who: TestClient, conversationId: string, agentId: string, body?: string): Promise<Json>;
  /** `who`'s DM with the bot (`POST /dms` answers the existing one). */
  dmWith(who: TestClient, agentId: string): Promise<string>;
  /** The zone a person's clock reads: their own, else the organization's. */
  zoneOf(personId: string): Promise<string>;
  /** Seeds one tap at a local wall time of `date` in the person's zone (superuser); returns its id. */
  tap(personId: string, kind: string, date: string, time: string): Promise<string>;
  /** Seeds one absence row (superuser); a decided one is decided by Ada. Returns its id. */
  absence(personId: string, a: SeedAbsence): Promise<string>;
  /**
   * Sets a type's allowance in half days for a group (or the organization with null) with no carry-over, as a policy
   * write leaves it.
   */
  allowance(typeKey: string, groupId: string | null, halves: number | null): Promise<void>;
  stop(): Promise<void>;
}

export interface SeedAbsence {
  typeKey: string;
  from: string;
  to: string;
  status: "proposed" | "requested" | "approved" | "rejected" | "cancelled";
}

async function req(as: TestClient, method: string, path: string, body?: Json): Promise<Json> {
  const res = await as.request(method, `/api/v1${path}`, body);
  if (res.status !== 200 && res.status !== 201 && res.status !== 202) {
    throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body as Json;
}

export async function startHrAgentStack(): Promise<HrAgentStack> {
  const stack = await startHrStack({ OCW_CELL_TOKEN: HR_CELL_TOKEN });
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  try {
    await su.connect();
    const {
      client: admin,
      organizationId: orgId,
      userId: adminId,
    } = await setupAdmin(stack, {
      name: "Ada Fernhill",
      email: "ada.fernhill@example.test",
      orgName: "Fictional Works",
    });
    const { client: mara, userId: maraId } = await addMember(stack, admin, "Mara Quill");
    const { client: xavi, userId: xaviId } = await addMember(stack, admin, "Xavi Stone");
    const { userId: relayId } = await addMember(stack, admin, "Iris Relay");
    const settings = await setupHr(admin, "A");
    const agentId = settings.agentId as string;
    const agentHandle = (await su.query("select username from app.agents where id = $1", [agentId])).rows[0]
      .username as string;
    await controlFakeFx(stack, { reset: true, rateDate: RATE_DATE });

    const routeList = (await req(admin, "GET", "/hr/pay-routes")) as unknown as Json[];
    const routes = {
      provider: routeList.find((r) => r.name === "Provider")!.id as string,
      spain: routeList.find((r) => r.name === "Spain direct")!.id as string,
    };
    await req(admin, "PATCH", `/hr/pay-routes/${routes.provider}`, {
      payerUserId: adminId,
      intermediaryUserId: relayId,
    });
    await req(admin, "PATCH", `/hr/pay-routes/${routes.spain}`, { payerUserId: adminId });
    const groupList = (await req(admin, "GET", "/hr/groups")) as unknown as Json[];
    const groups = {
      latam: groupList.find((g) => g.name === "LatAm")!.id as string,
      spain: groupList.find((g) => g.name === "Spain")!.id as string,
    };

    const person = async (displayName: string, groupId: string, userId: string | null) =>
      (
        await addPerson(admin, {
          displayName,
          startDate: "2026-01-01",
          groupIds: [groupId],
          ...(userId ? { userId } : {}),
        })
      ).id as string;
    const people = {
      mara: await person("Mara Quill", groups.latam, maraId),
      xavi: await person("Xavi Stone", groups.spain, xaviId),
      kai: await person("Kai Brenner", groups.latam, null),
    };
    const monthly = {
      effectiveFrom: "2026-01-01",
      basis: "monthly",
      currency: "USD",
      routeId: routes.provider,
    };
    await addTerms(admin, people.mara, { ...monthly, amountMinor: 124_000 });
    await addTerms(admin, people.kai, { ...monthly, amountMinor: 95_000 });
    await addTerms(admin, people.xavi, {
      effectiveFrom: "2026-01-01",
      basis: "daily",
      amountMinor: 7_000,
      currency: "EUR",
      routeId: routes.spain,
    });
    await req(admin, "PUT", `/hr/people/${people.xavi}/inputs/${DECEMBER}`, {
      days: [{ from: "2026-12-01", to: "2026-12-31", quantity: "20" }],
    });

    // November 2026, confirmed and paid for Mara (stored rows, as a confirm and a payer's mark leave them).
    const november = (
      await su.query(
        `insert into app.hr_months (organization_id, period, status, confirmation_seq)
         values ($1, $2, 'confirmed', 1) returning id`,
        [orgId, NOVEMBER],
      )
    ).rows[0].id as string;
    await su.query(
      `insert into app.hr_ledger (organization_id, month_id, period, person_id, route_id, kind, stage, amount_minor,
         currency, breakdown, source, confirmation_seq)
       values ($1, $2, $3, $4, $5, 'base', 'confirmed', 124000, 'USD', '1,240.00 USD monthly', 'terms', 1)`,
      [orgId, november, NOVEMBER, people.mara, routes.provider],
    );
    await su.query(
      `insert into app.hr_payouts (organization_id, month_id, route_id, person_id, confirmation_seq, payee_label,
         operator_user_id, amount_minor, currency, status, paid_at)
       values ($1, $2, $3, $4, 1, 'Mara Quill', $5, 124000, 'USD', 'paid', '2026-11-28T10:00:00Z')`,
      [orgId, november, routes.provider, people.mara, relayId],
    );

    // December 2026, built (proposed) with the provider's rate from the fake FX.
    await req(admin, "POST", "/hr/months/build", { period: DECEMBER });
    expect(await stack.built.core.jobs.drain("hr.month_build")).toBe(1);

    const cell = async (path: string, body: unknown): Promise<Res> => {
      const res = await fetch(`${stack.baseUrl}/agent-channel/v1${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${HR_CELL_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
    };

    const turnOf = async (who: TestClient, conversationId: string, forAgent: string, body?: string) => {
      // Many turns per suite: today's usage is cleared so the daily limit never bites.
      await su.query("delete from app.agent_usage_daily");
      await finishFixtureTurns(stack, su, conversationId);
      const msg = await req(who, "POST", `/conversations/${conversationId}/messages`, {
        body: body ?? `a question ${randomUUID().slice(0, 6)}`,
      });
      const rows = (
        await su.query(
          "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
          [`cell:${orgId}`, msg.id, forAgent],
        )
      ).rows;
      expect(rows, `one delivered turn of ${forAgent}`).toHaveLength(1);
      return rows[0].payload as Json;
    };

    const dmWith = async (who: TestClient, forAgent: string) =>
      (await req(who, "POST", "/dms", { participants: [{ kind: "agent", id: forAgent }] })).id as string;

    const zoneOf = async (personId: string): Promise<string> =>
      (
        await su.query(
          `select coalesce(p.time_zone, s.time_zone, 'UTC') as zone
             from app.hr_people p left join app.hr_settings s on s.organization_id = p.organization_id
            where p.id = $1`,
          [personId],
        )
      ).rows[0].zone as string;

    const tap = async (personId: string, kind: string, date: string, time: string): Promise<string> =>
      (
        await su.query(
          `insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source, break_type)
           values ($1, $2, $3, $4, $5, 'sidebar', $6) returning id`,
          [
            orgId,
            personId,
            kind,
            localTimeToInstant(date, time, await zoneOf(personId)),
            date,
            kind === "break_start" ? "Break" : null,
          ],
        )
      ).rows[0].id as string;

    const absence = async (personId: string, a: SeedAbsence): Promise<string> => {
      const decided = a.status === "approved" || a.status === "rejected" || a.status === "cancelled";
      return (
        await su.query(
          `insert into app.hr_absences (organization_id, person_id, type_key, from_date, to_date, status, via,
                                        requested_by_user_id, decided_by_user_id, decided_at)
           values ($1, $2, $3, $4, $5, $6, 'panel', null, $7, $8) returning id`,
          [
            orgId,
            personId,
            a.typeKey,
            a.from,
            a.to,
            a.status,
            decided ? adminId : null,
            decided ? new Date().toISOString() : null,
          ],
        )
      ).rows[0].id as string;
    };

    const allowance = async (typeKey: string, groupId: string | null, halves: number | null) => {
      const updated = await su.query(
        `update app.hr_absence_policies set days_per_year_halves = $3, carry_over_cap_halves = 0
          where organization_id = $1 and type_key = $2 and group_id is not distinct from $4`,
        [orgId, typeKey, halves, groupId],
      );
      if (updated.rowCount === 0) {
        await su.query(
          `insert into app.hr_absence_policies (organization_id, type_key, group_id, days_per_year_halves,
                                                carry_over_cap_halves)
           values ($1, $2, $4, $3, 0)`,
          [orgId, typeKey, halves, groupId],
        );
      }
    };

    return {
      stack,
      su,
      orgId,
      admin,
      adminId,
      mara,
      maraId,
      xavi,
      xaviId,
      agentId,
      agentHandle,
      people,
      routes,
      groups,
      cell,
      turnOf,
      dmWith,
      zoneOf,
      tap,
      absence,
      allowance,
      async stop() {
        try {
          await su.end();
        } finally {
          await stack.stop();
        }
      },
    };
  } catch (err) {
    await su.end().catch(() => {});
    await stack.stop();
    throw err;
  }
}

/** A hired person who signed up through their invitation (`linkedHire`). */
export interface LinkedHire {
  personId: string;
  client: TestClient;
  userId: string;
}

/**
 * 07.21-07 (D-01, D-20): Ada hires `name` with `email` (Lina Sol by default), the invite step runs, the invitee signs
 * up through the real accept route and the link job runs. The link's `profile_ask` step is left queued for the caller.
 */
export async function linkedHire(
  s: HrAgentStack,
  name = LINA_HIRE.person.displayName,
  email = LINA_HIRE.email,
): Promise<LinkedHire> {
  const jobs = s.stack.built.core.jobs;
  const { decision } = await hire(s, {
    change: { ...LINA_HIRE, person: { ...LINA_HIRE.person, displayName: name }, email },
  });
  expect(decision!.status, JSON.stringify(decision!.body)).toBe(200);
  const [person] = (
    await s.su.query("select id from app.hr_people where organization_id = $1 and display_name = $2", [
      s.orgId,
      name,
    ])
  ).rows;
  const personId = person.id as string;
  expect(await jobs.drain("hr.onboarding_notify")).toBe(1);
  const [inv] = (await s.su.query("select invitation_id from app.hr_people where id = $1", [personId])).rows;
  const joined = await acceptInvite(s.stack, inv.invitation_id as string, name);
  expect(joined.res.status, JSON.stringify(joined.res.body)).toBe(200);
  expect(await jobs.drain("hr.onboarding_start")).toBeGreaterThanOrEqual(1);
  return { personId, client: joined.client, userId: joined.userId as string };
}

/** The HR agent's plain messages (not cards) in `conversationId`, oldest first. */
export async function agentPosts(s: HrAgentStack, conversationId: string): Promise<string[]> {
  return (
    await s.su.query(
      `select m.body from app.messages m
        where m.conversation_id = $1 and m.author_kind = 'agent' and m.author_id = $2
          and not exists (select 1 from app.message_cards c where c.message_id = m.id)
        order by m.seq`,
      [conversationId, s.agentId],
    )
  ).rows.map((r) => r.body as string);
}

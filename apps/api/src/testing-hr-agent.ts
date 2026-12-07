import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect } from "vitest";
import type { TestClient } from "./testing";
import { setupAdmin } from "./testing-dictation";
import {
  addMember,
  addPerson,
  addTerms,
  controlFakeFx,
  type HrStack,
  setupHr,
  startHrStack,
} from "./testing-hr";

/**
 * Phase 07.19-15 fixture (D-30, D-36; ADR-0054): an HR stack with a cell token, preset A, three people and one built
 * month, plus helpers to deliver a person's turn to a bot and call the Agent Channel as the cell. Every name, email and
 * amount here is fictional.
 *
 * - Ada (admin, an HR manager by role), Mara and Xavi (standard members), Iris (the provider's intermediary).
 * - Mara's person: LatAm, monthly 1,180.00 USD on the Provider route from 1 Jan 2026; a confirmed November 2026 with a
 *   paid payout (seeded as stored rows).
 * - Xavi's person: Spain, daily 70.00 EUR on Spain direct, 20 days entered for December 2026.
 * - Kai (no account): LatAm, monthly 950.00 USD on the Provider route.
 * - December 2026 built (proposed), its EUR/USD rate (1.087015) read from the fake FX and frozen.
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
  stop(): Promise<void>;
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
    await addTerms(admin, people.mara, { ...monthly, amountMinor: 118_000 });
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
       values ($1, $2, $3, $4, $5, 'base', 'confirmed', 118000, 'USD', '1,180.00 USD monthly', 'terms', 1)`,
      [orgId, november, NOVEMBER, people.mara, routes.provider],
    );
    await su.query(
      `insert into app.hr_payouts (organization_id, month_id, route_id, person_id, confirmation_seq, payee_label,
         operator_user_id, amount_minor, currency, status, paid_at)
       values ($1, $2, $3, $4, 1, 'Mara Quill', $5, 118000, 'USD', 'paid', '2026-11-28T10:00:00Z')`,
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

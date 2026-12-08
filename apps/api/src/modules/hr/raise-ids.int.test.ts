import { HrChange } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import {
  addMember,
  addPerson,
  addRoute,
  addTerms,
  type HrStack,
  setupHr,
  startHrStack,
} from "../../testing-hr";
import { createPermissionService } from "../organization";
import { createScheduledProposal, dueStepFor } from "./proposals";
import { tickHrTimeOrg } from "./time-tick";
import { localTimeToInstant } from "./time-zone";

/**
 * 07.21 code review WR-05: a raise step's ids compare case-insensitively. The HR agent types UUIDs (`z.uuid()` keeps
 * their case), so its `raise_step.approve` proposal may name the person and the rule in upper case: the engine's due
 * step is still found (`dueStepFor`), the agenda does not open a second card for the same step, and a manager's
 * Confirm applies it with the engine's amount. Real PostgreSQL + pg-boss; every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const MADRID = "Europe/Madrid";

let stack: HrStack;
let su: pg.Client;
let ada: TestClient;
let bea: TestClient;
let orgId: string;
let agentId: string;
let personId: string;
let ruleId: string;

const core = () => stack.built.core;
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const at = (date: string, time: string) => new Date(localTimeToInstant(date, time, MADRID));
const nobodyOnline = { onlineUserIds: async () => new Set<string>() };
const raiseProposals = () =>
  rows(
    `select p.id, p.status, a.id as approval_id, a.action_hash
       from app.hr_proposals p join app.approval_requests a on a.id = p.approval_request_id
      where p.organization_id = $1 and p.kind = 'raise_step.approve' order by p.created_at, p.id`,
    [orgId],
  );

beforeAll(async () => {
  stack = await startHrStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({ client: ada, organizationId: orgId } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Works",
  }));
  let beaId: string;
  ({ client: bea, userId: beaId } = await addMember(stack, ada, "Bea Lund"));
  agentId = (await setupHr(ada)).agentId as string;
  const manager = await ada.request("PUT", `/api/v1/hr/managers/${beaId}`, {});
  expect(manager.status, JSON.stringify(manager.body)).toBeLessThan(300);
  await su.query("update app.hr_settings set time_zone = $2 where organization_id = $1", [orgId, MADRID]);
  const routeId = (await addRoute(ada, { name: "Spain direct" })).id as string;
  personId = (await addPerson(ada, { displayName: "Lina Sol", startDate: "2031-01-01" })).id as string;
  await addTerms(ada, personId, { routeId });
  const rule = await ada.request("POST", "/api/v1/hr/raise-rules", {
    personId,
    kind: "on_date",
    onDate: "2032-02-10",
    amountMinor: 140_000,
    currency: "EUR",
    levelName: "Expert",
    requiresApproval: true,
  });
  expect(rule.status, JSON.stringify(rule.body)).toBe(200);
  ruleId = (rule.body as Json).id as string;
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("raise step ids compare case-insensitively (WR-05)", () => {
  const upper = () => ({
    kind: "raise_step.approve" as const,
    personId: personId.toUpperCase(),
    ruleId: ruleId.toUpperCase(),
    effectiveOn: "2032-02-10",
  });

  it("the engine's due step is found for upper-case ids", async () => {
    const step = await core().db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      dueStepFor(tx, upper()),
    );
    expect(step).toMatchObject({ ruleId, amountMinor: 140_000 });
  });

  it("the agent's upper-case proposal is the one card: the agenda adds none, and Confirm applies it", async () => {
    const perms = createPermissionService(core());
    await core().db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      createScheduledProposal(
        tx,
        { core: core(), perms, approvals: stack.built.approvals },
        { change: HrChange.parse(upper()), agentId },
      ),
    );
    await tickHrTimeOrg(core(), { online: nobodyOnline }, orgId, at("2032-02-21", "09:05"));
    await core().jobs.drain("hr.time_notify");
    expect(
      await rows("select id from app.hr_agenda_runs where organization_id = $1 and kind = 'raise_due'", [
        orgId,
      ]),
    ).toHaveLength(1);
    const [p, ...more] = await raiseProposals();
    expect(more).toEqual([]);

    const decided = await bea.request("POST", `/api/v1/approvals/${p!.approval_id}/decision`, {
      outcome: "approved",
      actionHash: p!.action_hash,
    });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    expect(decided.body).toMatchObject({ status: "applied" });
    const [terms] = await rows(
      "select amount_minor::int as amount, raise_step_on::text as on from app.hr_terms where person_id = $1 and from_raise_rule_id = $2",
      [personId, ruleId],
    );
    expect(terms).toEqual({ amount: 140_000, on: "2032-02-10" });
    expect((await raiseProposals())[0]).toMatchObject({ status: "applied" });
  });
});

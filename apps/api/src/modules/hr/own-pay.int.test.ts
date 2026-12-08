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
import { decidesOwnPay } from "./change-kind";
import { createScheduledProposal } from "./proposals";

/**
 * 07.21 code review CR-02 (PD-16): nobody sets their own pay, on any path. Ada and Bea are both HR managers of a small
 * fictional company; Ada's person is linked to her account. Every REST route that writes money about Ada's person
 * refuses Ada with 403 `own_record` (the sentence says another HR manager sets it) and lets Bea do it; Ada can neither
 * unlink her record nor link her account to a record that already has pay; the card refuses the same. Real PostgreSQL;
 * every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let su: pg.Client;
let ada: TestClient;
let bea: TestClient;
let orgId: string;
let adaId: string;
let agentId: string;
let routeId: string;
let groupId: string;
let adaPerson: string;
let otherPerson: string;

const core = () => stack.built.core;
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];

const OWN_SENTENCE =
  "You can't set your own pay. Another HR manager sets it: ask one of them to make this change.";
const expectOwnRecord = (res: { status: number; body: unknown }, what: string) => {
  expect(res.status, `${what}: ${JSON.stringify(res.body)}`).toBe(403);
  const body = res.body as Json;
  expect(body.error?.code ?? body.code, what).toBe("own_record");
  expect(body.error?.message ?? body.message, what).toBe(OWN_SENTENCE);
};

const termsBody = { effectiveFrom: "2032-04-01", basis: "monthly", amountMinor: 999_000, currency: "EUR" };
const inputsBody = {
  days: [],
  hours: [],
  units: [],
  absences: [],
  missedDays: "0",
  invoice: { amountMinor: 50_000, currency: "EUR", attachmentId: null, note: "" },
};
const bonusBody = {
  kind: "bonus",
  period: "2032-04",
  amountMinor: 70_000,
  currency: "EUR",
  reason: "Fictional",
};
const ruleBody = (target: Json, requiresApproval = false) => ({
  ...target,
  kind: "on_date",
  onDate: "2032-06-01",
  amountMinor: 500_000,
  currency: "EUR",
  levelName: "Senior",
  requiresApproval,
});

beforeAll(async () => {
  stack = await startHrStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({
    client: ada,
    organizationId: orgId,
    userId: adaId,
  } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Works",
  }));
  let beaId: string;
  ({ client: bea, userId: beaId } = await addMember(stack, ada, "Bea Lund"));
  agentId = (await setupHr(ada)).agentId as string;
  const manager = await ada.request("PUT", `/api/v1/hr/managers/${beaId}`, {});
  expect(manager.status, JSON.stringify(manager.body)).toBeLessThan(300);
  routeId = (await addRoute(ada, { name: "Spain direct" })).id as string;
  const group = await ada.request("POST", "/api/v1/hr/groups", {
    name: "Studio",
    timePolicy: "monitor",
    currency: "EUR",
  });
  expect(group.status, JSON.stringify(group.body)).toBe(200);
  groupId = (group.body as Json).id as string;
  // Linking oneself to a record with no pay yet is allowed; its pay is then set by Bea.
  adaPerson = (await addPerson(ada, { displayName: "Ada Fernhill", userId: adaId })).id as string;
  await addTerms(bea, adaPerson, { routeId });
  otherPerson = (await addPerson(ada, { displayName: "Rowan Pike" })).id as string;
  await addTerms(ada, otherPerson, { routeId });
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("the panel's routes refuse a manager's own pay (CR-02)", () => {
  it("terms, inputs with an invoice, adjustments, raise rules and groups: Ada is refused, Bea is not", async () => {
    const own = adaPerson.toUpperCase();
    const attempts: Array<[string, string, string, Json]> = [
      ["terms", "POST", `/api/v1/hr/people/${own}/terms`, termsBody],
      ["inputs", "PUT", `/api/v1/hr/people/${own}/inputs/2032-04`, inputsBody],
      ["adjustment", "POST", `/api/v1/hr/people/${own}/adjustments`, bonusBody],
      ["raise rule", "POST", "/api/v1/hr/raise-rules", ruleBody({ personId: own })],
      ["groups", "PUT", `/api/v1/hr/people/${own}/groups`, { groupIds: [groupId] }],
    ];
    for (const [what, method, path, body] of attempts) {
      expectOwnRecord(await ada.request(method, path, body), what);
    }
    expect(
      await rows(
        "select id from app.hr_terms where person_id = $1 and amount_minor = 999000 union all select id from app.hr_ledger where person_id = $1",
        [adaPerson],
      ),
    ).toEqual([]);
    for (const [what, method, path, body] of attempts) {
      const res = await bea.request(method, path, body);
      expect(res.status, `${what} by Bea: ${JSON.stringify(res.body)}`).toBe(200);
    }
    // Someone else's pay stays Ada's to set.
    expect(
      (await ada.request("POST", `/api/v1/hr/people/${otherPerson}/adjustments`, bonusBody)).status,
    ).toBe(200);
  });

  it("a raise rule without approval on a group Ada is in is refused; with approval each step is a card", async () => {
    expectOwnRecord(
      await ada.request("POST", "/api/v1/hr/raise-rules", ruleBody({ groupId })),
      "ungated group rule",
    );
    const gated = await ada.request("POST", "/api/v1/hr/raise-rules", ruleBody({ groupId }, true));
    expect(gated.status, JSON.stringify(gated.body)).toBe(200);
  });

  it("disabling her own raise rule is Bea's", async () => {
    const [rule] = await rows("select id from app.hr_raise_rules where person_id = $1 and not disabled", [
      adaPerson,
    ]);
    expectOwnRecord(await ada.request("POST", `/api/v1/hr/raise-rules/${rule!.id}/disable`, {}), "disable");
  });
});

describe("the account link cannot carry pay to oneself (CR-02)", () => {
  it("Ada cannot unlink her own record; Bea can, and Ada then cannot link it back (it has pay)", async () => {
    expectOwnRecord(
      await ada.request("PATCH", `/api/v1/hr/people/${adaPerson}`, { userId: null }),
      "unlink own",
    );
    const unlinked = await bea.request("PATCH", `/api/v1/hr/people/${adaPerson}`, { userId: null });
    expect(unlinked.status, JSON.stringify(unlinked.body)).toBe(200);
    expectOwnRecord(
      await ada.request("PATCH", `/api/v1/hr/people/${adaPerson}`, { userId: adaId.toUpperCase() }),
      "relink own",
    );
    // Nor to any other record with pay (a hire with terms, an import's new person).
    expectOwnRecord(
      await ada.request("PATCH", `/api/v1/hr/people/${otherPerson}`, { userId: adaId }),
      "link a paid record",
    );
    const relinked = await bea.request("PATCH", `/api/v1/hr/people/${adaPerson}`, { userId: adaId });
    expect(relinked.status, JSON.stringify(relinked.body)).toBe(200);
  });
});

describe("the card refuses the same, and the apply re-checks (CR-02)", () => {
  it("a raise rule on her own person and a link change of her own record are not Ada's to decide", async () => {
    const perms = createPermissionService(core());
    const changes: Json[] = [
      { kind: "raise_rule.add", rule: ruleBody({ personId: adaPerson, groupId: null }) },
      { kind: "person.update", personId: adaPerson, patch: { userId: null } },
      { kind: "person.update", personId: otherPerson, patch: { userId: adaId } },
    ];
    for (const change of changes) {
      const own = await core().db.withTenant({ organizationId: orgId, userId: null }, async (tx) => {
        const { proposalId } = await createScheduledProposal(
          tx,
          { core: core(), perms, approvals: stack.built.approvals },
          { change: HrChange.parse(change), agentId },
        );
        return decidesOwnPay(tx, proposalId, adaId.toUpperCase());
      });
      expect(own, JSON.stringify(change)).toBe(true);
    }
    const others = await core().db.withTenant({ organizationId: orgId, userId: null }, async (tx) => {
      const { proposalId } = await createScheduledProposal(
        tx,
        { core: core(), perms, approvals: stack.built.approvals },
        {
          change: HrChange.parse({
            kind: "person.update",
            personId: otherPerson,
            patch: { notes: "Fictional" },
          }),
          agentId,
        },
      );
      return decidesOwnPay(tx, proposalId, adaId);
    });
    expect(others).toBe(false);
  });
});

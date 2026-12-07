import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, addRoute, addTerms, type HrStack, startHrStack } from "../../testing-hr";

/**
 * 07.19-18 (D-02, D-03; People directory without N+1): `GET /hr/people` carries each person's terms in force today and
 * the next scheduled row, decided on the server by the engine's rule (corrected rows drop out), in one request. Managers
 * only; another organization sees none of it. Every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let member: TestClient;
let other: TestClient;
let routeId: string;
let current: Json;
let scheduled: Json;
let later: Json;

let fixed: Json;

const list = async (as: TestClient) => as.request("GET", "/api/v1/hr/people");

beforeAll(async () => {
  stack = await startHrStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({ client: admin } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Works",
  }));
  ({ client: member } = await addMember(stack, admin, "Milo Brand"));
  const outsider = await addMember(stack, admin, "Bea Other");
  other = outsider.client;
  await moveToNewOrganization(su, outsider.userId, "admin");

  routeId = (await addRoute(admin, { name: "Direct EUR" })).id as string;

  // In force today with a raise scheduled far ahead.
  current = await addPerson(admin, { displayName: "Cora Lind", startDate: "2020-01-01" });
  await addTerms(admin, current.id, { effectiveFrom: "2020-01-01", amountMinor: 100_000, routeId });
  await addTerms(admin, current.id, { effectiveFrom: "2098-01-01", amountMinor: 130_000 });
  await addTerms(admin, current.id, { effectiveFrom: "2099-01-01", amountMinor: 160_000 });

  // Only a future row: nothing in force, the next one is it.
  scheduled = await addPerson(admin, { displayName: "Sol Varga", startDate: "2098-01-01" });
  later = await addTerms(admin, scheduled.id, { effectiveFrom: "2098-03-01", amountMinor: 90_000 });

  await addPerson(admin, { displayName: "Nell Ortiz", startDate: "2020-01-01" });

  // A wrong row corrected by a later entry with the same date: the correction is in force.
  fixed = await addPerson(admin, { displayName: "Finn Quayle", startDate: "2020-01-01" });
  const wrong = await addTerms(admin, fixed.id, { effectiveFrom: "2021-01-01", amountMinor: 55_500 });
  await addTerms(admin, fixed.id, { effectiveFrom: "2021-01-01", amountMinor: 66_600, corrects: wrong.id });
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("GET /hr/people carries the terms in force and the next row", () => {
  it("answers each person's current and next terms in the one list", async () => {
    const res = await list(admin);
    expect(res.status).toBe(200);
    const byName = new Map((res.body as unknown as Json[]).map((p) => [p.displayName as string, p]));

    const cora = byName.get("Cora Lind");
    expect(cora?.currentTerms).toMatchObject({ amountMinor: 100_000, effectiveFrom: "2020-01-01", routeId });
    expect(cora?.nextTerms).toMatchObject({ amountMinor: 130_000, effectiveFrom: "2098-01-01" });

    const sol = byName.get("Sol Varga");
    expect(sol?.currentTerms).toBeNull();
    expect(sol?.nextTerms).toMatchObject({ id: later.id, effectiveFrom: "2098-03-01" });

    const nell = byName.get("Nell Ortiz");
    expect(nell?.currentTerms).toBeNull();
    expect(nell?.nextTerms).toBeNull();

    const finn = byName.get("Finn Quayle");
    expect(finn?.currentTerms).toMatchObject({ amountMinor: 66_600 });
    expect(finn?.nextTerms).toBeNull();
  });

  it("stays managers only and never shows another organization's people", async () => {
    expect((await list(member)).status).toBe(403);
    const theirs = await list(other);
    expect(theirs.status).toBe(200);
    const names = (theirs.body as unknown as Json[]).map((p) => p.displayName);
    for (const n of ["Cora Lind", "Sol Varga", "Nell Ortiz", "Finn Quayle"]) expect(names).not.toContain(n);
    expect(JSON.stringify(theirs.body)).not.toContain("100000");
  });
});

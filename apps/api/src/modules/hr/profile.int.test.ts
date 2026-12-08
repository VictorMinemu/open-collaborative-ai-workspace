import { HR_PROFILE_PRESET_A } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, type HrStack, setupHr, startHrStack } from "../../testing-hr";

/**
 * 07.21-05 (HRO-01, HRO-02, HRO-05; D-02, D-21, D-22, D-41, PD-07, PD-08, PD-11, PD-17; ADR-0056): profiles on real
 * PostgreSQL. A person keeps their own profile in the panel (append-only versions, what is still missing), managers edit
 * anyone's (visible to the person), nobody else reads one, and the audit carries ids, `via` and the state only. Every
 * name and value here is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let lina: { client: TestClient; userId: string; personId: string };
let xavi: { client: TestClient; userId: string; personId: string };
let norecord: TestClient;
let outsider: TestClient;

const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const get = (as: TestClient, path: string) => as.request("GET", `/api/v1${path}`);
const put = (as: TestClient, path: string, body: Json) => as.request("PUT", `/api/v1${path}`, body);
const patch = (as: TestClient, path: string, body: Json) => as.request("PATCH", `/api/v1${path}`, body);
const versionsOf = (personId: string) =>
  rows(
    "select id, via, state, confirms, created_by, created_by_agent_id, approval_request_id, values from app.hr_person_profile where person_id = $1 order by created_at, id",
    [personId],
  );

const REQUIRED_LABELS = HR_PROFILE_PRESET_A.filter((f) => f.required).map((f) => f.label);
const COMPLETE = {
  legal_name: "Lina Sol",
  id_number: "X0000000T",
  address: "Calle Inventada 7, Villaficticia",
  country: "ES",
  phone: "+34 600 000 000",
  birth_date: "1990-04-02",
};

async function hrMember(name: string) {
  const { client, userId } = await addMember(stack, admin, name);
  const person = await addPerson(admin, { displayName: name, userId, startDate: "2025-01-01" });
  return { client, userId, personId: person.id as string };
}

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
  // Before Task 3 the preset does not carry the fields yet: a manager sets them (a no-op once it does).
  expect((await patch(admin, "/hr/settings", { profileFields: HR_PROFILE_PRESET_A })).status).toBe(200);
  lina = await hrMember("Lina Sol");
  xavi = await hrMember("Xavi Moreno");
  ({ client: norecord } = await addMember(stack, admin, "Noa Plain"));
  const out = await addMember(stack, admin, "Bea Other");
  outsider = out.client;
  await moveToNewOrganization(su, out.userId, "admin");
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("a person keeps their own profile in the panel (D-21, D-22, PD-07)", () => {
  it("before any save: not started, the six required labels missing, no values, no versions", async () => {
    const res = await get(lina.client, "/hr/me/profile");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      personId: lina.personId,
      displayName: "Lina Sol",
      state: "not_started",
      missing: REQUIRED_LABELS,
      values: {},
      versions: [],
      pending: null,
      updatedAt: null,
      updatedVia: null,
      canEdit: true,
    });
    expect((res.body as Json).fields).toEqual(HR_PROFILE_PRESET_A);
  });

  it("a first save is a confirmed version via panel; the profile is incomplete with four labels missing", async () => {
    const res = await put(lina.client, "/hr/me/profile", {
      values: { legal_name: "Lina Sol", country: "ES" },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      state: "incomplete",
      values: { legal_name: "Lina Sol", country: "ES" },
      missing: ["ID document number", "Address", "Phone", "Birth date"],
      updatedVia: "panel",
    });
    const versions = await versionsOf(lina.personId);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({
      via: "panel",
      state: "confirmed",
      confirms: null,
      created_by: lina.userId,
      created_by_agent_id: null,
      approval_request_id: null,
    });
  });

  it("a second save with all six is complete; two versions via panel by Lina", async () => {
    const res = await put(lina.client, "/hr/me/profile", { values: COMPLETE });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Json;
    expect(body.state).toBe("complete");
    expect(body.missing).toEqual([]);
    expect(body.values).toEqual(COMPLETE);
    expect(body.versions).toHaveLength(2);
    for (const v of body.versions) {
      expect(v).toMatchObject({
        via: "panel",
        state: "confirmed",
        by: { userId: lina.userId, label: "Lina Sol" },
      });
    }
  });

  it("a key sent empty removes that value", async () => {
    const res = await put(lina.client, "/hr/me/profile", {
      values: { emergency_contact: "Rafa Sol, +34 600 000 001" },
    });
    expect((res.body as Json).values.emergency_contact).toBe("Rafa Sol, +34 600 000 001");
    const cleared = await put(lina.client, "/hr/me/profile", { values: { emergency_contact: "" } });
    expect(cleared.status).toBe(200);
    expect((cleared.body as Json).values).toEqual(COMPLETE);
    expect((cleared.body as Json).state).toBe("complete");
  });

  it("an invalid value answers 400 profile_invalid with the field code and stores nothing", async () => {
    const before = (await versionsOf(lina.personId)).length;
    const res = await put(lina.client, "/hr/me/profile", { values: { phone: "12ab" } });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: { code: "profile_invalid", details: { errors: [{ key: "phone", code: "phone_invalid" }] } },
    });
    expect(JSON.stringify(res.body)).not.toContain("12ab");
    expect(await versionsOf(lina.personId)).toHaveLength(before);
  });

  it("an unknown key answers 400 and 21 values answer 400", async () => {
    const unknown = await put(lina.client, "/hr/me/profile", { values: { iban: "ES00" } });
    expect(unknown.status).toBe(400);
    expect(unknown.body).toMatchObject({
      error: { code: "profile_invalid", details: { errors: [{ key: "iban", code: "unknown_field" }] } },
    });
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`field_${i}`, "x"]));
    expect((await put(lina.client, "/hr/me/profile", { values: many })).status).toBe(400);
  });

  it("a member without an HR record gets 404 no_record", async () => {
    const res = await get(norecord, "/hr/me/profile");
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: { code: "no_record" } });
    const saved = await put(norecord, "/hr/me/profile", { values: { legal_name: "Noa Plain" } });
    expect(saved.status).toBe(404);
  });

  it("audits hr.profile_saved with exactly { personId, via, state }", async () => {
    const audits = await rows(
      "select metadata from app.audit_events where action = 'hr.profile_saved' and organization_id = $1 order by occurred_at, id",
      [orgId],
    );
    expect(audits.length).toBeGreaterThanOrEqual(2);
    expect(audits[0]!.metadata).toEqual({ personId: lina.personId, via: "panel", state: "incomplete" });
    expect(audits[1]!.metadata).toEqual({ personId: lina.personId, via: "panel", state: "complete" });
    const text = JSON.stringify(audits);
    expect(text).not.toContain("X0000000T");
    expect(text).not.toContain("Calle Inventada");
    expect(text).not.toContain("legal_name");
  });
});

describe("the stored size limit (HR_PROFILE_LIMITS.valuesBytes)", () => {
  const LONG_FIELDS = Array.from({ length: 10 }, (_, i) => ({
    key: `note_${i}`,
    label: `Note ${i}`,
    kind: "textarea",
    required: false,
  }));

  it("values over 8192 bytes answer 400 profile_too_large and store nothing", async () => {
    expect((await patch(admin, "/hr/settings", { profileFields: LONG_FIELDS })).status).toBe(200);
    const before = (await versionsOf(xavi.personId)).length;
    const values = Object.fromEntries(LONG_FIELDS.slice(0, 9).map((f) => [f.key, "a".repeat(1000)]));
    const res = await put(xavi.client, "/hr/me/profile", { values });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body).toMatchObject({ error: { code: "profile_too_large" } });
    expect(await versionsOf(xavi.personId)).toHaveLength(before);
    expect((await patch(admin, "/hr/settings", { profileFields: HR_PROFILE_PRESET_A })).status).toBe(200);
  });
});

describe("no fields configured", () => {
  it("an empty field list answers no_fields; values stored earlier stay in the versions", async () => {
    const stored = (await versionsOf(lina.personId)).length;
    const res = await patch(admin, "/hr/settings", { profileFields: [] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as Json).profileFields).toEqual([]);
    const view = await get(lina.client, "/hr/me/profile");
    expect(view.body).toMatchObject({ state: "no_fields", missing: [], values: {}, canEdit: false });
    expect((view.body as Json).versions).toHaveLength(stored);
    expect(await versionsOf(lina.personId)).toHaveLength(stored);
    const [audit] = await rows(
      "select metadata from app.audit_events where action = 'hr.settings_updated' and organization_id = $1 order by occurred_at desc, id desc limit 1",
      [orgId],
    );
    expect(audit!.metadata).toEqual({ changed: ["profileFields"] });
    expect((await patch(admin, "/hr/settings", { profileFields: HR_PROFILE_PRESET_A })).status).toBe(200);
    const back = await get(lina.client, "/hr/me/profile");
    expect(back.body).toMatchObject({ state: "complete", values: COMPLETE });
  });

  it("re-sending the same fields changes nothing (no audit)", async () => {
    const [{ n: before }] = (await rows(
      "select count(*)::int as n from app.audit_events where action = 'hr.settings_updated' and organization_id = $1",
      [orgId],
    )) as [Json];
    const res = await patch(admin, "/hr/settings", { profileFields: HR_PROFILE_PRESET_A });
    expect(res.status).toBe(200);
    const [{ n: after }] = (await rows(
      "select count(*)::int as n from app.audit_events where action = 'hr.settings_updated' and organization_id = $1",
      [orgId],
    )) as [Json];
    expect(after).toBe(before);
  });
});

// Keep the tenant-B client referenced until Task 2 uses it.
void (() => outsider);

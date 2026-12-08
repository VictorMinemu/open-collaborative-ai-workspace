import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HR_PROFILE_PRESET_A } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { currentProfile, listProfileVersions, proposeProfile, readProfileView } from "./profile";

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
let adminId: string;
let agentId: string;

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
  // Preset A carries its seven profile fields (D-21).
  expect(((await get(admin, "/hr/settings")).body as Json).profileFields).toEqual(HR_PROFILE_PRESET_A);
  lina = await hrMember("Lina Sol");
  xavi = await hrMember("Xavi Moreno");
  ({ client: norecord } = await addMember(stack, admin, "Noa Plain"));
  const out = await addMember(stack, admin, "Bea Other");
  outsider = out.client;
  await moveToNewOrganization(su, out.userId, "admin");
  const [owner] = await rows(
    "select user_id from app.org_members where organization_id = $1 and role = 'admin' limit 1",
    [orgId],
  );
  adminId = owner!.user_id;
  agentId = ((await get(admin, "/hr/settings")).body as Json).agentId;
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

const asUser = <T>(userId: string | null, fn: (tx: Tx) => Promise<T>): Promise<T> =>
  stack.built.core.db.withTenant({ organizationId: orgId, userId }, fn);
const requestsFor = (versionIds: readonly string[]) =>
  rows(
    "select id, status, result_code, requested_for_user_id, requested_by_agent_id, card_message_id, action_hash from app.approval_requests where kind = 'hr.profile_confirm' and resource_id = any($1::uuid[]) order by created_at, id",
    [versionIds],
  );
async function decide(as: TestClient, approvalId: string, outcome: "approved" | "denied", note?: string) {
  const [a] = await rows("select action_hash from app.approval_requests where id = $1", [approvalId]);
  return as.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
    outcome,
    actionHash: a!.action_hash,
    ...(note ? { note } : {}),
  });
}
const cardOf = async (messageId: string) =>
  (
    await rows(
      `select m.conversation_id, c.title, c.fields, c.actions
         from app.messages m left join app.message_cards c on c.message_id = m.id where m.id = $1`,
      [messageId],
    )
  )[0]!;
async function agentDmOf(userId: string): Promise<string | null> {
  const [row] = await rows(
    `select c.id from app.conversations c
       join app.conversation_members u on u.conversation_id = c.id and u.member_kind = 'user' and u.member_id = $1
       join app.conversation_members a on a.conversation_id = c.id and a.member_kind = 'agent' and a.member_id = $2
      where c.kind = 'dm'`,
    [userId, agentId],
  );
  return (row?.id as string | undefined) ?? null;
}
const lastAudit = async (action: string) =>
  (
    await rows(
      "select metadata from app.audit_events where action = $1 and organization_id = $2 order by occurred_at desc, id desc limit 1",
      [action, orgId],
    )
  )[0]!;

describe("managers edit anyone's profile; nobody else reads it (D-22, PD-08)", () => {
  it("Ada's edit is a confirmed version via manager that Lina sees as hers, by Ada", async () => {
    const res = await put(admin, `/hr/people/${lina.personId}/profile`, {
      values: { address: "Calle Falsa 1" },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      personId: lina.personId,
      canEdit: true,
      values: { address: "Calle Falsa 1" },
    });
    const [last] = (await versionsOf(lina.personId)).slice(-1);
    expect(last).toMatchObject({ via: "manager", state: "confirmed", created_by: adminId, confirms: null });
    const mine = (await get(lina.client, "/hr/me/profile")).body as Json;
    expect(mine.values.address).toBe("Calle Falsa 1");
    expect(mine.updatedVia).toBe("manager");
    expect(mine.versions[0]).toMatchObject({
      via: "manager",
      by: { userId: adminId, label: "Ada Fernhill" },
    });
    expect((await lastAudit("hr.profile_saved")).metadata).toEqual({
      personId: lina.personId,
      via: "manager",
      state: "complete",
    });
  });

  it("a manager's invalid edit answers 400 and stores nothing", async () => {
    const before = (await versionsOf(lina.personId)).length;
    const res = await put(admin, `/hr/people/${lina.personId}/profile`, { values: { country: "Spain" } });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: { details: { errors: [{ key: "country", code: "country_invalid" }] } },
    });
    expect(await versionsOf(lina.personId)).toHaveLength(before);
  });

  it("member Xavi gets 403 on Lina's profile and reads only his own", async () => {
    const read = await get(xavi.client, `/hr/people/${lina.personId}/profile`);
    expect(read.status).toBe(403);
    expect(read.body).toMatchObject({ error: { code: "manager_only" } });
    const write = await put(xavi.client, `/hr/people/${lina.personId}/profile`, {
      values: { phone: "+34 600 000 009" },
    });
    expect(write.status).toBe(403);
    const own = await get(xavi.client, "/hr/me/profile");
    expect(own.status).toBe(200);
    expect((own.body as Json).personId).toBe(xavi.personId);
    expect(JSON.stringify(own.body)).not.toContain("Calle Falsa");
  });

  it("the service run as Xavi (no lens) reads no version of Lina's (RLS backstop)", async () => {
    const seen = await asUser(xavi.userId, async (tx) => ({
      current: await currentProfile(tx, lina.personId),
      versions: await listProfileVersions(tx, lina.personId),
      view: await readProfileView(tx, {
        personId: lina.personId,
        viewerUserId: xavi.userId,
        isManager: false,
      }).then(
        () => "read",
        (err: { statusCode?: number }) => err.statusCode,
      ),
    }));
    expect(seen).toEqual({ current: {}, versions: [], view: 404 });
  });

  it("another organization's manager gets 404", async () => {
    expect((await get(outsider, `/hr/people/${lina.personId}/profile`)).status).toBe(404);
    const write = await put(outsider, `/hr/people/${lina.personId}/profile`, {
      values: { phone: "+34 600 000 002" },
    });
    expect(write.status).toBe(404);
  });
});

describe("an agent's proposal waits for the asker's Confirm (D-22, PD-07, PD-16)", () => {
  let first: { versionId: string; approvalId: string; cardMessageId: string | null };
  const propose = (askerUserId: string, values: Record<string, string>, personId = lina.personId) =>
    asUser(askerUserId, (tx) =>
      proposeProfile(tx, stack.built.core, { personId, values, askerUserId, agentId, eventId: null }),
    );

  it("Lina's proposal is one proposed version and one hr.profile_confirm card in her DM with the HR agent", async () => {
    const before = (await get(lina.client, "/hr/me/profile")).body as Json;
    first = await propose(lina.userId, {
      phone: "+34 611 111 111",
      emergency_contact: "Rafa Sol, +34 600 000 001",
    });
    const [version] = await rows("select * from app.hr_person_profile where id = $1", [first.versionId]);
    expect(version).toMatchObject({
      person_id: lina.personId,
      state: "proposed",
      via: "agent",
      created_by: lina.userId,
      created_by_agent_id: agentId,
      confirms: null,
    });
    expect(version!.values.phone).toBe("+34 611 111 111");
    const [req] = await requestsFor([first.versionId]);
    expect(req).toMatchObject({
      id: first.approvalId,
      status: "pending",
      requested_for_user_id: lina.userId,
      requested_by_agent_id: agentId,
    });
    const card = await cardOf(first.cardMessageId!);
    expect(card.conversation_id).toBe(await agentDmOf(lina.userId));
    expect(card.title).toBe("Is this right?");
    expect(card.fields).toEqual(
      expect.arrayContaining([
        { label: "Phone", value: "+34 611 111 111" },
        { label: "Emergency contact (name and phone)", value: "Rafa Sol, +34 600 000 001" },
        { label: "Full legal name", value: "Lina Sol" },
      ]),
    );
    expect((card.actions as Json[])[0]).toMatchObject({ label: "Confirm", denyLabel: "Something's wrong" });
    // Nothing changed yet: the current values are the latest confirmed version's; the proposal waits.
    const view = (await get(lina.client, "/hr/me/profile")).body as Json;
    expect(view.values).toEqual(before.values);
    expect(view.pending).toMatchObject({ approvalId: first.approvalId, actionHash: req!.action_hash });
    expect(view.pending.values.phone).toBe("+34 611 111 111");
    expect((await lastAudit("hr.profile_proposed")).metadata).toEqual({
      personId: lina.personId,
      versionId: first.versionId,
    });
  });

  it("Ada (a manager) cannot decide Lina's proposal", async () => {
    // The request is hidden from everyone but its decider: 404, like a missing one (07.20's absence requests).
    expect((await decide(admin, first.approvalId, "approved")).status).toBe(404);
    expect((await requestsFor([first.versionId]))[0]!.status).toBe("pending");
  });

  it("Lina's Confirm writes a confirmed version via agent naming the proposal; the note is audited as its length", async () => {
    const res = await decide(lina.client, first.approvalId, "approved", "All correct, thanks");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [confirmed] = await rows("select * from app.hr_person_profile where confirms = $1", [
      first.versionId,
    ]);
    expect(confirmed).toMatchObject({
      person_id: lina.personId,
      state: "confirmed",
      via: "agent",
      created_by: lina.userId,
      created_by_agent_id: agentId,
      approval_request_id: first.approvalId,
    });
    const view = (await get(lina.client, "/hr/me/profile")).body as Json;
    expect(view.values.phone).toBe("+34 611 111 111");
    expect(view.updatedVia).toBe("agent");
    expect(view.pending).toBeNull();
    const [decided] = await rows(
      "select metadata from app.audit_events where action = 'approval.decided' and resource_id = $1",
      [first.approvalId],
    );
    expect(decided!.metadata.noteChars).toBe("All correct, thanks".length);
    expect(JSON.stringify(decided!.metadata)).not.toContain("All correct");
    expect((await lastAudit("hr.profile_saved")).metadata).toEqual({
      personId: lina.personId,
      via: "agent",
      state: "complete",
    });
  });

  it("Something's wrong stores nothing beyond the proposal", async () => {
    const before = (await versionsOf(lina.personId)).length;
    const p = await propose(lina.userId, { phone: "+34 622 222 222" });
    expect((await decide(lina.client, p.approvalId, "denied")).status).toBe(200);
    const after = await versionsOf(lina.personId);
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toMatchObject({ id: p.versionId, state: "proposed" });
    expect(((await get(lina.client, "/hr/me/profile")).body as Json).values.phone).toBe("+34 611 111 111");
  });

  it("a newer proposal closes the older pending one as gone (profile_superseded)", async () => {
    const older = await propose(lina.userId, { phone: "+34 633 333 333" });
    const newer = await propose(lina.userId, { phone: "+34 644 444 444" });
    expect((await requestsFor([older.versionId]))[0]).toMatchObject({
      status: "failed",
      result_code: "profile_superseded",
    });
    expect((await requestsFor([newer.versionId]))[0]!.status).toBe("pending");
    expect(((await get(lina.client, "/hr/me/profile")).body as Json).pending.approvalId).toBe(
      newer.approvalId,
    );
  });

  it("a proposal by Ada about Lina is decided only by Ada and lands via agent, created by Ada", async () => {
    const linaPending = ((await get(lina.client, "/hr/me/profile")).body as Json).pending
      .approvalId as string;
    const p = await propose(adminId, { address: "Avenida Imaginaria 3" });
    expect((await requestsFor([p.versionId]))[0]).toMatchObject({
      status: "pending",
      requested_for_user_id: adminId,
    });
    expect((await cardOf(p.cardMessageId!)).conversation_id).toBe(await agentDmOf(adminId));
    // Lina's own pending proposal is not Ada's to supersede.
    const [linaReq] = await rows("select status from app.approval_requests where id = $1", [linaPending]);
    expect(linaReq!.status).toBe("pending");
    expect((await decide(lina.client, p.approvalId, "approved")).status).toBe(404);
    const res = await decide(admin, p.approvalId, "approved");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [confirmed] = await rows("select * from app.hr_person_profile where confirms = $1", [p.versionId]);
    expect(confirmed).toMatchObject({ via: "agent", state: "confirmed", created_by: adminId });
    const view = (await get(lina.client, "/hr/me/profile")).body as Json;
    expect(view.values.address).toBe("Avenida Imaginaria 3");
    expect(view.versions[0]).toMatchObject({ via: "agent", by: { userId: adminId, label: "Ada Fernhill" } });
  });

  it("a member cannot propose about someone else, and invalid values propose nothing", async () => {
    const refused = await propose(xavi.userId, { phone: "+34 655 555 555" }).then(
      () => "proposed",
      (err: { statusCode?: number; code?: string }) => `${err.statusCode} ${err.code}`,
    );
    expect(refused).toBe("403 manager_only");
    const before = (await versionsOf(lina.personId)).length;
    const invalid = await propose(lina.userId, { phone: "12ab" }).then(
      () => "proposed",
      (err: { statusCode?: number; code?: string }) => `${err.statusCode} ${err.code}`,
    );
    expect(invalid).toBe("400 profile_invalid");
    expect(await versionsOf(lina.personId)).toHaveLength(before);
  });

  it("two concurrent confirmations of one proposal: the database keeps one (review IN-02)", async () => {
    const p = await propose(xavi.userId, { phone: "+34 666 666 666" }, xavi.personId);
    const a = new pg.Client({ connectionString: stack.db.superuserUrl });
    const b = new pg.Client({ connectionString: stack.db.superuserUrl });
    await a.connect();
    await b.connect();
    const confirm = (c: pg.Client) =>
      c.query(
        `insert into app.hr_person_profile (organization_id, person_id, values, state, via, confirms)
         values ($1, $2, '{}'::jsonb, 'confirmed', 'agent', $3)`,
        [orgId, xavi.personId, p.versionId],
      );
    try {
      const bPid = (await b.query("select pg_backend_pid() as pid")).rows[0].pid as number;
      await a.query("begin");
      await b.query("begin");
      await confirm(a);
      // The guard's EXISTS cannot see A's uncommitted row; only a unique index makes B wait and then refuses it.
      let settled = false;
      const second = confirm(b).then(
        () => "inserted",
        (err: { code?: string }) => err.code ?? "error",
      );
      void second.finally(() => {
        settled = true;
      });
      // A commits only once B finished (no index) or waits on A's row lock (the index): no timing race.
      for (let i = 0; i < 250 && !settled; i++) {
        const [w] = await rows("select wait_event_type from pg_stat_activity where pid = $1", [bPid]);
        if (w?.wait_event_type === "Lock") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await a.query("commit");
      const outcome = await second;
      await b.query(outcome === "inserted" ? "commit" : "rollback");
      expect(outcome).toBe("23505");
      expect(
        await rows("select id from app.hr_person_profile where confirms = $1", [p.versionId]),
      ).toHaveLength(1);
    } finally {
      await a.end();
      await b.end();
    }
  });
});

describe("no lost updates: an older proposal or a stale form never overwrites newer values (review WR-04)", () => {
  let noa: { client: TestClient; userId: string; personId: string };

  beforeAll(async () => {
    noa = await hrMember("Noa Vega");
    expect((await put(noa.client, "/hr/me/profile", { values: COMPLETE })).status).toBe(200);
  });

  it("a panel save after a proposal supersedes it: Confirm on the older card changes nothing", async () => {
    const proposal = await asUser(noa.userId, (tx) =>
      proposeProfile(tx, stack.built.core, {
        personId: noa.personId,
        values: { phone: "+34 677 777 777" },
        askerUserId: noa.userId,
        agentId,
        eventId: null,
      }),
    );
    const saved = await put(noa.client, "/hr/me/profile", {
      values: { address: "Calle Nueva 9, Villaficticia" },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    await decide(noa.client, proposal.approvalId, "approved");
    expect((await requestsFor([proposal.versionId]))[0]).toMatchObject({
      status: "failed",
      result_code: "profile_superseded",
    });
    const view = (await get(noa.client, "/hr/me/profile")).body as Json;
    expect(view.values.address).toBe("Calle Nueva 9, Villaficticia");
    expect(view.values.phone).toBe(COMPLETE.phone);
    expect(
      await rows("select id from app.hr_person_profile where confirms = $1", [proposal.versionId]),
    ).toEqual([]);
  });

  it("the view names its current version; a save from a stale form answers 409 profile_changed", async () => {
    const view = (await get(noa.client, "/hr/me/profile")).body as Json;
    const base = view.currentVersionId as string;
    expect(base).toBeTruthy();
    // A manager edits meanwhile.
    const edit = await put(admin, `/hr/people/${noa.personId}/profile`, {
      values: { phone: "+34 688 888 888" },
      baseVersionId: base,
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect((edit.body as Json).currentVersionId).not.toBe(base);
    // Noa's tab still shows the old version: her save would erase the manager's phone.
    const stale = await put(noa.client, "/hr/me/profile", {
      values: { ...COMPLETE, address: "Calle Vieja 1" },
      baseVersionId: base,
    });
    expect(stale.status, JSON.stringify(stale.body)).toBe(409);
    expect((stale.body as Json).error.code).toBe("profile_changed");
    const after = (await get(noa.client, "/hr/me/profile")).body as Json;
    expect(after.values.phone).toBe("+34 688 888 888");
    // The current id (any case) saves.
    const fresh = await put(noa.client, "/hr/me/profile", {
      values: { address: "Calle Vieja 1" },
      baseVersionId: (after.currentVersionId as string).toUpperCase(),
    });
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200);
    expect((fresh.body as Json).values).toMatchObject({ address: "Calle Vieja 1", phone: "+34 688 888 888" });
  });

  it("a first save names no version (null); a person with versions refuses null", async () => {
    const kim = await hrMember("Kim Sol");
    const first = await put(kim.client, "/hr/me/profile", { values: { country: "ES" }, baseVersionId: null });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const again = await put(kim.client, "/hr/me/profile", { values: { country: "PT" }, baseVersionId: null });
    expect(again.status).toBe(409);
    expect((again.body as Json).error.code).toBe("profile_changed");
  });
});

describe("agenda settings and the preset (D-02, D-21, D-41, HRO-02, HRO-05, PD-11)", () => {
  it("raiseLeadDays: 5 is stored and read back, 28 answers 400, the audit names the field only", async () => {
    expect(((await get(admin, "/hr/settings")).body as Json).raiseLeadDays).toBe(3);
    const res = await patch(admin, "/hr/settings", { raiseLeadDays: 5 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(((await get(admin, "/hr/settings")).body as Json).raiseLeadDays).toBe(5);
    expect((await lastAudit("hr.settings_updated")).metadata).toEqual({ changed: ["raiseLeadDays"] });
    expect((await patch(admin, "/hr/settings", { raiseLeadDays: 28 })).status).toBe(400);
    expect((await patch(xavi.client, "/hr/settings", { raiseLeadDays: 4 })).status).toBe(403);
  });

  it("a route's chaseDay: 30 on create, null on patch (the organization's day applies), 0 answers 400", async () => {
    const created = await admin.request("POST", "/api/v1/hr/pay-routes", {
      name: "Chased EUR",
      kind: "direct",
      payCurrency: "EUR",
      payByDay: 28,
      chaseDay: 30,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const routeId = (created.body as Json).id as string;
    expect(created.body).toMatchObject({ chaseDay: 30 });
    const [stored] = await rows("select chase_day from app.hr_pay_routes where id = $1", [routeId]);
    expect(stored!.chase_day).toBe(30);
    const cleared = await patch(admin, `/hr/pay-routes/${routeId}`, { chaseDay: null });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body).toMatchObject({ chaseDay: null });
    const [audit] = await rows(
      "select metadata from app.audit_events where action = 'hr.route_updated' and resource_id = $1 order by occurred_at desc limit 1",
      [routeId],
    );
    expect(audit!.metadata).toEqual({ routeId, changed: ["chaseDay"] });
    expect((await patch(admin, `/hr/pay-routes/${routeId}`, { chaseDay: 0 })).status).toBe(400);
    const listed = (await get(xavi.client, "/hr/pay-routes")).body as unknown as Json[];
    expect(listed.find((r) => r.id === routeId)).toMatchObject({ chaseDay: null });
    // Routes created before 07.21 read null.
    for (const r of listed) expect(r).toHaveProperty("chaseDay");
  });

  it("a new organization on preset A gets exactly HR_PROFILE_PRESET_A; without a preset, none", async () => {
    const a = await addMember(stack, admin, "Ines Preset");
    await moveToNewOrganization(su, a.userId, "admin");
    const withPreset = await a.client.request("POST", "/api/v1/hr/setup", { preset: "A" });
    expect(withPreset.status, JSON.stringify(withPreset.body)).toBe(200);
    expect((withPreset.body as Json).profileFields).toEqual(HR_PROFILE_PRESET_A);
    const b = await addMember(stack, admin, "Olga Blank");
    await moveToNewOrganization(su, b.userId, "admin");
    const plain = await b.client.request("POST", "/api/v1/hr/setup", {});
    expect(plain.status, JSON.stringify(plain.body)).toBe(200);
    expect((plain.body as Json).profileFields).toEqual([]);
  });

  it("re-running setup never overwrites the fields a manager changed", async () => {
    const custom = [{ key: "nickname", label: "Nickname", kind: "text", required: false }];
    expect((await patch(admin, "/hr/settings", { profileFields: custom })).status).toBe(200);
    const again = await admin.request("POST", "/api/v1/hr/setup", { preset: "A" });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect((again.body as Json).profileFields).toEqual(custom);
    expect((await patch(admin, "/hr/settings", { profileFields: [] })).status).toBe(200);
    const emptied = await admin.request("POST", "/api/v1/hr/setup", { preset: "A" });
    expect((emptied.body as Json).profileFields).toEqual([]);
    expect((await patch(admin, "/hr/settings", { profileFields: HR_PROFILE_PRESET_A })).status).toBe(200);
  });

  it("the migration's preset A backfill equals HR_PROFILE_PRESET_A (no drift between SQL and contracts)", () => {
    const drizzle = join(dirname(fileURLToPath(import.meta.url)), "../../../../../packages/db/drizzle");
    const folder = readdirSync(drizzle).find((d) => d.endsWith("_hr_onboarding"));
    expect(folder).toBeDefined();
    const sql = readFileSync(join(drizzle, folder!, "migration.sql"), "utf8");
    const literal = /SET "profile_fields" = '(.+?)'::jsonb WHERE "preset" = 'A'/.exec(sql)?.[1];
    expect(literal).toBeDefined();
    expect(JSON.parse(literal!)).toEqual(HR_PROFILE_PRESET_A);
    // No bank or transfer field in the preset (D-02).
    expect(HR_PROFILE_PRESET_A.map((f) => f.key).join(" ")).not.toMatch(/iban|bank|swift|account/);
  });
});

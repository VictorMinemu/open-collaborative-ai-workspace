import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { acceptInvite, addMember, addPerson, hire } from "../../testing-hr";
import { type HrAgentStack, type Json, startHrAgentStack } from "../../testing-hr-agent";

/**
 * 07.21 code review WR-07 and WR-10: an HR invitation is held by exactly one person, and a person who left never gets
 * one. Inviting a second person with an address another person's pending invitation uses is refused before identity
 * refreshes that invitation (its inviter and expiry stay); two managers inviting one person at once leave one live
 * invitation, the one the person holds; a person set to `left` has their pending invitation revoked (and the accept
 * hook never links a person who left). Real PostgreSQL + pg-boss; every name and email is fictional.
 */

let s: HrAgentStack;
let zoe: TestClient;

const rows = async (q: string, params: unknown[] = []) => (await s.su.query(q, params)).rows as Json[];
const core = () => s.stack.built.core;
const invite = (who: TestClient, personId: string, body: Json = {}) =>
  who.request("POST", `/api/v1/hr/people/${personId}/invite`, body);
const personRow = async (id: string) =>
  (
    await rows("select user_id, status, invitation_id, invite_issue from app.hr_people where id = $1", [id])
  )[0]!;
const invitationsFor = (emails: string[]) =>
  rows(
    "select id, email, status, inviter_id, expires_at from auth.invitation where email = any($1) order by email, created_at",
    [emails],
  );

beforeAll(async () => {
  s = await startHrAgentStack();
  zoe = (await addMember(s.stack, s.admin, "Zoe Admin", "admin")).client;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("one address, one person (WR-07)", () => {
  it("Invite of a second person with an address another person's pending invitation uses: 409, that invitation untouched", async () => {
    const ana = (await addPerson(s.admin, { displayName: "Ana Field", startDate: "2027-02-01" }))
      .id as string;
    const bo = (await addPerson(s.admin, { displayName: "Bo Field", startDate: "2027-02-01" })).id as string;
    const first = await invite(s.admin, ana, { email: "shared.box@example.test" });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const [before] = await invitationsFor(["shared.box@example.test"]);

    await new Promise((r) => setTimeout(r, 50));
    const second = await invite(zoe, bo, { email: "shared.box@example.test" });
    expect(second.status, JSON.stringify(second.body)).toBe(409);
    expect(second.body).toMatchObject({ error: { code: "invitation_taken" } });
    expect(await invitationsFor(["shared.box@example.test"])).toEqual([before]);
    expect(await personRow(bo)).toMatchObject({ invitation_id: null });
  });

  it("the hire's invite step refuses the same before identity refreshes anything", async () => {
    const ivo = (await addPerson(s.admin, { displayName: "Ivo Field", startDate: "2027-02-01" }))
      .id as string;
    expect((await invite(s.admin, ivo, { email: "twin.box@example.test" })).status).toBe(200);
    const [before] = await invitationsFor(["twin.box@example.test"]);
    await new Promise((r) => setTimeout(r, 50));
    const { decision } = await hire(s, {
      by: zoe,
      change: {
        kind: "person.hire",
        person: { displayName: "Ivy Field", startDate: "2027-02-01", groupIds: [] },
        email: "twin.box@example.test",
      },
    });
    expect(decision!.status, JSON.stringify(decision!.body)).toBe(200);
    await core().jobs.drain("hr.onboarding_notify");
    expect(await invitationsFor(["twin.box@example.test"])).toEqual([before]);
    const [ivy] = await rows(
      "select invitation_id, invite_issue from app.hr_people where display_name = 'Ivy Field'",
    );
    expect(ivy).toEqual({ invitation_id: null, invite_issue: "failed" });
  });

  it("two managers inviting one person at once leave one live invitation, the one the person holds", async () => {
    const cy = (await addPerson(s.admin, { displayName: "Cy Field", startDate: "2027-02-01" })).id as string;
    const emails = ["cy.one@example.test", "cy.two@example.test"];
    const answers = await Promise.all([
      invite(s.admin, cy, { email: emails[0] }),
      invite(zoe, cy, { email: emails[1] }),
    ]);
    expect(answers.map((a) => a.status).filter((c) => c === 200)).toHaveLength(1);
    const pending = (await invitationsFor(emails)).filter((i) => i.status === "pending");
    expect(pending).toHaveLength(1);
    expect((await personRow(cy)).invitation_id).toBe(pending[0]!.id);
  });
});

describe("a person who left (WR-10)", () => {
  it("setting a person with a pending invitation to left revokes it, audited; their sign-up links nothing", async () => {
    const dee = (await addPerson(s.admin, { displayName: "Dee Field", startDate: "2026-01-01" }))
      .id as string;
    expect((await invite(s.admin, dee, { email: "dee.field@example.test" })).status).toBe(200);
    const invitationId = (await personRow(dee)).invitation_id as string;
    const left = await s.admin.request("PATCH", `/api/v1/hr/people/${dee}`, {
      status: "left",
      endDate: "2026-06-30",
    });
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    await core().jobs.drain("hr.onboarding_notify");
    expect((await rows("select status from auth.invitation where id = $1", [invitationId]))[0]).toEqual({
      status: "canceled",
    });
    expect(await personRow(dee)).toMatchObject({ status: "left", invitation_id: null, user_id: null });
    const revoked = await rows(
      "select metadata from app.audit_events where organization_id = $1 and action = 'hr.invite_revoked'",
      [s.orgId],
    );
    expect(revoked.map((r) => r.metadata)).toEqual([{ personId: dee, invitationId }]);
    expect((await acceptInvite(s.stack, invitationId, "Dee Field")).res.status).not.toBe(200);
  });

  it("the accept hook never links a person who left while the invitation was pending", async () => {
    const eli = (await addPerson(s.admin, { displayName: "Eli Field", startDate: "2026-01-01" }))
      .id as string;
    expect((await invite(s.admin, eli, { email: "eli.field@example.test" })).status).toBe(200);
    const invitationId = (await personRow(eli)).invitation_id as string;
    // Left before the revoke ran (a person set to left by hand in the database, no job yet).
    await s.su.query("update app.hr_people set status = 'left', end_date = '2026-06-30' where id = $1", [
      eli,
    ]);
    const joined = await acceptInvite(s.stack, invitationId, "Eli Field");
    expect(joined.res.status, JSON.stringify(joined.res.body)).toBe(200);
    await core().jobs.drain("hr.onboarding_start");
    expect(await personRow(eli)).toMatchObject({ user_id: null });
  });
});

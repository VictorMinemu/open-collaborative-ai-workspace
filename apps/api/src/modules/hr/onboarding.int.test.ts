import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acceptInvite, hire, LINA_HIRE } from "../../testing-hr";
import { type HrAgentStack, type Json, startHrAgentStack } from "../../testing-hr-agent";

/**
 * 07.21-03 (HRO-01; D-01, D-06, D-07, D-20, D-43, D-45, PD-02 … PD-05, PD-09, PD-17; ADR-0056): the phase tracer. A
 * hire told to the HR agent becomes ONE card; a manager's Confirm creates an `active` person with its start date and
 * enqueues the invite step; the step creates ONE `standard` invitation as the deciding manager; the invitee's sign-up
 * through the real accept route links exactly that person by invitation id. Real PostgreSQL + pg-boss; every name and
 * email is fictional.
 */

let s: HrAgentStack;

const rows = async (q: string, params: unknown[] = []) => (await s.su.query(q, params)).rows as Json[];
const core = () => s.stack.built.core;

const personNamed = async (name: string) =>
  (
    await rows(
      `select id, user_id, status, start_date::text as start, invitation_id, invited_at, invite_expires_at,
              invite_issue, clock_start::text as clock_start
         from app.hr_people where organization_id = $1 and display_name = $2`,
      [s.orgId, name],
    )
  )[0];

const audits = (action: string) =>
  rows(
    "select metadata, result from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id",
    [s.orgId, action],
  );

const pendingInvitations = (email: string) =>
  rows(
    "select id, role, status, expires_at, inviter_id from auth.invitation where organization_id = $1 and email = $2 and status = 'pending'",
    [s.orgId, email],
  );

const queued = (queue: string, key: string, value: string) =>
  rows(`select id, state from pgboss.job where name = $1 and data->>$2 = $3`, [queue, key, value]);

beforeAll(async () => {
  s = await startHrAgentStack();
  // The fixture's own members joined through invitations: their accept hooks find no HR person (no-ops).
  await core().jobs.drain("hr.onboarding_start");
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("tracer: hire → card → Confirm → active person → invitation → sign-up → linked (D-01, D-20, D-45)", () => {
  it("Lina Sol, hired by Ada, signs up through her invitation and is linked by its id", async () => {
    const { approvalId, decision } = await hire(s);
    expect(decision!.status, JSON.stringify(decision!.body)).toBe(200);
    const [request] = await rows("select status from app.approval_requests where id = $1", [approvalId]);
    expect(request!.status).toBe("applied");

    // An active person with the start date and no account yet (never `onboarding`, D-45).
    const people = await s.admin.request("GET", "/api/v1/hr/people");
    expect(people.status).toBe(200);
    const listed = (people.body as unknown as Json[]).find((p) => p.displayName === "Lina Sol");
    expect(listed).toMatchObject({ status: "active", startDate: "2027-02-01", userId: null });
    const personId = listed!.id as string;
    expect(await queued("hr.onboarding_notify", "personId", personId)).toHaveLength(1);

    // The invite step: one pending `standard` invitation by Ada, its id, sent and expiry times on the person.
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    const list = await s.admin.request("GET", "/api/v1/invitations");
    expect(list.status).toBe(200);
    const mine = ((list.body!.invitations as Json[]) ?? []).filter((i) => i.email === LINA_HIRE.email);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ role: "standard", status: "pending", inviterId: s.adminId });
    expect(await pendingInvitations(LINA_HIRE.email)).toMatchObject([
      { id: mine[0]!.id, role: "standard", inviter_id: s.adminId },
    ]);
    const invited = await personNamed("Lina Sol");
    expect(invited).toMatchObject({ invitation_id: mine[0]!.id, invite_issue: null, user_id: null });
    expect(invited!.invited_at).not.toBeNull();
    expect(new Date(invited!.invite_expires_at).toISOString()).toBe(mine[0]!.expiresAt);

    // The sign-up links exactly that person (the 07.20 trigger starts the clock).
    const joined = await acceptInvite(s.stack, mine[0]!.id as string, "Lina Sol");
    expect(joined.res.status, JSON.stringify(joined.res.body)).toBe(200);
    expect(await queued("hr.onboarding_start", "invitationId", mine[0]!.id as string)).toHaveLength(1);
    expect(await core().jobs.drain("hr.onboarding_start")).toBe(1);
    const linked = await personNamed("Lina Sol");
    expect(linked).toMatchObject({ id: personId, user_id: joined.userId });
    expect(linked!.clock_start).not.toBeNull();

    // Audit: ids, flags and codes only (PD-17); the email never enters an HR row.
    expect((await audits("hr.person_hired")).map((a) => a.metadata)).toEqual([{ personId, invite: true }]);
    expect((await audits("hr.invite_created")).map((a) => a.metadata)).toEqual([
      { personId, refreshed: false },
    ]);
    expect((await audits("hr.person_linked")).map((a) => a.metadata)).toEqual([
      { personId, via: "invitation" },
    ]);
    const leaks = await rows(
      "select action from app.audit_events where organization_id = $1 and action like 'hr.%' and metadata::text ilike '%lina.sol%'",
      [s.orgId],
    );
    expect(leaks).toEqual([]);
  });
});

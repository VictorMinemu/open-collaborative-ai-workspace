import { HrOnboardingView } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization } from "../../testing-dictation";
import { acceptInvite, addMember, hire } from "../../testing-hr";
import { type HrAgentStack, type Json, startHrAgentStack } from "../../testing-hr-agent";

/**
 * 07.21-12 (HRO-01; D-20, D-22, D-28, D-43, PD-03, PD-05, PD-06, PD-14, PD-17; ADR-0056): invitations and onboarding
 * progress from HR › People. A manager reads a hire's onboarding (the invitation with its link, shown only here, never
 * cached), invites, resends or emails it when allowed; nobody else can. Real PostgreSQL + pg-boss; every name and email
 * is fictional.
 */

let s: HrAgentStack;
let outsider: TestClient;

const rows = async (q: string, params: unknown[] = []) => (await s.su.query(q, params)).rows as Json[];
const core = () => s.stack.built.core;

const audits = (action: string) =>
  rows(
    "select metadata, result from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id",
    [s.orgId, action],
  );

const personNamed = async (name: string) =>
  (
    await rows(
      `select id, user_id, invitation_id, invite_expires_at, invite_issue
         from app.hr_people where organization_id = $1 and display_name = $2`,
      [s.orgId, name],
    )
  )[0];

/** `GET` with the raw `cache-control` header (TestClient drops headers). */
async function getRaw(
  who: TestClient,
  path: string,
): Promise<{ status: number; body: Json; cache: string | null }> {
  const res = await fetch(`${s.stack.baseUrl}/api/v1${path}`, {
    headers: { origin: s.stack.env.OCW_PUBLIC_WEB_URL, cookie: who.cookieHeader },
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as Json) : {},
    cache: res.headers.get("cache-control"),
  };
}

const onboarding = (who: TestClient, personId: string) => getRaw(who, `/hr/people/${personId}/onboarding`);

/** A confirmed hire `name` with `email` (Ada by default), its invite step run; returns the person's id. */
async function hired(name: string, email: string | null, by = s.admin): Promise<string> {
  const { decision } = await hire(s, {
    by,
    change: {
      kind: "person.hire",
      person: { displayName: name, startDate: "2027-02-01", groupIds: [] },
      email,
      ...(email === null ? { invite: false } : {}),
    },
  });
  expect(decision!.status, JSON.stringify(decision!.body)).toBe(200);
  await core().jobs.drain("hr.onboarding_notify");
  return (await personNamed(name))!.id as string;
}

beforeAll(async () => {
  s = await startHrAgentStack();
  await core().jobs.drain("hr.onboarding_start");
  const out = await addMember(s.stack, s.admin, "Bea Other");
  outsider = out.client;
  await moveToNewOrganization(s.su, out.userId, "admin");
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("tracer: a manager opens a hire's page, sees the invitation and its link, the invitee signs up (D-20, PD-05, PD-06)", () => {
  it("pending with the link for Ada, no-store; after the sign-up: accepted, linked, no link", async () => {
    const personId = await hired("Lina Sol", "lina.sol@example.test");
    const stored = await personNamed("Lina Sol");
    const invitationId = stored!.invitation_id as string;
    expect(invitationId).toBeTruthy();

    const view = await onboarding(s.admin, personId);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    expect(view.cache).toBe("no-store");
    expect(HrOnboardingView.safeParse(view.body).success).toBe(true);
    const web = s.stack.env.OCW_PUBLIC_WEB_URL.replace(/\/$/, "");
    expect(view.body).toMatchObject({
      personId,
      invitation: {
        state: "pending",
        issue: null,
        expiresAt: new Date(stored!.invite_expires_at).toISOString(),
        link: `${web}/invite/${invitationId}`,
      },
      linked: false,
      profile: { state: "not_started" },
      canInvite: true,
      mailerAvailable: false,
    });
    expect(view.body.invitation.invitedAt).not.toBeNull();
    expect(view.body.profile.missing.length).toBeGreaterThan(0);

    // The link signs the invitee up; the accept hook links the person by the invitation's id (03).
    const joined = await acceptInvite(s.stack, invitationId, "Lina Sol");
    expect(joined.res.status, JSON.stringify(joined.res.body)).toBe(200);
    await core().jobs.drain("hr.onboarding_start");
    const after = await onboarding(s.admin, personId);
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({
      invitation: { state: "accepted", link: null },
      linked: true,
      canInvite: false,
    });
  });

  it("members get 403, another organization's manager 404", async () => {
    const personId = (await personNamed("Lina Sol"))!.id as string;
    const member = await onboarding(s.xavi, personId);
    expect(member.status).toBe(403);
    expect(JSON.stringify(member.body)).not.toContain("/invite/");
    expect((await onboarding(outsider, personId)).status).toBe(404);
  });

  it("a person added without an invitation reads none; an external hire reads none and no link", async () => {
    const personId = await hired("Kit Moss", null);
    const view = await onboarding(s.admin, personId);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({
      invitation: { state: "none", issue: null, link: null, expiresAt: null },
      linked: false,
      canInvite: true,
    });
  });

  it("no hr.* audit row carries the link or the invitation's email", async () => {
    const leaks = await rows(
      "select action from app.audit_events where organization_id = $1 and action like 'hr.%' and (metadata::text ilike '%/invite/%' or metadata::text ilike '%@example.test%')",
      [s.orgId],
    );
    expect(leaks).toEqual([]);
    expect(await audits("hr.invite_created")).not.toHaveLength(0);
  });
});

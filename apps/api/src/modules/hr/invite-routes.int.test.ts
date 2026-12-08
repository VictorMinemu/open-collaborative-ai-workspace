import { HrOnboardingView } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearMemoryOutbox, memoryOutbox } from "../../lib/mailer";
import type { TestClient } from "../../testing";
import { moveToNewOrganization } from "../../testing-dictation";
import { acceptInvite, addMember, addPerson, hire } from "../../testing-hr";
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

const post = (who: TestClient, path: string, body?: unknown) => who.request("POST", `/api/v1${path}`, body);
const invite = (who: TestClient, personId: string, body: Json = {}) =>
  post(who, `/hr/people/${personId}/invite`, body);
const emailIt = (who: TestClient, personId: string) => post(who, `/hr/people/${personId}/invite/email`, {});

/** A second admin (an HR manager by role who may invite), so each case has its own rate limit window. */
async function anotherAdmin(name: string): Promise<TestClient> {
  return (await addMember(s.stack, s.admin, name, "admin")).client;
}

describe("Invite, Resend and Email it, only for people who may invite (D-43, PD-03, PD-05, PD-17)", () => {
  let rowan: string;

  it("Invite with an email: one standard invitation stored on the person; Resend keeps its id and moves the expiry", async () => {
    rowan = (await addPerson(s.admin, { displayName: "Rowan Pike", startDate: "2027-02-01" })).id as string;
    const first = await invite(s.admin, rowan, { email: "rowan.pike@example.test" });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ invitation: { state: "pending", issue: null }, linked: false });
    const stored = await personNamed("Rowan Pike");
    const inv = await rows("select id, role, status, expires_at from auth.invitation where id = $1", [
      stored!.invitation_id,
    ]);
    expect(inv).toMatchObject([{ role: "standard", status: "pending" }]);
    expect((first.body!.invitation as Json).link).toContain(`/invite/${stored!.invitation_id}`);

    await new Promise((r) => setTimeout(r, 1100));
    const again = await invite(s.admin, rowan);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    const resent = await personNamed("Rowan Pike");
    expect(resent!.invitation_id).toBe(stored!.invitation_id);
    expect(Date.parse(resent!.invite_expires_at)).toBeGreaterThan(Date.parse(stored!.invite_expires_at));
    const created = (await audits("hr.invite_created")).filter((a) => a.metadata.personId === rowan);
    expect(created.map((a) => a.metadata)).toEqual([
      { personId: rowan, refreshed: false },
      { personId: rowan, refreshed: true },
    ]);

    // With an email while the invitation is pending: Resend instead.
    const dup = await invite(s.admin, rowan, { email: "rowan.other@example.test" });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ error: { code: "already_invited" } });
  });

  it("Resend without any invitation asks for an email", async () => {
    const id = (await addPerson(s.admin, { displayName: "Ivo Lark", startDate: "2027-02-01" })).id as string;
    const res = await invite(s.admin, id);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: "email_required" } });
  });

  it("a delegated HR manager without invitation.create: canInvite false and 403 not_allowed", async () => {
    const noor = await addMember(s.stack, s.admin, "Noor Vale");
    const made = await s.admin.request("PUT", `/api/v1/hr/managers/${noor.userId}`, {});
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const id = (await addPerson(s.admin, { displayName: "Tomas Reed", startDate: "2027-02-01" }))
      .id as string;
    const view = await onboarding(noor.client, id);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ canInvite: false });
    const res = await invite(noor.client, id, { email: "tomas.reed@example.test" });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: { code: "not_allowed" } });
    expect(await personNamed("Tomas Reed")).toMatchObject({ invitation_id: null, invite_issue: null });
    // Members are refused before anything else.
    expect((await invite(s.xavi, id, { email: "tomas.reed@example.test" })).status).toBe(403);
  });

  it("a linked person, a person who left and an address that is a member are refused", async () => {
    const zoe = await anotherAdmin("Zoe Admin");
    const lina = (await personNamed("Lina Sol"))!.id as string;
    const linked = await invite(zoe, lina, { email: "lina.again@example.test" });
    expect(linked.status).toBe(409);
    expect(linked.body).toMatchObject({ error: { code: "already_linked" } });

    const gone = (await addPerson(s.admin, { displayName: "Pat Left", startDate: "2026-01-01" }))
      .id as string;
    const left = await s.admin.request("PATCH", `/api/v1/hr/people/${gone}`, {
      status: "left",
      endDate: "2026-06-30",
    });
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    const inactive = await invite(zoe, gone, { email: "pat.left@example.test" });
    expect(inactive.status).toBe(409);
    expect(inactive.body).toMatchObject({ error: { code: "inactive" } });

    const iris = (await addPerson(s.admin, { displayName: "Iris Twin", startDate: "2027-02-01" }))
      .id as string;
    const member = await invite(zoe, iris, { email: "iris.relay@example.test" });
    expect(member.status).toBe(409);
    expect(member.body).toMatchObject({ error: { code: "already_member" } });
    expect(await personNamed("Iris Twin")).toMatchObject({
      invitation_id: null,
      invite_issue: "already_member",
    });
    const unavailable = (await audits("hr.invite_unavailable")).filter((a) => a.metadata.personId === iris);
    expect(unavailable.map((a) => a.metadata)).toEqual([{ personId: iris, code: "already_member" }]);
    const view = await onboarding(zoe, iris);
    expect(view.body).toMatchObject({ invitation: { state: "unavailable", issue: "already_member" } });
  });

  it("6 invitations in a minute: 429", async () => {
    const kim = await anotherAdmin("Kim Burst");
    const id = (await addPerson(s.admin, { displayName: "Burst Target", startDate: "2027-02-01" }))
      .id as string;
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await invite(kim, id)).status);
    expect(codes.slice(0, 5)).not.toContain(429);
    expect(codes[5]).toBe(429);
  });

  it("Email it: 409 without SMTP; with it, one mail to the invitation's own address, audited, never logged", async () => {
    const env = core().env as { OCW_SMTP_URL?: string | undefined };
    const unavailable = await emailIt(s.admin, rowan);
    expect(unavailable.status).toBe(409);
    expect(unavailable.body).toMatchObject({ error: { code: "mailer_unavailable" } });

    env.OCW_SMTP_URL = "memory:";
    try {
      clearMemoryOutbox();
      expect((await onboarding(s.admin, rowan)).body).toMatchObject({ mailerAvailable: true });
      const invitationId = (await personNamed("Rowan Pike"))!.invitation_id as string;
      const from = s.stack.logs.length;
      const sent = await emailIt(s.admin, rowan);
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const outbox = memoryOutbox();
      expect(outbox).toHaveLength(1);
      expect(outbox[0]!.to).toBe("rowan.pike@example.test");
      expect(outbox[0]!.subject).toBe("You're invited to Fictional Works");
      expect(outbox[0]!.text).toContain(`/invite/${invitationId}`);
      expect(outbox[0]!.text).toMatch(/expires on \d{1,2} [A-Z][a-z]{2} \d{4}/);
      expect((await audits("hr.invite_emailed")).map((a) => a.metadata)).toEqual([{ personId: rowan }]);
      const logged = s.stack.logs.slice(from).join("\n");
      expect(logged).not.toContain(invitationId);
      expect(logged).not.toContain("rowan.pike@example.test");

      // A linked person has no invitation to email.
      const lina = (await personNamed("Lina Sol"))!.id as string;
      expect((await emailIt(s.admin, lina)).body).toMatchObject({ error: { code: "already_linked" } });
      // 5 a minute per user (two used above, plus the refused one).
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) codes.push((await emailIt(s.admin, rowan)).status);
      expect(codes).toContain(429);
    } finally {
      env.OCW_SMTP_URL = undefined;
      clearMemoryOutbox();
    }
  });
});

describe("the directory shows onboarding at a glance, for managers only (D-28, PD-06, PD-14)", () => {
  it("GET /hr/people carries each person's onboarding from the HR columns and the latest confirmed profile", async () => {
    // Pat's invitation ran out (the HR columns decide in lists).
    const lee = await anotherAdmin("Lee Admin");
    const pat = (await addPerson(s.admin, { displayName: "Pat Expired", startDate: "2027-02-01" }))
      .id as string;
    expect((await invite(lee, pat, { email: "pat.expired@example.test" })).status).toBe(200);
    await s.su.query("update app.hr_people set invite_expires_at = now() - interval '1 day' where id = $1", [
      pat,
    ]);

    const list = await s.admin.request("GET", "/api/v1/hr/people");
    expect(list.status).toBe(200);
    const byName = new Map((list.body as unknown as Json[]).map((p) => [p.displayName as string, p]));
    for (const p of byName.values()) expect(p.onboarding).toBeDefined();
    expect(byName.get("Lina Sol")!.onboarding).toMatchObject({
      invitation: "accepted",
      linked: true,
      profile: "not_started",
    });
    expect(byName.get("Lina Sol")!.onboarding.missingCount).toBeGreaterThan(0);
    expect(byName.get("Rowan Pike")!.onboarding).toMatchObject({
      invitation: "pending",
      linked: false,
      issue: null,
    });
    expect(byName.get("Pat Expired")!.onboarding).toMatchObject({ invitation: "expired", linked: false });
    expect(byName.get("Iris Twin")!.onboarding).toMatchObject({
      invitation: "unavailable",
      issue: "already_member",
    });
    expect(byName.get("Kit Moss")!.onboarding).toMatchObject({ invitation: "none", linked: false });
    // Mara, linked by hand in 07.19's fixture: no invitation, linked.
    expect(byName.get("Mara Quill")!.onboarding).toMatchObject({ invitation: "none", linked: true });

    // A manager's panel edit fills the profile (`via manager`); the list reads the latest confirmed version.
    const lina = byName.get("Lina Sol")!.id as string;
    const view = await s.admin.request("GET", `/api/v1/hr/people/${lina}/profile`);
    const values: Record<string, string> = {};
    for (const f of (view.body!.fields as Json[]).filter((x) => x.required)) {
      values[f.key as string] =
        f.kind === "date"
          ? "1990-04-02"
          : f.kind === "country"
            ? "ES"
            : f.kind === "phone"
              ? "+34600000000"
              : "Filled";
    }
    const saved = await s.admin.request("PUT", `/api/v1/hr/people/${lina}/profile`, { values });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body!.state).toBe("complete");
    expect((saved.body!.versions as Json[])[0]).toMatchObject({ via: "manager" });
    const again = await s.admin.request("GET", "/api/v1/hr/people");
    const linaRow = (again.body as unknown as Json[]).find((p) => p.id === lina)!;
    expect(linaRow.onboarding).toMatchObject({ profile: "complete", missingCount: 0 });
  });

  it("a member's own GET /hr/me carries no onboarding, and the list stays managers-only", async () => {
    const me = await s.xavi.request("GET", "/api/v1/hr/me");
    expect(me.status).toBe(200);
    expect(JSON.stringify(me.body)).not.toContain("onboarding");
    expect((await s.xavi.request("GET", "/api/v1/hr/people")).status).toBe(403);
  });
});

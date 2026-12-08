import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acceptInvite, addMember, hire, LINA_HIRE } from "../../testing-hr";
import { type HrAgentStack, type Json, startHrAgentStack } from "../../testing-hr-agent";
import { createInvitationService } from "../identity";
import { createPermissionService } from "../organization";
import { runOnboardingStart } from "./onboarding";
import { runOnboardingNotify } from "./onboarding-notify";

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
    // 07.21-07: the link enqueues the welcome step (`profile_ask`, onboarding-dm.int.test.ts) in the same transaction.
    const steps = await rows(
      "select data->>'step' as step from pgboss.job where name = 'hr.onboarding_notify' and data->>'personId' = $1 order by created_on",
      [personId],
    );
    expect(steps.map((j) => j.step)).toEqual(["invite", "profile_ask"]);
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);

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

/** A hire `name` with `email` by `by` (Ada by default), confirmed; returns the new person's id. */
async function hired(name: string, email: string | null, extra: Json = {}, by = s.admin): Promise<string> {
  const { decision } = await hire(s, {
    by,
    change: {
      kind: "person.hire",
      person: { displayName: name, startDate: "2027-03-01", groupIds: [] },
      email,
      ...(email === null ? { invite: false } : {}),
      ...extra,
    },
  });
  expect(decision!.status, JSON.stringify(decision!.body)).toBe(200);
  return (await personNamed(name))!.id as string;
}

/** Enqueues the invite step again for a person (as `applyHire` does), as a rerun or a retried job would. */
async function inviteAgain(personId: string, proposalOf: string, userId = s.adminId) {
  const [p] = await rows(
    `select p.id from app.hr_proposals p where p.kind = 'person.hire' and p.payload->'person'->>'displayName' = $1`,
    [proposalOf],
  );
  await core().db.withTenant({ organizationId: s.orgId, userId: null }, (tx) =>
    core().jobs.sendInTx(tx, "hr.onboarding_notify", {
      organizationId: s.orgId,
      step: "invite",
      personId,
      proposalId: p!.id as string,
      userId,
    }),
  );
}

describe("who may invite, which addresses are refused, reruns and stale invitations (D-06, D-43, PD-03, PD-04)", () => {
  it("an HR manager without invitation.create: the person exists, no invitation, not_allowed audited", async () => {
    const noor = await addMember(s.stack, s.admin, "Noor Vale");
    const made = await s.admin.request("PUT", `/api/v1/hr/managers/${noor.userId}`, {});
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const personId = await hired("Tomas Reed", "tomas.reed@example.test", {}, noor.client);
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    expect(await personNamed("Tomas Reed")).toMatchObject({
      status: "active",
      invitation_id: null,
      invite_issue: "not_allowed",
    });
    expect(await pendingInvitations("tomas.reed@example.test")).toEqual([]);
    const unavailable = (await audits("hr.invite_unavailable")).filter(
      (a) => a.metadata.personId === personId,
    );
    expect(unavailable.map((a) => a.metadata)).toEqual([{ personId, code: "not_allowed" }]);
  });

  it("an email that is already a member: already_member, no invitation; the 07.19 edit links the member by hand", async () => {
    const [iris] = await rows(
      "select user_id from app.org_members where organization_id = $1 and email = $2",
      [s.orgId, "iris.relay@example.test"],
    );
    const before = await rows("select id from auth.invitation where organization_id = $1", [s.orgId]);
    const personId = await hired("Iris Relay", "iris.relay@example.test");
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    expect(await personNamed("Iris Relay")).toMatchObject({
      invitation_id: null,
      invite_issue: "already_member",
    });
    expect(await rows("select id from auth.invitation where organization_id = $1", [s.orgId])).toHaveLength(
      before.length,
    );
    const unavailable = (await audits("hr.invite_unavailable")).filter(
      (a) => a.metadata.personId === personId,
    );
    expect(unavailable.map((a) => a.metadata)).toEqual([{ personId, code: "already_member" }]);
    const linked = await s.admin.request("PATCH", `/api/v1/hr/people/${personId}`, { userId: iris!.user_id });
    expect(linked.status, JSON.stringify(linked.body)).toBe(200);
    expect(await personNamed("Iris Relay")).toMatchObject({ user_id: iris!.user_id });
  });

  it("a rerun keeps the one pending invitation; after a revoke the step creates a new one and stores its id", async () => {
    const email = "omar.vance@example.test";
    const personId = await hired("Omar Vance", email);
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    const first = (await personNamed("Omar Vance"))!.invitation_id as string;
    expect(first).toBeTruthy();

    await inviteAgain(personId, "Omar Vance");
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    expect((await personNamed("Omar Vance"))!.invitation_id).toBe(first);
    expect((await pendingInvitations(email)).map((i) => i.id)).toEqual([first]);

    const revoked = await s.admin.request("DELETE", `/api/v1/invitations/${first}`);
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    await inviteAgain(personId, "Omar Vance");
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    const second = (await personNamed("Omar Vance"))!.invitation_id as string;
    expect(second).not.toBe(first);
    expect((await pendingInvitations(email)).map((i) => i.id)).toEqual([second]);
    const created = (await audits("hr.invite_created")).filter((a) => a.metadata.personId === personId);
    expect(created.map((a) => a.metadata)).toEqual([
      { personId, refreshed: false },
      { personId, refreshed: false },
    ]);
  });

  it("no email or invite: false (an external) never queues the invite step", async () => {
    const external = await hired("Pia Lund", null);
    const optedOut = await hired("Quin Hart", "quin.hart@example.test", { invite: false });
    for (const personId of [external, optedOut]) {
      expect(await queued("hr.onboarding_notify", "personId", personId)).toEqual([]);
      const hiredAudit = (await audits("hr.person_hired")).filter((a) => a.metadata.personId === personId);
      expect(hiredAudit.map((a) => a.metadata)).toEqual([{ personId, invite: false }]);
    }
    expect(await pendingInvitations("quin.hart@example.test")).toEqual([]);
  });

  it("an accept no HR person holds links nothing and fails nothing", async () => {
    const linkedBefore = (await audits("hr.person_linked")).length;
    const failedBefore = (await audits("hr.person_link_failed")).length;
    const inv = await s.admin.request("POST", "/api/v1/invitations", {
      email: "sam.oak@example.test",
      role: "standard",
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(200);
    const joined = await acceptInvite(s.stack, inv.body!.id as string, "Sam Oak");
    expect(joined.res.status).toBe(200);
    // Earlier members' joins (e.g. Noor's) may still be queued: they are no-ops too.
    expect(await core().jobs.drain("hr.onboarding_start")).toBeGreaterThanOrEqual(1);
    const [job] = await queued("hr.onboarding_start", "invitationId", inv.body!.id as string);
    expect(job!.state).toBe("completed");
    expect(await audits("hr.person_linked")).toHaveLength(linkedBefore);
    expect(await audits("hr.person_link_failed")).toHaveLength(failedBefore);
  });

  it("an account already linked to another person: hr.person_link_failed (already_linked), the job succeeds", async () => {
    const invitationId = randomUUID();
    const [p] = await rows(
      `insert into app.hr_people (organization_id, display_name, status, start_date, invitation_id)
       values ($1, 'Vera Kade', 'active', '2027-03-01', $2) returning id`,
      [s.orgId, invitationId],
    );
    await core().db.withTenant({ organizationId: s.orgId, userId: null }, (tx) =>
      core().jobs.sendInTx(tx, "hr.onboarding_start", {
        organizationId: s.orgId,
        invitationId,
        userId: s.maraId,
      }),
    );
    expect(await core().jobs.drain("hr.onboarding_start")).toBe(1);
    const [job] = await queued("hr.onboarding_start", "invitationId", invitationId);
    expect(job!.state).toBe("completed");
    expect(await personNamed("Vera Kade")).toMatchObject({ user_id: null, invitation_id: invitationId });
    const failed = (await audits("hr.person_link_failed")).filter((a) => a.metadata.personId === p!.id);
    expect(failed).toEqual([{ metadata: { personId: p!.id, code: "already_linked" }, result: "error" }]);
    // Calling it again changes nothing either (never throws).
    await runOnboardingStart(core(), { organizationId: s.orgId, invitationId, userId: s.maraId });
    expect(await personNamed("Mara Quill")).toMatchObject({ id: s.people.mara, user_id: s.maraId });
  });

  it("accept errors stay identity's: an expired invitation answers 410 and enqueues nothing", async () => {
    await hired("Rhea Moss", "rhea.moss@example.test");
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    const invitationId = (await personNamed("Rhea Moss"))!.invitation_id as string;
    await s.su.query("update auth.invitation set expires_at = now() - interval '1 day' where id = $1", [
      invitationId,
    ]);
    const joined = await acceptInvite(s.stack, invitationId, "Rhea Moss");
    expect(joined.res.status).toBe(410);
    expect(joined.res.body).toMatchObject({ error: { code: "invitation_expired" } });
    expect(await queued("hr.onboarding_start", "invitationId", invitationId)).toEqual([]);
    expect(await personNamed("Rhea Moss")).toMatchObject({ user_id: null });
  });

  it("an unexpected failure is retried; on the last attempt the person records failed (never the error text)", async () => {
    const personId = await hired("Sol Ibarra", "sol.ibarra@example.test");
    const [job] = await queued("hr.onboarding_notify", "personId", personId);
    const real = createInvitationService(core().identity);
    const broken = {
      ...real,
      createInvitation: async () => {
        throw new Error("auth plane unavailable: secret detail");
      },
    };
    const deps = { core: core(), perms: createPermissionService(core()), invitations: broken };
    const data = await rows("select data from pgboss.job where id = $1", [job!.id]);
    const payload = data[0]!.data;
    const ctx = (retryCount: number) => ({
      signal: new AbortController().signal,
      jobId: job!.id as string,
      retryCount,
      retryLimit: 2,
    });
    await expect(runOnboardingNotify(deps, payload, ctx(0))).rejects.toThrow("auth plane unavailable");
    expect(await personNamed("Sol Ibarra")).toMatchObject({ invite_issue: null });
    await runOnboardingNotify(deps, payload, ctx(2));
    expect(await personNamed("Sol Ibarra")).toMatchObject({ invitation_id: null, invite_issue: "failed" });
    const unavailable = (await audits("hr.invite_unavailable")).filter(
      (a) => a.metadata.personId === personId,
    );
    expect(unavailable.map((a) => a.metadata)).toEqual([{ personId, code: "failed" }]);
    expect(JSON.stringify(unavailable)).not.toContain("secret detail");
    // The queued job itself still runs normally.
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    expect(await personNamed("Sol Ibarra")).toMatchObject({ invite_issue: null });
  });
});

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso: string) => {
  const [y, m, d] = iso.split("-");
  return `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`;
};

/** The HR agent's plain messages (not cards) in `conversationId`, oldest first. */
const agentPosts = async (conversationId: string) =>
  (
    await rows(
      `select m.body from app.messages m
        where m.conversation_id = $1 and m.author_kind = 'agent' and m.author_id = $2
          and not exists (select 1 from app.message_cards c where c.message_id = m.id)
        order by m.seq`,
      [conversationId, s.agentId],
    )
  ).map((r) => r.body as string);

/** The card of a pending proposal: its title and fields. */
const cardOf = async (approvalId: string) =>
  (
    await rows(
      "select c.title, c.fields from app.approval_requests a join app.message_cards c on c.message_id = a.card_message_id where a.id = $1",
      [approvalId],
    )
  )[0];

const detailsOf = (card: Json | undefined) =>
  ((card?.fields as Json[]) ?? []).find((f) => f.label === "Details")?.value as string | undefined;

/** A standard member who manages HR (and may not invite). */
async function standardManager(name: string) {
  const m = await addMember(s.stack, s.admin, name);
  const made = await s.admin.request("PUT", `/api/v1/hr/managers/${m.userId}`, {});
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  return m;
}

describe("the hire card and the deciding manager's notice (D-20, PD-05, PD-09)", () => {
  it("the card names the person, the start date, the groups, the email, the invitation and the first terms", async () => {
    const { approvalId } = await hire(s, {
      decide: false,
      change: {
        kind: "person.hire",
        person: { displayName: "Uma Grey", startDate: "2027-02-01", groupIds: [s.groups.latam] },
        email: "uma.grey@example.test",
        terms: { effectiveFrom: "2027-02-01", basis: "monthly", amountMinor: 130_000, currency: "USD" },
      },
    });
    const card = await cardOf(approvalId);
    expect(card!.title).toBe("Add Uma Grey (starts 1 Feb 2027)");
    const details = detailsOf(card)!;
    for (const part of [
      "Groups: LatAm",
      "Email: uma.grey@example.test",
      "Invitation: yes",
      "Terms: 1,300.00 USD a month from 1 Feb 2027",
    ]) {
      expect(details).toContain(part);
    }

    const { approvalId: external } = await hire(s, {
      decide: false,
      change: {
        kind: "person.hire",
        person: { displayName: "Vik Lowe", startDate: "2027-02-01", groupIds: [] },
        invite: false,
      },
    });
    const externalCard = await cardOf(external);
    expect(externalCard!.title).toBe("Add Vik Lowe (starts 1 Feb 2027)");
    expect(detailsOf(externalCard)).toContain("Invitation: no — no account (external)");
  });

  it("after the invite step, ONE message in the manager's DM points to the person's page, never the link or the email", async () => {
    const adaDm = await s.dmWith(s.admin, s.agentId);
    const before = (await agentPosts(adaDm)).length;
    const personId = await hired("Xena Pratt", "xena.pratt@example.test");
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    const [p] = await rows(
      `select to_char((p.invite_expires_at at time zone coalesce(s.time_zone, 'UTC'))::date, 'YYYY-MM-DD') as expires
         from app.hr_people p left join app.hr_settings s on s.organization_id = p.organization_id where p.id = $1`,
      [personId],
    );
    const posts = (await agentPosts(adaDm)).slice(before);
    expect(posts).toHaveLength(1);
    const body = posts[0]!;
    expect(body).toContain(`Xena Pratt is invited. The invitation expires on ${day(p!.expires as string)}.`);
    expect(body).toContain("Copy the link or email it from");
    expect(body).toContain(`[HR › People › Xena Pratt](/hr/people/${personId})`);
    expect(body).not.toContain("/invite/");
    expect(body).not.toContain("@example.test");

    // A rerun posts nothing new.
    await inviteAgain(personId, "Xena Pratt");
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    expect((await agentPosts(adaDm)).slice(before)).toHaveLength(1);
  });

  it("not_allowed and already_member tell the deciding manager in a fixed sentence (the name only)", async () => {
    const wren = await standardManager("Wren Hale");
    await hired("Zoe Quint", "zoe.quint@example.test", {}, wren.client);
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    const wrenDm = await s.dmWith(wren.client, s.agentId);
    expect(await agentPosts(wrenDm)).toContain(
      "You can't send workspace invitations. Zoe Quint was added without one; someone who can invite will see Invite on their page.",
    );

    await addMember(s.stack, s.admin, "Yara Bell");
    const adaDm = await s.dmWith(s.admin, s.agentId);
    const before = (await agentPosts(adaDm)).length;
    await hired("Yara Bell", "yara.bell@example.test");
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    expect((await agentPosts(adaDm)).slice(before)).toEqual([
      "Yara Bell already has an account here. Link it from their page.",
    ]);
  });

  it("with the Bots module off for the manager the post is refused and audited; the job succeeds", async () => {
    const ines = await standardManager("Ines Paz");
    const { approvalId } = await hire(s, {
      by: ines.client,
      decide: false,
      change: {
        ...LINA_HIRE,
        person: { ...LINA_HIRE.person, displayName: "Abe Rune" },
        email: "abe.rune@example.test",
      },
    });
    const off = await s.admin.request("PUT", "/api/v1/module-access", {
      module: "bots",
      scopeUnitId: null,
      subject: { kind: "user", userId: ines.userId },
      enabled: false,
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    try {
      const [a] = await rows("select action_hash from app.approval_requests where id = $1", [approvalId]);
      const decided = await ines.client.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
        outcome: "approved",
        actionHash: a!.action_hash,
      });
      expect(decided.status, JSON.stringify(decided.body)).toBe(200);
      const personId = (await personNamed("Abe Rune"))!.id as string;
      expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
      const [job] = await queued("hr.onboarding_notify", "personId", personId);
      expect(job!.state).toBe("completed");
      expect(await personNamed("Abe Rune")).toMatchObject({ invite_issue: "not_allowed" });
      const unposted = (await audits("hr.onboarding_unposted")).filter(
        (u) => u.metadata.personId === personId,
      );
      expect(unposted).toHaveLength(1);
      expect(unposted[0]!.metadata).toMatchObject({ personId, step: "invite" });
      // The Bots module deny is part of `bot.read`, which the DM needs.
      expect(unposted[0]!.metadata.code).toBe("bot_not_readable");
    } finally {
      const on = await s.admin.request("PUT", "/api/v1/module-access", {
        module: "bots",
        scopeUnitId: null,
        subject: { kind: "user", userId: ines.userId },
        enabled: true,
      });
      expect(on.status, JSON.stringify(on.body)).toBe(200);
    }
  });
});

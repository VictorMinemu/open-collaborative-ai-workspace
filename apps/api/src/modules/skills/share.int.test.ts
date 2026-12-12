import { randomUUID } from "node:crypto";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestClient } from "../../testing";
import {
  type CanarySkills,
  fails,
  type Json,
  ok,
  type Res,
  type SeededSkill,
  type SkillsStack,
  seedCanarySkills,
  seedMembership,
  seedSkill,
  seedUnit,
  startSkillsStack,
} from "../../testing-skills";
import { effectiveSkillsForUser, skillAccess } from "./index";

/**
 * 07.27-12 Task 1 (D-08, D-18, D-29, D-35, D-36, D-37, D-46; T-0727-12-I, -I2, -I3, -D, -R): sharing a personal skill
 * with an offer, on real PostgreSQL and Redis. The owner (or an `edit` grantee) shares; each person gets one
 * `skill.offered` notice and one tap to install; a team share fans out by ids through `skill_offer.fanout`; Reject is
 * remembered; unsharing takes the skill away from whoever no longer reads it. Nobody outside the share (an admin,
 * another organization) sees or acts on an offer.
 *
 * Personas (`startSkillsStack`): organization A: Sam (admin), Ana and Mia (members of Sales), Lia (lead of Sales); Fin
 * (a member of Finance, joined here); organization B: Leo.
 */

let s: SkillsStack;
let canary: CanarySkills;
let fin: TestClient;
let finId: string;

const core = () => s.stack.built.core;

/** `fn` in a tenant transaction of organization A (or `org`) as `userId` (null = user-less). */
const as = <T>(userId: string | null, fn: (tx: Tx) => Promise<T>, org?: string) =>
  core().db.withTenant({ organizationId: org ?? s.orgA, userId }, fn);

const req = (c: TestClient, method: string, path: string, body?: unknown) =>
  c.request(method, `/api/v1${path}`, body) as Promise<Res>;
const share = (c: TestClient, skillId: string, grants: Json[]) =>
  req(c, "POST", `/skills/${skillId}/grants`, { grants });
const offerAct = (c: TestClient, skillId: string, act: "install" | "reject") =>
  req(c, "POST", `/skill-offers/${skillId}/${act}`);

const noticesOf = async (userId: string, kind: string, skillId?: string) =>
  (
    await s.su.query(
      `select * from app.notices where user_id = $1 and kind = $2 and ($3::uuid is null or link_ref_id = $3::uuid)
        order by created_at`,
      [userId, kind, skillId ?? null],
    )
  ).rows as Json[];
const userEvents = async (userId: string, type: string) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = $2 order by seq",
      [`user:${userId}`, type],
    )
  ).rows.map((r) => r.payload as Json);
const offerRow = async (skillId: string, userId: string) =>
  (
    await s.su.query("select * from app.skill_share_offers where skill_id = $1 and user_id = $2", [
      skillId,
      userId,
    ])
  ).rows[0] as Json | undefined;
const shareRows = async (skillId: string) =>
  (await s.su.query("select * from app.skill_shares where skill_id = $1 order by created_at", [skillId]))
    .rows as Json[];
const installRows = async (skillId: string, userId: string) =>
  (
    await s.su.query(
      "select * from app.skill_installs where skill_id = $1 and subject = 'user' and subject_id = $2",
      [skillId, userId],
    )
  ).rows as Json[];
const audits = async (action: string, skillId: string) =>
  (
    await s.su.query(
      `select action, resource_id, user_id, metadata from app.audit_events
        where organization_id = $1 and action = $2 and resource_id = $3 order by occurred_at`,
      [s.orgA, action, skillId],
    )
  ).rows as Json[];
const fanoutJobs = async () =>
  (
    await s.su.query("select data from pgboss.job where name = 'skill_offer.fanout' order by created_on, id")
  ).rows.map((r) => r.data as Json);
const drainFanout = () => core().jobs.drain("skill_offer.fanout");

/** A fresh personal skill of Ana's (one stable version). */
const anaSkill = (name: string, extra: { outsideContent?: boolean } = {}) =>
  seedSkill(s.su, { org: s.orgA, ownerUserId: s.anaId, scope: "personal", name, ...extra });

/** A member of organization A invited by Sam (standard role). */
async function join(email: string, name: string): Promise<[TestClient, string]> {
  const inv = await ok(req(s.sam, "POST", "/invitations", { email, role: "standard" }));
  const c = new TestClient(s.stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, {
      name,
      password: "another-long-password",
    }) as Promise<Res>,
  );
  return [c, acc.user.id as string];
}

beforeAll(async () => {
  s = await startSkillsStack();
  canary = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
  [fin, finId] = await join("fin-skills@example.test", "Fin Finance");
  await seedMembership(s.su, { org: s.orgA, unitId: s.finance, userId: finId });
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("share → offer → install (D-18, D-46)", () => {
  it("Ana shares canary-personal with Mia (use) → one skill.offered notice for Mia → Install from the offer installs it for Mia and the offer state is installed", async () => {
    const skillId = canary.personal.skillId;
    const grants = await ok(share(s.ana, skillId, [{ kind: "user", id: s.miaId, level: "use" }]));
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      kind: "user",
      grantee: { id: s.miaId, name: "Mia Sales" },
      level: "use",
      offer: "offered",
    });

    // One notice, read back through Mia's own notices route with its id-only link (D-46).
    const list = await ok(req(s.mia, "GET", "/me/notices"));
    const offered = (list.items as Json[]).filter((n) => n.kind === "skill.offered");
    expect(offered).toHaveLength(1);
    expect(offered[0]).toMatchObject({
      title: "Ana Sales shared «canary-personal» with you",
      body: "Canary personal skill for audience tests.",
      link: { kind: "skill", skillId },
    });
    expect(await userEvents(s.miaId, "skill_offer.updated")).toEqual([{ skillId }]);
    expect((await offerRow(skillId, s.miaId))?.state).toBe("offered");
    expect(await audits("skill.shared", skillId)).toEqual([
      {
        action: "skill.shared",
        resource_id: skillId,
        user_id: s.anaId,
        metadata: { skillId, shareId: grants[0].id, granteeKind: "user", level: "use" },
      },
    ]);

    // One tap: Install from the offer.
    expect(await ok(offerAct(s.mia, skillId, "install"))).toEqual({ skillId, state: "installed" });
    const mine = await as(s.miaId, (tx) => effectiveSkillsForUser(tx, { userId: s.miaId }));
    expect(mine.find((e) => e.skillId === skillId)).toMatchObject({ reason: "installed", mandatory: false });
    const offer = await offerRow(skillId, s.miaId);
    expect(offer?.state).toBe("installed");
    expect(offer?.decided_at).not.toBeNull();
    const installed = (await audits("skill.installed", skillId)).filter((a) => a.user_id === s.miaId);
    expect(installed).toEqual([
      {
        action: "skill.installed",
        resource_id: skillId,
        user_id: s.miaId,
        metadata: { skillId, subject: "user", subjectId: s.miaId, channel: "stable", versionId: null },
      },
    ]);
    expect(await userEvents(s.miaId, "skill_offer.updated")).toEqual([{ skillId }, { skillId }]);

    // A second tap changes nothing: one install row, one audit.
    expect(await ok(offerAct(s.mia, skillId, "install"))).toEqual({ skillId, state: "installed" });
    expect(await installRows(skillId, s.miaId)).toHaveLength(1);
    expect((await audits("skill.installed", skillId)).filter((a) => a.user_id === s.miaId)).toHaveLength(1);

    // The owner's list shows the grant with the offer's state.
    const listed = await ok(req(s.ana, "GET", `/skills/${skillId}/grants`));
    expect(listed).toEqual([
      expect.objectContaining({
        kind: "user",
        grantee: { id: s.miaId, name: "Mia Sales" },
        offer: "installed",
      }),
    ]);
  });
});

describe("team shares fan out by ids (D-18, D-36)", () => {
  let team: SeededSkill;

  beforeAll(async () => {
    team = await anaSkill("team-share");
  });

  it("a team share fans out through skill_offer.fanout with ids only, one notice per current member", async () => {
    const before = (await fanoutJobs()).length;
    const grants = await ok(share(s.ana, team.skillId, [{ kind: "unit", id: s.sales, level: "use" }]));
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      kind: "unit",
      grantee: { id: s.sales, name: "Sales", unitKind: "team" },
      level: "use",
    });
    const shareId = grants[0].id as string;
    const jobs = (await fanoutJobs()).slice(before);
    expect(jobs).toEqual([{ organizationId: s.orgA, shareId }]);
    // Nobody is offered anything before the job runs.
    expect(await noticesOf(s.miaId, "skill.offered", team.skillId)).toHaveLength(0);

    await drainFanout();
    for (const member of [s.miaId, s.liaId]) {
      expect(await noticesOf(member, "skill.offered", team.skillId)).toHaveLength(1);
      expect((await offerRow(team.skillId, member))?.state).toBe("offered");
      expect(await userEvents(member, "skill_offer.updated")).toContainEqual({ skillId: team.skillId });
    }
    // The owner (also in Sales), Finance and the admin get nothing.
    for (const other of [s.anaId, finId, s.samId]) {
      expect(await noticesOf(other, "skill.offered", team.skillId)).toHaveLength(0);
      expect(await offerRow(team.skillId, other)).toBeUndefined();
    }

    // The same job again adds nothing.
    await as(null, (tx) =>
      core().jobs.sendInTx(tx, "skill_offer.fanout", { organizationId: s.orgA, shareId }),
    );
    await drainFanout();
    for (const member of [s.miaId, s.liaId]) {
      expect(await noticesOf(member, "skill.offered", team.skillId)).toHaveLength(1);
    }
    expect(
      (
        await s.su.query("select count(*)::int as n from app.skill_share_offers where skill_id = $1", [
          team.skillId,
        ])
      ).rows[0],
    ).toEqual({ n: 2 });

    // Someone who joins Sales later reads it (Shared with me) and gets no notice.
    const [, eveId] = await join("eve-skills@example.test", "Eve Later");
    await seedMembership(s.su, { org: s.orgA, unitId: s.sales, userId: eveId });
    expect(await as(eveId, (tx) => skillAccess(tx, { skillId: team.skillId, userId: eveId }))).toBe("shared");
    expect(await noticesOf(eveId, "skill.offered", team.skillId)).toHaveLength(0);
  });

  it("a fan-out job for a share that is gone does nothing", async () => {
    await as(null, (tx) =>
      core().jobs.sendInTx(tx, "skill_offer.fanout", { organizationId: s.orgA, shareId: randomUUID() }),
    );
    expect(await drainFanout()).toBe(1);
  });
});

describe("Reject and unshare (D-18)", () => {
  it("Reject is remembered: no second notice, the skill stays in Shared with me", async () => {
    const r = await anaSkill("reject-me");
    const grant = (
      await ok(share(s.ana, r.skillId, [{ kind: "user", id: s.miaId, level: "use" }]))
    )[0] as Json;
    expect(await ok(offerAct(s.mia, r.skillId, "reject"))).toEqual({ skillId: r.skillId, state: "rejected" });
    const offer = await offerRow(r.skillId, s.miaId);
    expect(offer?.state).toBe("rejected");
    expect(await audits("skill.offer_rejected", r.skillId)).toEqual([
      {
        action: "skill.offer_rejected",
        resource_id: r.skillId,
        user_id: s.miaId,
        metadata: { skillId: r.skillId, offerId: offer?.id },
      },
    ]);
    // The notice row is never deleted by the act (the web moves it to Done).
    expect(await noticesOf(s.miaId, "skill.offered", r.skillId)).toHaveLength(1);

    // Ana takes the grant away and gives it again: still one notice, the offer still rejected, she reads it.
    await ok(req(s.ana, "DELETE", `/skills/${r.skillId}/grants/${grant.id}`), 204);
    await ok(share(s.ana, r.skillId, [{ kind: "user", id: s.miaId, level: "use" }]));
    expect(await noticesOf(s.miaId, "skill.offered", r.skillId)).toHaveLength(1);
    expect((await offerRow(r.skillId, s.miaId))?.state).toBe("rejected");
    expect(await as(s.miaId, (tx) => skillAccess(tx, { skillId: r.skillId, userId: s.miaId }))).toBe(
      "shared",
    );
    // A rejected offer can still be installed later (Shared with me keeps Install).
    expect(await ok(offerAct(s.mia, r.skillId, "install"))).toEqual({
      skillId: r.skillId,
      state: "installed",
    });
  });

  it("unsharing removes access and uninstalls it for Mia", async () => {
    const u = await anaSkill("unshare-me");
    const grant = (
      await ok(share(s.ana, u.skillId, [{ kind: "user", id: s.miaId, level: "use" }]))
    )[0] as Json;
    await ok(offerAct(s.mia, u.skillId, "install"));
    expect(await installRows(u.skillId, s.miaId)).toHaveLength(1);

    await ok(req(s.ana, "DELETE", `/skills/${u.skillId}/grants/${grant.id}`), 204);
    expect(await as(s.miaId, (tx) => skillAccess(tx, { skillId: u.skillId, userId: s.miaId }))).toBeNull();
    expect(await installRows(u.skillId, s.miaId)).toHaveLength(0);
    expect(await offerRow(u.skillId, s.miaId)).toBeUndefined();
    expect(await shareRows(u.skillId)).toHaveLength(0);
    expect(await audits("skill.unshared", u.skillId)).toEqual([
      {
        action: "skill.unshared",
        resource_id: u.skillId,
        user_id: s.anaId,
        metadata: { skillId: u.skillId, shareId: grant.id },
      },
    ]);
    expect((await userEvents(s.miaId, "skill.updated")).filter((e) => e.skillId === u.skillId)).toEqual([
      { skillId: u.skillId },
    ]);
    // Deleting it again: the grant is gone.
    await fails(req(s.ana, "DELETE", `/skills/${u.skillId}/grants/${grant.id}`), 404, "skill_not_found");

    // A Sales grant and a direct grant to Mia: removing only the Sales grant keeps Mia's access and install, and drops
    // Lia's offer (she no longer reads it).
    const both = await anaSkill("two-ways");
    const salesGrant = (
      await ok(share(s.ana, both.skillId, [{ kind: "unit", id: s.sales, level: "use" }]))
    )[0] as Json;
    await ok(share(s.ana, both.skillId, [{ kind: "user", id: s.miaId, level: "use" }]));
    await drainFanout();
    expect((await offerRow(both.skillId, s.liaId))?.state).toBe("offered");
    await ok(offerAct(s.mia, both.skillId, "install"));
    await ok(req(s.ana, "DELETE", `/skills/${both.skillId}/grants/${salesGrant.id}`), 204);
    expect(await as(s.miaId, (tx) => skillAccess(tx, { skillId: both.skillId, userId: s.miaId }))).toBe(
      "shared",
    );
    expect(await installRows(both.skillId, s.miaId)).toHaveLength(1);
    expect((await offerRow(both.skillId, s.miaId))?.state).toBe("installed");
    expect(await as(s.liaId, (tx) => skillAccess(tx, { skillId: both.skillId, userId: s.liaId }))).toBeNull();
    expect(await offerRow(both.skillId, s.liaId)).toBeUndefined();
  });
});

describe("refusals and caps (D-08, D-18, D-29)", () => {
  it("an outside-content version cannot be shared (skill_outside_content)", async () => {
    const flagged = await anaSkill("from-outside", { outsideContent: true });
    const before = (await fanoutJobs()).length;
    await fails(
      share(s.ana, flagged.skillId, [
        { kind: "user", id: s.miaId, level: "use" },
        { kind: "unit", id: s.sales, level: "use" },
      ]),
      409,
      "skill_outside_content",
    );
    expect(await shareRows(flagged.skillId)).toHaveLength(0);
    expect(await fanoutJobs()).toHaveLength(before);
    expect(await noticesOf(s.miaId, "skill.offered", flagged.skillId)).toHaveLength(0);
  });

  it("51 grantees answer skill_share_cap", async () => {
    const capped = await anaSkill("many-grantees");
    const units: string[] = [];
    for (let i = 0; i < 50; i++) units.push(await seedUnit(s.su, { org: s.orgA, name: `Cap team ${i}` }));
    // Mia and 49 teams: 50 grantees (a team counts as one).
    const first = [
      { kind: "user", id: s.miaId, level: "use" },
      ...units.slice(0, 49).map((id) => ({ kind: "unit", id, level: "use" })),
    ];
    expect(await ok(share(s.ana, capped.skillId, first))).toHaveLength(50);
    // A repeat of an existing grantee is not a new one.
    expect(
      await ok(share(s.ana, capped.skillId, [{ kind: "user", id: s.miaId, level: "use" }])),
    ).toHaveLength(50);
    const before = (await fanoutJobs()).length;
    await fails(
      share(s.ana, capped.skillId, [{ kind: "unit", id: units[49] as string, level: "use" }]),
      409,
      "skill_share_cap",
    );
    expect(await shareRows(capped.skillId)).toHaveLength(50);
    expect(await fanoutJobs()).toHaveLength(before);
  });

  it("only a reader who maintains a personal skill shares it, only with people and teams of the organization", async () => {
    const skillId = canary.personal.skillId;
    // Fin does not read it: one answer for unknown, foreign and unreadable.
    await fails(share(fin, skillId, [{ kind: "user", id: s.liaId, level: "use" }]), 404, "skill_not_found");
    await fails(
      share(fin, randomUUID(), [{ kind: "user", id: s.liaId, level: "use" }]),
      404,
      "skill_not_found",
    );
    // Mia reads it (a use grantee) but does not maintain it.
    await fails(
      share(s.mia, skillId, [{ kind: "user", id: s.liaId, level: "use" }]),
      403,
      "skill_not_maintainer",
    );
    // A team skill is not shared this way.
    await fails(
      share(s.lia, canary.team.skillId, [{ kind: "user", id: s.miaId, level: "use" }]),
      400,
      "skill_invalid",
    );
    // A person of another organization, an unknown unit, the owner herself: never echoed back.
    const foreign = await fails(
      share(s.ana, skillId, [{ kind: "user", id: s.leoId, level: "use" }]),
      400,
      "skill_invalid",
    );
    expect(JSON.stringify(foreign)).not.toContain(s.leoId);
    await fails(
      share(s.ana, skillId, [{ kind: "unit", id: randomUUID(), level: "use" }]),
      400,
      "skill_invalid",
    );
    await fails(share(s.ana, skillId, [{ kind: "user", id: s.anaId, level: "use" }]), 400, "skill_invalid");
    expect(await shareRows(skillId)).toHaveLength(1);
  });

  it("an edit grantee shares; only the owner changes a level", async () => {
    const e = await anaSkill("edit-shared");
    await ok(share(s.ana, e.skillId, [{ kind: "user", id: s.miaId, level: "edit" }]));
    const grants = await ok(share(s.mia, e.skillId, [{ kind: "user", id: s.liaId, level: "use" }]));
    const liaGrant = (grants as Json[]).find((g) => g.kind === "user" && g.grantee.id === s.liaId);
    expect(liaGrant).toMatchObject({ level: "use", offer: "offered" });
    expect(await noticesOf(s.liaId, "skill.offered", e.skillId)).toEqual([
      expect.objectContaining({ title: "Mia Sales shared «edit-shared» with you" }),
    ]);
    // Mia (an editor) may not change a level; Ana may.
    await fails(
      req(s.mia, "PATCH", `/skills/${e.skillId}/grants/${liaGrant?.id}`, { level: "edit" }),
      403,
      "skill_not_maintainer",
    );
    expect(
      await ok(req(s.ana, "PATCH", `/skills/${e.skillId}/grants/${liaGrant?.id}`, { level: "edit" })),
    ).toMatchObject({ id: liaGrant?.id, level: "edit" });
    expect(await as(s.liaId, (tx) => skillAccess(tx, { skillId: e.skillId, userId: s.liaId }))).toBe(
      "editor",
    );
  });
});

describe("nobody outside the share (D-37, D-62)", () => {
  it("Leo's org and Sam (admin, not a grantee) see no offer", async () => {
    const skillId = canary.personal.skillId;
    expect(await noticesOf(s.samId, "skill.offered")).toHaveLength(0);
    expect(await noticesOf(s.leoId, "skill.offered")).toHaveLength(0);
    const samList = await ok(req(s.sam, "GET", "/me/notices"));
    expect((samList.items as Json[]).filter((n) => n.kind === "skill.offered")).toHaveLength(0);

    await fails(offerAct(s.sam, skillId, "install"), 404, "skill_not_found");
    await fails(offerAct(s.sam, skillId, "reject"), 404, "skill_not_found");
    await fails(offerAct(s.leo, skillId, "install"), 404, "skill_not_found");
    await fails(req(s.sam, "GET", `/skills/${skillId}/grants`), 404, "skill_not_found");
    await fails(req(s.leo, "GET", `/skills/${skillId}/grants`), 404, "skill_not_found");
    // A reader who does not maintain it does not list its grants either.
    await fails(req(s.mia, "GET", `/skills/${skillId}/grants`), 403, "skill_not_maintainer");
    expect(await installRows(skillId, s.samId)).toHaveLength(0);
    expect(await offerRow(skillId, s.samId)).toBeUndefined();
  });

  it("app.skill_share_actor answers the owner inside the organization only", async () => {
    const [grant] = (await shareRows(canary.personal.skillId)) as Json[];
    const actor = async (tx: Tx) =>
      (
        (await tx.execute(sql`select app.skill_share_actor(${grant?.id}::uuid) as a`)).rows[0] as {
          a: string | null;
        }
      ).a;
    expect(await as(null, actor)).toBe(s.anaId);
    expect(await as(s.miaId, actor)).toBe(s.anaId);
    expect(await as(s.leoId, actor, s.orgB)).toBeNull();
    expect((await s.su.query("select app.skill_share_actor($1) as a", [grant?.id])).rows[0]?.a).toBeNull();
    const fn = (
      await s.su.query(
        `select p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) as owner,
                has_function_privilege('ocw_app', p.oid, 'execute') as app,
                has_function_privilege('public', p.oid, 'execute') as public
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'app' and p.proname = 'skill_share_actor'`,
      )
    ).rows;
    expect(fn).toEqual([
      {
        prosecdef: true,
        proconfig: ["search_path=pg_catalog, pg_temp"],
        owner: "ocw_migrator",
        app: true,
        public: false,
      },
    ]);
  });
});

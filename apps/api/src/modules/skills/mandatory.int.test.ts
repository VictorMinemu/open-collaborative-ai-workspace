import { randomUUID } from "node:crypto";
import type { Tx } from "@ocw/db";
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
  skillMd,
  startSkillsStack,
} from "../../testing-skills";
import { effectiveSkillsForUser, installSkillFor, uninstallSkillFor } from "./index";

/**
 * 07.27-12 Task 2 (D-07, D-08, D-19, D-20, D-35, D-36, D-45, D-58; T-0727-12-E, -I, -D, -R): Required skills on real
 * PostgreSQL and Redis. A rule is ONE `skill_installs` row (subject `org`, `unit` or `project`, mandatory), never one
 * row per person, decided on its target by the resolver (`skill.enforce`: admins through the role, leads only on the
 * units they lead). Every covered member gets one digestible `skill.required` notice through `skill_required.fanout`;
 * the lock refuses Uninstall; the cap of 15 holds; two skills of one name resolve the D-20 way; removing a rule never
 * removes a person's own install.
 *
 * Personas (`startSkillsStack`): Sam (admin), Ana and Mia (Sales), Lia (lead of Sales), Leo (organization B); joined
 * here: Fin (Finance) and Eva (Sales EU, a team under Sales). The canary rules `seedCanarySkills` writes are removed
 * first, so every rule here is created through the routes under test.
 */

let s: SkillsStack;
let canary: CanarySkills;
let fin: TestClient;
let finId: string;
let evaId: string;
let salesEu: string;
/** A Finance team skill (Sam's). */
let finTeam: SeededSkill;
/** Mia's personal skill named like canary-team, shared with Ana and installed by her (D-20). */
let lookalike: SeededSkill;

const core = () => s.stack.built.core;
const as = <T>(userId: string | null, fn: (tx: Tx) => Promise<T>, org?: string) =>
  core().db.withTenant({ organizationId: org ?? s.orgA, userId }, fn);
const req = (c: TestClient, method: string, path: string, body?: unknown) =>
  c.request(method, `/api/v1${path}`, body) as Promise<Res>;
const requireFor = (c: TestClient, skillId: string, target: Json, version: unknown = "stable") =>
  req(c, "POST", `/skills/${skillId}/rules`, { target, version });
const impact = (c: TestClient, skillId: string, target: string) =>
  req(c, "GET", `/skills/${skillId}/rules/impact?target=${encodeURIComponent(target)}`);

const ruleRows = async (skillId: string) =>
  (
    await s.su.query(
      "select * from app.skill_installs where skill_id = $1 and mandatory order by created_at",
      [skillId],
    )
  ).rows as Json[];
const allInstalls = async () =>
  (await s.su.query("select count(*)::int as n from app.skill_installs")).rows[0]?.n as number;
const requiredJobs = async () =>
  (
    await s.su.query(
      "select data from pgboss.job where name = 'skill_required.fanout' order by created_on, id",
    )
  ).rows.map((r) => r.data as Json);
const drainRequired = () => core().jobs.drain("skill_required.fanout");
const noticesOf = async (userId: string, skillId: string) =>
  (
    await s.su.query(
      "select * from app.notices where user_id = $1 and kind = 'skill.required' and link_ref_id = $2 order by created_at",
      [userId, skillId],
    )
  ).rows as Json[];
const frames = async (userId: string, skillId: string) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'skill.updated' order by seq",
      [`user:${userId}`],
    )
  ).rows.filter((r) => (r.payload as Json).skillId === skillId).length;
const audits = async (action: string, skillId: string) =>
  (
    await s.su.query(
      `select action, user_id, metadata from app.audit_events
        where organization_id = $1 and action = $2 and resource_id = $3 order by occurred_at`,
      [s.orgA, action, skillId],
    )
  ).rows as Json[];
const effectiveOf = (userId: string) => as(userId, (tx) => effectiveSkillsForUser(tx, { userId }));
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => ({
      status: (e as { statusCode?: number }).statusCode,
      code: (e as { code?: string }).code,
    }),
  );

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
  // Every rule of this file is created through the routes under test.
  await s.su.query("delete from app.skill_installs where mandatory");
  [fin, finId] = await join("fin-required@example.test", "Fin Finance");
  await seedMembership(s.su, { org: s.orgA, unitId: s.finance, userId: finId });
  salesEu = await seedUnit(s.su, { org: s.orgA, name: "Sales EU", parentId: s.sales, createdBy: s.samId });
  [, evaId] = await join("eva-required@example.test", "Eva Europe");
  await seedMembership(s.su, { org: s.orgA, unitId: salesEu, userId: evaId });
  finTeam = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.samId,
    scope: "unit",
    unitId: s.finance,
    name: "finance-close",
  });

  // Ana installed canary-team herself before any rule.
  await as(s.anaId, (tx) =>
    installSkillFor(tx, core(), {
      skillId: canary.team.skillId,
      subject: "user",
      subjectId: s.anaId,
      actorUserId: s.anaId,
    }),
  );
  // Mia's personal skill with the same name, shared with Ana and installed by her afterwards (the newer install).
  lookalike = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.miaId,
    scope: "personal",
    name: "canary-team",
    title: "Mia's canary",
  });
  await s.su.query(
    `insert into app.skill_shares (organization_id, skill_id, grantee_user_id, access, shared_by)
     values ($1, $2, $3, 'use', $4)`,
    [s.orgA, lookalike.skillId, s.anaId, s.miaId],
  );
  await s.su.query(
    `insert into app.skill_installs (organization_id, skill_id, subject, subject_id, channel, mandatory, installed_by)
     values ($1, $2, 'user', $3, 'stable', false, $3)`,
    [s.orgA, lookalike.skillId, s.anaId],
  );
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("impact (D-19, UI-SPEC § 5.1)", () => {
  it("rules/impact answers the live count", async () => {
    const skillId = canary.team.skillId;
    // Sales' subtree: Ana, Mia, Lia and Eva.
    expect(await ok(impact(s.lia, skillId, `unit:${s.sales}`))).toEqual({
      target: { kind: "unit", unitId: s.sales },
      people: 4,
      readable: true,
      atCap: 0,
    });
    // The company: every active member (Sam, Ana, Mia, Lia, Fin, Eva).
    expect(await ok(impact(s.sam, canary.company.skillId, "org"))).toEqual({
      target: { kind: "org" },
      people: 6,
      readable: true,
      atCap: 0,
    });
    // A team skill on the company: not everyone reads it.
    expect(await ok(impact(s.sam, skillId, "org"))).toMatchObject({ readable: false });
    // Lia may not enforce on the company; a malformed target is refused.
    await fails(impact(s.lia, canary.company.skillId, "org"), 403);
    await fails(impact(s.lia, skillId, `unit:${s.finance}`), 403);
    for (const bad of ["unit:", "unit:nope", "team:x", "company", ""]) {
      await fails(impact(s.lia, skillId, bad), 400, "skill_invalid");
    }
    // Nobody can count a skill they do not read.
    await fails(impact(fin, skillId, `unit:${s.finance}`), 404, "skill_not_found");
  });
});

describe("company and unit rules (D-07, D-19, D-45)", () => {
  it("Sam requires canary-company for the company: every member's effective set has it, one digestible skill.required notice each through skill_required.fanout (ids only), the lock refuses Uninstall", async () => {
    const skillId = canary.company.skillId;
    const installsBefore = await allInstalls();
    const jobsBefore = (await requiredJobs()).length;
    const rule = await ok(requireFor(s.sam, skillId, { kind: "org" }));
    expect(rule).toMatchObject({
      target: { kind: "org" },
      pinned: null,
      createdBy: { id: s.samId, name: "Sam Admin" },
      canChange: true,
    });
    const ruleId = rule.id as string;

    // ONE row, subject org, mandatory; never one per person.
    expect(await allInstalls()).toBe(installsBefore + 1);
    expect(await ruleRows(skillId)).toEqual([
      expect.objectContaining({
        id: ruleId,
        subject: "org",
        subject_id: null,
        mandatory: true,
        installed_by: s.samId,
      }),
    ]);
    expect((await requiredJobs()).slice(jobsBefore)).toEqual([{ organizationId: s.orgA, installId: ruleId }]);
    expect(await audits("skill.enforced", skillId)).toEqual([
      { action: "skill.enforced", user_id: s.samId, metadata: { skillId, ruleId, targetKind: "org" } },
    ]);

    await drainRequired();
    for (const member of [s.anaId, s.miaId, finId, s.liaId, evaId]) {
      const notices = await noticesOf(member, skillId);
      expect(notices, member).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        title: "«canary-company» is now required for you",
        body: "Required by the company. Your agents, Work Zone sessions and AI chats use it.",
        link_kind: "skill",
        dedupe_key: `skill.required:${ruleId}`,
      });
      expect(await frames(member, skillId), member).toBe(1);
      expect((await effectiveOf(member)).find((e) => e.skillId === skillId)).toMatchObject({
        mandatory: true,
        reason: "mandatory_org",
      });
    }
    // Sam made the rule: no notice for himself, still covered.
    expect(await noticesOf(s.samId, skillId)).toHaveLength(0);
    expect((await effectiveOf(s.samId)).find((e) => e.skillId === skillId)?.mandatory).toBe(true);
    // A repeated job writes no second notice.
    await as(null, (tx) =>
      core().jobs.sendInTx(tx, "skill_required.fanout", { organizationId: s.orgA, installId: ruleId }),
    );
    await drainRequired();
    expect(await noticesOf(s.anaId, skillId)).toHaveLength(1);

    // The lock: nobody uninstalls it.
    expect(
      await refusal(
        as(s.anaId, (tx) =>
          uninstallSkillFor(tx, core(), {
            skillId,
            subject: "user",
            subjectId: s.anaId,
            actorUserId: s.anaId,
          }),
        ),
      ),
    ).toEqual({ status: 409, code: "skill_mandatory" });

    // Requiring it again changes nothing.
    expect(await ok(requireFor(s.sam, skillId, { kind: "org" }))).toMatchObject({ id: ruleId });
    expect(await ruleRows(skillId)).toHaveLength(1);
    expect(await audits("skill.enforced", skillId)).toHaveLength(1);
  });

  it("Lia requires canary-team for Sales: Ana and Mia get it, Finance members do not", async () => {
    const skillId = canary.team.skillId;
    const rule = await ok(requireFor(s.lia, skillId, { kind: "unit", unitId: s.sales }));
    expect(rule).toMatchObject({
      target: { kind: "unit", unitId: s.sales, unitName: "Sales", unitKind: "team" },
      pinned: null,
      createdBy: { id: s.liaId, name: "Lia Lead" },
      canChange: true,
    });
    expect(await ruleRows(skillId)).toEqual([
      expect.objectContaining({ id: rule.id, subject: "unit", subject_id: s.sales, mandatory: true }),
    ]);
    expect(await audits("skill.enforced", skillId)).toEqual([
      {
        action: "skill.enforced",
        user_id: s.liaId,
        metadata: { skillId, ruleId: rule.id, targetKind: "unit", unitId: s.sales },
      },
    ]);
    await drainRequired();

    for (const member of [s.anaId, s.miaId, evaId]) {
      expect(
        (await effectiveOf(member)).find((e) => e.skillId === skillId),
        member,
      ).toMatchObject({
        mandatory: true,
        reason: "mandatory_unit",
        requiredUnitId: s.sales,
      });
      expect(await noticesOf(member, skillId), member).toEqual([
        expect.objectContaining({
          title: "«canary-team» is now required for you",
          body: "Required by Sales. Your agents, Work Zone sessions and AI chats use it.",
        }),
      ]);
    }
    expect((await effectiveOf(finId)).find((e) => e.skillId === skillId)).toBeUndefined();
    expect(await noticesOf(finId, skillId)).toHaveLength(0);
    expect(await noticesOf(s.samId, skillId)).toHaveLength(0);
    expect(await noticesOf(s.liaId, skillId)).toHaveLength(0);

    // The rules list: Lia (a maintainer and the enforcer) sees it; Mia (a reader) does not list rules.
    const rules = await ok(req(s.lia, "GET", `/skills/${skillId}/rules`));
    expect(rules).toEqual([expect.objectContaining({ id: rule.id, canChange: true })]);
    await fails(req(s.mia, "GET", `/skills/${skillId}/rules`), 404, "skill_not_found");
  });

  it("two skills named alike: mandatory beats installed and the other shows hidden_by", async () => {
    const ana = await effectiveOf(s.anaId);
    const named = ana.filter((e) => e.name === "canary-team");
    expect(named).toHaveLength(2);
    expect(named.find((e) => e.skillId === canary.team.skillId)).toMatchObject({
      mandatory: true,
      hiddenBy: null,
    });
    expect(named.find((e) => e.skillId === lookalike.skillId)).toMatchObject({
      mandatory: false,
      reason: "installed",
      hiddenBy: canary.team.skillId,
    });
  });

  it("Lia cannot require for Finance or the company (skill.enforce refused)", async () => {
    const installsBefore = await allInstalls();
    const jobsBefore = (await requiredJobs()).length;
    const enforcedBefore = (
      await s.su.query("select count(*)::int as n from app.audit_events where action = 'skill.enforced'")
    ).rows[0]?.n;
    await fails(requireFor(s.lia, canary.company.skillId, { kind: "unit", unitId: s.finance }), 403);
    await fails(requireFor(s.lia, canary.company.skillId, { kind: "org" }), 403);
    await fails(requireFor(s.lia, canary.team.skillId, { kind: "unit", unitId: s.finance }), 403);
    // A unit of no organization of hers.
    await fails(requireFor(s.lia, canary.team.skillId, { kind: "unit", unitId: randomUUID() }), 404);
    // A skill Sales cannot read: refused even for an admin who may enforce on Sales.
    await fails(
      requireFor(s.sam, finTeam.skillId, { kind: "unit", unitId: s.sales }),
      409,
      "skill_audience_too_wide",
    );
    // A team skill on the company, a personal skill anywhere.
    await fails(requireFor(s.sam, canary.team.skillId, { kind: "org" }), 409, "skill_audience_too_wide");
    const liaOwn = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.liaId,
      scope: "personal",
      name: "lia-own",
    });
    await fails(
      requireFor(s.lia, liaOwn.skillId, { kind: "unit", unitId: s.sales }),
      409,
      "skill_audience_too_wide",
    );
    // Lia does not read the Finance skill at all.
    await fails(
      requireFor(s.lia, finTeam.skillId, { kind: "unit", unitId: s.sales }),
      404,
      "skill_not_found",
    );
    // Mia (a member, not a lead) may not enforce on Sales.
    await fails(requireFor(s.mia, canary.company.skillId, { kind: "unit", unitId: s.sales }), 403);
    // A sub-team of Sales: Lia leads its parent, so she may (impact only here, nothing written).
    expect(await ok(impact(s.lia, canary.company.skillId, `unit:${salesEu}`))).toMatchObject({ people: 0 });

    expect(await allInstalls()).toBe(installsBefore);
    expect(await requiredJobs()).toHaveLength(jobsBefore);
    expect(
      (await s.su.query("select count(*)::int as n from app.audit_events where action = 'skill.enforced'"))
        .rows[0]?.n,
    ).toBe(enforcedBefore);
  });

  it("a rule's version: pin, flagged, archived; Leo's org sees no rule", async () => {
    const skillId = canary.team.skillId;
    const [rule] = await ruleRows(skillId);
    // Version 2 of canary-team came from outside content and is not reviewed.
    await s.su.query(
      `insert into app.skill_versions
         (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id, origin,
          outside_content, scan, file_count, bytes)
       values ($1, $2, 2, '1.1.0', 'From a pasted file', $3, $4::jsonb, $5, 'import', true, '[]'::jsonb, 1, 10)`,
      [s.orgA, skillId, "a".repeat(64), JSON.stringify({ name: "canary-team", description: "v2" }), s.anaId],
    );

    const pinned = await ok(req(s.lia, "PATCH", `/skills/${skillId}/rules/${rule?.id}`, { version: 1 }));
    expect(pinned).toMatchObject({ id: rule?.id, pinned: { seq: 1, version: "1.0.0" } });
    expect((await ruleRows(skillId))[0]?.pinned_version_id).toBe(canary.team.versionId);
    expect((await audits("skill.enforced", skillId)).at(-1)).toEqual({
      action: "skill.enforced",
      user_id: s.liaId,
      metadata: {
        skillId,
        ruleId: rule?.id,
        targetKind: "unit",
        unitId: s.sales,
        versionId: canary.team.versionId,
      },
    });
    await fails(
      req(s.lia, "PATCH", `/skills/${skillId}/rules/${rule?.id}`, { version: 2 }),
      409,
      "skill_outside_content",
    );
    await fails(
      req(s.lia, "PATCH", `/skills/${skillId}/rules/${rule?.id}`, { version: 9 }),
      400,
      "skill_invalid",
    );
    // Mia may not change it; back to stable by Lia.
    await fails(req(s.mia, "PATCH", `/skills/${skillId}/rules/${rule?.id}`, { version: "stable" }), 403);
    expect(
      await ok(req(s.lia, "PATCH", `/skills/${skillId}/rules/${rule?.id}`, { version: "stable" })),
    ).toMatchObject({ pinned: null });

    // An archived company skill is not required.
    const old = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "org",
      name: "old-company",
    });
    await s.su.query(
      "update app.skills set state = 'archived', archived_at = now(), archived_by = $2 where id = $1",
      [old.skillId, s.samId],
    );
    await fails(requireFor(s.sam, old.skillId, { kind: "org" }), 409, "skill_archived");

    // Leo (another organization) sees and requires nothing of this one.
    await fails(req(s.leo, "GET", `/skills/${skillId}/rules`), 404, "skill_not_found");
    await fails(requireFor(s.leo, canary.company.skillId, { kind: "org" }), 404, "skill_not_found");
    await fails(req(s.leo, "DELETE", `/skills/${skillId}/rules/${rule?.id}`), 404, "skill_not_found");
    expect(await ruleRows(skillId)).toHaveLength(1);
  });

  it("removing the rule removes the effect but Ana's own install stays", async () => {
    const skillId = canary.team.skillId;
    const [rule] = await ruleRows(skillId);
    const before = {
      mia: await frames(s.miaId, skillId),
      eva: await frames(evaId, skillId),
      ana: await frames(s.anaId, skillId),
    };
    // Mia may not stop it.
    await fails(req(s.mia, "DELETE", `/skills/${skillId}/rules/${rule?.id}`), 403);
    await ok(req(s.lia, "DELETE", `/skills/${skillId}/rules/${rule?.id}`), 204);

    expect(await ruleRows(skillId)).toHaveLength(0);
    expect((await effectiveOf(s.miaId)).find((e) => e.skillId === skillId)).toBeUndefined();
    expect((await effectiveOf(evaId)).find((e) => e.skillId === skillId)).toBeUndefined();
    expect((await effectiveOf(s.anaId)).find((e) => e.skillId === skillId)).toMatchObject({
      reason: "installed",
      mandatory: false,
    });
    expect((await audits("skill.unenforced", skillId)).map((a) => a.metadata)).toEqual([
      { skillId, ruleId: rule?.id },
    ]);
    // One frame for each person whose set lost it; Ana kept it.
    expect(await frames(s.miaId, skillId)).toBe(before.mia + 1);
    expect(await frames(evaId, skillId)).toBe(before.eva + 1);
    expect(await frames(s.anaId, skillId)).toBe(before.ana);
    await fails(req(s.lia, "DELETE", `/skills/${skillId}/rules/${rule?.id}`), 404, "skill_not_found");
  });
});

describe("the cap (D-08)", () => {
  it("the 16th mandatory skill for one person is refused skill_mandatory_cap", async () => {
    await s.su.query("delete from app.skill_installs where mandatory");
    for (let i = 0; i < 15; i++) {
      await seedSkill(s.su, {
        org: s.orgA,
        ownerUserId: s.samId,
        scope: "org",
        name: `required-${i}`,
        files: [
          {
            path: "SKILL.md",
            text: skillMd({ name: `required-${i}`, description: "Cap.", body: "# Cap\n" }),
          },
        ],
        install: { subject: "org", subjectId: null, mandatory: true },
      });
    }
    expect((await effectiveOf(s.anaId)).filter((e) => e.mandatory)).toHaveLength(15);
    expect(await ok(impact(s.sam, canary.company.skillId, "org"))).toMatchObject({ people: 6, atCap: 6 });

    const installsBefore = await allInstalls();
    const jobsBefore = (await requiredJobs()).length;
    await fails(requireFor(s.sam, canary.company.skillId, { kind: "org" }), 409, "skill_mandatory_cap");
    // A unit rule that would push any Sales member to 16: the same refusal.
    await fails(
      requireFor(s.lia, canary.team.skillId, { kind: "unit", unitId: s.sales }),
      409,
      "skill_mandatory_cap",
    );
    expect(await allInstalls()).toBe(installsBefore);
    expect(await requiredJobs()).toHaveLength(jobsBefore);
  });
});

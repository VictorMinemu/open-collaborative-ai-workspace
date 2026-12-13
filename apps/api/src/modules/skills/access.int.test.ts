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
import { createPermissionService } from "../organization";
import { isSkillMaintainer, skillAccess } from "./index";

/**
 * 07.27-11 (D-05, D-06, D-37; T-0727-11-I2): the readable set, one case per reason, through `app.skill_access` and
 * through the skill page route. An admin reads no one's personal skill (by the function, the route and a direct
 * `select` under his own `app.user_id`), another member reads none she was not given, and another organization reads
 * nothing of this one's skills, versions or files.
 *
 * Personas (`startSkillsStack`): Sam (admin), Ana and Mia (Sales), Lia (lead of Sales), Leo (another organization);
 * added here: Fin (Finance) and Ted (Sales East, a child team of Sales). Atlas is a project under Sales created by Ana,
 * with Ana and Mia as members.
 */

let s: SkillsStack;
let canary: CanarySkills;
let fin: TestClient;
let finId: string;
let ted: TestClient;
let tedId: string;
let atlas: string;
let miaForAna: SeededSkill;
let miaForFinance: SeededSkill;
let atlasSkill: SeededSkill;

const as = <T>(userId: string | null, fn: (tx: Tx) => Promise<T>, org?: string) =>
  s.stack.built.core.db.withTenant({ organizationId: org ?? s.orgA, userId }, fn);
const accessOf = (userId: string, skillId: string) =>
  as(userId, (tx) => skillAccess(tx, { skillId, userId }));
const detail = (c: TestClient, skillId: string) =>
  c.request("GET", `/api/v1/skills/${skillId}`) as Promise<Res>;

async function join(email: string, name: string): Promise<[TestClient, string]> {
  const inv = await ok(
    s.sam.request("POST", "/api/v1/invitations", { email, role: "standard" }) as Promise<Res>,
  );
  const c = new TestClient(s.stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, {
      name,
      password: "another-long-password",
    }) as Promise<Res>,
  );
  return [c, acc.user.id as string];
}

async function share(skillId: string, grantee: { user?: string; unit?: string }, by: string): Promise<void> {
  await s.su.query(
    `insert into app.skill_shares (organization_id, skill_id, grantee_user_id, grantee_unit_id, access, shared_by)
     values ($1, $2, $3, $4, 'use', $5)`,
    [s.orgA, skillId, grantee.user ?? null, grantee.unit ?? null, by],
  );
}

beforeAll(async () => {
  s = await startSkillsStack();
  const org = s.orgA;
  canary = await seedCanarySkills(s.su, { org, ana: s.anaId, sales: s.sales });
  [fin, finId] = await join("fin-access@example.test", "Fin Finance");
  await seedMembership(s.su, { org, unitId: s.finance, userId: finId });
  [ted, tedId] = await join("ted-access@example.test", "Ted East");
  const east = await seedUnit(s.su, { org, name: "Sales East", parentId: s.sales, createdBy: s.samId });
  await seedMembership(s.su, { org, unitId: east, userId: tedId });

  atlas = await seedUnit(s.su, {
    org,
    name: "Atlas",
    kind: "project",
    parentId: s.sales,
    createdBy: s.samId,
  });
  await s.su.query("update app.org_units set created_by = $1 where id = $2", [s.anaId, atlas]);
  await seedMembership(s.su, { org, unitId: atlas, userId: s.anaId });
  await seedMembership(s.su, { org, unitId: atlas, userId: s.miaId });

  miaForAna = await seedSkill(s.su, { org, ownerUserId: s.miaId, scope: "personal", name: "mia-for-ana" });
  await share(miaForAna.skillId, { user: s.anaId }, s.miaId);
  miaForFinance = await seedSkill(s.su, {
    org,
    ownerUserId: s.miaId,
    scope: "personal",
    name: "mia-for-finance",
  });
  await share(miaForFinance.skillId, { unit: s.finance }, s.miaId);
  atlasSkill = await seedSkill(s.su, {
    org,
    ownerUserId: s.samId,
    scope: "project",
    unitId: atlas,
    name: "atlas-playbook",
  });
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("the readable set, one reason at a time (D-06)", () => {
  it("owner: Ana reads canary-personal", async () => {
    expect(await accessOf(s.anaId, canary.personal.skillId)).toBe("owner");
    expect((await ok(detail(s.ana, canary.personal.skillId))).id).toBe(canary.personal.skillId);
  });

  it("shared user: Ana reads the skill Mia shared with her", async () => {
    expect(await accessOf(s.anaId, miaForAna.skillId)).toBe("shared");
    expect((await ok(detail(s.ana, miaForAna.skillId))).owner).toEqual({ id: s.miaId, name: "Mia Sales" });
    await fails(detail(fin, miaForAna.skillId), 404, "skill_not_found");
  });

  it("shared unit: Fin reads the skill Mia shared with Finance", async () => {
    expect(await accessOf(finId, miaForFinance.skillId)).toBe("shared");
    await ok(detail(fin, miaForFinance.skillId));
    expect(await accessOf(s.anaId, miaForFinance.skillId)).toBeNull();
    await fails(detail(s.ana, miaForFinance.skillId), 404, "skill_not_found");
  });

  it("Sales subtree: Ted (Sales East) reads canary-team, Fin does not", async () => {
    expect(await accessOf(tedId, canary.team.skillId)).toBe("unit");
    await ok(detail(ted, canary.team.skillId));
    expect(await accessOf(finId, canary.team.skillId)).toBeNull();
    await fails(detail(fin, canary.team.skillId), 404, "skill_not_found");
  });

  it("company: Fin reads canary-company", async () => {
    expect(await accessOf(finId, canary.company.skillId)).toBe("org");
    await ok(detail(fin, canary.company.skillId));
  });

  it("project audience: Mia reads the Atlas skill, Fin does not", async () => {
    expect(await accessOf(s.miaId, atlasSkill.skillId)).toBe("project");
    await ok(detail(s.mia, atlasSkill.skillId));
    expect(await accessOf(finId, atlasSkill.skillId)).toBeNull();
    await fails(detail(fin, atlasSkill.skillId), 404, "skill_not_found");
  });

  it("maintainer: Lia (lead of Sales) maintains canary-team and sees its Access tab", async () => {
    expect(await accessOf(s.liaId, canary.team.skillId)).toBe("maintainer");
    const perms = createPermissionService(s.stack.built.core);
    expect(
      await as(s.liaId, (tx) =>
        isSkillMaintainer(tx, perms, { skillId: canary.team.skillId, userId: s.liaId }),
      ),
    ).toBe(true);
    expect((await ok(detail(s.lia, canary.team.skillId))).tabs).toContain("access");
  });
});

describe("who never reads a personal skill (D-06, D-37; T-0727-11-I2)", () => {
  it("Mia cannot read canary-personal", async () => {
    expect(await accessOf(s.miaId, canary.personal.skillId)).toBeNull();
    await fails(detail(s.mia, canary.personal.skillId), 404, "skill_not_found");
    const seen = await as(s.miaId, async (tx) => {
      const res = await tx.execute(
        sql`select id from app.skills where id = ${canary.personal.skillId}::uuid`,
      );
      return res.rows.length;
    });
    expect(seen).toBe(0);
  });

  it("Sam (admin) cannot read canary-personal", async () => {
    expect(await accessOf(s.samId, canary.personal.skillId)).toBeNull();
    await fails(detail(s.sam, canary.personal.skillId), 404, "skill_not_found");
    const rows = await as(s.samId, async (tx) => {
      const personal = await tx.execute(sql`select id from app.skills where scope = 'personal'`);
      const versions = await tx.execute(
        sql`select id from app.skill_versions where skill_id = ${canary.personal.skillId}::uuid`,
      );
      const files = await tx.execute(
        sql`select path from app.skill_files where version_id = ${canary.personal.versionId}::uuid`,
      );
      return [personal.rows.length, versions.rows.length, files.rows.length];
    });
    expect(rows).toEqual([0, 0, 0]);
    // Sam still reads and maintains the company's and the teams' skills.
    expect(await accessOf(s.samId, canary.team.skillId)).toBe("maintainer");
  });

  it("Leo's org reads nothing", async () => {
    for (const skill of [canary.personal, canary.team, canary.company, atlasSkill]) {
      expect(
        await as(s.leoId, (tx) => skillAccess(tx, { skillId: skill.skillId, userId: s.leoId }), s.orgB),
      ).toBeNull();
      await fails(detail(s.leo, skill.skillId), 404, "skill_not_found");
    }
    const counts = await as(
      s.leoId,
      async (tx) => {
        const n = async (q: ReturnType<typeof sql>) => Number(((await tx.execute(q)).rows[0] as Json).n);
        return [
          await n(sql`select count(*) as n from app.skills`),
          await n(sql`select count(*) as n from app.skill_versions`),
          await n(sql`select count(*) as n from app.skill_files`),
        ];
      },
      s.orgB,
    );
    expect(counts).toEqual([0, 0, 0]);
  });
});

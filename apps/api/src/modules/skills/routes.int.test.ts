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

/**
 * 07.27-11 (D-04, D-06, D-15, D-16, D-17, D-20, D-62; T-0727-11-I, -I2, -T): the Skills section's read path and the
 * install acts, on real PostgreSQL, Redis and Garage. Every tab, page and act answers only what `app.skill_access`
 * gives the viewer, with her own state on each row; an admin, another member and another organization read none of
 * Ana's personal skills.
 *
 * Personas (`startSkillsStack`): Sam (admin), Ana and Mia (Sales), Lia (lead of Sales), Fin (Finance, added here), Leo
 * (another organization). Atlas is a project under Sales, created by Ana, with Ana and Mia as members. The fixture's
 * canary-team and canary-company rules are removed here: in these suites both are merely published (installable),
 * and `company-handbook` is the one skill the company requires.
 */

let s: SkillsStack;
let canary: CanarySkills;
let fin: TestClient;
let finId: string;
let atlas: string;
let anaNotes: SeededSkill;
let miaTips: SeededSkill;
let miaDrafts: SeededSkill;
let atlasSkill: SeededSkill;
let handbook: SeededSkill;
let oldPolicy: SeededSkill;

const TABS = ["mine", "shared", "team", "company", "explore"] as const;

const list = (c: TestClient, tab: string, extra = "") =>
  ok(c.request("GET", `/api/v1/skills?tab=${tab}${extra}`) as Promise<Res>);
const group = (body: Json, key: string): Json | undefined =>
  (body.groups as Json[]).find((g) => g.key === key);
const rowsOf = (body: Json, key: string): Json[] => (group(body, key)?.rows ?? []) as Json[];
const rowIds = (g: Json | undefined): (string | null)[] => ((g?.rows ?? []) as Json[]).map((r) => r.id);
const bodyIds = (body: Json): (string | null)[] => (body.groups as Json[]).flatMap((g) => rowIds(g));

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

beforeAll(async () => {
  s = await startSkillsStack({ storage: true });
  const org = s.orgA;
  canary = await seedCanarySkills(s.su, { org, ana: s.anaId, sales: s.sales });
  await s.su.query("delete from app.skill_installs where skill_id = any($1::uuid[]) and mandatory", [
    [canary.team.skillId, canary.company.skillId],
  ]);
  [fin, finId] = await join("fin-skills@example.test", "Fin Finance");
  await seedMembership(s.su, { org, unitId: s.finance, userId: finId });

  atlas = await seedUnit(s.su, {
    org,
    name: "Atlas",
    kind: "project",
    parentId: s.sales,
    createdBy: s.samId,
  });
  // `project_creator` (07.22): Ana created the project and is its direct member.
  await s.su.query("update app.org_units set created_by = $1 where id = $2", [s.anaId, atlas]);
  await seedMembership(s.su, { org, unitId: atlas, userId: s.anaId });
  await seedMembership(s.su, { org, unitId: atlas, userId: s.miaId });

  anaNotes = await seedSkill(s.su, { org, ownerUserId: s.anaId, scope: "personal", name: "ana-notes" });
  await s.su.query("update app.skills set updated_at = now() - interval '1 day' where id = $1", [
    canary.personal.skillId,
  ]);

  miaTips = await seedSkill(s.su, {
    org,
    ownerUserId: s.miaId,
    scope: "personal",
    name: "mia-tips",
    install: { subject: "user", subjectId: s.anaId, mandatory: false },
  });
  miaDrafts = await seedSkill(s.su, { org, ownerUserId: s.miaId, scope: "personal", name: "mia-drafts" });
  for (const [skill, state] of [
    [miaTips, "installed"],
    [miaDrafts, "offered"],
  ] as const) {
    const share = await s.su.query(
      `insert into app.skill_shares (organization_id, skill_id, grantee_user_id, access, shared_by)
       values ($1, $2, $3, 'use', $4) returning id`,
      [org, skill.skillId, s.anaId, s.miaId],
    );
    await s.su.query(
      `insert into app.skill_share_offers (organization_id, skill_id, user_id, share_id, state, offered_by)
       values ($1, $2, $3, $4, $5, $6)`,
      [org, skill.skillId, s.anaId, share.rows[0].id, state, s.miaId],
    );
  }

  atlasSkill = await seedSkill(s.su, {
    org,
    ownerUserId: s.samId,
    scope: "project",
    unitId: atlas,
    name: "atlas-playbook",
  });
  handbook = await seedSkill(s.su, {
    org,
    ownerUserId: s.samId,
    scope: "org",
    name: "company-handbook",
    install: { subject: "org", subjectId: null, mandatory: true },
  });
  oldPolicy = await seedSkill(s.su, { org, ownerUserId: s.samId, scope: "org", name: "old-policy" });
  await s.su.query(
    "update app.skills set state = 'archived', archived_at = now(), archived_by = $1 where id = $2",
    [s.samId, oldPolicy.skillId],
  );
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("GET /skills: the five tabs (D-15, D-17, D-62)", () => {
  it("Ana's My skills shows Yours and In use (required, installed from others, built in) with viewer state", async () => {
    const mine = await list(s.ana, "mine");
    expect(mine.tab).toBe("mine");
    expect((mine.groups as Json[]).map((g) => g.key)).toEqual(["yours", "in_use"]);

    const yours = group(mine, "yours");
    expect(rowIds(yours)).toEqual([anaNotes.skillId, canary.personal.skillId]);
    for (const row of (yours?.rows ?? []) as Json[]) expect(row.viewer.maintainer).toBe(true);
    const personal = ((yours?.rows ?? []) as Json[])[1] as Json;
    expect(personal).toMatchObject({
      name: "canary-personal",
      scope: { kind: "personal" },
      owner: { id: s.anaId, name: "Ana Sales" },
      stable: { seq: 1, version: "1.0.0", outsideContent: false, warnings: 0 },
      archived: false,
      viewer: { state: "installed", channel: "stable", maintainer: true, canInstall: true },
    });
    expect(((yours?.rows ?? []) as Json[])[0]?.viewer.state).toBe("none");

    const inUse = group(mine, "in_use");
    expect(rowIds(inUse)).toEqual([handbook.skillId, miaTips.skillId, null]);
    const [required, installed, builtin] = (inUse?.rows ?? []) as Json[];
    expect(required?.viewer).toMatchObject({
      state: "required",
      requiredBy: { kind: "org" },
      maintainer: false,
    });
    expect(required?.scope).toEqual({ kind: "company" });
    expect(installed?.viewer).toMatchObject({ state: "installed", maintainer: false });
    expect(installed?.owner).toEqual({ id: s.miaId, name: "Mia Sales" });
    expect(installed?.offer).toMatchObject({ by: { id: s.miaId }, state: "installed" });
    expect(builtin).toMatchObject({
      id: null,
      name: "about-ocw",
      owner: null,
      stable: null,
      scope: { kind: "builtin" },
      viewer: { state: "builtin", maintainer: false, canInstall: false },
    });

    for (const tab of TABS) {
      const body = await list(s.ana, tab);
      expect(JSON.stringify(body), tab).not.toContain("onboarding");
    }
  });

  it("answers no-store and refuses an unknown tab", async () => {
    const res = await fetch(`${s.stack.baseUrl}/api/v1/skills?tab=mine`, {
      headers: { cookie: s.ana.cookieHeader },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    await fails(s.ana.request("GET", "/api/v1/skills?tab=everything") as Promise<Res>, 400);
  });

  it("Shared with me lists the open offer and the installed share", async () => {
    const shared = await list(s.ana, "shared");
    expect((shared.groups as Json[]).map((g) => g.key)).toEqual(["offers", "shared"]);
    expect(rowIds(group(shared, "offers"))).toEqual([miaDrafts.skillId]);
    expect(rowsOf(shared, "offers")[0]?.offer).toMatchObject({ state: "offered" });
    expect(rowIds(group(shared, "shared"))).toEqual([miaTips.skillId]);
  });

  it("Team groups Sales and the project Atlas", async () => {
    const team = await list(s.ana, "team");
    expect((team.groups as Json[]).map((g) => g.key)).toEqual([`unit:${s.sales}`, `unit:${atlas}`]);
    const sales = group(team, `unit:${s.sales}`) as Json;
    expect(sales).toMatchObject({ label: "Sales", unit: { id: s.sales, kind: "team" } });
    expect(rowIds(sales)).toEqual([canary.team.skillId]);
    expect((sales.rows as Json[])[0]?.scope).toEqual({ kind: "team", unitId: s.sales, unitName: "Sales" });
    const project = group(team, `unit:${atlas}`) as Json;
    expect(project).toMatchObject({ label: "Atlas", unit: { id: atlas, kind: "project" } });
    expect(rowIds(project)).toEqual([atlasSkill.skillId]);
    expect((project.rows as Json[])[0]?.scope).toEqual({
      kind: "project",
      projectId: atlas,
      projectName: "Atlas",
    });

    const finTeam = await list(fin, "team");
    expect(group(finTeam, `unit:${s.sales}`)).toBeUndefined();
    expect(bodyIds(finTeam)).not.toContain(canary.team.skillId);
    expect(bodyIds(finTeam)).not.toContain(atlasSkill.skillId);
  });

  it("Company and Explore list readable not-installed skills plus Built in about-ocw, never onboarding", async () => {
    const company = await list(s.ana, "company");
    expect((company.groups as Json[]).map((g) => g.key)).toEqual(["company"]);
    expect(rowIds(group(company, "company"))).toEqual([handbook.skillId, canary.company.skillId]);

    const explore = await list(s.ana, "explore");
    expect((explore.groups as Json[]).map((g) => g.key)).toEqual(["available", "builtin"]);
    expect(rowIds(group(explore, "available"))).toEqual([
      atlasSkill.skillId,
      canary.company.skillId,
      canary.team.skillId,
      miaDrafts.skillId,
    ]);
    for (const row of rowsOf(explore, "available")) expect(row.viewer.state).toBe("none");
    expect(rowsOf(explore, "builtin").map((r) => r.name)).toEqual(["about-ocw"]);

    for (const body of [company, explore]) expect(bodyIds(body)).not.toContain(oldPolicy.skillId);
    expect(JSON.stringify(explore)).not.toContain("onboarding");
  });

  it("q filters name and description", async () => {
    const explore = await list(s.ana, "explore", "&q=canary");
    expect(rowIds(group(explore, "available"))).toEqual([canary.company.skillId, canary.team.skillId]);
    expect(rowIds(group(explore, "builtin"))).toEqual([]);
    const mine = await list(s.ana, "mine", "&q=CANARY");
    expect(rowIds(group(mine, "yours"))).toEqual([canary.personal.skillId]);
    expect(rowIds(group(mine, "in_use"))).toEqual([]);
    const byDescription = await list(s.ana, "explore", `&q=${encodeURIComponent("Canary team skill")}`);
    expect(rowIds(group(byDescription, "available"))).toEqual([canary.team.skillId]);

    for (const tab of TABS) {
      const literal = await list(s.ana, tab, `&q=${encodeURIComponent("%")}`);
      expect(bodyIds(literal), tab).toEqual([]);
      const underscore = await list(s.ana, tab, `&q=${encodeURIComponent("_")}`);
      expect(bodyIds(underscore), tab).toEqual([]);
    }
  });

  it("Sam (admin), Mia and Leo never list Ana's personal skills", async () => {
    const anas = [canary.personal.skillId, anaNotes.skillId];
    for (const tab of TABS) {
      const sam = bodyIds(await list(s.sam, tab));
      const mia = bodyIds(await list(s.mia, tab));
      for (const id of anas) {
        expect(sam, `sam ${tab}`).not.toContain(id);
        expect(mia, `mia ${tab}`).not.toContain(id);
      }
      const leo = bodyIds(await list(s.leo, tab));
      for (const id of [
        ...anas,
        canary.team.skillId,
        canary.company.skillId,
        miaTips.skillId,
        miaDrafts.skillId,
        atlasSkill.skillId,
        handbook.skillId,
      ]) {
        expect(leo, `leo ${tab}`).not.toContain(id);
      }
    }
    // Sam reads the company's and the teams' skills (he maintains them) but no one's personal skill.
    const samExplore = bodyIds(await list(s.sam, "explore"));
    expect(samExplore).toContain(canary.team.skillId);
    expect(samExplore).not.toContain(miaTips.skillId);
  });

  it("50 rows per group with a cursor", async () => {
    // 53 more company skills: with canary-company and company-handbook, 55 active company skills.
    for (let i = 1; i <= 53; i++) {
      await seedSkill(s.su, {
        org: s.orgA,
        ownerUserId: s.samId,
        scope: "org",
        name: `zz-bulk-${String(i).padStart(2, "0")}`,
      });
    }
    const first = await list(s.ana, "company");
    const page1 = group(first, "company") as Json;
    expect((page1.rows as Json[]).length).toBe(50);
    expect(typeof page1.cursor).toBe("string");
    expect(rowIds(page1).slice(0, 2)).toEqual([handbook.skillId, canary.company.skillId]);

    const next = await list(s.ana, "company", `&cursor=${encodeURIComponent(page1.cursor)}`);
    expect((next.groups as Json[]).map((g) => g.key)).toEqual(["company"]);
    const page2 = group(next, "company") as Json;
    expect((page2.rows as Json[]).length).toBe(5);
    expect(page2.cursor).toBeUndefined();
    const all = [...rowIds(page1), ...rowIds(page2)];
    expect(new Set(all).size).toBe(55);
    expect((page2.rows as Json[]).at(-1)?.name).toBe("zz-bulk-53");

    await fails(
      s.ana.request(
        "GET",
        `/api/v1/skills?tab=mine&cursor=${encodeURIComponent(page1.cursor)}`,
      ) as Promise<Res>,
      400,
      "invalid_cursor",
    );
    await fails(
      s.ana.request("GET", "/api/v1/skills?tab=company&cursor=bm90LWEtY3Vyc29y") as Promise<Res>,
      400,
      "invalid_cursor",
    );
  });
});

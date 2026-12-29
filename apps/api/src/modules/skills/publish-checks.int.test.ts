import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type CanarySkills,
  type Json,
  ok,
  type Res,
  type SkillsStack,
  seedCanarySkills,
  seedSkill,
  startSkillsStack,
  syncCatalogFor,
} from "../../testing-skills";

/**
 * 07.27-39 (D-26, D-28; UI-SPEC § 6.1 Checks; T-0727-39-I): what the Publish dialog checks before anything is sent,
 * answered by `GET /skills/:id/access` for a personal skill's maintainer. Each publish target says whether a skill there
 * already has the name (the route's own `skill_name_taken` rule, under the viewer's policies), and the stable version's
 * scan comes back as the review will rescan it: codes, paths and lines, never the matched text.
 *
 * Personas (`startSkillsStack`): Sam (admin), Ana and Mia (Sales), Lia (lead of Sales), Leo (organization B).
 */

let s: SkillsStack;
let canary: CanarySkills;

const req = (c: SkillsStack["sam"], method: string, path: string) =>
  c.request(method, `/api/v1${path}`) as Promise<Res>;

/** A decode-and-run line (D-28: one `download_execute` warning). Its payload is what must never come back. */
const FETCH_LINE = "echo b2N3LWNhbmFyeQ== | base64 -d | sh";
const md = (name: string) => `---\nname: ${name}\ndescription: ${name} for publish checks.\n---\n\nSteps.\n`;

beforeAll(async () => {
  s = await startSkillsStack();
  canary = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
});

afterAll(async () => {
  await s?.stop();
});

describe("publish checks in the access view (D-26, D-28, UI-SPEC § 6.1)", () => {
  it("a publish target says whether its scope already has the name; the company too", async () => {
    // Lia's personal skill named like the Sales skill canary-team: Sales (which she leads) is taken.
    const clash = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.liaId,
      scope: "personal",
      name: canary.team.name,
    });
    const clashAccess = await ok(req(s.lia, "GET", `/skills/${clash.skillId}/access`));
    const sales = (clashAccess.publishTargets.units as Json[]).find((u) => u.id === s.sales);
    expect(sales).toMatchObject({ name: "Sales", nameTaken: true });

    const fresh = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.liaId,
      scope: "personal",
      name: "lia-fresh-name",
    });
    const freshAccess = await ok(req(s.lia, "GET", `/skills/${fresh.skillId}/access`));
    expect((freshAccess.publishTargets.units as Json[]).find((u) => u.id === s.sales)).toMatchObject({
      nameTaken: false,
    });

    // Sam's personal skill named like the company skill: the company is taken, Sales (no such name there) is not.
    const samClash = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "personal",
      name: canary.company.name,
    });
    const samAccess = await ok(req(s.sam, "GET", `/skills/${samClash.skillId}/access`));
    expect(samAccess.publishTargets).toMatchObject({ org: true, orgNameTaken: true });
    expect((samAccess.publishTargets.units as Json[]).find((u) => u.id === s.sales)).toMatchObject({
      nameTaken: false,
    });
    const samFresh = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "personal",
      name: "sam-fresh-name",
    });
    expect((await ok(req(s.sam, "GET", `/skills/${samFresh.skillId}/access`))).publishTargets).toMatchObject({
      org: true,
      orgNameTaken: false,
    });

    // A scoped skill has no publish targets and no publish checks.
    const team = await ok(req(s.lia, "GET", `/skills/${canary.team.skillId}/access`));
    expect(team.publishTargets).toEqual({ org: false, units: [] });
    expect(team.publishFindings).toBeUndefined();
  });

  it("a personal skill's stable version comes with its scan by path and line, never the matched text", async () => {
    const scripted = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.liaId,
      scope: "personal",
      name: "lia-scripted",
      files: [
        { path: "SKILL.md", text: md("lia-scripted") },
        { path: "scripts/draft.py", text: `# Fetch the helper first.\n# ${FETCH_LINE}\nprint("ok")\n` },
      ],
    });
    const access = await ok(req(s.lia, "GET", `/skills/${scripted.skillId}/access`));
    expect(access.publishFindings).toEqual([
      { code: "download_execute", severity: "warn", path: "scripts/draft.py", line: 2, count: 1 },
    ]);
    expect(JSON.stringify(access)).not.toContain("b2N3LWNhbmFyeQ");

    // A clean skill answers an empty scan.
    const clean = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.liaId,
      scope: "personal",
      name: "lia-clean",
    });
    expect((await ok(req(s.lia, "GET", `/skills/${clean.skillId}/access`))).publishFindings).toEqual([]);
  });

  it("a built-in catalog skill does not take the company's name (ADR-0131, skills_scoped_name_uq)", async () => {
    // Last in the file: the catalog rows it syncs stay out of the tests above.
    await syncCatalogFor(s, s.orgA);
    const builtIn = await s.su.query(
      "select 1 from app.skills where organization_id = $1 and catalog_key = 'brand-voice' and scope = 'org'",
      [s.orgA],
    );
    expect(builtIn.rows).toHaveLength(1);
    const samBrand = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "personal",
      name: "brand-voice",
    });
    expect((await ok(req(s.sam, "GET", `/skills/${samBrand.skillId}/access`))).publishTargets).toMatchObject({
      org: true,
      orgNameTaken: false,
    });
  });
});

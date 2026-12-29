import { createHash, randomUUID } from "node:crypto";
import { SKILL_WARNING_CODES, STORE_SKILL_LIMITS, skillManifestSha256 } from "@ocw/contracts";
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
import { effectiveSkillsForUser, putSkillObject, skillObjectKey } from "./index";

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
    expect(rowIds(inUse)).toEqual([handbook.skillId, miaTips.skillId, null, null]);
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
    expect(rowsOf(explore, "builtin").map((r) => r.name)).toEqual(["about-ocw", "ocw-memory"]);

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

// ---------------------------------------------------------------- the skill page (Task 2)

const page = (c: TestClient, path: string) => c.request("GET", `/api/v1/skills${path}`) as Promise<Res>;

type SeedFile = { path: string; text: string } | { path: string; bytes: Uint8Array };

/** One more version of a skill (and its binaries in Garage), written through the superuser client. */
async function seedVersion(p: {
  skillId: string;
  seq: number;
  semver: string;
  changelog: string | null;
  author: string;
  files: SeedFile[];
  outsideContent?: boolean;
  scan?: unknown;
  org?: string;
}): Promise<string> {
  const org = p.org ?? s.orgA;
  const storage = s.stack.built.storage;
  const encoded = p.files.map((f) => ({
    path: f.path,
    text: "text" in f ? f.text : null,
    bytes: "text" in f ? new TextEncoder().encode(f.text) : f.bytes,
  }));
  const manifest = await skillManifestSha256(encoded.map((f) => ({ path: f.path, bytes: f.bytes })));
  const versionId = (
    await s.su.query(
      `insert into app.skill_versions
         (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id, origin,
          outside_content, scan, file_count, bytes)
       values ($1, $2, $3, $4, $5, $6, '{}'::jsonb, $7, 'editor', $8, $9::jsonb, $10, $11) returning id`,
      [
        org,
        p.skillId,
        p.seq,
        p.semver,
        p.changelog,
        manifest,
        p.author,
        p.outsideContent ?? false,
        JSON.stringify(p.scan ?? []),
        encoded.length,
        encoded.reduce((n, f) => n + f.bytes.byteLength, 0),
      ],
    )
  ).rows[0].id as string;
  for (const f of encoded) await insertFile(org, p.skillId, versionId, f, storage);
  return versionId;
}

async function insertFile(
  org: string,
  skillId: string,
  versionId: string,
  f: { path: string; text: string | null; bytes: Uint8Array },
  storage = s.stack.built.storage,
): Promise<void> {
  const sha = createHash("sha256").update(f.bytes).digest("hex");
  let key: string | null = null;
  if (f.text === null) {
    if (!storage) throw new Error("the stack has no object storage");
    key = skillObjectKey(org, skillId, sha);
    await putSkillObject(storage, key, f.bytes);
  }
  await s.su.query(
    `insert into app.skill_files (organization_id, version_id, path, kind, text, object_key, bytes, sha256)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [org, versionId, f.path, f.text === null ? "binary" : "text", f.text, key, f.bytes.byteLength, sha],
  );
}

const kitMd = (body: string, extra = "") =>
  `---\nname: ana-kit\ndescription: Ana's kit for the page tests.\n${extra}---\n\n# Ana kit\n\n${body}\n`;
const KIT_V2_EXTRA =
  "license: MIT\ncompatibility: Works with every runtime.\nallowed-tools: ocw_memory_read ocw_send\nmetadata:\n  team: sales\nx-extra: kept\n";
const BIG = "line of the big file\n".repeat(10_000); // 210,000 bytes: one page under 256 KiB
const LOGO = new Uint8Array(1_048_576).map((_, i) => (i * 7) % 251);

describe("the skill page (D-06, D-16, D-62; T-0727-11-I, -I3)", () => {
  let kit: SeededSkill;
  let kitV2: string;
  let teamV2: string;
  let leoSkill: SeededSkill;

  beforeAll(async () => {
    kit = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "personal",
      name: "ana-kit",
      title: "Ana kit",
      files: [
        { path: "SKILL.md", text: kitMd("Body one.") },
        { path: "notes.md", text: "Root notes.\n" },
        { path: "references/big.md", text: BIG },
        { path: "scripts/run.py", text: "print('hi')\n" },
      ],
    });
    await insertFile(s.orgA, kit.skillId, kit.versionId, {
      path: "assets/logo.bin",
      text: null,
      bytes: LOGO,
    });
    kitV2 = await seedVersion({
      skillId: kit.skillId,
      seq: 2,
      semver: "1.1.0",
      changelog: "Second pass",
      author: s.anaId,
      outsideContent: true,
      scan: [{ code: SKILL_WARNING_CODES[0], count: 2 }],
      files: [
        { path: "SKILL.md", text: kitMd("Body two.", KIT_V2_EXTRA) },
        { path: "references/big.md", text: BIG },
        { path: "references/new.md", text: "A new reference.\n" },
        { path: "scripts/run.py", text: "print('hi')\n" },
      ],
    });
    await s.su.query("update app.skills set stable_version_id = $1 where id = $2", [kitV2, kit.skillId]);

    teamV2 = await seedVersion({
      skillId: canary.team.skillId,
      seq: 2,
      semver: "1.1.0",
      changelog: "A candidate",
      author: s.anaId,
      scan: [{ code: SKILL_WARNING_CODES[0], count: 1 }],
      files: [
        { path: "SKILL.md", text: "---\nname: canary-team\ndescription: Candidate.\n---\n\n# Candidate\n" },
      ],
    });
    await s.su.query("update app.skills set candidate_version_id = $1 where id = $2", [
      teamV2,
      canary.team.skillId,
    ]);
    leoSkill = await seedSkill(s.su, { org: s.orgB, ownerUserId: s.leoId, scope: "org", name: "leo-only" });
  });

  it("GET /skills/:id answers header, facts, strips and allowed tabs; an unreadable, foreign or unknown id answers the same 404 skill_not_found", async () => {
    const detail = await ok(page(s.ana, `/${kit.skillId}`));
    expect(detail).toMatchObject({
      id: kit.skillId,
      name: "ana-kit",
      title: "Ana kit",
      description: "Ana's kit for the page tests.",
      scope: { kind: "personal" },
      owner: { id: s.anaId, name: "Ana Sales" },
      viewer: { state: "none", maintainer: true },
      stable: { seq: 2, version: "1.1.0" },
      candidate: null,
      running: null,
      shown: { seq: 2, version: "1.1.0" },
      outsideContent: true,
      archived: false,
      tabs: ["overview", "files", "versions", "usage", "access"],
      acts: { share: true, delete: true },
    });
    expect(detail.facts).toEqual({
      license: "MIT",
      compatibility: "Works with every runtime.",
      metadata: { team: "sales" },
      allowedTools: ["ocw_memory_read", "ocw_send"],
      otherKeys: { "x-extra": "kept" },
      fileCount: 4,
      scriptCount: 1,
    });
    expect(detail.body).toContain("Body two.");
    expect(detail.body).not.toContain("license:");

    const older = await ok(page(s.ana, `/${kit.skillId}?v=1`));
    expect(older.shown).toEqual({ seq: 1, version: "1.0.0" });
    expect(older.body).toContain("Body one.");
    expect(older.outsideContent).toBe(false);
    await fails(page(s.ana, `/${kit.skillId}?v=9`), 404, "skill_not_found");

    const installed = await ok(page(s.ana, `/${canary.personal.skillId}`));
    expect(installed.running).toEqual({ seq: 1, version: "1.0.0" });
    expect(installed.viewer.state).toBe("installed");

    const team = await ok(page(s.mia, `/${canary.team.skillId}`));
    expect(team.viewer.maintainer).toBe(false);
    expect(team.tabs).toEqual(["overview", "files", "versions", "usage"]);
    expect(team.candidate).toEqual({ seq: 2, version: "1.1.0" });
    expect(team.acts).toMatchObject({ share: false, archive: false, delete: false });

    const offered = await ok(page(s.ana, `/${miaDrafts.skillId}`));
    expect(offered.offer).toMatchObject({ by: { id: s.miaId, name: "Mia Sales" }, state: "offered" });
    const archived = await ok(page(s.sam, `/${oldPolicy.skillId}`));
    expect(archived.archived).toBe(true);
    expect(archived.viewer.state).toBe("archived");

    const unreadable = [
      await fails(page(s.ana, `/${randomUUID()}`), 404, "skill_not_found"),
      await fails(page(s.ana, `/${leoSkill.skillId}`), 404, "skill_not_found"),
      await fails(page(s.mia, `/${canary.personal.skillId}`), 404, "skill_not_found"),
      await fails(page(s.sam, `/${canary.personal.skillId}`), 404, "skill_not_found"),
      await fails(page(s.ana, `/${oldPolicy.skillId}`), 404, "skill_not_found"),
      await fails(page(s.ana, "/not-a-uuid"), 404, "skill_not_found"),
      await fails(page(s.leo, `/${canary.company.skillId}`), 404, "skill_not_found"),
    ].map((b) => JSON.stringify(b));
    expect(new Set(unreadable).size).toBe(1);
  });

  it("filters skill history to versions that changed a file, respecting the same viewer and tenant", async () => {
    const list = (path: string) => page(s.ana, `/${kit.skillId}/versions?path=${encodeURIComponent(path)}`);
    expect(await ok(list("scripts/run.py"))).toMatchObject([{ seq: 1 }]);
    expect(await ok(list("SKILL.md"))).toMatchObject([{ seq: 2 }, { seq: 1 }]);
    expect(await ok(list("references/new.md"))).toMatchObject([{ seq: 2 }]);
    expect(await ok(list("not-here.md"))).toEqual([]);
    for (const who of [s.sam, s.mia, s.leo])
      await fails(page(who, `/${kit.skillId}/versions?path=SKILL.md`), 404, "skill_not_found");
  });

  it("versions, file tree and file content page at 256 KiB; binary files answer a download only", async () => {
    const versions = await ok(page(s.ana, `/${kit.skillId}/versions`));
    expect((versions as unknown as Json[]).map((v) => v.seq)).toEqual([2, 1]);
    const [v2, v1] = versions as unknown as Json[];
    expect(v2).toMatchObject({
      id: kitV2,
      version: "1.1.0",
      changelog: "Second pass",
      origin: "editor",
      author: { user: { id: s.anaId, name: "Ana Sales" }, agent: null },
      outsideContent: true,
      findings: { block: 0, warn: 2 },
      labels: ["stable"],
      fileCount: 4,
    });
    expect(v1).toMatchObject({ seq: 1, changelog: null, labels: [] });
    const teamVersions = (await ok(page(s.mia, `/${canary.team.skillId}/versions`))) as unknown as Json[];
    expect(teamVersions.map((v) => [v.seq, v.labels])).toEqual([
      [2, ["candidate"]],
      [1, ["stable"]],
    ]);
    expect(teamVersions[0]?.findings).toEqual({ block: 0, warn: 0 });

    const tree = await ok(page(s.ana, `/${kit.skillId}/versions/1/files`));
    expect(tree.source).toEqual({ kind: "version", seq: 1 });
    expect((tree.files as Json[]).map((f) => f.path)).toEqual([
      "SKILL.md",
      "assets/logo.bin",
      "references/big.md",
      "scripts/run.py",
      "notes.md",
    ]);
    for (const f of tree.files as Json[]) expect(f.change).toBe("none");
    expect((tree.files as Json[])[1]).toMatchObject({ kind: "binary", bytes: LOGO.byteLength });

    const big = await ok(page(s.ana, `/${kit.skillId}/versions/1/files/references/big.md`));
    expect(big).toMatchObject({
      path: "references/big.md",
      kind: "text",
      bytes: BIG.length,
      offset: 0,
      readOnly: true,
    });
    expect(big.text).toBe(BIG);
    expect(big.nextOffset).toBeUndefined();
    expect(big.downloadUrl).toBeUndefined();

    const logo = await ok(page(s.ana, `/${kit.skillId}/versions/1/files/assets/logo.bin`));
    expect(logo).toMatchObject({
      path: "assets/logo.bin",
      kind: "binary",
      bytes: LOGO.byteLength,
      readOnly: true,
    });
    expect(logo.text).toBeUndefined();
    expect(logo.downloadUrl).not.toContain("logo");
    const download = await fetch(logo.downloadUrl as string);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(Buffer.from(await download.arrayBuffer()).equals(Buffer.from(LOGO))).toBe(true);

    await fails(
      page(s.ana, `/${kit.skillId}/versions/1/files/references/missing.md`),
      404,
      "skill_not_found",
    );
    await fails(page(s.ana, `/${kit.skillId}/versions/1/files/..%2Fx`), 404, "skill_not_found");
    await fails(page(s.ana, `/${kit.skillId}/versions/7/files`), 404, "skill_not_found");
    await fails(page(s.ana, `/${kit.skillId}/versions/zero/files`), 404, "skill_not_found");
    await fails(page(s.mia, `/${kit.skillId}/versions/1/files/references/big.md`), 404, "skill_not_found");
    await fails(page(s.sam, `/${kit.skillId}/versions/1/files`), 404, "skill_not_found");

    // The working copy: none yet, so it is the stable tree; a reader who does not maintain the skill has none.
    const working = await ok(page(s.ana, `/${kit.skillId}/versions/working/files`));
    expect(working.source).toEqual({ kind: "working", baseSeq: 2 });
    expect((working.files as Json[]).map((f) => [f.path, f.change])).toEqual([
      ["SKILL.md", "none"],
      ["references/big.md", "none"],
      ["references/new.md", "none"],
      ["scripts/run.py", "none"],
    ]);
    await fails(page(s.mia, `/${canary.team.skillId}/versions/working/files`), 404, "skill_not_found");

    // Ana's own working copy overlays its base: changed, new and deleted files, readable and editable.
    const copy = await s.su.query(
      `insert into app.skill_working_copies (organization_id, skill_id, owner_user_id, base_version_id)
       values ($1, $2, $3, $4) returning id`,
      [s.orgA, kit.skillId, s.anaId, kitV2],
    );
    const wc = copy.rows[0].id as string;
    const draft = "A draft reference.\n";
    const sha = (t: string) => createHash("sha256").update(t).digest("hex");
    await s.su.query(
      `insert into app.skill_working_files
         (organization_id, working_copy_id, owner_user_id, path, change, kind, text, bytes, sha256)
       values ($1, $2, $3, 'SKILL.md', 'modified', 'text', $4, $5, $6),
              ($1, $2, $3, 'references/draft.md', 'added', 'text', $7, $8, $9)`,
      [
        s.orgA,
        wc,
        s.anaId,
        kitMd("Body three."),
        kitMd("Body three.").length,
        sha(kitMd("Body three.")),
        draft,
        draft.length,
        sha(draft),
      ],
    );
    await s.su.query(
      `insert into app.skill_working_files (organization_id, working_copy_id, owner_user_id, path, change)
       values ($1, $2, $3, 'references/big.md', 'deleted')`,
      [s.orgA, wc, s.anaId],
    );
    const overlaid = await ok(page(s.ana, `/${kit.skillId}/versions/working/files`));
    expect((overlaid.files as Json[]).map((f) => [f.path, f.change])).toEqual([
      ["SKILL.md", "changed"],
      ["references/big.md", "deleted"],
      ["references/draft.md", "new"],
      ["references/new.md", "none"],
      ["scripts/run.py", "none"],
    ]);
    const drafted = await ok(page(s.ana, `/${kit.skillId}/versions/working/files/references/draft.md`));
    expect(drafted).toMatchObject({ text: draft, readOnly: false });
    await fails(
      page(s.ana, `/${kit.skillId}/versions/working/files/references/big.md`),
      404,
      "skill_not_found",
    );
    const detail = await ok(page(s.ana, `/${kit.skillId}`));
    expect(detail.workingCopy).toEqual({ baseSeq: 2, changedFiles: 3 });
  });

  it("diff of two text versions", async () => {
    const diff = await ok(page(s.ana, `/${kit.skillId}/diff?from=1&to=2`));
    expect(diff.from).toEqual({ seq: 1, version: "1.0.0" });
    expect(diff.to).toEqual({ seq: 2, version: "1.1.0" });
    expect((diff.files as Json[]).map((f) => [f.path, f.status, f.kind])).toEqual([
      ["SKILL.md", "modified", "text"],
      ["assets/logo.bin", "removed", "binary"],
      ["notes.md", "removed", "text"],
      ["references/new.md", "added", "text"],
    ]);
    const [md, logo, notes, added] = diff.files as Json[];
    expect(md?.before).toContain("Body one.");
    expect(md?.after).toContain("Body two.");
    expect(logo).toEqual({
      path: "assets/logo.bin",
      status: "removed",
      kind: "binary",
      bytesBefore: LOGO.byteLength,
    });
    expect(notes?.before).toBe("Root notes.\n");
    expect(notes?.after).toBeUndefined();
    expect(added?.after).toBe("A new reference.\n");
    expect([diff.added, diff.modified, diff.removed]).toEqual([1, 1, 2]);

    const same = await ok(page(s.ana, `/${kit.skillId}/diff?from=2&to=2`));
    expect(same.files).toEqual([]);
    expect([same.added, same.modified, same.removed]).toEqual([0, 0, 0]);
    await fails(page(s.ana, `/${kit.skillId}/diff?from=1&to=9`), 404, "skill_not_found");
    await fails(page(s.mia, `/${kit.skillId}/diff?from=1&to=2`), 404, "skill_not_found");
  });

  it("GET /skills/builtin/about-ocw answers read-only facts; builtin/onboarding is 404", async () => {
    const about = await ok(page(s.ana, "/builtin/about-ocw"));
    expect(about.name).toBe("about-ocw");
    expect(about.title).toBe("About Tandem");
    expect(about.description.length).toBeGreaterThan(0);
    expect(about.files).toEqual(["SKILL.md", "where-to-find.md"]);
    expect(about.body).not.toMatch(/^---/);
    expect(Object.keys(about).sort()).toEqual(["body", "description", "files", "name", "title"]);

    const refusals = [
      await fails(page(s.ana, "/builtin/onboarding"), 404, "skill_not_found"),
      await fails(page(s.ana, "/builtin/nope"), 404, "skill_not_found"),
      await fails(page(s.ana, `/${randomUUID()}`), 404, "skill_not_found"),
    ].map((b) => JSON.stringify(b));
    expect(new Set(refusals).size).toBe(1);
  });
});

// ---------------------------------------------------------------- install acts (Task 3)

describe("install, channel, pin and uninstall (D-04, D-17, D-19; T-0727-11-T)", () => {
  const install = (c: TestClient, skillId: string, body: Json = {}) =>
    c.request("POST", `/api/v1/skills/${skillId}/install`, body) as Promise<Res>;
  const patch = (c: TestClient, skillId: string, body: Json) =>
    c.request("PATCH", `/api/v1/skills/${skillId}/install`, body) as Promise<Res>;
  const uninstall = (c: TestClient, skillId: string) =>
    c.request("DELETE", `/api/v1/skills/${skillId}/install`) as Promise<Res>;

  /** Every `skill.updated` frame so far, on any stream. */
  const frames = async () =>
    (
      await s.su.query(
        "select stream_id, payload from app.stream_events where type = 'skill.updated' order by created_at, stream_id, seq",
      )
    ).rows as Json[];
  /** The frames written since `before` (a `frames()` snapshot). */
  const newFrames = async (before: Json[]) => (await frames()).slice(before.length);
  const audits = async (action: string) =>
    (
      await s.su.query(
        "select metadata, user_id from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id",
        [s.orgA, action],
      )
    ).rows as Json[];
  const anaInstall = async (skillId: string) =>
    (
      await s.su.query(
        "select channel, pinned_version_id, mandatory from app.skill_installs where skill_id = $1 and subject = 'user' and subject_id = $2",
        [skillId, s.anaId],
      )
    ).rows as Json[];
  const effectiveFor = (userId: string) =>
    s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId }, (tx) =>
      effectiveSkillsForUser(tx, { userId }),
    );

  it("POST /skills/:id/install installs for Ana (stable), PATCH switches to candidate or pins a seq, DELETE uninstalls; a Required skill answers skill_mandatory; installing an unreadable skill answers skill_not_found; each act audited and pushes skill.updated on user:Ana only", async () => {
    const team = canary.team.skillId;
    const anaStream = `user:${s.anaId}`;

    // Install: one row, effective as `installed`, one audit row, one frame on Ana's own stream only.
    let before = await frames();
    let auditsBefore = (await audits("skill.installed")).length;
    const installed = await ok(install(s.ana, team));
    expect(installed).toMatchObject({ state: "installed", channel: "stable", canInstall: true });
    expect(await anaInstall(team)).toEqual([
      { channel: "stable", pinned_version_id: null, mandatory: false },
    ]);
    expect((await effectiveFor(s.anaId)).find((e) => e.skillId === team)?.reason).toBe("installed");
    const installAudit = (await audits("skill.installed")).slice(auditsBefore);
    expect(installAudit).toEqual([
      {
        user_id: s.anaId,
        metadata: { skillId: team, subject: "user", subjectId: s.anaId, channel: "stable", versionId: null },
      },
    ]);
    expect(await newFrames(before)).toEqual([{ stream_id: anaStream, payload: { skillId: team } }]);

    // Candidate channel, then a pin to version 1; each one audited `skill.pinned` and one frame.
    before = await frames();
    auditsBefore = (await audits("skill.pinned")).length;
    const candidate = await ok(patch(s.ana, team, { channel: "candidate", pinnedVersionId: null }));
    expect(candidate).toMatchObject({ state: "installed", channel: "candidate" });
    expect(await anaInstall(team)).toEqual([
      { channel: "candidate", pinned_version_id: null, mandatory: false },
    ]);
    const pinned = await ok(
      patch(s.ana, team, { channel: "stable", pinnedVersionId: canary.team.versionId }),
    );
    expect(pinned).toMatchObject({ channel: "stable", pinnedVersion: { seq: 1, version: "1.0.0" } });
    expect(await anaInstall(team)).toEqual([
      { channel: "stable", pinned_version_id: canary.team.versionId, mandatory: false },
    ]);
    expect((await audits("skill.pinned")).slice(auditsBefore).map((a) => a.metadata)).toEqual([
      { skillId: team, subject: "user", subjectId: s.anaId, channel: "candidate", versionId: null },
      {
        skillId: team,
        subject: "user",
        subjectId: s.anaId,
        channel: "stable",
        versionId: canary.team.versionId,
      },
    ]);
    expect(await newFrames(before)).toEqual([
      { stream_id: anaStream, payload: { skillId: team } },
      { stream_id: anaStream, payload: { skillId: team } },
    ]);

    // Nothing changes: no audit row, no frame. Refusals change nothing either.
    before = await frames();
    auditsBefore = (await audits("skill.pinned")).length;
    await ok(patch(s.ana, team, { channel: "stable", pinnedVersionId: canary.team.versionId }));
    await fails(
      patch(s.ana, team, { channel: "stable", pinnedVersionId: canary.company.versionId }),
      404,
      "skill_not_found",
    );
    await fails(
      patch(s.ana, canary.personal.skillId, { channel: "candidate", pinnedVersionId: null }),
      400,
      "skill_invalid",
    );
    await fails(install(s.ana, anaNotes.skillId, { channel: "candidate" }), 400, "skill_invalid");
    await fails(install(s.ana, team, { bogus: true }), 400);
    expect(await anaInstall(team)).toEqual([
      { channel: "stable", pinned_version_id: canary.team.versionId, mandatory: false },
    ]);
    expect(await anaInstall(anaNotes.skillId)).toEqual([]);
    expect((await audits("skill.pinned")).length).toBe(auditsBefore);
    expect(await newFrames(before)).toEqual([]);

    // Uninstall: the row goes, one audit row, one frame; a second one finds nothing.
    before = await frames();
    auditsBefore = (await audits("skill.uninstalled")).length;
    const removed = await ok(uninstall(s.ana, team));
    expect(removed).toMatchObject({ state: "none", canInstall: true });
    expect(await anaInstall(team)).toEqual([]);
    expect((await audits("skill.uninstalled")).slice(auditsBefore).map((a) => a.metadata)).toEqual([
      { skillId: team, subject: "user", subjectId: s.anaId },
    ]);
    await fails(uninstall(s.ana, team), 404, "skill_not_found");
    expect(await newFrames(before)).toEqual([{ stream_id: anaStream, payload: { skillId: team } }]);

    // The company requires the handbook: the person never installs, re-pins or uninstalls it herself.
    before = await frames();
    await fails(install(s.ana, handbook.skillId), 409, "skill_mandatory");
    await fails(
      patch(s.ana, handbook.skillId, { channel: "stable", pinnedVersionId: null }),
      409,
      "skill_mandatory",
    );
    await fails(uninstall(s.ana, handbook.skillId), 409, "skill_mandatory");
    expect(await anaInstall(handbook.skillId)).toEqual([]);

    // Unreadable is the one 404; archived is 409 for the people who still read it.
    const missing = [
      await fails(install(s.mia, canary.personal.skillId), 404, "skill_not_found"),
      await fails(install(s.sam, canary.personal.skillId), 404, "skill_not_found"),
      await fails(install(s.ana, oldPolicy.skillId), 404, "skill_not_found"),
      await fails(install(s.ana, randomUUID()), 404, "skill_not_found"),
      await fails(install(s.ana, "not-a-uuid"), 404, "skill_not_found"),
      await fails(install(s.leo, team), 404, "skill_not_found"),
      await fails(uninstall(s.mia, canary.personal.skillId), 404, "skill_not_found"),
    ].map((b) => JSON.stringify(b));
    expect(new Set(missing).size).toBe(1);
    await fails(install(s.sam, oldPolicy.skillId), 409, "skill_archived");
    const strangers = await s.su.query(
      "select count(*)::int as n from app.skill_installs where subject_id = any($1::uuid[])",
      [[s.leoId, s.samId]],
    );
    expect(strangers.rows[0].n).toBe(0);
    expect(
      (
        await s.su.query(
          "select count(*)::int as n from app.skill_installs where skill_id = $1 and subject = 'user' and subject_id = $2",
          [canary.personal.skillId, s.miaId],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(await newFrames(before)).toEqual([]);

    // The cap (D-08): with 50 own installs, the 51st answers skill_install_cap and writes nothing.
    const own = (
      await s.su.query(
        "select count(*)::int as n from app.skill_installs where subject = 'user' and subject_id = $1",
        [s.anaId],
      )
    ).rows[0].n as number;
    const bulk = (
      await s.su.query(
        "select id from app.skills where organization_id = $1 and name like 'zz-bulk-%' order by name limit $2",
        [s.orgA, STORE_SKILL_LIMITS.installs - own],
      )
    ).rows.map((r) => r.id as string);
    expect(bulk).toHaveLength(STORE_SKILL_LIMITS.installs - own);
    for (const id of bulk) {
      await s.su.query(
        `insert into app.skill_installs (organization_id, skill_id, subject, subject_id, channel, mandatory, installed_by)
         values ($1, $2, 'user', $3, 'stable', false, $3)`,
        [s.orgA, id, s.anaId],
      );
    }
    try {
      await fails(install(s.ana, team), 409, "skill_install_cap");
      expect(await anaInstall(team)).toEqual([]);
      expect(await newFrames(before)).toEqual([]);
    } finally {
      await s.su.query(
        "delete from app.skill_installs where subject_id = $1 and skill_id = any($2::uuid[])",
        [s.anaId, bulk],
      );
    }
  });

  it("a reader pins only a released version of a shared skill: the stable, the candidate or one a review approved; an unreleased, rejected or pending version answers skill_not_found and changes nothing, while a maintainer pins any of its versions (security review)", async () => {
    const company = canary.company;
    const sha = (t: string) => createHash("sha256").update(t).digest("hex");
    const version = async (seq: number) =>
      (
        await s.su.query(
          `insert into app.skill_versions
             (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id, origin,
              outside_content, scan, file_count, bytes)
           values ($1, $2, $3, $4, 'Pin test version.', $5, '{}'::jsonb, $6, 'editor', false, '[]'::jsonb, 0, 0)
           returning id`,
          [s.orgA, company.skillId, seq, `9.${seq}.0`, sha(`pin-${seq}-${randomUUID()}`), s.anaId],
        )
      ).rows[0].id as string;
    const review = (versionId: string, status: string) =>
      s.su.query(
        `insert into app.skill_reviews
           (organization_id, skill_id, version_id, kind, target_scope, manifest_sha256, status, requested_by, expires_at)
         select $1, $2, $3, 'promote', 'org', v.manifest_sha256, $4, $5, now() + interval '1 day'
           from app.skill_versions v where v.id = $3`,
        [s.orgA, company.skillId, versionId, status, s.anaId],
      );
    const finInstall = async () =>
      (
        await s.su.query(
          "select channel, pinned_version_id from app.skill_installs where skill_id = $1 and subject = 'user' and subject_id = $2",
          [company.skillId, finId],
        )
      ).rows as Json[];

    const unreleased = await version(50);
    const rejected = await version(51);
    const pending = await version(52);
    const approved = await version(53);
    const candidate = await version(54);
    await review(rejected, "rejected");
    await review(pending, "pending");
    await review(approved, "approved");
    await s.su.query("update app.skills set candidate_version_id = $1 where id = $2", [
      candidate,
      company.skillId,
    ]);
    try {
      // Fin reads the company skill but does not maintain it.
      for (const v of [unreleased, rejected, pending]) {
        await fails(install(fin, company.skillId, { pinnedVersionId: v }), 404, "skill_not_found");
      }
      expect(await finInstall()).toEqual([]);
      await ok(install(fin, company.skillId));
      for (const v of [unreleased, rejected, pending]) {
        await fails(
          patch(fin, company.skillId, { channel: "stable", pinnedVersionId: v }),
          404,
          "skill_not_found",
        );
      }
      expect(await finInstall()).toEqual([{ channel: "stable", pinned_version_id: null }]);
      for (const v of [company.versionId, approved, candidate]) {
        await ok(patch(fin, company.skillId, { channel: "stable", pinnedVersionId: v }));
        expect(await finInstall()).toEqual([{ channel: "stable", pinned_version_id: v }]);
      }
      // Ana maintains it (she published it): any of its versions.
      await ok(install(s.ana, company.skillId, { pinnedVersionId: unreleased }));
    } finally {
      await s.su.query("delete from app.skill_installs where skill_id = $1 and subject = 'user'", [
        company.skillId,
      ]);
      await s.su.query("update app.skills set candidate_version_id = null where id = $1", [company.skillId]);
      await s.su.query("delete from app.skill_reviews where skill_id = $1 and version_id = any($2::uuid[])", [
        company.skillId,
        [rejected, pending, approved],
      ]);
      await s.su.query("delete from app.skill_versions where skill_id = $1 and seq >= 50", [company.skillId]);
    }
  });
});

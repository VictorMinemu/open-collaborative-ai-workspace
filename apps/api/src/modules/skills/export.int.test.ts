import { createHash, randomUUID } from "node:crypto";
import { skillManifestSha256 } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestClient, WEB_ORIGIN } from "../../testing";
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
import { inflateEntry, readZipEntries } from "../assistant-import/zip-core.mjs";
import { putSkillObject, skillObjectKey } from "./index";

/**
 * 07.27-27 Task 2 (D-16, D-30, D-43; UI-SPEC R4 Usage and Access, § 2.9, § 2.10, § 8.6; T-0727-27-I): export, usage and
 * access on real PostgreSQL, Redis and Garage. Export reads only skills the viewer reads (any other id refuses the whole
 * request with the one 404) and writes the `npx skills` layout (`skills/<name>/…`) of the version she picks or runs;
 * usage answers counts only; access answers the skill's maintainers only.
 *
 * Personas (`startSkillsStack`): Sam (admin), Ana and Mia (Sales), Lia (lead of Sales; here also lead of Ops), Fin
 * (Finance, added here), Leo (organization B).
 */

let s: SkillsStack;
let canary: CanarySkills;
let fin: TestClient;
let finId: string;
let salesWest: string;
let ops: string;
/** Ana's personal skill: v1 (SKILL.md), v2 (SKILL.md + assets/logo.png), stable v2; shared with Mia, pinned by her to v1. */
let exported: SeededSkill;
let exportedV2: string;
/** Ana's second personal skill (one version), never shared. */
let second: SeededSkill;

const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const LOGO = new Uint8Array(3000).map((_, i) => (i * 7) % 253);
const md = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: ${name} for export tests.\n---\n\n${body}\n`;
const V1 = md("ana-export", "Version one.");
const V2 = md("ana-export", "Version two, with a logo.");

const req = (c: TestClient, method: string, path: string, body?: unknown) =>
  c.request(method, `/api/v1${path}`, body) as Promise<Res>;

/** A request whose answer is read as bytes (the ZIP), with the client's session. */
async function raw(
  c: TestClient,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; headers: Headers; bytes: Buffer }> {
  const headers: Record<string, string> = { origin: WEB_ORIGIN, cookie: c.cookieHeader };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${s.stack.baseUrl}/api/v1${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
}

/** Every file of a ZIP, by entry name. */
function unzip(bytes: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const entry of readZipEntries(bytes, { entries: 1000 })) {
    if (!entry.name.endsWith("/")) out.set(entry.name, inflateEntry(bytes, entry));
  }
  return out;
}

const audits = async (action: string) =>
  (
    await s.su.query(
      "select action, resource_id, user_id, metadata from app.audit_events where action = $1 order by occurred_at, id",
      [action],
    )
  ).rows as Json[];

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
  [fin, finId] = await join("fin-export@example.test", "Fin Finance");
  await seedMembership(s.su, { org, unitId: s.finance, userId: finId });
  salesWest = await seedUnit(s.su, { org, name: "Sales West", parentId: s.sales, createdBy: s.samId });
  ops = await seedUnit(s.su, { org, name: "Ops", createdBy: s.samId });
  await seedMembership(s.su, { org, unitId: ops, userId: s.liaId, role: "lead" });

  exported = await seedSkill(s.su, {
    org,
    ownerUserId: s.anaId,
    scope: "personal",
    name: "ana-export",
    files: [{ path: "SKILL.md", text: V1 }],
    install: { subject: "user", subjectId: s.anaId, mandatory: false },
  });
  // Version 2 with a binary in Garage.
  const encoder = new TextEncoder();
  const manifest = await skillManifestSha256([
    { path: "SKILL.md", bytes: encoder.encode(V2) },
    { path: "assets/logo.png", bytes: LOGO },
  ]);
  exportedV2 = (
    await s.su.query(
      `insert into app.skill_versions
         (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id, origin,
          outside_content, scan, file_count, bytes)
       values ($1, $2, 2, '1.1.0', 'Adds a logo.', $3, '{}'::jsonb, $4, 'editor', false, '[]'::jsonb, 2, $5)
       returning id`,
      [org, exported.skillId, manifest, s.anaId, encoder.encode(V2).byteLength + LOGO.byteLength],
    )
  ).rows[0].id as string;
  const logoKey = skillObjectKey(org, exported.skillId, sha(LOGO));
  await putSkillObject(s.stack.built.storage as NonNullable<typeof s.stack.built.storage>, logoKey, LOGO);
  await s.su.query(
    `insert into app.skill_files (organization_id, version_id, path, kind, text, object_key, bytes, sha256)
     values ($1, $2, 'SKILL.md', 'text', $3, null, $4, $5), ($1, $2, 'assets/logo.png', 'binary', null, $6, $7, $8)`,
    [org, exportedV2, V2, encoder.encode(V2).byteLength, sha(V2), logoKey, LOGO.byteLength, sha(LOGO)],
  );
  await s.su.query("update app.skills set stable_version_id = $1 where id = $2", [
    exportedV2,
    exported.skillId,
  ]);
  // Shared with Mia, who keeps version 1.
  await s.su.query(
    `insert into app.skill_shares (organization_id, skill_id, grantee_user_id, access, shared_by)
     values ($1, $2, $3, 'use', $4)`,
    [org, exported.skillId, s.miaId, s.anaId],
  );
  await s.su.query(
    `insert into app.skill_installs
       (organization_id, skill_id, subject, subject_id, channel, pinned_version_id, mandatory, installed_by)
     values ($1, $2, 'user', $3, 'stable', $4, false, $3)`,
    [org, exported.skillId, s.miaId, exported.versionId],
  );

  second = await seedSkill(s.su, {
    org,
    ownerUserId: s.anaId,
    scope: "personal",
    name: "ana-second",
    body: "The second skill.",
  });
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

// ---------------------------------------------------------------- export (D-30, § 8.6)

describe("export (D-30; T-0727-27-I)", () => {
  it("GET /skills/:id/export?seq= downloads skills/<name>/… with the selected version; POST /skills/export {ids} bundles a selection; an unreadable id is refused", async () => {
    const id = exported.skillId;
    const before = (await audits("skill.exported")).length;

    // Ana's running version (stable v2): SKILL.md and the logo, byte for byte.
    const whole = await raw(s.ana, "GET", `/skills/${id}/export`);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toBe("application/zip");
    expect(whole.headers.get("content-disposition")).toMatch(/^attachment; filename="ana-export\.zip"/u);
    expect(whole.headers.get("cache-control")).toBe("no-store");
    const files = unzip(whole.bytes);
    expect([...files.keys()]).toEqual(["skills/ana-export/SKILL.md", "skills/ana-export/assets/logo.png"]);
    expect(files.get("skills/ana-export/SKILL.md")?.toString("utf8")).toBe(V2);
    expect(Buffer.compare(files.get("skills/ana-export/assets/logo.png") as Buffer, Buffer.from(LOGO))).toBe(
      0,
    );

    // A chosen version.
    const one = unzip((await raw(s.ana, "GET", `/skills/${id}/export?seq=1`)).bytes);
    expect([...one.entries()].map(([k, v]) => [k, v.toString("utf8")])).toEqual([
      ["skills/ana-export/SKILL.md", V1],
    ]);
    // A version that does not exist is the one 404.
    const missing = await raw(s.ana, "GET", `/skills/${id}/export?seq=9`);
    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.bytes.toString("utf8")).error.code).toBe("skill_not_found");

    // Mia reads it through the share and keeps version 1: that is what she exports.
    const mias = unzip((await raw(s.mia, "GET", `/skills/${id}/export`)).bytes);
    expect(mias.get("skills/ana-export/SKILL.md")?.toString("utf8")).toBe(V1);
    expect(mias.has("skills/ana-export/assets/logo.png")).toBe(false);

    // A selection: one ZIP, one folder per skill.
    const both = await raw(s.ana, "POST", "/skills/export", { ids: [id, second.skillId] });
    expect(both.status).toBe(200);
    expect(both.headers.get("content-disposition")).toMatch(/^attachment; filename="skills\.zip"/u);
    expect([...unzip(both.bytes).keys()]).toEqual([
      "skills/ana-export/SKILL.md",
      "skills/ana-export/assets/logo.png",
      "skills/ana-second/SKILL.md",
    ]);

    // Mia reads one of the two: the whole request is refused, nothing is written.
    const refused = await raw(s.mia, "POST", "/skills/export", { ids: [id, second.skillId] });
    expect(refused.status).toBe(404);
    expect(JSON.parse(refused.bytes.toString("utf8")).error.code).toBe("skill_not_found");
    expect(refused.headers.get("content-type")).not.toBe("application/zip");
    // Another organization's admin, an id that is no skill, and a malformed id: the same 404.
    await fails(req(s.leo, "GET", `/skills/${id}/export`), 404, "skill_not_found");
    await fails(req(s.leo, "POST", "/skills/export", { ids: [id] }), 404, "skill_not_found");
    await fails(req(s.ana, "POST", "/skills/export", { ids: [randomUUID()] }), 404, "skill_not_found");
    await fails(req(s.ana, "GET", "/skills/not-a-skill/export"), 404, "skill_not_found");
    // 51 ids, none, or one twice: the request is invalid.
    const many = Array.from({ length: 51 }, () => randomUUID());
    await fails(req(s.ana, "POST", "/skills/export", { ids: many }), 400);
    await fails(req(s.ana, "POST", "/skills/export", { ids: [] }), 400);
    await fails(req(s.ana, "POST", "/skills/export", { ids: [id, id] }), 400);

    // Audited with ids only: four exports succeeded (Ana's three and Mia's one).
    const rows = (await audits("skill.exported")).slice(before);
    expect(rows.map((r) => [r.user_id, r.metadata])).toEqual([
      [s.anaId, { skillIds: [id], count: 1 }],
      [s.anaId, { skillIds: [id], count: 1 }],
      [s.miaId, { skillIds: [id], count: 1 }],
      [s.anaId, { skillIds: [id, second.skillId], count: 2 }],
    ]);
  });

  it("a selection over the export size cap is refused skill_invalid before any object is read", async () => {
    const big = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "personal",
      name: "ana-big",
    });
    // A version recorded at 51 MiB (versions are immutable, so a new one) with no object behind it: the recorded size
    // alone decides, so the refusal comes before any read (a read would fail on the missing object instead).
    const huge = (
      await s.su.query(
        `insert into app.skill_versions
           (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id, origin,
            outside_content, scan, file_count, bytes)
         values ($1, $2, 2, '2.0.0', 'Very large.', $3, '{}'::jsonb, $4, 'editor', false, '[]'::jsonb, 1, $5)
         returning id`,
        [s.orgA, big.skillId, sha("ana-big-huge"), s.anaId, 51 * 1024 * 1024],
      )
    ).rows[0].id as string;
    await s.su.query("update app.skills set stable_version_id = $1 where id = $2", [huge, big.skillId]);
    await fails(req(s.ana, "GET", `/skills/${big.skillId}/export`), 400, "skill_invalid");
    await fails(
      req(s.ana, "POST", "/skills/export", { ids: [second.skillId, big.skillId] }),
      400,
      "skill_invalid",
    );
  });

  it("team and company skills export for every reader, under their own name", async () => {
    const team = unzip((await raw(s.mia, "GET", `/skills/${canary.team.skillId}/export`)).bytes);
    expect([...team.keys()]).toEqual(["skills/canary-team/SKILL.md"]);
    const company = await raw(fin, "GET", `/skills/${canary.company.skillId}/export`);
    expect(company.status).toBe(200);
    expect([...unzip(company.bytes).keys()]).toEqual(["skills/canary-company/SKILL.md"]);
    // Fin is not in Sales: the team skill is not hers to export.
    await fails(req(fin, "GET", `/skills/${canary.team.skillId}/export`), 404, "skill_not_found");
  });
});

// ---------------------------------------------------------------- usage (D-16, U-26)

describe("usage (D-16)", () => {
  it("usage answers 30-day counts per surface and installs, no per-person numbers", async () => {
    const usage = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "org",
      name: "usage-skill",
    });
    const org = s.orgA;
    const use = (surface: string, daysAgo: number, userId: string | null, agentId: string | null) =>
      s.su.query(
        `insert into app.skill_uses (organization_id, skill_id, version_id, surface, user_id, agent_id, at)
         values ($1, $2, $3, $4, $5, $6, now() - ($7 || ' days')::interval)`,
        [org, usage.skillId, usage.versionId, surface, userId, agentId, String(daysAgo)],
      );
    const bot = randomUUID();
    for (let i = 0; i < 3; i++) await use("bot", 1 + i, null, bot);
    await use("work_zone", 2, s.anaId, null);
    await use("work_zone", 29, s.miaId, null);
    await use("ai_chat", 0, s.liaId, null);
    await use("bot", 40, null, bot);
    for (const userId of [s.anaId, s.miaId, s.liaId, finId]) {
      await s.su.query(
        `insert into app.skill_installs (organization_id, skill_id, subject, subject_id, channel, mandatory, installed_by)
         values ($1, $2, 'user', $3, 'stable', false, $3)`,
        [org, usage.skillId, userId],
      );
    }
    await s.su.query(
      `insert into app.skill_installs (organization_id, skill_id, subject, subject_id, channel, mandatory, installed_by)
       values ($1, $2, 'agent', $3, 'stable', false, $4), ($1, $2, 'unit', $5, 'stable', true, $4)`,
      [org, usage.skillId, bot, s.samId, s.sales],
    );

    // Fin reads the company skill (she is no maintainer and not covered by the Sales rule).
    const body = await ok(req(fin, "GET", `/skills/${usage.skillId}/usage`));
    expect(body).toEqual({
      days: 30,
      uses: { bot: 3, work_zone: 2, ai_chat: 1 },
      installedBy: 4,
      installedOnBots: 1,
      // Sales' active members (Ana, Mia, Lia).
      requiredFor: 3,
    });
    const text = JSON.stringify(body);
    for (const id of [s.anaId, s.miaId, s.liaId, finId, bot, s.sales]) expect(text).not.toContain(id);

    // A non-reader: the one 404.
    await fails(req(s.mia, "GET", `/skills/${second.skillId}/usage`), 404, "skill_not_found");
    await fails(req(fin, "GET", `/skills/${canary.team.skillId}/usage`), 404, "skill_not_found");
    await fails(req(s.leo, "GET", `/skills/${usage.skillId}/usage`), 404, "skill_not_found");
    // Ana's own personal skill answers her its counts.
    expect(await ok(req(s.ana, "GET", `/skills/${second.skillId}/usage`))).toMatchObject({
      uses: { bot: 0, work_zone: 0, ai_chat: 0 },
      installedBy: 0,
      installedOnBots: 0,
      requiredFor: 0,
    });
  });
});

// ---------------------------------------------------------------- access (D-05, D-18, D-19, D-26)

describe("access (D-05, D-18, D-19, D-26)", () => {
  it("access answers maintainers only: grants, rules, publish and enforce targets with their reviewers", async () => {
    // Ana's personal skill: her grant to Mia (installed), no rules; Ana leads nothing, so no publish target.
    const anas = await ok(req(s.ana, "GET", `/skills/${exported.skillId}/access`));
    expect(anas.scope).toEqual({ kind: "personal" });
    expect(anas.published).toBeNull();
    expect(anas.grants).toHaveLength(1);
    expect(anas.grants[0]).toMatchObject({ kind: "user", grantee: { id: s.miaId }, level: "use" });
    expect(anas.rules).toEqual([]);
    expect(anas.publishTargets).toEqual({ org: false, units: [] });
    expect(anas.enforceTargets).toEqual({ org: false, units: [] });
    expect(anas.reviewers).toBe(0);

    // Lia's own personal skill: she may publish to the units she leads (and below), each with who may review there.
    const lias = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.liaId,
      scope: "personal",
      name: "lia-own",
    });
    const liaAccess = await ok(req(s.lia, "GET", `/skills/${lias.skillId}/access`));
    expect(liaAccess.publishTargets.org).toBe(false);
    const byId = new Map((liaAccess.publishTargets.units as Json[]).map((u) => [u.id, u]));
    expect([...byId.keys()].sort()).toEqual([ops, s.sales, salesWest].sort());
    // Sales: Lia (its lead) and Sam (an admin) may review; neither is alone.
    expect(byId.get(s.sales)).toMatchObject({ name: "Sales", kind: "team", reviewers: 2, selfOnly: false });
    expect(byId.has(s.finance)).toBe(false);

    // Sam's own personal skill: the company too, where only he (the one admin) reviews.
    const sams = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "personal",
      name: "sam-own",
    });
    const samAccess = await ok(req(s.sam, "GET", `/skills/${sams.skillId}/access`));
    expect(samAccess.publishTargets).toMatchObject({ org: true, orgReviewers: 1, orgSelfOnly: true });
    expect((samAccess.publishTargets.units as Json[]).map((u) => u.id)).toContain(s.finance);

    // canary-team, published to Sales by Ana: Lia sees its rule (she may change it), the units she may require it in
    // (Sales and Sales West read it; Ops does not), never the company; two people may review a promote.
    await s.su.query(
      `insert into app.skill_reviews
         (organization_id, skill_id, version_id, kind, target_scope, target_unit_id, manifest_sha256, status,
          requested_by, decided_by, decided_at, expires_at)
       values ($1, $2, $3, 'publish', 'unit', $4, $5, 'approved', $6, $7, now(), now() + interval '14 days')`,
      [
        s.orgA,
        canary.team.skillId,
        canary.team.versionId,
        s.sales,
        canary.team.manifestSha256,
        s.anaId,
        s.liaId,
      ],
    );
    const team = await ok(req(s.lia, "GET", `/skills/${canary.team.skillId}/access`));
    expect(team.scope).toMatchObject({ kind: "team", unitId: s.sales, unitName: "Sales" });
    expect(team.published).toMatchObject({ by: { id: s.anaId, name: "Ana Sales" } });
    expect(team.grants).toEqual([]);
    expect(team.rules).toHaveLength(1);
    expect(team.rules[0]).toMatchObject({
      id: canary.team.installId,
      target: { kind: "unit", unitId: s.sales },
      canChange: true,
    });
    expect(team.publishTargets).toEqual({ org: false, units: [] });
    expect(team.enforceTargets.org).toBe(false);
    const enforce = new Map((team.enforceTargets.units as Json[]).map((u) => [u.id, u.readable]));
    expect(Object.fromEntries(enforce)).toEqual({ [s.sales]: true, [salesWest]: true, [ops]: false });
    expect(team.reviewers).toBe(2);
    expect(team.reviewersSelfOnly).toBe(false);

    // Sam on the company skill: the company is a target; every unit reads a company skill.
    const company = await ok(req(s.sam, "GET", `/skills/${canary.company.skillId}/access`));
    expect(company.enforceTargets.org).toBe(true);
    expect((company.enforceTargets.units as Json[]).every((u) => u.readable === true)).toBe(true);
    expect(company.reviewers).toBe(1);
    expect(company.reviewersSelfOnly).toBe(true);

    // A reader who does not maintain: 403; a non-reader: the one 404.
    await fails(req(s.mia, "GET", `/skills/${canary.team.skillId}/access`), 403, "skill_not_maintainer");
    await fails(req(s.mia, "GET", `/skills/${exported.skillId}/access`), 403, "skill_not_maintainer");
    await fails(req(fin, "GET", `/skills/${canary.team.skillId}/access`), 404, "skill_not_found");
    await fails(req(s.sam, "GET", `/skills/${exported.skillId}/access`), 404, "skill_not_found");
    await fails(req(s.leo, "GET", `/skills/${canary.company.skillId}/access`), 404, "skill_not_found");
  });
});

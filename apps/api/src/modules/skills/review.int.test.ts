import { createHash, randomUUID } from "node:crypto";
import { skillManifestSha256 } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  type CanarySkills,
  fails,
  type Json,
  ok,
  type Res,
  type SkillsStack,
  seedCanarySkills,
  seedMembership,
  seedSkill,
  seedUnit,
  skillMd,
  startSkillsStack,
  syncCatalogFor,
} from "../../testing-skills";
import { effectiveSkillsForUser } from "./access";

/**
 * 07.27-17 (D-04, D-05, D-26, D-27, D-28, D-35, D-36, D-45, D-58; T-0727-17-T, -E, -I, -T2, -R): publishing a personal
 * skill to a team, the company or a project, and promoting a candidate to stable, only through a review decided by
 * someone with the right, bound to the version's manifest, one use. On real PostgreSQL and Redis, through the HTTP
 * routes.
 *
 * Personas (`startSkillsStack`): organization A: Sam (admin), Ana and Mia (members of Sales), Lia (lead of Sales, not of
 * Finance); project Atlas under Sales, created by Ana, Ana and Mia its members. Organization B: Leo, its only admin.
 */

let s: SkillsStack;
let canary: CanarySkills;
let atlas: string;

// A fake credential assembled at runtime so secret scanners do not flag this file (the skill-scan.test.ts way).
const FAKE_KEY = ["sk-", "ant-api03-", "abcdefghijklmnopqrstuvwxyz0123"].join("");

const publish = (as: TestClient, skillId: string, target: Json, seq = 1) =>
  as.request("POST", `/api/v1/skills/${skillId}/publish`, { target, seq }) as Promise<Res>;
const decide = (as: TestClient, reviewId: string, body: Json) =>
  as.request("POST", `/api/v1/skill-reviews/${reviewId}/decision`, body) as Promise<Res>;
const header = (as: TestClient, reviewId: string) =>
  as.request("GET", `/api/v1/skill-reviews/${reviewId}`) as Promise<Res>;
const promote = (as: TestClient, skillId: string, seq: number) =>
  as.request("POST", `/api/v1/skills/${skillId}/promote`, { seq }) as Promise<Res>;

const one = async (q: string, params: unknown[]) => (await s.su.query(q, params)).rows[0] as Json | undefined;
const all = async (q: string, params: unknown[]) => (await s.su.query(q, params)).rows as Json[];
const skillRow = (id: string) => one("select * from app.skills where id = $1", [id]);
const reviewRow = (id: string) => one("select * from app.skill_reviews where id = $1", [id]);
const reviewsOf = (skillId: string) =>
  all("select * from app.skill_reviews where skill_id = $1 order by created_at", [skillId]);
const requestsFor = (reviewId: string) =>
  all("select * from app.approval_requests where resource_id = $1 order by created_at", [reviewId]);
const versionsOf = (skillId: string) =>
  all("select id, seq, manifest_sha256 from app.skill_versions where skill_id = $1 order by seq", [skillId]);
const noticesOf = (userId: string, kind: string) =>
  all("select * from app.notices where user_id = $1 and kind = $2 order by created_at", [userId, kind]);
const userEvents = async (userId: string, type: string) =>
  (
    await all("select payload from app.stream_events where stream_id = $1 and type = $2 order by seq", [
      `user:${userId}`,
      type,
    ])
  ).map((r) => r.payload as Json);
const auditOf = (resourceId: string, actions: string[]) =>
  all(
    `select action, resource_id, user_id, metadata from app.audit_events
      where action = any($1) and (resource_id = $2 or metadata->>'reviewId' = $2 or metadata->>'skillId' = $2)
      order by occurred_at`,
    [actions, resourceId],
  );
const expireJobs = (reviewId: string) =>
  all(
    "select data, start_after, singleton_key from pgboss.job where name = 'skill_review.expire' and singleton_key = $1",
    [reviewId],
  );

/** `fn` in a tenant transaction of organization A (or `org`) as `userId`. */
const as = <T>(userId: string | null, fn: (tx: Tx) => Promise<T>, org?: string) =>
  s.stack.built.core.db.withTenant({ organizationId: org ?? s.orgA, userId }, fn);

/** A personal skill of `owner` (organization A unless `org`), one clean version. */
const personal = (owner: string, name: string, extra: Partial<Parameters<typeof seedSkill>[1]> = {}) =>
  seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: owner,
    scope: "personal",
    name,
    title: `Title ${name}`,
    ...extra,
  });

/**
 * One more version of a skill (`seq`, semver `1.<seq-1>.0`), written through the superuser client; `candidate` points the
 * skill's candidate at it. Returns its id and manifest.
 */
async function seedVersion(
  skillId: string,
  p: { seq: number; body: string; candidate?: boolean; outsideContent?: boolean },
): Promise<{ versionId: string; manifestSha256: string }> {
  const skill = (await skillRow(skillId)) as Json;
  const text = skillMd({ name: skill.name, description: `Version ${p.seq} of ${skill.name}.`, body: p.body });
  const bytes = new TextEncoder().encode(text);
  const manifestSha256 = await skillManifestSha256([{ path: "SKILL.md", bytes }]);
  const versionId = (
    await s.su.query(
      `insert into app.skill_versions
         (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id, origin,
          outside_content, scan, file_count, bytes)
       values ($1, $2, $3, $4, 'A newer version', $5, $6::jsonb, $7, 'editor', $8, '[]'::jsonb, 1, $9) returning id`,
      [
        skill.organization_id,
        skillId,
        p.seq,
        `1.${p.seq - 1}.0`,
        manifestSha256,
        JSON.stringify({ name: skill.name, description: `Version ${p.seq} of ${skill.name}.` }),
        skill.owner_user_id,
        p.outsideContent ?? false,
        bytes.byteLength,
      ],
    )
  ).rows[0].id as string;
  await s.su.query(
    `insert into app.skill_files (organization_id, version_id, path, kind, text, object_key, bytes, sha256)
     values ($1, $2, 'SKILL.md', 'text', $3, null, $4, $5)`,
    [
      skill.organization_id,
      versionId,
      text,
      bytes.byteLength,
      createHash("sha256").update(bytes).digest("hex"),
    ],
  );
  if (p.candidate) {
    await s.su.query("update app.skills set candidate_version_id = $1 where id = $2", [versionId, skillId]);
  }
  return { versionId, manifestSha256 };
}

beforeAll(async () => {
  s = await startSkillsStack();
  canary = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
  atlas = await seedUnit(s.su, {
    org: s.orgA,
    name: "Atlas",
    kind: "project",
    parentId: s.sales,
    createdBy: s.anaId,
  });
  await seedMembership(s.su, { org: s.orgA, unitId: atlas, userId: s.anaId });
  await seedMembership(s.su, { org: s.orgA, unitId: atlas, userId: s.miaId });
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("publishing a personal skill through a review (D-26, D-27)", () => {
  it("Ana publishes canary-personal to Sales: one skill_reviews row, one skill.publish approval request and one skill.review_requested notice for Lia; Lia approves with the manifest sha: the skill's scope is Sales, versions and owner kept, audited skill.publish_requested and skill.reviewed", async () => {
    const skillId = canary.personal.skillId;
    const versionsBefore = await versionsOf(skillId);
    const started = await ok(publish(s.ana, skillId, { kind: "unit", unitId: s.sales }));
    expect(started).toEqual({ reviewId: expect.any(String), selfReview: false });
    const reviewId = started.reviewId as string;

    const reviews = await reviewsOf(skillId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      id: reviewId,
      kind: "publish",
      status: "pending",
      target_scope: "unit",
      target_unit_id: s.sales,
      version_id: canary.personal.versionId,
      manifest_sha256: canary.personal.manifestSha256,
      requested_by: s.anaId,
      decided_by: null,
    });
    const expiresIn = new Date(reviews[0]?.expires_at).getTime() - Date.now();
    expect(expiresIn).toBeGreaterThan(13.9 * 24 * 3600_000);
    expect(expiresIn).toBeLessThanOrEqual(14 * 24 * 3600_000);

    const requests = await requestsFor(reviewId);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      kind: "skill.publish",
      status: "pending",
      resource_type: "skill_review",
      requested_for_user_id: s.anaId,
      requested_by_agent_id: null,
    });
    expect(reviews[0]?.approval_request_id).toBe(requests[0]?.id);

    // The 14-day expiry, on time, ids only.
    const jobs = await expireJobs(reviewId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toEqual({ organizationId: s.orgA });
    expect(
      Math.abs(new Date(jobs[0]?.start_after).getTime() - new Date(reviews[0]?.expires_at).getTime()),
    ).toBeLessThan(2_000);

    // The people with skill.publish on Sales hear it (Lia, its lead; Sam, an admin); the author does not.
    for (const reviewer of [s.liaId, s.samId]) {
      const notices = await noticesOf(reviewer, "skill.review_requested");
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        link_kind: "skill_review",
        link_ref_id: reviewId,
        title: "Ana Sales asked you to review «canary-personal» 1.0.0",
        body: "To publish to Sales.",
      });
    }
    expect(await noticesOf(s.anaId, "skill.review_requested")).toHaveLength(0);
    expect(await noticesOf(s.miaId, "skill.review_requested")).toHaveLength(0);
    expect(await userEvents(s.anaId, "skill_review.updated")).toContainEqual({ reviewId, skillId });

    const requested = await auditOf(reviewId, ["skill.publish_requested"]);
    expect(requested).toHaveLength(1);
    expect(requested[0]?.metadata).toEqual({
      skillId,
      reviewId,
      versionId: canary.personal.versionId,
      targetScope: "unit",
      unitId: s.sales,
      kind: "publish",
    });

    // Lia reads the header and approves with the manifest sha.
    const shown = await ok(header(s.lia, reviewId));
    expect(shown).toMatchObject({
      id: reviewId,
      skillId,
      title: "canary-personal",
      name: "canary-personal",
      version: { seq: 1, version: "1.0.0" },
      kind: "publish",
      target: { kind: "unit", id: s.sales, name: "Sales" },
      requestedBy: { id: s.anaId, name: "Ana Sales" },
      status: "pending",
      selfReview: false,
      mayDecide: true,
      manifestSha: canary.personal.manifestSha256,
    });
    // 07.27-32: a decider reads the pending version's details (its one file, no script).
    expect(shown.details).toMatchObject({ hasScripts: false, files: [{ path: "SKILL.md", kind: "text" }] });
    expect(shown.decision).toBeUndefined();

    const decided = await ok(
      decide(s.lia, reviewId, { outcome: "approve", readScripts: true, manifestSha: shown.manifestSha }),
    );
    expect(decided).toMatchObject({
      id: reviewId,
      status: "approved",
      decision: { by: { id: s.liaId }, outcome: "approve", selfReviewed: false },
    });

    const skill = await skillRow(skillId);
    expect(skill).toMatchObject({
      scope: "unit",
      scope_unit_id: s.sales,
      owner_user_id: s.anaId,
      stable_version_id: canary.personal.versionId,
      state: "active",
    });
    expect(await versionsOf(skillId)).toEqual(versionsBefore);
    expect(await reviewRow(reviewId)).toMatchObject({
      status: "approved",
      decided_by: s.liaId,
      self_reviewed: false,
      read_scripts: true,
    });
    expect((await requestsFor(reviewId))[0]).toMatchObject({ status: "applied", decided_by: s.liaId });

    const reviewed = await auditOf(reviewId, ["skill.reviewed"]);
    expect(reviewed).toHaveLength(1);
    expect(reviewed[0]?.metadata).toEqual({ skillId, reviewId, outcome: "approved", selfReviewed: false });
    const approvalAudit = await auditOf((requests[0] as Json).id, ["approval.decided"]);
    expect(approvalAudit).toHaveLength(1);
    expect(approvalAudit[0]?.metadata).toMatchObject({ kind: "skill.publish", outcome: "approved" });

    const toAuthor = await noticesOf(s.anaId, "skill.review_decided");
    expect(toAuthor).toHaveLength(1);
    expect(toAuthor[0]).toMatchObject({
      link_kind: "skill",
      link_ref_id: skillId,
      title: "«canary-personal» 1.0.0 was published to Sales",
    });
    expect(await userEvents(s.anaId, "skill_review.updated")).toEqual([
      { reviewId, skillId },
      { reviewId, skillId },
    ]);
    expect(await userEvents(s.anaId, "skill.updated")).toContainEqual({ skillId });
    expect(await userEvents(s.liaId, "skill_review.updated")).toContainEqual({ reviewId, skillId });

    // Ids only: no name, title or path in any of the review's audit rows.
    const text = JSON.stringify(await auditOf(reviewId, ["skill.publish_requested", "skill.reviewed"]));
    expect(text).not.toContain("canary-personal");
    expect(text).not.toContain("SKILL.md");
  });

  it("a decision with another manifest sha is refused and nothing changes", async () => {
    const skill = await personal(s.anaId, "stale-check");
    const { reviewId } = await ok(publish(s.ana, skill.skillId, { kind: "unit", unitId: s.sales }));
    const auditBefore = await auditOf(reviewId, ["skill.reviewed", "approval.decided"]);
    const other = "a".repeat(64);
    expect(other).not.toBe(skill.manifestSha256);
    await fails(
      decide(s.lia, reviewId, { outcome: "approve", manifestSha: other }),
      409,
      "skill_review_stale",
    );
    expect(await reviewRow(reviewId)).toMatchObject({
      status: "pending",
      decided_by: null,
      read_scripts: false,
    });
    expect(await skillRow(skill.skillId)).toMatchObject({ scope: "personal", scope_unit_id: null });
    expect((await requestsFor(reviewId))[0]).toMatchObject({ status: "pending" });
    expect(await auditOf(reviewId, ["skill.reviewed", "approval.decided"])).toEqual(auditBefore);
  });

  it("a second decision is refused (one-use)", async () => {
    const skill = await personal(s.anaId, "one-use");
    const { reviewId } = await ok(publish(s.ana, skill.skillId, { kind: "unit", unitId: s.sales }));
    await ok(decide(s.lia, reviewId, { outcome: "approve", manifestSha: skill.manifestSha256 }));
    const after = await skillRow(skill.skillId);
    for (const [who, outcome] of [
      [s.lia, "approve"],
      [s.lia, "reject"],
      [s.sam, "reject"],
    ] as const) {
      await fails(
        decide(who, reviewId, {
          outcome,
          manifestSha: skill.manifestSha256,
          ...(outcome === "reject" ? { reason: "Changed my mind" } : {}),
        }),
        409,
        "skill_review_decided",
      );
    }
    expect(await skillRow(skill.skillId)).toEqual(after);
    expect(await reviewRow(reviewId)).toMatchObject({ status: "approved", decided_by: s.liaId });
    expect(await auditOf(reviewId, ["skill.reviewed"])).toHaveLength(1);
  });

  it("a rejection keeps the skill personal and tells the author", async () => {
    const skill = await personal(s.anaId, "to-reject");
    const { reviewId } = await ok(publish(s.ana, skill.skillId, { kind: "unit", unitId: s.sales }));
    const shown = await ok(
      decide(s.lia, reviewId, {
        outcome: "reject",
        reason: "Not for Sales yet",
        manifestSha: skill.manifestSha256,
      }),
    );
    expect(shown).toMatchObject({ status: "rejected", decision: { outcome: "reject", by: { id: s.liaId } } });
    expect(await skillRow(skill.skillId)).toMatchObject({ scope: "personal", scope_unit_id: null });
    expect(await reviewRow(reviewId)).toMatchObject({ status: "rejected", decided_by: s.liaId });
    expect((await requestsFor(reviewId))[0]).toMatchObject({ status: "denied" });
    const reviewed = await auditOf(reviewId, ["skill.reviewed"]);
    expect(reviewed.map((r) => r.metadata)).toEqual([
      { skillId: skill.skillId, reviewId, outcome: "rejected", selfReviewed: false },
    ]);
    const told = (await noticesOf(s.anaId, "skill.review_decided")).filter((n) =>
      n.dedupe_key?.includes(reviewId),
    );
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      title: "Lia Lead didn't approve «Title to-reject» 1.0.0",
      link_kind: "skill",
      link_ref_id: skill.skillId,
    });
    // The skill can be sent for review again once the last one is decided.
    await ok(publish(s.ana, skill.skillId, { kind: "unit", unitId: s.sales }));
  });

  it("a version with a blocking finding or outside content cannot be published", async () => {
    const blocked = await personal(s.anaId, "has-secret", {
      files: [
        {
          path: "SKILL.md",
          text: skillMd({
            name: "has-secret",
            description: "Leaks a key.",
            body: `Line one\nkey ${FAKE_KEY}\n`,
          }),
        },
      ],
    });
    const flagged = await personal(s.anaId, "flagged-one", { outsideContent: true });
    const noticesBefore = (await all("select count(*)::int as n from app.notices", []))[0]?.n;

    const refusal = await fails(
      publish(s.ana, blocked.skillId, { kind: "unit", unitId: s.sales }),
      422,
      "skill_blocked",
    );
    const details = refusal.error.details as Json[];
    expect(details.length).toBeGreaterThan(0);
    // Codes, paths and lines only: never a severity, a count or the matched text.
    for (const d of details)
      for (const key of Object.keys(d)) expect(["code", "path", "line"]).toContain(key);
    expect(details).toContainEqual({ code: "secret", path: "SKILL.md", line: expect.any(Number) });
    expect(JSON.stringify(refusal)).not.toContain(FAKE_KEY);

    await fails(publish(s.ana, flagged.skillId, { kind: "org" }), 409, "skill_outside_content");

    for (const skill of [blocked, flagged]) {
      expect(await reviewsOf(skill.skillId)).toEqual([]);
      expect(await skillRow(skill.skillId)).toMatchObject({ scope: "personal" });
    }
    expect((await all("select count(*)::int as n from app.notices", []))[0]?.n).toBe(noticesBefore);
    expect(
      await all(
        "select id from app.approval_requests where kind = 'skill.publish' and resource_id not in (select id from app.skill_reviews)",
        [],
      ),
    ).toEqual([]);
  });
});

describe("who decides (D-10, D-27, D-45, D-58; T-0727-17-E)", () => {
  it("Mia (no skill.publish) cannot decide; Sam (skill.manage) can", async () => {
    const skill = await personal(s.anaId, "for-finance");
    const { reviewId, selfReview } = await ok(
      publish(s.ana, skill.skillId, { kind: "unit", unitId: s.finance }),
    );
    expect(selfReview).toBe(false);
    const body = { outcome: "approve", manifestSha: skill.manifestSha256 };

    // Mia holds no right anywhere: the review does not exist for her.
    await fails(header(s.mia, reviewId), 404, "skill_not_found");
    await fails(decide(s.mia, reviewId, body), 404, "skill_not_found");
    // Lia leads Sales, not Finance: not hers either, and it is not in her pending approvals.
    await fails(header(s.lia, reviewId), 404, "skill_not_found");
    await fails(decide(s.lia, reviewId, body), 404, "skill_not_found");
    const liaPending = await as(s.liaId, (tx) =>
      s.stack.built.approvals.pendingForViewer(tx, s.liaId, { limit: 100 }),
    );
    const requestId = (await requestsFor(reviewId))[0]?.id as string;
    expect(liaPending.items.map((i) => i.summary.id)).not.toContain(requestId);
    expect(await noticesOf(s.liaId, "skill.review_requested")).not.toContainEqual(
      expect.objectContaining({ link_ref_id: reviewId }),
    );
    // Sam (an admin: skill.publish everywhere, skill.manage) sees it pending and decides it.
    const samPending = await as(s.samId, (tx) =>
      s.stack.built.approvals.pendingForViewer(tx, s.samId, { limit: 100 }),
    );
    const item = samPending.items.find((i) => i.summary.id === requestId);
    expect(item?.summary.headline).toMatchObject({ title: "Publish «Title for-finance» 1.0.0 to Finance" });
    expect(await ok(header(s.sam, reviewId))).toMatchObject({ mayDecide: true, target: { name: "Finance" } });
    await ok(decide(s.sam, reviewId, body));
    expect(await skillRow(skill.skillId)).toMatchObject({ scope: "unit", scope_unit_id: s.finance });
    // The author still reads her review, and cannot decide it.
    expect(await ok(header(s.ana, reviewId))).toMatchObject({ status: "approved", mayDecide: false });
  });

  it("Ana alone with the right reviews her own version, recorded self_reviewed", async () => {
    // Leo is the only admin (the only person with skill.publish or skill.manage) of organization B.
    const skill = await seedSkill(s.su, {
      org: s.orgB,
      ownerUserId: s.leoId,
      scope: "personal",
      name: "leo-solo",
      title: "Leo solo",
    });
    const started = await ok(publish(s.leo, skill.skillId, { kind: "org" }));
    expect(started.selfReview).toBe(true);
    const reviewId = started.reviewId as string;
    expect(await noticesOf(s.leoId, "skill.review_requested")).toHaveLength(0);
    expect(await ok(header(s.leo, reviewId))).toMatchObject({
      selfReview: true,
      mayDecide: true,
      target: { kind: "org" },
    });

    await ok(decide(s.leo, reviewId, { outcome: "approve", manifestSha: skill.manifestSha256 }));
    expect(await skillRow(skill.skillId)).toMatchObject({
      scope: "org",
      scope_unit_id: null,
      owner_user_id: s.leoId,
    });
    expect(await reviewRow(reviewId)).toMatchObject({
      status: "approved",
      decided_by: s.leoId,
      self_reviewed: true,
    });
    const reviewed = await auditOf(reviewId, ["skill.reviewed"]);
    expect(reviewed.map((r) => r.metadata)).toEqual([
      { skillId: skill.skillId, reviewId, outcome: "approved", selfReviewed: true },
    ]);
    const requestId = (await requestsFor(reviewId))[0]?.id as string;
    expect((await auditOf(requestId, ["approval.decided"]))[0]?.metadata).toMatchObject({
      selfApproved: true,
    });
    // Nobody to tell: he decided himself.
    expect(await noticesOf(s.leoId, "skill.review_decided")).toHaveLength(0);
    expect(await ok(header(s.leo, reviewId))).toMatchObject({
      decision: { selfReviewed: true },
      selfReview: true,
    });
  });

  it("the creator of Atlas cannot decide her own review while Sam can", async () => {
    const skill = await personal(s.anaId, "for-atlas");
    const started = await ok(publish(s.ana, skill.skillId, { kind: "project", projectId: atlas }));
    expect(started.selfReview).toBe(false);
    const reviewId = started.reviewId as string;
    expect(await reviewRow(reviewId)).toMatchObject({ target_scope: "project", target_unit_id: atlas });
    // Ana holds skill.publish on Atlas (project_creator), but Sam and Lia can decide too: not her own.
    expect(await ok(header(s.ana, reviewId))).toMatchObject({ mayDecide: false, target: { name: "Atlas" } });
    await fails(
      decide(s.ana, reviewId, { outcome: "approve", manifestSha: skill.manifestSha256 }),
      403,
      "not_approver",
    );
    expect(await reviewRow(reviewId)).toMatchObject({ status: "pending" });
    // Mia is a member of Atlas without any right on it.
    await fails(header(s.mia, reviewId), 404, "skill_not_found");
    await ok(decide(s.sam, reviewId, { outcome: "approve", manifestSha: skill.manifestSha256 }));
    expect(await skillRow(skill.skillId)).toMatchObject({ scope: "project", scope_unit_id: atlas });
  });

  it("refuses a second publish, a taken name, a move sideways and other people's skills", async () => {
    const pending = await personal(s.anaId, "pending-twice");
    await ok(publish(s.ana, pending.skillId, { kind: "unit", unitId: s.sales }));
    await fails(publish(s.ana, pending.skillId, { kind: "org" }), 409, "skill_review_pending");
    expect(await reviewsOf(pending.skillId)).toHaveLength(1);

    // Sales already holds a skill named canary-team.
    const clash = await personal(s.anaId, "canary-team");
    await fails(publish(s.ana, clash.skillId, { kind: "unit", unitId: s.sales }), 409, "skill_name_taken");
    expect(await reviewsOf(clash.skillId)).toEqual([]);

    // A team skill never moves sideways or down (D-05).
    await fails(publish(s.ana, canary.team.skillId, { kind: "org" }), 400, "skill_invalid");
    // A version that does not exist, a team that is a project, a project that is a team.
    const other = await personal(s.anaId, "odd-targets");
    await fails(publish(s.ana, other.skillId, { kind: "unit", unitId: s.sales }, 7), 400, "skill_invalid");
    await fails(publish(s.ana, other.skillId, { kind: "unit", unitId: atlas }), 400, "skill_invalid");
    await fails(publish(s.ana, other.skillId, { kind: "project", projectId: s.sales }), 400, "skill_invalid");
    expect(await reviewsOf(other.skillId)).toEqual([]);

    // Mia does not read Ana's personal skill; Leo is in another organization.
    await fails(publish(s.mia, other.skillId, { kind: "unit", unitId: s.sales }), 404, "skill_not_found");
    await fails(publish(s.leo, other.skillId, { kind: "org" }), 404, "skill_not_found");
    // Mia reads canary-company (required for everyone) but does not maintain it.
    await fails(promote(s.mia, canary.company.skillId, 1), 403, "skill_not_maintainer");
  });
});

describe("promoting a candidate to stable (D-04, D-27, D-36)", () => {
  it("a new version of a Sales skill is a candidate; promote creates a review; approval moves the stable pointer", async () => {
    const team = canary.team.skillId;
    const v2 = await seedVersion(team, { seq: 2, body: "# canary-team\n\nVersion two.\n", candidate: true });
    const started = await ok(promote(s.ana, team, 2));
    expect(started).toEqual({ reviewId: expect.any(String), selfReview: false });
    const reviewId = started.reviewId as string;
    expect(await reviewRow(reviewId)).toMatchObject({
      kind: "promote",
      target_scope: "unit",
      target_unit_id: s.sales,
      version_id: v2.versionId,
      manifest_sha256: v2.manifestSha256,
      status: "pending",
    });
    const asked = (await noticesOf(s.liaId, "skill.review_requested")).filter(
      (n) => n.link_ref_id === reviewId,
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      title: "Ana Sales asked you to review «canary-team» 1.1.0",
      body: "To make it stable in Sales.",
    });
    expect(await auditOf(reviewId, ["skill.publish_requested"])).toEqual([
      expect.objectContaining({
        metadata: {
          skillId: team,
          reviewId,
          versionId: v2.versionId,
          targetScope: "unit",
          unitId: s.sales,
          kind: "promote",
        },
      }),
    ]);

    const shown = await ok(header(s.lia, reviewId));
    expect(shown).toMatchObject({ kind: "promote", version: { seq: 2, version: "1.1.0" } });
    await ok(decide(s.lia, reviewId, { outcome: "approve", manifestSha: shown.manifestSha }));
    expect(await skillRow(team)).toMatchObject({
      scope: "unit",
      scope_unit_id: s.sales,
      stable_version_id: v2.versionId,
      candidate_version_id: null,
    });
    expect((await auditOf(team, ["skill.promoted"])).map((r) => r.metadata)).toEqual([
      { skillId: team, versionId: v2.versionId },
    ]);
    expect((await auditOf(reviewId, ["skill.reviewed"])).map((r) => r.metadata)).toEqual([
      { skillId: team, reviewId, outcome: "approved", selfReviewed: false },
    ]);
  });

  it("the author gets skill.review_decided", async () => {
    const team = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "unit",
      unitId: s.sales,
      name: "team-notes",
      title: "Team notes",
    });
    const v2 = await seedVersion(team.skillId, { seq: 2, body: "# Notes\n\nTwo.\n", candidate: true });
    const first = await ok(promote(s.ana, team.skillId, 2));
    await ok(decide(s.lia, first.reviewId, { outcome: "approve", manifestSha: v2.manifestSha256 }));
    const approved = (await noticesOf(s.anaId, "skill.review_decided")).filter(
      (n) => n.dedupe_key === `skill.review_decided:${first.reviewId}`,
    );
    expect(approved).toHaveLength(1);
    expect(approved[0]).toMatchObject({
      title: "«Team notes» 1.1.0 is now stable in Sales",
      link_kind: "skill",
      link_ref_id: team.skillId,
    });

    const v3 = await seedVersion(team.skillId, { seq: 3, body: "# Notes\n\nThree.\n", candidate: true });
    const second = await ok(promote(s.ana, team.skillId, 3));
    await ok(
      decide(s.sam, second.reviewId, {
        outcome: "reject",
        reason: "Keep 1.1.0",
        manifestSha: v3.manifestSha256,
      }),
    );
    const rejected = (await noticesOf(s.anaId, "skill.review_decided")).filter(
      (n) => n.dedupe_key === `skill.review_decided:${second.reviewId}`,
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      title: "Sam Admin didn't approve «Team notes» 1.2.0",
      body: "Keep 1.1.0",
      link_kind: "skill",
      link_ref_id: team.skillId,
    });
    expect(await skillRow(team.skillId)).toMatchObject({
      stable_version_id: v2.versionId,
      candidate_version_id: v3.versionId,
    });
  });

  it("refuses promoting a personal skill, the stable version, a flagged candidate, a non-maintainer and a second request", async () => {
    const own = await personal(s.anaId, "personal-promote");
    await seedVersion(own.skillId, { seq: 2, body: "Two.\n" });
    await fails(promote(s.ana, own.skillId, 2), 400, "skill_invalid");

    const team = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "unit",
      unitId: s.sales,
      name: "promote-rules",
      title: "Promote rules",
    });
    await fails(promote(s.ana, team.skillId, 1), 400, "skill_invalid");
    await fails(promote(s.ana, team.skillId, 9), 400, "skill_invalid");
    await seedVersion(team.skillId, { seq: 2, body: "Flagged.\n", candidate: true, outsideContent: true });
    await fails(promote(s.ana, team.skillId, 2), 409, "skill_outside_content");
    await seedVersion(team.skillId, { seq: 3, body: "Clean.\n", candidate: true });
    await fails(promote(s.mia, team.skillId, 3), 403, "skill_not_maintainer");
    await ok(promote(s.ana, team.skillId, 3));
    await fails(promote(s.ana, team.skillId, 3), 409, "skill_review_pending");
    expect(await reviewsOf(team.skillId)).toHaveLength(1);
  });
});

describe("isolation (D-06, D-37; T-0727-17-I)", () => {
  it("a reviewer never reads the author's personal rows through her own identity, and another tenant sees no review", async () => {
    const skill = await personal(s.anaId, "isolated-one");
    const { reviewId } = await ok(publish(s.ana, skill.skillId, { kind: "unit", unitId: s.finance }));
    const requestId = (await requestsFor(reviewId))[0]?.id as string;

    // Sam (admin, a decider) reads the header, never the skill or its files through any skills route.
    await ok(header(s.sam, reviewId));
    expect((await s.sam.request("GET", `/api/v1/skills/${skill.skillId}`)).status).toBe(404);
    expect((await s.sam.request("GET", `/api/v1/skills/${skill.skillId}/files/SKILL.md`)).status).toBe(404);

    // In one of Sam's transactions, after the kind's hooks ran under the author's lens, Sam's own identity still reads
    // nothing of the personal skill: the lens was restored.
    await as(s.samId, async (tx) => {
      const detail = await s.stack.built.approvals.get(tx, requestId, s.samId);
      expect(detail.view).toMatchObject({ type: "fields" });
      expect(JSON.stringify(detail.view)).not.toContain("SKILL.md");
      const uid = await tx.execute(sql`select current_setting('app.user_id', true) as uid`);
      expect((uid.rows[0] as Json).uid).toBe(s.samId);
      const seen = await tx.execute(sql`
        select (select count(*)::int from app.skills where id = ${skill.skillId}::uuid) as skills,
               (select count(*)::int from app.skill_versions where skill_id = ${skill.skillId}::uuid) as versions,
               (select count(*)::int from app.skill_files where version_id = ${skill.versionId}::uuid) as files,
               (select count(*)::int from app.skill_reviews where id = ${reviewId}::uuid) as reviews`);
      expect(seen.rows[0]).toEqual({ skills: 0, versions: 0, files: 0, reviews: 0 });
    });

    // Leo's tenant sees no review of organization A, and his header and decision routes answer 404.
    const leoSees = await as(
      s.leoId,
      async (tx) =>
        (await tx.execute(sql`select id from app.skill_reviews where id = ${reviewId}::uuid`)).rows,
      s.orgB,
    );
    expect(leoSees).toEqual([]);
    await fails(header(s.leo, reviewId), 404, "skill_not_found");
    await fails(
      decide(s.leo, reviewId, { outcome: "approve", manifestSha: skill.manifestSha256 }),
      404,
      "skill_not_found",
    );
    await fails(header(s.sam, randomUUID()), 404, "skill_not_found");
  });
});

describe("a built-in catalog skill does not take its name (ADR-0131, skills_scoped_name_uq)", () => {
  it("a company skill named like a catalog one publishes and wins; a real same-name company skill is still refused, at request and at apply", async () => {
    // Last in the file: the catalog rows it syncs stay out of every test above.
    await syncCatalogFor(s, s.orgA);
    const builtIn = await one(
      "select id, scope, catalog_key from app.skills where organization_id = $1 and catalog_key = 'brand-voice'",
      [s.orgA],
    );
    expect(builtIn).toMatchObject({ scope: "org", catalog_key: "brand-voice" });

    // Ana and Mia each ask to publish their own brand-voice to the company: only the built-in row has the name.
    const anas = await personal(s.anaId, "brand-voice");
    const anaReview = await ok(publish(s.ana, anas.skillId, { kind: "org" }));
    const mias = await personal(s.miaId, "brand-voice");
    const miaReview = await ok(publish(s.mia, mias.skillId, { kind: "org" }));

    // Sam approves Ana's: the company's own brand-voice stands beside the built-in one.
    await ok(
      decide(s.sam, anaReview.reviewId as string, { outcome: "approve", manifestSha: anas.manifestSha256 }),
    );
    expect(await skillRow(anas.skillId)).toMatchObject({
      scope: "org",
      scope_unit_id: null,
      catalog_key: null,
    });
    expect(await skillRow(builtIn?.id as string)).toMatchObject({ scope: "org", catalog_key: "brand-voice" });

    // Now the company holds its own brand-voice: Mia's approval is refused, and so is a new request.
    await fails(
      decide(s.sam, miaReview.reviewId as string, { outcome: "approve", manifestSha: mias.manifestSha256 }),
      409,
      "skill_name_taken",
    );
    expect(await skillRow(mias.skillId)).toMatchObject({ scope: "personal" });
    expect(await reviewRow(miaReview.reviewId as string)).toMatchObject({ status: "pending" });
    const another = await personal(s.liaId, "brand-voice");
    await fails(publish(s.lia, another.skillId, { kind: "org" }), 409, "skill_name_taken");
    // A name only an own company skill holds (canary-company, no catalog row) stays refused as before.
    const clash = await personal(s.anaId, "canary-company");
    await fails(publish(s.ana, clash.skillId, { kind: "org" }), 409, "skill_name_taken");

    // ADR-0131 (D-17, D-34): with both Required for everyone, Sam's effective set resolves to the published company
    // skill and hides the built-in one behind it (catalog-conflicts.int.test.ts covers a seeded company row).
    for (const skillId of [builtIn?.id as string, anas.skillId]) {
      await s.su.query(
        `insert into app.skill_installs
           (organization_id, skill_id, subject, subject_id, channel, pinned_version_id, mandatory, installed_by)
         values ($1, $2, 'org', null, 'stable', null, true, $3)`,
        [s.orgA, skillId, s.samId],
      );
    }
    const brandVoice = (await as(s.samId, (tx) => effectiveSkillsForUser(tx, { userId: s.samId }))).filter(
      (e) => e.name === "brand-voice",
    );
    expect(brandVoice.find((e) => e.skillId === anas.skillId)).toMatchObject({
      mandatory: true,
      hiddenBy: null,
    });
    expect(brandVoice.find((e) => e.skillId === builtIn?.id)).toMatchObject({
      mandatory: true,
      hiddenBy: anas.skillId,
    });
  });
});

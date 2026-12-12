import { randomUUID } from "node:crypto";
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
  startSkillsStack,
} from "../../testing-skills";

/**
 * 07.27-35 (D-27, D-46; UI-SPEC § 6.4, U-14): the Approvals page lists a `skill.publish` item by its approval request id
 * only, so it asks which review that request stands for before it opens the review sheet in place. The answer is the
 * review id alone, decided by the approval engine's visibility rule (its deciders, its requester, whoever decided it);
 * anyone else, another tenant, an unknown id and a request of another kind get the one 404 `skill_not_found`. On real
 * PostgreSQL and Redis, through the HTTP route.
 *
 * Personas (`startSkillsStack`): organization A: Sam (admin), Ana and Mia (members of Sales), Lia (lead of Sales).
 * Organization B: Leo, its only admin.
 */

let s: SkillsStack;
let canary: CanarySkills;

const publish = (as: TestClient, skillId: string, unitId: string) =>
  as.request("POST", `/api/v1/skills/${skillId}/publish`, {
    target: { kind: "unit", unitId },
    seq: 1,
  }) as Promise<Res>;
const lookup = (as: TestClient, approvalId: string) =>
  as.request("GET", `/api/v1/skill-reviews/by-approval/${approvalId}`) as Promise<Res>;
const requestOf = async (reviewId: string) =>
  (
    await s.su.query(
      "select id from app.approval_requests where resource_id = $1 and kind = 'skill.publish'",
      [reviewId],
    )
  ).rows[0] as Json | undefined;

beforeAll(async () => {
  s = await startSkillsStack();
  canary = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("GET /skill-reviews/by-approval/:approvalId (07.27-35, U-14)", () => {
  it("answers the review id to its deciders and its requester, and the one 404 to anyone else, another tenant and an unknown id", async () => {
    const started = await ok(publish(s.ana, canary.personal.skillId, s.sales));
    const reviewId = started.reviewId as string;
    const request = await requestOf(reviewId);
    expect(request?.id).toEqual(expect.any(String));
    const approvalId = request?.id as string;

    // Lia leads Sales (a decider), Sam is an admin (a decider), Ana asked: each reads the review id, nothing else.
    for (const who of [s.lia, s.sam, s.ana]) {
      const res = await lookup(who, approvalId);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ reviewId });
    }

    // Mia may not decide it and did not ask: the same 404 an unknown id gets, nothing about the review.
    const mia = await fails(lookup(s.mia, approvalId), 404, "skill_not_found");
    expect(JSON.stringify(mia)).not.toContain(reviewId);
    // Another organization's admin.
    await fails(lookup(s.leo, approvalId), 404, "skill_not_found");
    // An id that names no request.
    await fails(lookup(s.lia, randomUUID()), 404, "skill_not_found");
    // Not an id.
    const bad = await lookup(s.lia, "not-an-id");
    expect(bad.status).toBe(400);
  });
});

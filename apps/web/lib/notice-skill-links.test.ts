import { describe, expect, it } from "vitest";
import { noticeHref } from "./notice-queries";

/**
 * 07.27 (D-46, D-58; UI-SPEC § 0 reconciliation 11, § 2, § 13, R12): a skill notice names a skill or a review by id
 * only; the web derives the route. A review decision opens the skill's Versions tab, a review request opens the review
 * sheet in Approvals (the Agent section's `/agent/approvals`).
 */

const SKILL = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4b01";
const REVIEW = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4b02";

describe("noticeHref › skill links (07.27)", () => {
  it("a skill link opens the skill page and a skill_review link opens the review sheet in Approvals", () => {
    const skill = { kind: "skill" as const, skillId: SKILL };
    for (const kind of ["skill.offered", "skill.required"] as const) {
      expect(noticeHref({ kind, source: "system", link: skill }), kind).toBe(`/skills/${SKILL}`);
    }
    expect(noticeHref({ kind: "skill.review_decided", source: "system", link: skill })).toBe(
      `/skills/${SKILL}?tab=versions`,
    );
    // Without a kind, the skill page itself.
    expect(noticeHref({ source: "system", link: skill })).toBe(`/skills/${SKILL}`);
    expect(
      noticeHref({
        kind: "skill.review_requested",
        source: "system",
        link: { kind: "skill_review", reviewId: REVIEW },
      }),
    ).toBe(`/agent/approvals?review=${REVIEW}`);
  });

  it("ids are URI-encoded (the path never takes raw text)", () => {
    const odd = "a/b?c#d";
    expect(
      noticeHref({ kind: "skill.required", source: "system", link: { kind: "skill", skillId: odd } }),
    ).toBe("/skills/a%2Fb%3Fc%23d");
    expect(
      noticeHref({ kind: "skill.review_decided", source: "system", link: { kind: "skill", skillId: odd } }),
    ).toBe("/skills/a%2Fb%3Fc%23d?tab=versions");
    expect(
      noticeHref({
        kind: "skill.review_requested",
        source: "system",
        link: { kind: "skill_review", reviewId: odd },
      }),
    ).toBe("/agent/approvals?review=a%2Fb%3Fc%23d");
  });
});

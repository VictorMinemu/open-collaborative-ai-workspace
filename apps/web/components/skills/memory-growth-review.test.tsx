import { EventTypes, type GrowthImprovement } from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { growthReviewKey, onGrowthReviewFrame } from "@/lib/growth-review-queries";
import { onBootstrapFrame } from "@/lib/realtime";
import { GrowthReport, reviewAdmissible } from "./growth-review";

it("refreshes each active report once and clears access immediately on membership loss", () => {
  const skillId = "7eeefad3-6826-4045-8696-6a01c5747ccf";
  const reviewId = "49e3aa36-87bc-469c-b5c3-42d90911c739";
  const list = growthReviewKey("org:owner", skillId);
  const detail = growthReviewKey("org:owner", skillId, "suggestion");
  const other = growthReviewKey("org:peer", skillId, "suggestion");
  const keys = [list, detail];
  const cache = new QueryClient();
  for (const key of [...keys, other]) cache.setQueryData(key, { version: "original" });
  const invalidate = vi.spyOn(cache, "invalidateQueries");
  for (const type of [EventTypes.skillUpdated, EventTypes.skillReviewUpdated]) {
    const frame = { op: "ev", type, topic: "user:owner", seq: 1, data: { skillId, reviewId } } as TopicFrame;
    invalidate.mockClear();
    onBootstrapFrame(cache, frame);
    for (const key of keys) onGrowthReviewFrame(cache, key, frame);
    expect(invalidate.mock.calls).toHaveLength(2);
    for (const key of keys) expect(cache.getQueryState(key)?.isInvalidated).toBe(true);
  }
  invalidate.mockClear();
  for (const key of keys)
    onGrowthReviewFrame(cache, key, { op: "ev", type: EventTypes.approvalRequestUpdated });
  expect(invalidate.mock.calls).toEqual(keys.map((queryKey) => [{ queryKey, exact: true }]));
  for (const key of keys)
    onGrowthReviewFrame(cache, key, { op: "ev", type: EventTypes.conversationMemberRemoved });
  for (const key of keys) expect(cache.getQueryData(key)).toBeUndefined();
  expect(cache.getQueryData(other)).toEqual({ version: "original" });
});

const good: GrowthImprovement = {
  id: "suggestion",
  skillId: "skill",
  createdAt: "2026-12-12T08:00:00Z",
  trigger: "nightly",
  state: "pending",
  model: { backend: "org_key", provider: "openai", modelId: "example-model" },
  digest: "f".repeat(64),
  baseHash: "a".repeat(64),
  candidateHash: "b".repeat(64),
  baseVersionId: "base-id",
  base: "Original text",
  candidate: "Revised text",
  diff: "- Original text\n+ Revised text",
  baseVersion: "1.0.0",
  candidateVersion: "1.0.1",
  changelog: "Lead with the outcome.",
  shared: false,
  approvalId: "approval",
  messageId: "card",
  conversationId: "dm",
  canDecline: false,
  canRequestReview: false,
  waiting: false,
  reviewId: null,
  evaluation: {
    status: "complete",
    revision: 7,
    wins: 1,
    regressions: 0,
    cases: [
      { id: "one", label: "First example", baseline: false, candidate: true },
      { id: "two", label: "Second example", baseline: true, candidate: true },
    ],
  },
};
const shared: GrowthImprovement = {
  ...good,
  shared: true,
  canRequestReview: true,
  canDecline: true,
  approvalId: null,
  messageId: null,
  conversationId: null,
};
const show = (report: GrowthImprovement, review = false, busy = false) =>
  renderToStaticMarkup(<GrowthReport report={report} review={review} busy={busy} decide={() => {}} />);

it("shows an ordered comparison of the two immutable files and one pending personal card", () => {
  const html = show(good);
  expect(html.match(/role="status" aria-label="Evaluation result"/gu) ?? []).toHaveLength(1);
  for (const term of [
    "SKILL.md",
    "1.0.0",
    "1.0.1",
    "example-model",
    "Example revision 7",
    "First example",
    "Second example",
    "1 of 2",
    "2 of 2",
    "Regressions",
    "/agent/c/dm?m=card",
    "Open save card",
  ])
    expect(html).toContain(term);
  expect(html.indexOf("First example")).toBeLessThan(html.indexOf("Second example"));
  expect(html.match(/href=/gu)).toHaveLength(1);
  expect(html).not.toMatch(/Request review|Publish|required literal|private prompt|Decline/);
  expect(reviewAdmissible({ ...good, shared: true, reviewId: "review" }, "review", good.candidateHash)).toBe(
    true,
  );
  expect(reviewAdmissible({ ...good, shared: true, reviewId: "review" }, "other", good.candidateHash)).toBe(
    false,
  );
  expect(reviewAdmissible({ ...good, shared: true, reviewId: "review" }, "review", good.baseHash)).toBe(
    false,
  );
});
it("never recommends a tied, unscored, stale, regressing or deferred comparison", () => {
  const unscored = { ...good.evaluation, cases: [], wins: 0 };
  const inputs: [Partial<GrowthImprovement>, string][] = [
    [{ evaluation: { ...unscored, status: "no_examples" } }, "No examples"],
    [{ evaluation: { ...unscored, status: "incomplete" } }, "Comparison incomplete"],
    [{ state: "stale" }, "Out of date"],
    [{ waiting: true }, "Waiting"],
    [
      {
        evaluation: {
          ...good.evaluation,
          wins: 0,
          cases: [{ id: "one", label: "Tie", baseline: true, candidate: true }],
        },
      },
      "No improvement",
    ],
    [
      {
        evaluation: {
          ...good.evaluation,
          regressions: 1,
          cases: [
            good.evaluation.cases[0]!,
            { id: "two", label: "Second", baseline: true, candidate: false },
          ],
        },
      },
      "Regressions",
    ],
  ];
  for (const [change, label] of inputs) {
    const report = { ...shared, ...change };
    const html = show(report);
    expect(html).toContain(label);
    expect(html).not.toMatch(/Request review|Open save card|Open publication review|Recommended|>Approve</);
    if (report.state === "stale") expect(html).not.toMatch(/SKILL.md|example-model|First example|Lead with/);
  }
});
it("offers only the real maintainer action and keeps final publication in the existing sheet", () => {
  const html = show(shared);
  expect(html).toContain("Request review");
  expect(html).toContain("Decline");
  expect(html).not.toMatch(/>Approve<|Open save card/);
  expect(show(shared, false, true)).toContain("disabled");
  const submitted = {
    ...shared,
    reviewId: "review",
    approvalId: "approval",
    canRequestReview: false,
    canDecline: false,
  };
  expect(show(submitted)).toContain("/skills/skill?review=review");
  expect(show(submitted, true)).not.toMatch(/href|button|Request review/);
  expect(growthReviewKey("org:owner", "skill", "suggestion")).not.toEqual(
    growthReviewKey("org:other", "skill", "suggestion"),
  );
});

import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { QuorumProgress } from "@/components/approvals/quorum-progress";
import { quorumAction } from "./approval-item-decision";

it("unreadable neutral items and legacy actions render no quorum details", () => {
  expect(renderToStaticMarkup(<QuorumProgress value={undefined} />)).toBe("");
  expect(quorumAction(undefined)).toBeNull();
});
it("routes an individual vote through the existing hash-bound review", () => {
  const value = {
    required: 2,
    completed: 1,
    groups: [{ required: 2, completed: 1 }],
    ownDecision: null,
    canDecide: true,
    state: "pending" as const,
    amount: null,
  };
  expect(quorumAction(value)).toBe("Review and vote");
  expect(quorumAction({ ...value, requesterConfirmation: { confirmed: false, canConfirm: true } })).toBe(
    "Review and confirm",
  );
  expect(quorumAction({ ...value, canDecide: false })).toBeNull();
});

it("binds a private in-place review to the unchanged server pointer on either surface", async () => {
  const { matchesPrivateReview } = await import("@/components/approvals/quorum-progress");
  const pointer = { id: "approved-local-action", actionHash: "e".repeat(64) };
  const bound = { ...pointer, kind: "tool.call" };
  expect(matchesPrivateReview(pointer, bound)).toBe(true);
  expect(matchesPrivateReview(pointer, { ...bound, id: "different" })).toBe(false);
  expect(matchesPrivateReview(pointer, { ...bound, actionHash: "a".repeat(64) })).toBe(false);
  expect(matchesPrivateReview(pointer, { ...bound, kind: "other" })).toBe(false);
  expect(matchesPrivateReview(pointer, undefined)).toBe(false);
});

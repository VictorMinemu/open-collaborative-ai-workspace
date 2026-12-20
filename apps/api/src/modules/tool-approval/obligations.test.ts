import { expect, it } from "vitest";
import { reviewProgress, seatProgress } from "./obligations";

const broad = { seats: 1, eligibleIds: ["a", "b"] },
  limited = { seats: 1, eligibleIds: ["a"] };
it("reassigns overlapping roles and never counts one person twice", () => {
  expect(seatProgress([broad, limited], ["a", "b"])).toEqual({ completed: 2, required: 2 });
  expect(seatProgress([broad, limited], ["a", "a"])).toEqual({ completed: 1, required: 2 });
  expect(seatProgress([limited, limited], ["a", "b"])).toEqual({ completed: 1, required: 2 });
});
it("requires every independent scope and keeps the signed-in requester separate", () => {
  const obligations = [
    { policyId: "upper", groups: [{ seats: 2, eligibleIds: ["a", "b", "c"] }] },
    { policyId: "unit", groups: [limited] },
  ];
  const count = (votes: string[], confirmed: boolean) =>
    reviewProgress(obligations, votes, "owner", true, confirmed);
  expect(count(["b", "c", "owner"], true).satisfied).toBe(false);
  expect(count(["a", "b", "owner"], false).satisfied).toBe(false);
  expect(count(["a", "b"], true).satisfied).toBe(true);
  expect(count(["a", "a"], true).satisfied).toBe(false);
});

import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { checklist } from "./checklist";

const one = { id: randomUUID(), label: "This is due", test: "date_reached" as const };
const two = { id: randomUUID(), label: "I checked it", test: "review" as const };
const ref = { kind: "date" as const, id: randomUUID(), version: "2" };
const fact = { reference: ref, matched: true };
it("does not accept a model, absent evidence or changed source in place of a human decision", () => {
  expect(checklist([one, two], fact, []).map((i) => i.outcome)).toEqual(["met", "review"]);
  const previous = { criterionId: two.id, humanConfirmed: true, sourceVersion: "2", outcome: "met" as const };
  expect(checklist([two], fact, [previous])[0]).toMatchObject({ humanConfirmed: true, outcome: "met" });
  expect(checklist([two], fact, [{ ...previous, sourceVersion: "1" }])[0]).toMatchObject({
    humanConfirmed: false,
    outcome: "review",
  });
  expect(checklist([one], { ...fact, matched: false }, [])[0]?.outcome).toBe("pending");
  expect(checklist([one], { reference: null, matched: true }, [])[0]?.outcome).not.toBe("met");
  expect(
    checklist([one], fact, [
      { ...previous, humanConfirmed: false, criterionId: one.id, sourceVersion: "1" },
    ])[0]?.outcome,
  ).toBe("review");
});

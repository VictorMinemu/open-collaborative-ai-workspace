import { inspectionExample, type MiniAppTransform, sampleVisit } from "@ocw/contracts";
import { expect, it } from "vitest";
import { planMiniAppChange } from "./changes";
import { applyAppRowPlan, reverseAppMappings } from "./recovery";

const base = inspectionExample.manifest;
const collectionId = base.collections[0]!.id;
const target = structuredClone(base);
const c = target.collections[0]!;
c.fields[2]!.id = "summary";
c.fields.splice(3, 1);
c.fields[1] = { id: "due", type: "text", maxLength: 100, label: "Date", required: true, writable: true };
const steps: MiniAppTransform[] = [
  { kind: "rename", collectionId, from: "report", to: "summary" },
  { kind: "retain", collectionId, field: "priority" },
  { kind: "convert", collectionId, field: "due", to: "text" },
];

it("recovers retained values while preserving new edits and refusing invalid conversions", () => {
  const forward = planMiniAppChange(base, target, steps);
  const projected = applyAppRowPlan(forward, collectionId, sampleVisit);
  expect(projected).toEqual({
    site: sampleVisit.site,
    due: sampleVisit.due,
    summary: "Draft",
    status: "Scheduled",
  });
  const reverse = planMiniAppChange(target, base, reverseAppMappings(forward), true);
  expect(reverse.kind).toBe("recovery");
  const retained = { before: sampleVisit, after: projected! };
  expect(
    applyAppRowPlan(reverse, collectionId, { ...projected, summary: "new", site: "Updated" }, retained),
  ).toEqual({ ...sampleVisit, report: "new", site: "Updated" });
  expect(applyAppRowPlan(reverse, collectionId, { ...projected, due: "2026-02-29" }, retained)).toBeNull();
  expect(applyAppRowPlan(reverse, collectionId, { ...projected, summary: "New row" })).toEqual({
    site: sampleVisit.site,
    due: sampleVisit.due,
    report: "New row",
    status: "Scheduled",
  });
});

it("refuses new rows with no prior required value until a reviewed default is supplied", () => {
  const now = structuredClone(base);
  now.collections[0]!.fields.shift();
  now.collections[0]!.source = { kind: "documents", publicFields: ["due", "status"] };
  const reverse = planMiniAppChange(now, base, [], true);
  const { site: _, ...after } = sampleVisit;
  expect(applyAppRowPlan(reverse, collectionId, after, { before: sampleVisit, after })).toEqual(sampleVisit);
  expect(applyAppRowPlan(reverse, collectionId, after)).toBeNull();
  const fixed = planMiniAppChange(
    now,
    base,
    [{ kind: "default", collectionId, field: "site", value: "New office" }],
    true,
  );
  expect(applyAppRowPlan(fixed, collectionId, after)).toEqual({ ...after, site: "New office" });
});

it("rejects non-canonical numeric text and leaves later deletions absent", () => {
  const next = structuredClone(base);
  next.collections[0]!.fields[3] = {
    id: "priority",
    type: "text",
    maxLength: 20,
    writable: true,
    required: false,
    label: "Priority",
  };
  const plan = planMiniAppChange(next, base, [
    { kind: "convert", collectionId, field: "priority", to: "number" },
  ]);
  expect(applyAppRowPlan(plan, collectionId, { ...sampleVisit, priority: "2" })).toEqual(sampleVisit);
  for (const priority of ["02", "2.01", "2e0", " 2", "11", "Infinity", ""]) {
    expect(applyAppRowPlan(plan, collectionId, { ...sampleVisit, priority })).toBeNull();
  }
});

import {
  inspectionBoardExample,
  inspectionExample,
  type MiniAppField,
  type MiniAppManifest,
  type MiniAppTransform,
} from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { planMiniAppChange } from "./changes";

const base = inspectionExample.manifest;
const collectionId = base.collections[0]!.id;
const field: MiniAppField = {
  id: "zone",
  label: "Zone",
  type: "text",
  maxLength: 10,
  required: false,
  writable: true,
};
function change(edit: (c: MiniAppManifest["collections"][number]) => void) {
  const next = structuredClone(base);
  edit(next.collections[0]!);
  return next;
}
describe("canonical release plans", () => {
  it("accepts only presentation and genuine optional additions as compatible", () => {
    const next = change((c) => {
      c.label = "New";
      c.fields[1]!.label = "When";
      c.fields.push(field);
    });
    expect(planMiniAppChange(null, base, []).kind).toBe("publish");
    expect(planMiniAppChange(base, next, [])).toMatchObject({
      kind: "publish",
      changes: [{ kind: "added", collectionId, field: "zone" }],
    });
    for (const target of [
      change((c) => c.fields.push({ ...field, default: "A" })),
      change((c) => {
        c.fields[2]!.writable = false;
      }),
      change((c) => {
        c.fields[0] = { ...field, id: "site", maxLength: 18, required: true };
      }),
      change((c) => {
        c.operations.pop();
      }),
      change((c) => {
        c.alias = "inspections";
      }),
      change((c) => {
        c.mode = "edit_own";
        c.source = { kind: "documents", publicFields: [] };
      }),
    ])
      expect(planMiniAppChange(base, target, []).kind).toBe("migration");
  });
  it("requires checked constants, a single origin for every field and retained removals", () => {
    const target = change((c) => {
      c.fields[2]!.id = "summary";
      c.fields.push({ ...field, required: true });
      c.fields.splice(3, 1);
    });
    const steps: MiniAppTransform[] = [
      { kind: "rename", collectionId, from: "report", to: "summary" },
      { kind: "default", collectionId, field: "zone", value: "A" },
      { kind: "retain", collectionId, field: "priority" },
    ];
    const plan = planMiniAppChange(base, target, steps);
    expect(plan.kind).toBe("migration");
    expect(planMiniAppChange(base, target, [...steps].reverse())).toEqual(plan);
    for (const omitted of steps)
      expect(() =>
        planMiniAppChange(
          base,
          target,
          steps.filter((s) => s !== omitted),
        ),
      ).toThrow();
    for (const invalid of [true, "unreasonably long", " "])
      expect(() =>
        planMiniAppChange(base, target, [
          ...steps.filter((s) => s.kind !== "default"),
          { kind: "default", collectionId, field: "zone", value: invalid },
        ]),
      ).toThrow();
    expect(() => planMiniAppChange(base, target, [...steps, ...steps])).toThrow();
  });
  it("requires one checked conversion and a deterministic choice mapping", () => {
    const target = change((c) => {
      c.fields[3] = { ...field, id: "priority" };
      c.fields[4] = {
        id: "status",
        label: "State",
        writable: true,
        required: false,
        type: "choice",
        choices: ["Open", "Closed"],
      };
    });
    const steps: MiniAppTransform[] = [
      { kind: "convert", collectionId, field: "priority", to: "text" },
      {
        kind: "map",
        collectionId,
        field: "status",
        values: [
          { from: "Scheduled", to: "Open" },
          { from: "Complete", to: "Closed" },
        ],
      },
    ];
    expect(planMiniAppChange(base, target, steps).kind).toBe("migration");
    expect(() => planMiniAppChange(base, target, [])).toThrow();
    expect(() =>
      planMiniAppChange(base, target, [
        steps[0]!,
        {
          kind: "map",
          collectionId,
          field: "status",
          values: [
            { from: "Scheduled", to: "Open" },
            { from: "Scheduled", to: "Closed" },
          ],
        },
      ]),
    ).toThrow();
  });
  it("prevents audience widening, source transfers, and silent collection loss", () => {
    const personal = change((c) => {
      c.mode = "personal";
      c.source = { kind: "documents", publicFields: [] };
    });
    expect(() => planMiniAppChange(personal, base, [])).toThrow();
    expect(planMiniAppChange(base, personal, []).kind).toBe("migration");
    const board = inspectionBoardExample("0979315f-469b-408f-b612-77e742a125cd", null).manifest;
    expect(() => planMiniAppChange(base, board, [])).toThrow();
    expect(() => planMiniAppChange(board, base, [])).toThrow();
    expect(() => planMiniAppChange(base, { ...base, collections: [] }, [])).toThrow();
    expect(() =>
      planMiniAppChange(base, base, [{ kind: "convert", collectionId, field: "due", to: "text" }]),
    ).toThrow();
  });
});

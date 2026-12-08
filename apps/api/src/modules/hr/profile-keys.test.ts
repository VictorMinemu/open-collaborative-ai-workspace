import { HR_PROFILE_PRESET_A, type HrProfileView } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { profileText } from "./agent-profile";
import { mergeProfile } from "./profile";

/**
 * 07.21 review WR-08: a field list stored before the contracts refused keys like `constructor` must never crash a
 * reader. Values are read as own strings only (`profileValueOf`), so a missing value is "(not given)", never the
 * prototype's function. Fictional names.
 */

const view: HrProfileView = {
  personId: "00000000-0000-4000-8000-000000000001",
  displayName: "Lina Sol",
  fields: [
    ...HR_PROFILE_PRESET_A.slice(0, 1),
    { key: "constructor", label: "Constructor", kind: "text", required: false },
  ],
  values: { legal_name: "Lina Sol" },
  state: "complete",
  missing: [],
  updatedAt: null,
  updatedVia: null,
  currentVersionId: null,
  pending: null,
  canEdit: true,
  versions: [],
};

describe("profile readers and prototype keys (WR-08)", () => {
  it("the agent's read shows a missing `constructor` value as not given", () => {
    const text = profileText(view, true);
    expect(text).toContain("- Full legal name: Lina Sol");
    expect(text).toContain("- Constructor (optional): (not given)");
  });

  it("a save that empties a `constructor` field stores no value for it", () => {
    const merged = mergeProfile(view.fields, { legal_name: "Lina Sol" }, { constructor: "" });
    expect(Object.hasOwn(merged, "constructor")).toBe(false);
    expect(merged).toEqual({ legal_name: "Lina Sol" });
    expect(mergeProfile(view.fields, {}, { constructor: "Yes" })).toEqual({ constructor: "Yes" });
  });
});

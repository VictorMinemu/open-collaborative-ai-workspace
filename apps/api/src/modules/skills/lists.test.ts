import { SkillRowViewer } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import type { EffectiveSkill } from "./access";
import { type SkillBase, type ViewerFacts, viewerStateOf } from "./lists";

/**
 * `viewerStateOf` (07.27-11, D-20; UI-SPEC § 1.4): a row that loses its name to a required skill names the winner, the
 * reason and, for a unit's rule, the unit ("Hidden by «Report writer» (required by Sales)"). Pure: the facts are built
 * here as `loadViewerFacts` reads them.
 */

const ANA = "0b6f4a1e-1c2d-4e3f-8a9b-0c1d2e3f4a5b";
const OWN = "1c7a5b2f-2d3e-4f5a-9b0c-1d2e3f4a5b6c";
const WINNER = "2d8b6c3a-3e4f-4a6b-8c1d-2e3f4a5b6c7d";
const SALES = "3e9c7d4b-4f5a-4b7c-9d2e-3f4a5b6c7d8e";

const base: SkillBase = {
  id: OWN,
  name: "report-writer",
  title: "Report writer",
  description: "Writes the weekly report.",
  scope: "personal",
  scopeUnitId: null,
  unitName: null,
  unitKind: null,
  unitDepth: 0,
  state: "active",
  ownerUserId: ANA,
  catalogKey: null,
  updatedAt: 0,
  stableVersionId: "4fad8e5c-5a6b-4c8d-8e3f-4a5b6c7d8e9f",
  candidateVersionId: null,
  access: "owner",
};

const effective = (over: Partial<EffectiveSkill> & Pick<EffectiveSkill, "skillId">): EffectiveSkill => ({
  versionId: "5abe9f6d-6b7c-4d9e-9f4a-5b6c7d8e9fa0",
  name: "report-writer",
  title: "Report writer",
  description: "",
  reason: "installed",
  mandatory: false,
  requiredUnitId: null,
  hiddenBy: null,
  catalog: false,
  ...over,
});

function facts(winner: Partial<EffectiveSkill>, unitNames: [string, string][] = []): ViewerFacts {
  return {
    viewerId: ANA,
    effective: new Map([
      [OWN, effective({ skillId: OWN, hiddenBy: WINNER })],
      [WINNER, effective({ skillId: WINNER, ...winner })],
    ]),
    installs: new Map(),
    installCount: 0,
    installRowCount: 0,
    offers: new Map(),
    lastUse: new Map(),
    unitNames: new Map(unitNames),
  };
}

describe("viewerStateOf: the hidden row names its winner (D-20)", () => {
  it("a unit's rule: the winner, required_unit and the unit's name", () => {
    const viewer = viewerStateOf(
      base,
      facts({ reason: "mandatory_unit", mandatory: true, requiredUnitId: SALES }, [[SALES, "Sales"]]),
      true,
    );
    expect(viewer.state).toBe("hidden");
    expect(viewer.hiddenBy).toEqual({
      skillId: WINNER,
      title: "Report writer",
      reason: "required_unit",
      unitName: "Sales",
    });
    expect(SkillRowViewer.safeParse(viewer).success).toBe(true);
  });

  it("the company's rule and a more recent install carry no unit name", () => {
    const company = viewerStateOf(base, facts({ reason: "mandatory_org", mandatory: true }), true);
    expect(company.hiddenBy).toEqual({ skillId: WINNER, title: "Report writer", reason: "required_company" });
    const recent = viewerStateOf(base, facts({ reason: "installed" }), true);
    expect(recent.hiddenBy).toEqual({ skillId: WINNER, title: "Report writer", reason: "more_recent" });
  });

  it("a unit the viewer's facts don't name leaves the name out (never an id)", () => {
    const viewer = viewerStateOf(
      base,
      facts({ reason: "mandatory_unit", mandatory: true, requiredUnitId: SALES }),
      true,
    );
    expect(viewer.hiddenBy).toEqual({ skillId: WINNER, title: "Report writer", reason: "required_unit" });
  });

  it("07.45 (D-17): a catalog row hidden by a non-catalog winner says replaced_by_own, whatever the winner's reason", () => {
    const catalogRow: SkillBase = { ...base, scope: "org", ownerUserId: null, catalogKey: "report-writer" };
    for (const reason of ["installed", "mandatory_org"] as const) {
      const viewer = viewerStateOf(catalogRow, facts({ reason, mandatory: reason !== "installed" }), true);
      expect(viewer.hiddenBy).toEqual({ skillId: WINNER, title: "Report writer", reason: "replaced_by_own" });
      expect(SkillRowViewer.safeParse(viewer).success).toBe(true);
    }
  });
});

import { SkillRowViewer } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import type { EffectiveSkill } from "./access";
import { type SkillBase, type ViewerFacts, viewerStateOf } from "./lists";

/**
 * 07.27-37 (D-20; UI-SPEC § 2.3 "Hidden by"): a skill hidden by a same-name winner that a unit requires names that unit
 * ("it's required by Sales"), the same name the winner's own row already shows the viewer as `requiredBy.unitName`.
 */

const MINE = "11111111-1111-4111-8111-111111111111";
const WINNER = "22222222-2222-4222-8222-222222222222";
const SALES = "33333333-3333-4333-8333-333333333333";

const base: SkillBase = {
  id: MINE,
  name: "brand-voice",
  title: "My brand voice",
  description: "",
  scope: "personal",
  scopeUnitId: null,
  unitName: null,
  unitKind: null,
  unitDepth: 0,
  state: "active",
  ownerUserId: "44444444-4444-4444-8444-444444444444",
  updatedAt: 0,
  stableVersionId: null,
  candidateVersionId: null,
  access: "owner",
};

const effective = (skillId: string, e: Partial<EffectiveSkill>): EffectiveSkill => ({
  skillId,
  versionId: "55555555-5555-4555-8555-555555555555",
  name: "brand-voice",
  title: "Brand voice",
  description: "",
  reason: "installed",
  mandatory: false,
  requiredUnitId: null,
  hiddenBy: null,
  ...e,
});

const facts = (winner: Partial<EffectiveSkill>, unitNames: Map<string, string>): ViewerFacts => ({
  viewerId: base.ownerUserId,
  effective: new Map([
    [MINE, effective(MINE, { hiddenBy: WINNER })],
    [WINNER, effective(WINNER, winner)],
  ]),
  installs: new Map(),
  installCount: 0,
  offers: new Map(),
  lastUse: new Map(),
  unitNames,
});

describe("viewerStateOf: Hidden by (D-20)", () => {
  it("names the unit whose rule requires the winner", () => {
    const viewer = viewerStateOf(
      base,
      facts(
        { reason: "mandatory_unit", mandatory: true, requiredUnitId: SALES },
        new Map([[SALES, "Sales"]]),
      ),
      true,
    );
    expect(viewer.state).toBe("hidden");
    expect(viewer.hiddenBy).toEqual({
      skillId: WINNER,
      title: "Brand voice",
      reason: "required_unit",
      unitName: "Sales",
    });
    expect(SkillRowViewer.parse(viewer)).toEqual(viewer);
  });

  it("carries no unit name for a company rule or a more recent install", () => {
    for (const winner of [
      { reason: "mandatory_org", mandatory: true } as const,
      { reason: "installed", mandatory: false } as const,
    ]) {
      const viewer = viewerStateOf(base, facts(winner, new Map()), true);
      expect(viewer.hiddenBy).toBeDefined();
      expect(viewer.hiddenBy).not.toHaveProperty("unitName");
      expect(SkillRowViewer.parse(viewer)).toEqual(viewer);
    }
  });
});

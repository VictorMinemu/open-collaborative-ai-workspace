import { MODULE_CATALOG, type OrgRole, type Permission } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { orgResource, unitResource, workProjectResource } from "./policy";
import { decide, type PrincipalFacts, type ResourceFacts, type RuleFact } from "./resolve";

/**
 * The skill grains (Phase 07.27, D-10, D-15, D-18, D-27, D-36) through the pure resolver over in-memory facts (no
 * database), like `resolve.test.ts`: who publishes and requires skills where, and what the Skills module switch takes.
 */

function user(id: string, orgRole: OrgRole, extra: Partial<PrincipalFacts> = {}): PrincipalFacts {
  return {
    kind: "user",
    id,
    orgRole,
    deactivated: false,
    memberUnitPaths: [],
    leadOfUnitIds: new Set(),
    ...extra,
  };
}

function rule(extra: Partial<RuleFact> & Pick<RuleFact, "permission" | "effect">): RuleFact {
  return {
    id: "rule-1",
    scopeUnitId: null,
    subjectKind: "everyone",
    subjectId: null,
    tool: null,
    pathPrefix: null,
    ...extra,
  };
}

const allowed = (p: PrincipalFacts, r: ResourceFacts, perm: Permission, rules: RuleFact[] = []) =>
  decide(p, r, rules, perm).allowed;

// The tree: Commercial › Sales › Sales EU; Finance beside it; Engineering › Atlas and Orion (team projects).
const COMMERCIAL = "dept-commercial";
const SALES = "team-sales";
const SALES_EU = "team-sales-eu";
const FINANCE = "dept-finance";
const ENGINEERING = "dept-engineering";
const ATLAS = "proj-atlas";
const ORION = "proj-orion";

const commercial = unitResource({ id: COMMERCIAL, path: [COMMERCIAL] });
const sales = unitResource({ id: SALES, path: [COMMERCIAL, SALES] });
const salesEu = unitResource({ id: SALES_EU, path: [COMMERCIAL, SALES, SALES_EU] });
const finance = unitResource({ id: FINANCE, path: [FINANCE] });

describe("skill grains in the resolver (07.27)", () => {
  it("project_creator confers skill.publish on that project only (D-27)", () => {
    const ANA = "u-ana";
    for (const role of ["standard", "developer"] as const) {
      const ana = user(ANA, role, {
        memberUnitPaths: [
          [ENGINEERING, ATLAS],
          [ENGINEERING, ORION],
        ],
      });
      const atlas = workProjectResource(
        { id: ATLAS, path: [ENGINEERING, ATLAS], access: "member", createdBy: ANA },
        ANA,
      );
      const orion = workProjectResource(
        { id: ORION, path: [ENGINEERING, ORION], access: "member", createdBy: "u-someone-else" },
        ANA,
      );
      expect(atlas.relations.has("project_creator")).toBe(true);
      expect(allowed(ana, atlas, "skill.publish"), role).toBe(true);
      // The relation confers publishing only: requiring a skill and governance stay with leads and admins.
      expect(allowed(ana, atlas, "skill.enforce"), role).toBe(false);
      expect(allowed(ana, atlas, "skill.manage"), role).toBe(false);
      // Another project, and the whole organization, are not hers to publish to.
      expect(allowed(ana, orion, "skill.publish"), role).toBe(false);
      expect(allowed(ana, orgResource(), "skill.publish"), role).toBe(false);
      // A creator who reaches the project only through an assigned team holds no relation.
      const viaTeam = workProjectResource(
        { id: ATLAS, path: [ENGINEERING, ATLAS], access: "team", createdBy: ANA },
        ANA,
      );
      expect(allowed(ana, viaTeam, "skill.publish"), role).toBe(false);
    }
  });

  it("an explicit deny of skill.publish beats the project creator relation (principle 6)", () => {
    const ANA = "u-ana";
    const ana = user(ANA, "standard", { memberUnitPaths: [[ENGINEERING, ATLAS]] });
    const atlas = workProjectResource(
      { id: ATLAS, path: [ENGINEERING, ATLAS], access: "lead", createdBy: ANA },
      ANA,
    );
    const deny = rule({
      id: "deny-publish",
      scopeUnitId: ATLAS,
      subjectKind: "user",
      subjectId: ANA,
      permission: "skill.publish",
      effect: "deny",
    });
    expect(decide(ana, atlas, [deny], "skill.publish")).toEqual({
      allowed: false,
      denial: {
        permission: "skill.publish",
        layer: "user",
        reason: "denied_by_rule",
        ruleId: "deny-publish",
        unitId: ATLAS,
      },
    });
  });

  it("a lead confers skill.publish and skill.enforce on the led unit and below, not on its parent nor at org scope (D-18)", () => {
    for (const role of ["standard", "lead"] as const) {
      const lia = user("u-lia", role, {
        memberUnitPaths: [[COMMERCIAL, SALES]],
        leadOfUnitIds: new Set([SALES]),
      });
      for (const perm of ["skill.publish", "skill.enforce"] as const) {
        expect(allowed(lia, sales, perm), `${role} ${perm} on Sales`).toBe(true);
        expect(allowed(lia, salesEu, perm), `${role} ${perm} on Sales EU`).toBe(true);
        expect(allowed(lia, commercial, perm), `${role} ${perm} on the parent`).toBe(false);
        expect(allowed(lia, finance, perm), `${role} ${perm} on Finance`).toBe(false);
        expect(allowed(lia, orgResource(), perm), `${role} ${perm} at org scope`).toBe(false);
      }
      // Leading a unit never confers governance of every skill.
      expect(allowed(lia, sales, "skill.manage"), role).toBe(false);
    }
  });

  it("an organization-wide skills module deny removes skill.create and skill.use from Mia and never touches skill.manage for Sam (admin)", () => {
    const moduleOff = MODULE_CATALOG.skills.patterns.map((permission, i) =>
      rule({ id: `skills-off-${i}`, permission, effect: "deny" }),
    );
    expect(moduleOff.map((r) => r.permission)).toEqual(["skill.create", "skill.use"]);

    const mia = user("u-mia", "standard");
    expect(allowed(mia, orgResource(), "skill.create")).toBe(true);
    expect(allowed(mia, orgResource(), "skill.use")).toBe(true);
    for (const perm of ["skill.create", "skill.use"] as const) {
      expect(decide(mia, orgResource(), moduleOff, perm).denial).toMatchObject({
        permission: perm,
        layer: "org",
        reason: "denied_by_rule",
      });
    }

    const sam = user("u-sam", "admin");
    expect(allowed(sam, orgResource(), "skill.manage", moduleOff)).toBe(true);
    expect(allowed(sam, orgResource(), "skill.publish", moduleOff)).toBe(true);
    expect(allowed(sam, orgResource(), "skill.enforce", moduleOff)).toBe(true);
    // Deny beats every role: the switch also takes the admin's own use.
    expect(allowed(sam, orgResource(), "skill.use", moduleOff)).toBe(false);
  });

  it("no allow rule grants skill.manage, and no bot holds a skill grain (D-36)", () => {
    const mia = user("u-mia", "standard");
    const allowAll = rule({ id: "allow-skills", permission: "skill.*", effect: "allow" });
    expect(allowed(mia, orgResource(), "skill.manage", [allowAll])).toBe(false);
    // The team-surface grains are delegable (an admin may hand them out with an allow rule).
    expect(allowed(mia, orgResource(), "skill.publish", [allowAll])).toBe(true);

    const bot: PrincipalFacts = {
      kind: "agent",
      id: "a-bot",
      orgRole: null,
      deactivated: false,
      memberUnitPaths: [],
      leadOfUnitIds: new Set(),
    };
    for (const perm of [
      "skill.create",
      "skill.use",
      "skill.publish",
      "skill.enforce",
      "skill.manage",
    ] as const) {
      expect(allowed(bot, orgResource(), perm), perm).toBe(false);
    }
  });
});

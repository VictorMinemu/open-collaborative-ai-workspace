import { MODULE_CATALOG, NON_DELEGABLE_PERMISSIONS, type OrgRole } from "@ocw/contracts";
import { expect, it } from "vitest";
import { orgResource, unitResource } from "./policy";
import { decide, type PrincipalFacts, type RuleFact } from "./resolve";

const org = orgResource();
function member(role: OrgRole): PrincipalFacts {
  return {
    kind: "user",
    id: "member",
    orgRole: role,
    deactivated: false,
    memberUnitPaths: [["a", "b"]],
    leadOfUnitIds: new Set(["a"]),
  };
}
function rule(permission: string, effect: "allow" | "deny", scopeUnitId: string | null = null): RuleFact {
  return {
    id: "rule",
    permission,
    effect,
    subjectKind: "everyone",
    subjectId: null,
    scopeUnitId,
    tool: null,
    pathPrefix: null,
  };
}
it("reserves release and sharing for admins subject to inherited denials", () => {
  for (const role of ["standard", "developer", "lead", "admin"] as const) {
    const user = member(role);
    for (const permission of ["mini_app.publish", "mini_app.share"] as const) {
      expect(NON_DELEGABLE_PERMISSIONS).toContain(permission);
      expect(
        decide(user, org, [rule(permission, "allow"), rule("mini_app.*", "allow")], permission).allowed,
      ).toBe(role === "admin");
      expect(decide(user, org, [rule(permission, "deny", "a")], permission).allowed).toBe(false);
    }
    for (const permission of ["mini_app.use", "mini_app.draft"] as const) {
      expect(MODULE_CATALOG.mini_apps.patterns).toContain(permission);
      expect(decide(user, org, [], permission).allowed).toBe(true);
      expect(decide(user, unitResource({ id: "a", path: ["a"] }), [], permission).allowed).toBe(false);
      expect(decide({ ...user, deactivated: true }, org, [], permission).allowed).toBe(false);
      expect(
        decide(user, org, [rule("mini_app.*", "deny", "a"), rule(permission, "allow", "b")], permission)
          .allowed,
      ).toBe(false);
    }
  }
});
it("limits agents to the acting human's current member permissions", () => {
  const agent: PrincipalFacts = { ...member("admin"), kind: "agent", orgRole: null, id: "agent" };
  const asHuman = { principal: member("admin"), resource: org };
  expect(decide(agent, org, [rule("mini_app.*", "allow")], "mini_app.share").allowed).toBe(false);
  expect(decide(agent, org, [], "mini_app.use", asHuman).allowed).toBe(true);
  expect(decide(agent, org, [], "mini_app.publish", asHuman).allowed).toBe(false);
  expect(decide(agent, org, [rule("mini_app.use", "deny", "a")], "mini_app.use", asHuman).allowed).toBe(
    false,
  );
});

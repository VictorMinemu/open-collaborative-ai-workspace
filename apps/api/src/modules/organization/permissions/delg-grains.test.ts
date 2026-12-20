import { MODULE_CATALOG, NON_DELEGABLE_PERMISSIONS, Permission } from "@ocw/contracts";
import { expect, it } from "vitest";
import { agentResource, orgResource, unitResource } from "./policy";
import { decide, type PrincipalFacts, type RuleFact } from "./resolve";

const person: PrincipalFacts = {
  kind: "user",
  id: "sam",
  orgRole: "developer",
  deactivated: false,
  memberUnitPaths: [["sales"]],
  leadOfUnitIds: new Set(["sales"]),
};
const bot: PrincipalFacts = {
  ...person,
  kind: "agent",
  id: "cedar",
  orgRole: null,
  memberUnitPaths: [],
  leadOfUnitIds: new Set(),
};
const unit = unitResource({ id: "sales", path: ["sales"] });
const acting = { principal: person, resource: unit };
const allow = (principal: PrincipalFacts, permission: string): RuleFact => ({
  id: principal.id + permission,
  scopeUnitId: "sales",
  subjectKind: principal.kind === "user" ? "user" : "agent",
  subjectId: principal.id,
  permission,
  effect: "allow",
  tool: null,
  pathPrefix: null,
});
const grant = "bot.delegate_create";
it("adds exactly three default-denied permissions on the Bots surface", () => {
  for (const grain of ["bot.delegate_propose", "bot.delegate_create", "bot.delegate_configure"] as const) {
    expect(Permission.safeParse(grain).success).toBe(true);
    expect(MODULE_CATALOG.bots.patterns).toContain(grain);
    for (const p of [person, bot, { ...person, orgRole: "admin" as const }])
      expect(decide(p, unit, [], grain).allowed).toBe(false);
  }
  expect(NON_DELEGABLE_PERMISSIONS).toContain("bot.manage");
});
it("requires two exact direct grants at the target even with other memberships or a wildcard", () => {
  const rules = [allow(bot, grant), allow(person, grant), allow(bot, "bot.manage_unit")];
  const can = (r: RuleFact[]) => decide(bot, unit, r, grant, acting).allowed;
  expect(can(rules)).toBe(true);
  for (const missing of rules) expect(can(rules.filter((r) => r !== missing))).toBe(false);
  expect(can([...rules.slice(1), allow(bot, "bot.*")])).toBe(false);
  expect(can([...rules.slice(1), allow({ ...bot, id: "other" }, grant)])).toBe(false);
  expect(can([...rules, { ...allow(person, "bot.*"), effect: "deny", scopeUnitId: null }])).toBe(false);
  expect(
    decide(bot, unit, rules, grant, { ...acting, principal: { ...person, deactivated: true } }).allowed,
  ).toBe(false);
  expect(decide(person, orgResource(), rules, grant).allowed).toBe(false);
  expect(decide(bot, unit, rules, "bot.manage", acting).allowed).toBe(false);
});
it("permits only enabled team targets and requires both configuration rights", () => {
  const rights = [bot, person].flatMap((p) => [
    allow(p, "bot.delegate_configure"),
    allow(p, "bot.configure"),
  ]);
  for (const scope of ["team", "personal"] as const)
    for (const disabled of [false, true]) {
      const resource = agentResource(
        { scope, disabled, ownerUserId: person.id, unitPath: ["sales"] },
        person.id,
      );
      expect(
        decide(bot, resource, rights, "bot.delegate_configure", { principal: person, resource }).allowed,
      ).toBe(scope === "team" && !disabled);
      expect(
        decide(
          bot,
          resource,
          rights.filter((r) => r.permission !== "bot.configure" || r.subjectKind !== "agent"),
          "bot.delegate_configure",
          { principal: person, resource },
        ).allowed,
      ).toBe(false);
    }
});

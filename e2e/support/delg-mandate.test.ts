import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { delegatedDirective, neededRules, requireFreshActors, verifyRuleRemoval } from "./delg-mandate";

const ids = () => ({
  requester: randomUUID(),
  agent: randomUUID(),
  administrator: randomUUID(),
  reviewer: randomUUID(),
  unitId: randomUUID(),
});
it("requires named, separate people and an empty initial grant set", () => {
  const actors = ids();
  expect(() => requireFreshActors(actors, [])).not.toThrow();
  for (const key of ["reviewer", "agent", "administrator"]) {
    expect(() => requireFreshActors({ ...actors, [key]: actors.requester }, [])).toThrow();
    expect(() => requireFreshActors({ ...actors, [key]: undefined }, [])).toThrow();
  }
  expect(() => requireFreshActors({ ...actors, password: "never accepted" }, [])).toThrow();
  expect(() => requireFreshActors(actors, [{ subjectKind: "agent", subjectId: actors.agent }])).toThrow();
});
it("models each direct prerequisite independently, with no wildcard, administrator permission or ambient grant", () => {
  const actors = ids();
  const grants = neededRules(actors, "create");
  expect(grants.map((r) => [r.subjectKind, r.permission])).toEqual([
    ["user", "bot.delegate_propose"],
    ["agent", "bot.delegate_propose"],
    ["user", "bot.delegate_create"],
    ["agent", "bot.delegate_create"],
    ["agent", "bot.manage_unit"],
  ]);
  const edit = neededRules(actors, "configure");
  expect(edit.map((x) => x.permission)).toEqual([
    "bot.delegate_propose",
    "bot.delegate_propose",
    "bot.delegate_configure",
    "bot.delegate_configure",
    "bot.configure",
  ]);
  for (const rule of [...grants, ...edit]) {
    expect(rule).toMatchObject({
      effect: "allow",
      scopeUnitId: actors.unitId,
      tool: null,
      pathPrefix: null,
      subjectId: rule.subjectKind === "user" ? actors.requester : actors.agent,
    });
  }
  const organization = neededRules({ ...actors, unitId: null }, "create");
  expect(organization).toHaveLength(4);
  expect(organization.every((g) => g.scopeUnitId === null && !g.permission.startsWith("bot.manage"))).toBe(
    true,
  );
  const rules = grants.map((g) => ({ ...g, id: randomUUID() }));
  const exact = rules.at(-1);
  if (!exact) throw new Error("Missing rule");
  expect(() => verifyRuleRemoval(rules, exact, rules.slice(0, -1))).not.toThrow();
  for (const after of [
    rules,
    rules.slice(1),
    rules.slice(0, -2),
    rules.slice(0, -1).map((r) => ({ ...r, scopeUnitId: null })),
  ])
    expect(() => verifyRuleRemoval(rules, exact, after)).toThrow();
});
it("uses the ordinary plugin directive and refuses administrative fields, acting credentials or a missing argument", () => {
  const pair = ids();
  const proposal = { operation: "create", unitId: pair.unitId, name: "Clover" };
  expect(delegatedDirective(proposal)).toBe(`[[call ocw_delegate_bot ${JSON.stringify(proposal)}]]`);
  for (const extra of [
    { name: undefined },
    { agentId: pair.agent },
    { outcome: "approved" },
    { capabilities: {} },
    { ownerId: pair.requester },
    { credentials: true },
    { quorum: true },
  ])
    expect(() => delegatedDirective({ ...proposal, ...extra })).toThrow();
});

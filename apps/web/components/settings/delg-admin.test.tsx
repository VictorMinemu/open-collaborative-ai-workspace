import { DelegationMandate, delegationConfirmationChoices } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { delegationGrant } from "@/lib/delegation-queries";
import { DelegatedRuleReview } from "./delegated-rule-review";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rule = {
  subjectKind: "agent" as const,
  permission: "bot.delegate_create" as const,
  ruleId: null,
  state: "missing" as const,
};
const pair = DelegationMandate.parse({
  id: id(1),
  requester: { id: id(2), name: "Sam" },
  actor: { id: id(3), name: "Cedar" },
  unitId: id(4),
  selection: { operation: "create", unitId: id(4) },
  scopeName: "Sales",
  fields: ["name"],
  revision: 1,
  commitment: "1".repeat(64),
  status: "requested",
  permissionsReady: false,
  expiresAt: "2028-01-03T10:00:00.000Z",
  permissions: [rule],
});
it("includes only the submitted person or bot, exact scope and one missing rule", () => {
  expect(delegationGrant(pair, rule)).toEqual({
    permission: rule.permission,
    scopeUnitId: id(4),
    subjectId: id(3),
    subjectKind: "agent",
    tool: null,
    pathPrefix: null,
    effect: "allow",
  });
  expect(delegationGrant(pair, { ...rule, permission: "bot.manage" })).toBeNull();
  expect(delegationGrant(pair, { ...rule, state: "denied" })).toBeNull();
  expect(delegationGrant(pair, { ...rule, subjectKind: "user" })).toBeNull();
  expect(delegationConfirmationChoices(pair)).not.toHaveProperty("permissions");
});
it("requires separate administrative decisions and shows restrictions without a general member picker", () => {
  const markup = renderToStaticMarkup(
    <DelegatedRuleReview
      pair={{
        ...pair,
        permissions: [
          rule,
          { ...rule, subjectKind: "user", state: "denied" },
          { ...rule, ruleId: id(5), permission: "bot.manage_unit", state: "allowed" },
        ],
      }}
      busy={false}
      onGrant={() => {}}
      onRemove={() => {}}
    />,
  );
  for (const text of [
    "Organization permissions",
    "Sales",
    "Sam",
    "Cedar",
    "Grant permission",
    "Remove permission",
    "Denied",
    "bot.delegate_create",
    "bot.manage_unit",
  ])
    expect(markup).toContain(text);
  expect(markup.match(/Grant permission/g)).toHaveLength(1);
  expect(markup).not.toContain("Confirm pairing");
});

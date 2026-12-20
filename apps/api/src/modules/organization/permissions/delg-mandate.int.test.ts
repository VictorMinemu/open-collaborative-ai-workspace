import { randomUUID } from "node:crypto";
import type { DelegationSelection } from "@ocw/contracts";
import { expect, it } from "vitest";
import { directDelegationRule, grantDelegation, ownDelegationBot } from "../../../testing-delegation";
import { keysFixture } from "../../../testing-keys";
import { resolveDelegatedAuthority } from "../index";

const setup = keysFixture();
const resolve = (requesterId: string, agentId: string, selection: DelegationSelection) => {
  const { orgA, stack } = setup();
  return stack.built.core.db.withTenant({ organizationId: orgA, userId: requesterId }, (tx) =>
    resolveDelegatedAuthority(tx, { requesterId, agentId, selection }),
  );
};
it("requires independent exact unit grants and a current owner in the led subtree", async () => {
  const f = setup(),
    { agentId } = await ownDelegationBot(f, f.marta);
  const can = (unitId: string | null = f.salesEast) =>
    resolve(f.martaId, agentId, { operation: "create", unitId });
  const before = await can();
  expect(before).toMatchObject({ eligible: true, canConfirm: false, allowed: false });
  const rules = await grantDelegation(f, f.martaId, agentId, f.salesEast);
  const after = await can();
  expect(after).toMatchObject({ eligible: true, canConfirm: true, allowed: false, unitId: f.salesEast });
  expect(after?.digest).not.toBe(before?.digest);
  expect((await can(f.sales)).canConfirm).toBe(false);
  expect((await can(f.marketing)).eligible).toBe(false);
  expect((await can(null)).canConfirm).toBe(false);
  expect((await can(randomUUID())).eligible).toBe(false);
  expect((await resolve(f.victorId, agentId, { operation: "create", unitId: f.salesEast })).eligible).toBe(
    false,
  );
  for (const rule of rules) {
    expect((await f.victor.request("DELETE", `/api/v1/permission-rules/${rule.id}`)).status).toBe(200);
    expect((await can()).canConfirm).toBe(false);
    await directDelegationRule(
      f,
      rule.subjectKind === "agent" ? "agent" : "user",
      String(rule.subjectId),
      f.salesEast,
      rule.permission,
    );
    expect((await can()).canConfirm).toBe(true);
  }
  await directDelegationRule(f, "user", f.martaId, f.salesEast, "bot.tool.use", "deny", "ocw_delegate_bot");
  expect((await can()).canConfirm).toBe(false);
});
it("never grants an agent bot.manage or confuses direct administrator rights with a pairing", async () => {
  const f = setup(),
    { agentId } = await ownDelegationBot(f, f.victor);
  const can = () => resolve(f.victorId, agentId, { operation: "create", unitId: null });
  expect((await can()).canConfirm).toBe(false);
  await grantDelegation(f, f.victorId, agentId, null);
  const access = await can();
  expect(access).toMatchObject({ canConfirm: true, allowed: false });
  expect(access.permissions.some((p) => p.subjectKind === "agent" && p.permission === "bot.manage")).toBe(
    false,
  );
  await f.su.query("update app.agents set status='disabled' where id=$1", [agentId]);
  expect((await can()).eligible).toBe(false);
});
it("limits edits to a visible ready team bot with both configuration rights", async () => {
  const f = setup(),
    { agentId } = await ownDelegationBot(f, f.sam);
  await f.su.query("update app.agents set status='ready' where id=$1 and scope='team'", [f.keeperId]);
  const can = (targetId = f.keeperId) => resolve(f.samId, agentId, { operation: "configure", targetId });
  await grantDelegation(f, f.samId, agentId, null, "configure");
  expect((await can()).canConfirm).toBe(false);
  await directDelegationRule(f, "user", f.samId, null, "bot.configure");
  expect(await can()).toMatchObject({ canConfirm: true, allowed: false, unitId: null });
  for (const id of [agentId, randomUUID(), f.eveId]) expect((await can(id)).eligible).toBe(false);
  await directDelegationRule(f, "agent", agentId, null, "bot.configure", "deny");
  expect((await can()).canConfirm).toBe(false);
});

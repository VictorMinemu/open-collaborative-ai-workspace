import type { APIRequestContext } from "@playwright/test";
import { ApprovalDetail } from "../../packages/contracts/src/approvals";
import { Id } from "../../packages/contracts/src/common";
import { DelegationProposal } from "../../packages/contracts/src/delegation";
import { CreatePermissionRuleRequest, type PermissionRule } from "../../packages/contracts/src/organization";
import type { FakeCellPlugin, MentionPayload } from "./fake-cell-plugin";

type Actors = {
  administrator: string;
  agent: string;
  requester: string;
  reviewer: string;
  unitId: string | null;
};
type Installed = Pick<
  PermissionRule,
  "id" | "subjectKind" | "subjectId" | "permission" | "effect" | "scopeUnitId" | "pathPrefix" | "tool"
>;
function verify(check: boolean): asserts check {
  if (!check) throw new Error("Missing independent delegation prerequisite");
}
export function requireFreshActors(
  input: unknown,
  rules: Pick<PermissionRule, "subjectKind" | "subjectId">[],
): asserts input is Actors {
  verify(
    !!input &&
      typeof input === "object" &&
      Object.keys(input).sort().join(",") === "administrator,agent,requester,reviewer,unitId",
  );
  const { administrator, agent, requester, reviewer, unitId } = input as Actors;
  verify(unitId === null || Id.safeParse(unitId).success);
  const values = [administrator, agent, requester, reviewer, ...(unitId ? [unitId] : [])];
  verify(values.every((id) => Id.safeParse(id).success) && new Set(values).size === values.length);
  verify(!rules.some((r) => r.subjectKind === "agent" && r.subjectId === agent));
}
/** The unit's actual lead (or the organization's administrator) must already
 * have direct rights. The test may click only these exact missing grants. */
export function neededRules(actors: Actors, operation: "create" | "configure") {
  requireFreshActors(actors, []);
  const result: CreatePermissionRuleRequest[] = [];
  const add = (subjectKind: "user" | "agent", permission: string) => {
    result.push(
      CreatePermissionRuleRequest.parse({
        subjectKind,
        permission,
        subjectId: subjectKind === "agent" ? actors.agent : actors.requester,
        scopeUnitId: actors.unitId,
        effect: "allow",
        tool: null,
        pathPrefix: null,
      }),
    );
  };
  for (const name of ["bot.delegate_propose", `bot.delegate_${operation}`]) {
    add("user", name);
    add("agent", name);
  }
  if (operation === "configure") add("agent", "bot.configure");
  else if (actors.unitId) add("agent", "bot.manage_unit");
  return result;
}
export function sameGrant(rule: Omit<Installed, "id">, expected: Omit<Installed, "id">) {
  return (
    rule.subjectKind === expected.subjectKind &&
    rule.subjectId === expected.subjectId &&
    rule.permission === expected.permission &&
    rule.scopeUnitId === expected.scopeUnitId &&
    rule.effect === expected.effect &&
    rule.tool === expected.tool &&
    rule.pathPrefix === expected.pathPrefix
  );
}
export function verifyRuleRemoval(before: Installed[], removed: Installed, after: Installed[]) {
  const exact = before.filter((r) => r.id === removed.id);
  verify(exact.length === 1 && !!exact[0] && sameGrant(exact[0], removed));
  verify(before.length === after.length + 1 && !after.some((r) => r.id === removed.id));
  for (const old of before)
    if (old.id !== removed.id) verify(after.some((r) => r.id === old.id && sameGrant(r, old)));
}
export function delegatedDirective(proposal: unknown) {
  const typed = DelegationProposal.safeParse(proposal);
  verify(typed.success);
  return `[[call ocw_delegate_bot ${JSON.stringify(typed.data)}]]`;
}
/** Run through an ordinary person-authored DM and the installed fake cell
 * directive. No agent credentials, grants or votes may be supplied here. */
export async function proposeDelegatedChange(
  source: {
    owner: APIRequestContext;
    reviewer: APIRequestContext;
    cell: FakeCellPlugin;
    actors: Actors;
    dmId: string;
  },
  proposal: DelegationProposal,
  expected: "proposed" | "refused",
) {
  const { API_URL } = await import("../tests/env");
  const { BASE_URL, userIdOf } = await import("./actors");
  const { owner, reviewer, cell, actors, dmId } = source;
  requireFreshActors(actors, []);
  // The browser work and the proposal have to share the original
  // authenticated session. Use its own request context with absolute URLs.
  const headers = { origin: BASE_URL };
  const profile = await owner.get(`${API_URL}/api/v1/me`, { headers });
  verify(
    owner !== reviewer &&
      profile.ok() &&
      (await profile.json()).user.id === actors.requester &&
      (await userIdOf(reviewer)) === actors.reviewer,
  );
  const sent = await owner.post(`${API_URL}/api/v1/conversations/${dmId}/messages`, {
    headers,
    data: { body: delegatedDirective(proposal) },
  });
  verify(sent.ok());
  const message = { id: Id.parse((await sent.json()).id) };
  const event = await cell.waitFor(
    (e) => e.type === "agent.mention.v1" && (e.data as unknown as MentionPayload).message?.id === message.id,
    20_000,
  );
  const turn = event.data as unknown as MentionPayload;
  verify(turn.agent.id === actors.agent && turn.conversation.id === dmId);
  await cell.waitUntil(
    () =>
      cell.doneReports.some((r) => r.eventId === turn.eventId && r.status === 200 && r.outcome === "replied"),
    20_000,
  );
  const calls = cell.delegationRequests.filter((r) => r.eventId === turn.eventId);
  if (expected === "refused") {
    verify(
      calls.length === 0
        ? !turn.turn?.tools.includes("ocw_delegate_bot")
        : calls.length === 1 && calls[0]?.status === "refused",
    );
    return null;
  }
  const call = calls[0];
  verify(calls.length === 1 && call?.status === "proposed" && !!call.approvalId);
  const id = call.approvalId;
  async function inspect(client: APIRequestContext) {
    const res = await client.get(`${API_URL}/api/v1/approvals/${id}`, { headers });
    verify(res.ok());
    const detail = ApprovalDetail.safeParse(await res.json());
    verify(detail.success && detail.data.view.type === "delegation");
    const { review } = detail.data.view;
    verify(
      review.requester.id === actors.requester &&
        review.actor.id === actors.agent &&
        review.unitId === actors.unitId,
    );
    return { hash: detail.data.actionHash, target: review.targetId, review };
  }
  const result = await inspect(owner);
  const independent = await inspect(reviewer);
  verify(result.target === independent.target && result.hash === independent.hash);
  return { id, hash: result.hash, target: result.target, requestId: message.id };
}

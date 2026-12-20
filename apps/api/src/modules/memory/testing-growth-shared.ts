import { ApprovalDetail } from "@ocw/contracts";
import { growthContext, salesChannel } from "../../testing-growth-review";
import type { GrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { dispatchGrowth } from "../memory-growth/dispatch";
import { reviewRecipe } from "../memory-growth/review-request";
import { applySharedReview } from "../memory-growth/shared";

export async function stagedTeamChange(s: GrowthWorld) {
  const { deps, enroll, night } = growthContext(s);
  await salesChannel(s);
  await enroll({ sharedScopeId: s.ids.teamScope });
  const messageId = await s.post("Give the team a brief summary first.");
  const direct = await s.post("Private owner detail", { conv: s.conv.dm });
  await s.su.query("update app.agent_turns set done_at=now() where message_id=$1", [direct]);
  const run = await night();
  const result = await dispatchGrowth(deps, run, reviewRecipe("shared"));
  if (!result.ok) throw Error(result.reason);
  const apply = () => applySharedReview(deps, run, result);
  const staged = await apply();
  if (!staged.ok) throw Error(staged.reason);
  const id = staged.approvalIds[0]!;
  const route = `/api/v1/approvals/${id}`;
  const view = async () => ApprovalDetail.parse(await ok(s.lia.request("GET", route)));
  const detail = await view();
  const decision = { outcome: "approved", actionHash: detail.actionHash };
  const decide = (actor = s.lia) => actor.request("POST", `${route}/decision`, decision);
  return { id, apply, route, detail, view, decide, messageId, run };
}

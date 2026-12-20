import { ApprovalDetail, type MemoryProposalOp } from "@ocw/contracts";
import { finishFixtureTurns } from "../../testing";
import type { GrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import type { CreateMemoryProposalInput } from "./index";

/** A real delivered turn, the ordinary memory service and the existing single-decision route. */
export async function spillProposal(
  s: GrowthWorld,
  op: MemoryProposalOp,
  content: string,
  baseVersion?: number,
) {
  // Each proposal starts its own turn after the preceding proposal and any decision reply finish.
  await finishFixtureTurns(s.stack, s.su, s.conv.dm, s.nova);
  const message = await s.post("Propose this change for Sales", { conv: s.conv.dm });
  const { rows } = await s.su.query(
    "select event_id from app.agent_turns where message_id=$1 and agent_id=$2",
    [message, s.nova],
  );
  if (rows.length !== 1) throw new Error("Expected one dispatched turn");
  const input: CreateMemoryProposalInput = {
    origin: { kind: "agent_turn", eventId: rows[0].event_id, agentId: s.nova },
    scope: s.ids.teamScope,
    path: "MEMORY.md",
    op,
    content,
    ...(baseVersion ? { baseVersion } : {}),
  };
  const { core, memory } = s.stack.built;
  const scan = await memory.prescan(s.orgA, input);
  const propose = (a: CreateMemoryProposalInput = input) =>
    core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) => memory.propose(tx, a, scan));
  const open = async () => {
    const result = await propose();
    if ("refused" in result) throw new Error(result.refused);
    const id = result.approvalId;
    const path = `/api/v1/approvals/${id}`;
    const load = async () => ApprovalDetail.parse(await ok(s.lia.request("GET", path)));
    const detail = await load();
    if (detail.view.type !== "memory_proposal") throw new Error("Expected a memory diff");
    return {
      id,
      path,
      detail,
      load,
      view: detail.view.proposal,
      decide: (actionHash = detail.actionHash) =>
        s.lia.request("POST", `${path}/decision`, { outcome: "approved", actionHash }),
    };
  };
  return { input, scan, propose, open };
}
export const readPair = async (s: GrowthWorld) =>
  (
    await s.su.query(
      `select f.id,f.path,f.content,f.version,r.approval_request_id from app.memory_files f
 left join app.memory_file_revisions r on r.file_id=f.id and r.version=f.version where f.scope_id=$1 and (f.path='MEMORY.md' or f.path like 'topics/main-%') order by f.path`,
      [s.ids.teamScope],
    )
  ).rows;

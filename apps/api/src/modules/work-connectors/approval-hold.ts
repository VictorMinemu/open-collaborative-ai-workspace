import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import type { WorkPromptPrincipal } from "../connectors";
import { loadPrincipalFacts } from "../organization";
import {
  type ApprovalFacts,
  approvalFactsFor,
  approvalModesFor,
  loadToolApprovalPolicies,
  resolveToolApproval,
  type StoredPolicy,
} from "../tool-approval";

/**
 * THE APPROVAL HOLD, UNTIL PLAN 07.42-13 (ADR-0117 §4). A bridge call cannot ask a person yet, so everything that
 * would need one is refused, in the grant and again in every call:
 *
 * - a tool that may change something, in every permission mode (`plan_mode` when that is what forbids it);
 * - a tool whose ADR-0026 rule asks, `when_tainted` included once the session read outside content.
 *
 * Plan 13 replaces `heldTools` with its floor and the `work_connector.call` approval. Nothing else decides this.
 */
export type Hold = "plan_mode" | "approval_required";

/**
 * The own rules of the person who asked a bot. Only their own transaction may read them (owner-only RLS), so they are
 * loaded before the author's transaction, which decides with them.
 */
export async function requesterRules(
  core: Core,
  { organizationId, authorUserId, requesterUserId }: WorkPromptPrincipal,
): Promise<readonly StoredPolicy[]> {
  if (requesterUserId === authorUserId) return [];
  const rows = await core.db.withTenant({ organizationId, userId: requesterUserId }, (tx) =>
    loadToolApprovalPolicies(tx, requesterUserId),
  );
  return rows.filter((r) => r.scopeUserId === requesterUserId);
}

/** Why each of `tools` may not run now; a tool that is absent may. In the author's transaction. */
export async function heldTools(
  tx: Tx,
  principal: WorkPromptPrincipal,
  tools: readonly { name: string; readOnly: boolean }[],
  requester: readonly StoredPolicy[],
): Promise<ReadonlyMap<string, Hold>> {
  const held = new Map<string, Hold>();
  const { authorUserId, requesterUserId, sponsorAgentId: agentId } = principal;
  const policies = [...(await loadToolApprovalPolicies(tx, authorUserId)), ...requester];
  const facts: ApprovalFacts[] = [];
  for (const userId of new Set([authorUserId, requesterUserId]))
    facts.push(
      agentId
        ? await approvalFactsFor(tx, { agentId, userId })
        : {
            humanUserId: userId,
            agentUnitPath: null,
            humanUnitPaths: (await loadPrincipalFacts(tx, { kind: "user", userId })).memberUnitPaths,
          },
    );
  // What a turn of the bot itself would ask: a personal bot's defaults and its owner's choices are not policies.
  const names = tools.map((t) => t.name);
  const bots = agentId ? await approvalModesFor(tx, { agentId, userId: requesterUserId }, names) : null;
  for (const { name, readOnly } of tools) {
    const modes = [bots?.get(name), ...facts.map((f) => resolveToolApproval(policies, f, name)?.mode)];
    const asks = modes.includes("always") || (principal.tainted && modes.includes("when_tainted"));
    if (!readOnly) held.set(name, principal.permissionMode === "plan" ? "plan_mode" : "approval_required");
    else if (asks) held.set(name, "approval_required");
  }
  return held;
}

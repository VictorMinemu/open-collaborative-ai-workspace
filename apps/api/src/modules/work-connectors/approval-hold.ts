import { strictestMode, type ToolApprovalMode } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import type { WorkPromptPrincipal } from "../connectors";
import { loadPrincipalFacts } from "../organization";
import {
  type ApprovalFacts,
  approvalFactsFor,
  approvalModesFor,
  loadToolApprovalPolicies,
  type ResolvedApproval,
  resolveToolApproval,
  type StoredPolicy,
} from "../tool-approval";
import { decideFloor, ruleAsks } from "./floor";

/**
 * Phase 07.42-13 (ADR-0117 §4): whether a bridge call runs, asks a person or is refused. `verdictsFor` decides it in the
 * grant and again in every call, and once more when an approved call is claimed.
 *
 * The rules of the organization and its units apply to the author, to the person who asked a bot and to the bot, as one
 * set: the strictest carries the decision and names who decides, "the requester" being the prompt's author. The own
 * rules of either person only add. One decision by one person is all a `work_connector.call` can hold, so a call that
 * would need anything else is refused with `approval_required`:
 *
 * - a rule with a reviewer quorum;
 * - an own rule of the author beside a shared rule that names somebody else, which are two consents;
 * - an own rule, or a bot's own default, of the person who asked: they are not the author, whose accounts these are.
 */
export type Verdict = "run" | "ask" | "plan_mode" | "approval_required";
/** Whose accounts, who asked and through which bot. A person at a mini app is the first two, without a bot. */
export type CallPeople = Pick<WorkPromptPrincipal, "authorUserId" | "requesterUserId" | "sponsorAgentId">;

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

/** The units a call reaches: the bot's, the author's and the asker's. */
async function factsOf(tx: Tx, { authorUserId, requesterUserId, sponsorAgentId }: CallPeople) {
  const facts: ApprovalFacts[] = [];
  for (const userId of new Set([authorUserId, requesterUserId]))
    facts.push(
      sponsorAgentId
        ? await approvalFactsFor(tx, { agentId: sponsorAgentId, userId })
        : {
            agentUnitPath: null,
            humanUnitPaths: (await loadPrincipalFacts(tx, { kind: "user", userId })).memberUnitPaths,
          },
    );
  return {
    agentUnitPath: facts[0]?.agentUnitPath ?? null,
    humanUnitPaths: facts.flatMap((f) => f.humanUnitPaths),
  };
}

/** The rule of the organization or a unit that asks for this tool now; null when none does. Reads no personal rule. */
export async function sharedRuleAsking(
  tx: Tx,
  people: CallPeople,
  tool: string,
  tainted: boolean,
): Promise<ResolvedApproval | null> {
  const shared = (await loadToolApprovalPolicies(tx)).filter((r) => !r.scopeUserId);
  const rule = resolveToolApproval(shared, await factsOf(tx, people), tool);
  return ruleAsks(rule?.mode, tainted) ? rule : null;
}

const ownMode = (rules: readonly StoredPolicy[], userId: string, tool: string) =>
  resolveToolApproval(
    rules.filter((r) => r.scopeUserId === userId),
    { humanUserId: userId, agentUnitPath: null, humanUnitPaths: [] },
    tool,
  )?.mode;

/** The verdict on each tool, by its catalog name. In the author's transaction; `requester` is `requesterRules`. */
export async function verdictsFor(
  tx: Tx,
  principal: CallPeople & Pick<WorkPromptPrincipal, "tainted" | "permissionMode">,
  tools: readonly { name: string; readOnly: boolean }[],
  requester: readonly StoredPolicy[],
): Promise<ReadonlyMap<string, Verdict>> {
  const { authorUserId, requesterUserId, sponsorAgentId: agentId, tainted, permissionMode } = principal;
  const policies = await loadToolApprovalPolicies(tx, authorUserId);
  const shared = policies.filter((r) => !r.scopeUserId);
  const facts = await factsOf(tx, principal);
  // What a turn of the bot itself would ask: a personal bot's defaults and its owner's choices are not policies.
  const names = tools.map((t) => t.name);
  const bots = agentId ? await approvalModesFor(tx, { agentId, userId: requesterUserId }, names) : null;
  const asks = (mode: ToolApprovalMode | undefined) => ruleAsks(mode, tainted);

  const verdictOn = ({ name, readOnly }: { name: string; readOnly: boolean }): Verdict => {
    const rule = resolveToolApproval(shared, facts, name);
    const author = ownMode(policies, authorUserId, name);
    const asker = ownMode(requester, requesterUserId, name);
    const bot = bots?.get(name);
    const modes = [rule?.mode, author, asker, bot].filter((m) => m !== undefined);
    const verdict = decideFloor({
      mode: permissionMode,
      readOnly,
      rule: modes.length > 0 ? strictestMode(modes) : null,
      tainted,
    });
    if (verdict !== "ask") return verdict;
    const named = asks(rule?.mode) ? rule : null;
    if (named?.quorumRules?.length) return "approval_required";
    if (named && named.approverKind !== "requester" && asks(author)) return "approval_required";
    if (requesterUserId !== authorUserId && (asks(asker) || (asks(bot) && !named)))
      return "approval_required";
    return "ask";
  };
  return new Map(tools.map((tool) => [tool.name, verdictOn(tool)]));
}

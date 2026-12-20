import type { QuorumObligation, QuorumSeatGroup } from "@ocw/contracts";
import type { ResolvedApproval } from "./resolve";

/** A personal preference never supplies a signature. Preserve the independent
 * seats even when the member must confirm the same action as well. */
export function mandatoryReview(
  rule: ResolvedApproval | null,
  turn: { tainted: boolean },
  options: { floor: boolean; explicitAsk: boolean; asksByDefault: boolean },
) {
  const active = (mode: ResolvedApproval["mode"] | undefined) =>
    mode === "always" || (mode === "when_tainted" && turn.tainted);
  const quorum = !!rule?.quorumRules?.length;
  const personal =
    options.explicitAsk || active(rule?.requesterMode) || (!!rule?.scopeUserId && active(rule.mode));
  const requesterDecides = options.floor || personal || (quorum && options.asksByDefault);
  const independent =
    quorum || (requesterDecides && active(rule?.mode) && rule?.approverKind !== "requester");
  return { requesterDecides, independent };
}

/** Maximum bipartite matching. A person assigned to an earlier broad group may be needed for a narrower one. */
export function seatProgress(groups: readonly QuorumSeatGroup[], votes: readonly string[]) {
  const people = new Set(votes);
  const slots = groups.flatMap((g) => Array.from({ length: g.seats }, () => g.eligibleIds));
  const matched = new Map<string, number>();
  function place(i: number, seen: Set<string>): boolean {
    for (const id of slots[i] ?? []) {
      if (!people.has(id) || seen.has(id)) continue;
      seen.add(id);
      const previous = matched.get(id);
      if (previous === undefined || place(previous, seen)) {
        matched.set(id, i);
        return true;
      }
    }
    return false;
  }
  for (let i = 0; i < slots.length; i++) place(i, new Set());
  return { required: slots.length, completed: matched.size };
}
export function reviewProgress(
  obligations: readonly QuorumObligation[],
  votes: readonly string[],
  requesterId: string,
  requesterRequired: boolean,
  confirmed: boolean,
) {
  const people = votes.filter((id) => id !== requesterId);
  const groups = obligations.map((o) => seatProgress(o.groups, people));
  const satisfied =
    groups.length > 0 &&
    groups.every((g) => g.required > 0 && g.completed === g.required) &&
    (!requesterRequired || confirmed);
  return { groups, satisfied };
}

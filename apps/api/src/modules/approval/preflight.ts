import type { ApprovalDecisionRequest } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { AuthContext } from "../../core";
import type { ApprovalService } from "./service";

/** A kind may need immutable storage IO before a human decision. Preparation only installs
 * request-local evidence on the upcoming transaction. It cannot cast a vote, approve or apply. */
type Prepare = (
  actor: AuthContext,
  id: string,
  decision: ApprovalDecisionRequest,
) => Promise<((tx: Tx) => void) | null>;
const handlers = new WeakMap<ApprovalService, Set<Prepare>>();

export function registerDecisionPreflight(service: ApprovalService, prepare: Prepare) {
  const group = handlers.get(service) ?? new Set<Prepare>();
  group.add(prepare);
  handlers.set(service, group);
  return () => {
    group.delete(prepare);
  };
}

export async function prepareDecision(
  service: ApprovalService,
  actor: AuthContext,
  id: string,
  decision: ApprovalDecisionRequest,
) {
  const binders: ((tx: Tx) => void)[] = [];
  for (const prepare of handlers.get(service) ?? []) {
    const bind = await prepare(actor, id, decision);
    if (bind) binders.push(bind);
  }
  return (tx: Tx) => {
    for (const bind of binders) bind(tx);
  };
}

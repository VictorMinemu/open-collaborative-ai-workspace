import { Id } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { orgResource, type PermissionService } from "../organization";

export type MiniAppActor = {
  userId: string;
  agentId?: string;
  turnBoardId?: string;
  turnMessageId?: string;
  readers?: readonly string[];
};
export type AppAuthority = { use: boolean; draft: boolean; publish: boolean; share: boolean };

/** Load new facts after each lock wait. A grant never implies membership or an acting human. */
export async function appAuthority(
  tx: Tx,
  perms: PermissionService,
  actor: MiniAppActor,
): Promise<AppAuthority> {
  const denied = { use: false, draft: false, publish: false, share: false };
  if (!Id.safeParse(actor.userId).success) return denied;
  if (actor.agentId !== undefined) {
    if (!Id.safeParse(actor.agentId).success) return denied;
    const principal = { kind: "agent", agentId: actor.agentId, onBehalfOfUserId: actor.userId } as const;
    const use = (await perms.decide(tx, principal, "mini_app.use", orgResource())).allowed;
    return {
      ...denied,
      use,
      draft: use && (await perms.decide(tx, principal, "mini_app.draft", orgResource())).allowed,
    };
  }
  const ids = [actor.userId];
  const facts = await perms.usersDecider(tx, ids);
  const can = (action: keyof AppAuthority) =>
    facts.allowed(ids, `mini_app.${action}`, orgResource).length === 1;
  if (!can("use")) return denied;
  return { use: true, draft: can("draft"), publish: can("publish"), share: can("share") };
}

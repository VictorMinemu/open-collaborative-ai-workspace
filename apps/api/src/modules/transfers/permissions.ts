import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import { agentFactsOf, type DirectoryEntry } from "../chat";
import { agentResource, channelResource, createPermissionService, orgResource } from "../organization";

const participant = (aiAccess: "owner" | "chat") =>
  channelResource({
    kind: "ai_chat",
    aiAccess,
    visibility: "private",
    viewerRole: aiAccess === "owner" ? "owner" : "member",
    archived: false,
  });
const channel = (viewerRole: "owner" | "member") =>
  channelResource({ kind: "channel", visibility: "private", viewerRole, archived: false });

/** Decide a new location without creating even a draft. The real row is checked again on delivery. */
export async function transferPermissions(core: Core, tx: Tx, userId: string, candidates: readonly string[]) {
  const perms = createPermissionService(core);
  const users = await perms.usersDecider(tx, [userId, ...candidates]);
  const me = [userId];
  const mayInvite =
    users.allowed(me, "member.read", orgResource).length &&
    users.allowed(me, "ai_chat.read", orgResource).length &&
    users.allowed(me, "ai_chat.use", orgResource).length &&
    users.allowed(me, "channel.read", () => participant("owner")).length &&
    users.allowed(me, "ai_chat.use", () => participant("owner")).length &&
    users.allowed(me, "ai_chat.share", () => participant("owner")).length;
  let people = mayInvite ? users.allowed(candidates, "ai_chat.read", orgResource) : [];
  people = users.allowed(people, "channel.read", () => participant("chat"));
  people = users.allowed(people, "ai_chat.use", () => participant("chat"));
  const owner = channel("owner");
  const member = channel("member");
  const mayOpen =
    users.allowed(me, "channel.create", orgResource).length &&
    users.allowed(me, "channel.members.add", () => owner).length &&
    users.allowed(me, "channel.read", () => owner).length &&
    users.allowed(me, "channel.post", () => owner).length;
  return {
    people: new Set(people),
    canDeliver: async (bot: DirectoryEntry) => {
      if (!mayOpen || !users.allowed(me, "bot.read", () => agentResource(agentFactsOf(bot), userId)).length)
        return false;
      const principal = { kind: "agent" as const, agentId: bot.id, onBehalfOfUserId: userId };
      return (
        (await perms.decide(tx, principal, "channel.read", member, owner)).allowed &&
        (await perms.decide(tx, principal, "channel.post", member, owner)).allowed
      );
    },
  };
}

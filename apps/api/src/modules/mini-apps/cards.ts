import { MiniAppCardView, MiniAppDraftCardView } from "@ocw/contracts";
import { miniAppCards, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import type { PostAgentMessageInput } from "../../lib/chat-agent-bridge";
import { resolveMiniAppAccess } from "./access";
import { type MiniApps, unavailable } from "./context";
import { candidate } from "./drafts";

type Reference = Pick<typeof miniAppCards.$inferInsert, "appId" | "versionId" | "releaseId">;
type AppReply = Reference & {
  agentId: string;
  userId: string;
  eventId: string;
  conversationId: string;
  threadRootId: string | null;
  origin?: PostAgentMessageInput["origin"];
  inReplyToMessageId?: string;
};

/** The server owns every field. The back-reference is inserted with the message,
 * before its realtime projection is composed. No metadata is copied into chat. */
export async function postMiniAppCard(tx: Tx, ctx: MiniApps, reply: AppReply) {
  const { organizationId, userId } = tenantOf(tx);
  const { appId, versionId, releaseId, agentId, conversationId, threadRootId, eventId } = reply;
  if (!userId || userId !== reply.userId) throw unavailable();
  if (releaseId) {
    const access = await resolveMiniAppAccess(tx, ctx, { userId, agentId }, appId);
    if (access.scope.releaseId !== releaseId || access.version.id !== versionId) throw unavailable();
  } else {
    const { detail } = await candidate(tx, ctx, userId, versionId);
    if (detail.appId !== appId || detail.authorId !== userId || detail.state !== "private")
      throw unavailable();
  }
  const kind = releaseId ? "mini_app" : "mini_app_draft";
  const title = releaseId ? "Mini app" : "App draft";
  const posted = await ctx.core.chatAgent.postAgentMessageIn(tx, {
    agentId,
    conversationId,
    threadRootId,
    onBehalfOfUserId: userId,
    ...(reply.origin ? { origin: reply.origin } : {}),
    ...(reply.inReplyToMessageId ? { inReplyToMessageId: reply.inReplyToMessageId } : {}),
    idempotencyKey: "mini-app:" + eventId,
    body: title,
    cardPlatformOwned: true,
    card: { kind, title, summary: title, status: "info", fields: [], actions: [] },
    async onInserted(tx, messageId) {
      await tx.insert(miniAppCards).values({ organizationId, appId, messageId, versionId, releaseId, kind });
    },
  });
  // A duplicate or preexisting unrelated message can never stand in for an accepted reply.
  if (!posted.created) throw unavailable();
  return posted.messageId;
}

export function registerMiniAppCardViews(ctx: MiniApps) {
  for (const kind of ["mini_app", "mini_app_draft"] as const) {
    ctx.core.chatAgent.registerCardView(kind, {
      async viewsOf(tx, messageIds, userId) {
        const result = new Map<string, MiniAppCardView | MiniAppDraftCardView>();
        // Chat calls this provider only for one currently readable card.
        if (messageIds.length !== 1 || tenantOf(tx).userId !== userId) return result;
        const [binding] = await tx
          .select()
          .from(miniAppCards)
          .where(and(inArray(miniAppCards.messageId, messageIds), eq(miniAppCards.kind, kind)));
        if (!binding) return result;
        const { versionId, appId, releaseId, messageId } = binding;
        try {
          if (!releaseId && kind === "mini_app_draft") {
            const { detail } = await candidate(tx, ctx, userId, versionId);
            if (detail.appId === appId && detail.state !== "published")
              result.set(messageId, MiniAppDraftCardView.parse({ appId, versionId }));
          } else if (releaseId && kind === "mini_app") {
            const current = await resolveMiniAppAccess(tx, ctx, { userId }, appId);
            const same = current.scope.releaseId === releaseId && current.version.id === versionId;
            const form = current.compiled.manifest.kind === "form";
            result.set(
              messageId,
              MiniAppCardView.parse(
                same ? { appId, releaseId, state: "current", form } : { appId, releaseId, state: "changed" },
              ),
            );
          }
        } catch {
          // Unavailable, expired or inaccessible references all retain the same fallback.
        }
        return result;
      },
    });
  }
}

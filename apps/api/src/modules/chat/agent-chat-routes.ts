import {
  AgentChatListQuery,
  AgentChatListResponse,
  AgentChatSummary,
  agreedDeadline,
  CoordinationBrief,
  CoordinationEvent,
  CreateAgentChatRequest,
  CreateAgentChatResponse,
  type FileRef,
  IdParams,
  type Message,
  Ok,
  type PostMessageRequest,
  UpdateAgentChatRequest,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { coordinationCases, preparationGrants } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, authOf, tenant } from "../../core";
import { badRequest, conflict, notFound } from "../../lib/errors";
import type { ObjectStorage } from "../artifact";
import { AuthzDeniedError, agentResource, type ChannelFacts, type PermissionService } from "../organization";
import {
  getAgentChat,
  listAgentChats,
  type MoveReadCursor,
  readAllAgentChats,
  updateAgentChat,
} from "./agent-chat-list";
import { copyStagedUploads } from "./agent-chat-staged";
import { agentChatOf, agentChatSummary, createAgentChat, heuristicChatTitle } from "./agent-chats";
import { agentFactsOf, type DirectoryEntry, loadDirectory } from "./directory";
import type { ResolvedFileRef } from "./file-refs";
import type { ChatRouteCtx } from "./index";
import { assertSafeChatText } from "./secret-guard";
import type { ConversationRow } from "./service";

/**
 * A person's post in a conversation already proved readable for them: the body of `POST /conversations/:id/messages`
 * (chat/index.ts), shared so a chat's first message is posted exactly like any later one.
 */
export type PostHumanMessageIn = (
  req: FastifyRequest,
  tx: Tx,
  conv: ConversationRow,
  facts: ChannelFacts,
  body: PostMessageRequest,
  /** Phase 07.25-29 (D-30): the question's file, decided by the route before its transaction (`body.fileRef`). */
  file?: ResolvedFileRef,
  brief?: CoordinationBrief,
) => Promise<Message>;

/**
 * Phase 07.25-29 (D-30): how a route posts a question that may carry a file (chat/index.ts). `questionFile` decides the
 * post's `fileRef` as the poster before any transaction (`resolveQuestionFile`; 404 `file_not_found`), and
 * `withQuestionFile` runs the post and removes the copy's objects when it fails, and `posterView` answers the poster's
 * own view of the reference.
 */
export interface QuestionFilePosting {
  questionFile(req: FastifyRequest, ref: FileRef | undefined): Promise<ResolvedFileRef | undefined>;
  withQuestionFile<T>(file: ResolvedFileRef | undefined, post: () => Promise<T>): Promise<T>;
  /** The poster's own view of the reference on the message they posted, read after the commit. */
  posterView(req: FastifyRequest, file: ResolvedFileRef | undefined, message: Message): Promise<Message>;
}

const AGENT_NOT_FOUND = "Agent not found";
/** The conversations a chat row can belong to: the agent's DM (its first chat) and the agent chats. */
const CHAT_KINDS = ["dm", "agent_chat"] as const;

/**
 * The caller's own personal agent `agentId` (D-02, T-07.23-05-02, T-07.23-10-01). Refusals, decided before anything is
 * read or written: a missing or deleted agent, someone else's personal agent, or a team bot the caller may not see →
 * 404 `agent_not_found` (the same status, code and message, so the route is no oracle); a team bot the caller sees →
 * 400 `agent_not_personal`. Its status is the caller's to judge (creating refuses a switched-off agent, listing does
 * not). Exported through the chat module's public interface for the per-agent chat search (07.23-12, search module).
 */
export async function ownPersonalAgent(
  req: FastifyRequest,
  tx: Tx,
  perms: PermissionService,
  agentId: string,
): Promise<DirectoryEntry> {
  const me = authOf(req).userId;
  const dir = await loadDirectory(tx);
  const bot = dir.agents.get(agentId);
  // Someone else's personal agent is missing to the caller, like a deleted one (it never reveals that it exists).
  if (!bot || bot.deleted || (bot.scope === "personal" && bot.ownerUserId !== me)) {
    throw notFound(AGENT_NOT_FOUND, "agent_not_found");
  }
  // The caller may use this bot (`bot.read`: a personal agent its owner only, a unit persona who may see it, module
  // rules); its status is answered by the caller, so the decision is taken as if it were on.
  try {
    await perms.assertCan(req, tx, "bot.read", agentResource({ ...agentFactsOf(bot), disabled: false }, me), {
      hideAs404: true,
    });
  } catch (err) {
    // Hidden reads exactly like missing (same status, code and message).
    if (err instanceof AuthzDeniedError && err.hidden) throw notFound(AGENT_NOT_FOUND, "agent_not_found");
    throw err;
  }
  if (bot.scope !== "personal") {
    throw badRequest("Only a personal agent has chats", "agent_not_personal");
  }
  return bot;
}

/**
 * Phase 07.23 (D-02, D-04, D-05, R3, R9; AGS-02, AGS-04; T-07.23-05-02, T-07.23-10-01/-02): the routes of a person's
 * chats with their personal agents. Every route is the owner's alone: the agent must be the caller's own personal agent
 * (`ownPersonalAgent`), a chat must be readable for the caller (the resolver) and theirs; anyone else gets 404.
 *
 * - `POST /agents/:id/chats { body, … }` starts a new chat with the caller's own personal agent by its first message
 *   (no empty chats, UI-SPEC § 5.8): the `agent_chat` conversation, its row (title from the message, `pending` until the
 *   titler names it, emoji `chat`, origin `human`), the two members and the message, in one transaction, and the agent
 *   gets the message exactly like a DM message. The caller's own agent switched off → 409 `agent_off`.
 * - `GET /agents/:id/chats?archived=&cursor=` lists the caller's chats with that agent, the DM as its first chat.
 * - `GET /agent-chats/:id` answers one chat as its list row (with its agent).
 * - `PATCH /agent-chats/:id { title?, emoji?, pinned?, archived? }` renames, re-emojis, pins and archives it.
 * - `POST /agents/:id/chats/read-all` marks every chat with that agent read.
 */
export function registerAgentChatRoutes(
  app: App,
  ctx: ChatRouteCtx & {
    postHumanMessageIn: PostHumanMessageIn;
    moveReadCursor: MoveReadCursor;
    questions: QuestionFilePosting;
    /** Object storage (null when not configured): files staged in the agent's DM are copied with it. */
    storage: ObjectStorage | null;
  },
): void {
  const { core, deps, access, perms, postHumanMessageIn, moveReadCursor, questions, storage } = ctx;
  const tags = ["chat"];

  /** Runs `post`; when it fails, removes the objects it copied (their rows rolled back with it). Ids never logged. */
  async function dropOnFailure<T>(keys: string[], post: () => Promise<T>): Promise<T> {
    try {
      return await post();
    } catch (err) {
      if (storage && keys.length > 0) {
        await storage.remove(keys.splice(0)).catch((e: unknown) => {
          core.log.warn(
            { err: { name: (e as Error)?.name } },
            "could not remove the copies of a new chat's files",
          );
        });
      }
      throw err;
    }
  }

  app.post(
    "/agents/:id/chats",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: {
        tags,
        params: IdParams,
        body: CreateAgentChatRequest,
        response: { 200: CreateAgentChatResponse },
      },
    },
    async (req) => {
      // 07.25-29 (D-30): a question about a file decides the file before anything is written.
      const file = await questions.questionFile(req, req.body.fileRef);
      // Quick 261228-grd: objects written for the files staged in the agent's DM, removed if the create fails.
      const stagedKeys: string[] = [];
      const created = await dropOnFailure(stagedKeys, () =>
        questions.withQuestionFile(file, () =>
          core.db.withTenant(tenant(req), async (tx) => {
            const me = authOf(req).userId;
            const bot = await ownPersonalAgent(req, tx, perms, req.params.id);
            if (bot.status === "disabled") throw conflict("This agent is switched off", "agent_off");

            assertSafeChatText(req.body.body);
            // Per-owner agent keys serialize a manual open racing an opted-in preparation.
            const ref = req.body.caseRef;
            const { conversationId, created: fresh } = await createAgentChat(tx, deps, {
              ...(ref
                ? { openKey: `coordination:${ref.id.toLowerCase()}:${ref.version}`, tainted: true }
                : // The same send again (its answer was lost while the API restarted) finds its own chat.
                  req.body.clientMessageId
                  ? { openKey: `client:${req.body.clientMessageId}` }
                  : {}),
              agentId: bot.id,
              ownerUserId: me,
              title: heuristicChatTitle(req.body.body),
              titleSource: "pending",
              emoji: "chat",
              originKind: "human",
            });
            const { conv, facts } = await access.readable(req, tx, conversationId, {
              kinds: ["agent_chat"],
              notFoundMessage: "Conversation not found",
            });
            let brief: CoordinationBrief | undefined;
            if (ref) {
              await perms.assertCan(req, tx, "member.read");
              await perms.assertCan(req, tx, "channel.read");
              if (ref.preparationId) {
                // Lock in the same order as preparation delivery. Stop or replacement must serialize
                // with this admission. The final recorded request is eligible even at zero quota.
                const [grant] = await tx
                  .select({ briefs: preparationGrants.briefs })
                  .from(preparationGrants)
                  .where(
                    and(
                      eq(preparationGrants.id, ref.preparationId),
                      eq(preparationGrants.ownerUserId, me),
                      eq(preparationGrants.agentId, bot.id),
                      isNull(preparationGrants.revokedAt),
                      sql`${preparationGrants.expiresAt} > clock_timestamp()`,
                    ),
                  )
                  .for("share");
                if (!grant?.briefs.some((b) => b.caseId === ref.id && b.version === ref.version))
                  throw conflict("This request is outside the current preparation window.");
              }
              const [item] = await tx
                .select()
                .from(coordinationCases)
                .where(eq(coordinationCases.id, ref.id))
                .for("share");
              if (!item || (item.recipientId !== me && item.senderId !== me)) throw notFound();
              if (
                item.version !== ref.version ||
                (ref.preparationId &&
                  (item.recipientId !== me || item.kind !== "request" || item.state !== "requested"))
              )
                throw conflict("Review the latest update first.");
              const events = CoordinationEvent.array().parse(item.events);
              brief = CoordinationBrief.parse({
                subject: item.subject,
                state: item.state,
                direction: item.senderId === me ? "outgoing" : "incoming",
                dueAt: agreedDeadline(events, item.dueAt),
                updates: events.slice(-6).map((e) => ({
                  by: e.actorId === me ? "me" : "teammate",
                  action: e.action,
                  note: e.proposedDueAt
                    ? `Proposed date: ${e.proposedDueAt}. ${e.note}`.slice(0, 1200)
                    : e.note,
                })),
              });
              if (fresh)
                await core.audit.record(tx, {
                  action: "coordination.prepare",
                  resourceType: "coordination_case",
                  resourceId: item.id,
                  agentId: bot.id,
                  metadata: {
                    version: item.version,
                    conversationId,
                    ...(ref.preparationId ? { preparationId: ref.preparationId } : {}),
                  },
                });
            }
            // Files staged in the agent's DM become this chat's own copies before the message links them.
            // On a repeated send the message and its copies already exist.
            const body = !req.body.attachmentIds?.length
              ? req.body
              : !fresh
                ? { ...req.body, attachmentIds: undefined }
                : {
                    ...req.body,
                    attachmentIds: await copyStagedUploads(
                      tx,
                      { db: core.db, storage },
                      {
                        agentId: bot.id,
                        ownerUserId: me,
                        conversationId,
                        attachmentIds: req.body.attachmentIds,
                      },
                      stagedKeys,
                    ),
                  };
            const message = await postHumanMessageIn(
              req,
              tx,
              conv,
              facts,
              ref ? { ...body, clientMessageId: conversationId } : body,
              file,
              brief,
            );
            const row = await agentChatOf(tx, conversationId);
            if (!row) throw new Error("agent chat vanished during its creation");
            // The owner just wrote the only message: nothing unread, not pinned. The response is answered before the
            // agent's turn is known; the list (`GET /agents/:id/chats`) and `agent_chat.updated` tell running turns.
            return {
              chat: agentChatSummary(row, { pinnedAt: null, unread: false, running: false }),
              message,
            };
          }),
        ),
      );
      return { ...created, message: await questions.posterView(req, file, created.message) };
    },
  );

  app.get(
    "/agents/:id/chats",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: {
        tags,
        params: IdParams,
        querystring: AgentChatListQuery,
        response: { 200: AgentChatListResponse },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const bot = await ownPersonalAgent(req, tx, perms, req.params.id);
        return listAgentChats(tx, access, {
          agentId: bot.id,
          ownerUserId: authOf(req).userId,
          archived: req.query.archived,
          cursor: req.query.cursor,
        });
      }),
  );

  app.get(
    "/agent-chats/:id",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: { tags, params: IdParams, response: { 200: AgentChatSummary } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        // The resolver first (hidden = missing), then the owner: a person's DM or a team bot's DM is no chat of theirs.
        await access.readable(req, tx, req.params.id, {
          kinds: CHAT_KINDS,
          notFoundMessage: "Chat not found",
        });
        return getAgentChat(tx, req.params.id, authOf(req).userId);
      }),
  );

  app.patch(
    "/agent-chats/:id",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: { tags, params: IdParams, body: UpdateAgentChatRequest, response: { 200: AgentChatSummary } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await access.readable(req, tx, req.params.id, {
          kinds: CHAT_KINDS,
          notFoundMessage: "Chat not found",
        });
        return updateAgentChat(tx, deps, req.params.id, authOf(req).userId, req.body);
      }),
  );

  app.post(
    "/agents/:id/chats/read-all",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: { tags, params: IdParams, response: { 200: Ok } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const bot = await ownPersonalAgent(req, tx, perms, req.params.id);
        await readAllAgentChats(
          tx,
          { realtime: deps.realtime, access, moveReadCursor },
          { agentId: bot.id, ownerUserId: authOf(req).userId },
        );
        return { ok: true as const };
      }),
  );
}

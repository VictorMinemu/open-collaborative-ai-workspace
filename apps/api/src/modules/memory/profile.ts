import {
  AgentCardProfileView,
  PROFILE_FILE_NAME,
  type ProfileCardState,
  ProfileSaveRequest,
  ProfileSaveResponse,
  type ProfileSections,
  parseProfileMarkdown,
  renderProfileMarkdown,
} from "@ocw/contracts";
import { approvalRequests, memoryFiles, memoryProposals, messages, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, HttpError, notFound } from "../../lib/errors";
import type { ApprovalRow, ApprovalService } from "../approval";
import type { PermissionService } from "../organization";
import { withPersonalOwner } from "./access";
import { loadProposal, type ProposalRow } from "./approval-kind";
import type { createFileOps } from "./files";
import type { MemoryService } from "./index";
import { createMemoryProfileKind, MEMORY_PROFILE, personNameOf, writeProfileAsOwner } from "./profile-kind";
import { ensureScope } from "./scopes";

/** The memory module's file operations (`createFileOps`), which the profile writes through. */
type FileOps = ReturnType<typeof createFileOps>;

/**
 * Phase 07.26 (D-06, D-07, D-08, D-47, D-53, D-54, D-56; AGS4-01): a person's profile with their personal agent, the
 * `PROFILE.md` file of their private memory scope with it (fixed sections, 4 KiB, a 409 on a stale version), written
 * only by the platform-owned `profile` card the person saves (`memory.profile` approval kind) and read by every turn.
 *
 * - `registerProfile`: at memory service creation, next to the `memory.write` kind: registers `memory.profile`, the
 *   `profile` card's per-viewer view, and returns `MemoryService.profile` (`proposeProfile`, `save`).
 * - `registerProfileRoutes`: `POST /memory/profile-proposals/:id/save`, the card's Save.
 *
 * 07.26-23 adds the edited-content checks (sections, 4 KiB, secrets), the stale and blocked card states and dismiss.
 */

export interface ProposeProfileInput {
  agentId: string;
  ownerUserId: string;
  eventId: string;
  conversationId: string;
  inReplyToMessageId: string | null;
  sections: ProfileSections;
  agentName: string | null;
  tainted: boolean;
}

const NOT_FOUND = "That profile proposal was not found";

/** The live root `PROFILE.md` of a scope (case-insensitive, not deleted), through the transaction's lens. */
async function liveProfile(tx: Tx, scopeId: string) {
  const [f] = await tx
    .select({ id: memoryFiles.id, version: memoryFiles.version, content: memoryFiles.content })
    .from(memoryFiles)
    .where(
      and(
        eq(memoryFiles.scopeId, scopeId),
        isNull(memoryFiles.deletedAt),
        sql`lower(${memoryFiles.path}) = lower(${PROFILE_FILE_NAME})`,
      ),
    )
    .limit(1);
  return f ?? null;
}

function stateOf(row: ApprovalRow): ProfileCardState {
  switch (row.status) {
    case "pending":
      return new Date(row.expiresAt).getTime() > Date.now() ? "pending" : "expired";
    case "applied":
    case "approved":
      return "saved";
    case "denied":
      return "not_saved";
    default:
      return "expired";
  }
}

/**
 * The `profile` card's view for one viewer (D-34): only the person the profile is about gets it (everyone else: null,
 * the card shows them nothing of it). Never part of a realtime frame.
 */
export async function profileViewOf(
  tx: Tx,
  viewerUserId: string,
  row: ApprovalRow,
): Promise<AgentCardProfileView | null> {
  if (row.kind !== MEMORY_PROFILE || row.requestedForUserId !== viewerUserId) return null;
  const p = await withPersonalOwner(tx, viewerUserId, () => loadProposal(tx, row));
  if (!p || p.requestedForUserId !== viewerUserId) return null;
  const decided =
    row.decidedBy && row.decidedAt
      ? {
          by: (await personNameOf(tx, row.decidedBy)).slice(0, 200),
          at: new Date(row.decidedAt).toISOString(),
          edited: false,
        }
      : undefined;
  const parsed = AgentCardProfileView.safeParse({
    sections: parseProfileMarkdown(p.content).sections,
    agentName: p.reason,
    state: stateOf(row),
    tainted: p.tainted,
    baseVersion: p.baseVersion,
    expiresAt: new Date(row.expiresAt).toISOString(),
    ...(decided ? { decided } : {}),
  });
  return parsed.success ? parsed.data : null;
}

export function registerProfile(deps: {
  core: Core;
  perms: PermissionService;
  files: FileOps;
  approvals: ApprovalService;
}) {
  const { core, files, approvals } = deps;
  const kindDeps = { core, files };
  approvals.register(createMemoryProfileKind(kindDeps));
  core.chatAgent.registerCardView("profile", {
    async viewsOf(tx, messageIds, viewerId) {
      const out = new Map<string, unknown>();
      if (messageIds.length === 0) return out;
      const rows = await tx
        .select()
        .from(approvalRequests)
        .where(
          and(inArray(approvalRequests.cardMessageId, messageIds), eq(approvalRequests.kind, MEMORY_PROFILE)),
        );
      for (const row of rows) {
        if (!row.cardMessageId) continue;
        const view = await profileViewOf(tx, viewerId, row);
        if (view) out.set(row.cardMessageId, view);
      }
      return out;
    },
  });

  return {
    /**
     * A personal agent's proposal of its owner's profile (D-06), in the turn human's transaction (the owner): one
     * immutable `memory_proposals` row for the root `PROFILE.md` of their personal scope with the agent, one pending
     * `memory.profile` request and its platform-owned `profile` card in the turn's conversation. Never applied here.
     */
    async proposeProfile(
      tx: Tx,
      input: ProposeProfileInput,
    ): Promise<{ approvalId: string; cardMessageId: string | null }> {
      return withPersonalOwner(tx, input.ownerUserId, async () => {
        const scope = await ensureScope(tx, {
          kind: "personal",
          agentId: input.agentId,
          ownerUserId: input.ownerUserId,
        });
        const live = await liveProfile(tx, scope.id);
        const content = renderProfileMarkdown(input.sections);
        const [proposal] = await tx
          .insert(memoryProposals)
          .values({
            organizationId: tenantOf(tx).organizationId,
            scopeId: scope.id,
            fileId: live?.id ?? null,
            path: PROFILE_FILE_NAME,
            op: live ? "replace" : "create",
            baseVersion: live?.version ?? null,
            content,
            contentSha256: sha256Hex(content),
            findings: [],
            readerCount: 1,
            tainted: input.tainted,
            reason: input.agentName?.trim() || null,
            requestedByAgentId: input.agentId,
            requestedForUserId: input.ownerUserId,
            eventId: input.eventId,
            conversationId: input.conversationId,
          })
          .returning({ id: memoryProposals.id });
        if (!proposal) throw new Error("profile proposal insert returned no row");
        // The card replies to the turn's message, in its thread when it has one (flat conversations ignore it).
        const [asked] = input.inReplyToMessageId
          ? await tx
              .select({ threadId: messages.threadId })
              .from(messages)
              .where(eq(messages.id, input.inReplyToMessageId))
              .limit(1)
          : [];
        const requested = await approvals.request(tx, {
          kind: MEMORY_PROFILE,
          resourceId: proposal.id,
          requestedByAgentId: input.agentId,
          requestedForUserId: input.ownerUserId,
          eventId: input.eventId,
          card: {
            agentId: input.agentId,
            conversationId: input.conversationId,
            ...(input.inReplyToMessageId ? { inReplyToMessageId: input.inReplyToMessageId } : {}),
            threadRootMessageId: asked?.threadId ?? null,
          },
        });
        return { approvalId: requested.id, cardMessageId: requested.cardMessageId };
      });
    },

    /**
     * The card's Save (D-47, D-54): the person writes their profile themselves, as they saw it (`baseVersion` = the
     * version of `PROFILE.md` on their screen, null = none yet), and the request closes as applied by them. 404 for a
     * request that is not theirs (never revealed); 409 `already_decided` once decided; 409 `memory_version_conflict`
     * with the live text when the profile changed since.
     */
    async save(
      tx: Tx,
      a: { approvalId: string; userId: string; body: ProfileSaveRequest },
    ): Promise<ProfileSaveResponse> {
      const [row] = await tx
        .select()
        .from(approvalRequests)
        .where(eq(approvalRequests.id, a.approvalId))
        .limit(1);
      if (!row || row.kind !== MEMORY_PROFILE || row.requestedForUserId !== a.userId) {
        throw notFound(NOT_FOUND, "not_found");
      }
      const proposal: ProposalRow | null = await withPersonalOwner(tx, a.userId, () => loadProposal(tx, row));
      if (!proposal || proposal.requestedForUserId !== a.userId) throw notFound(NOT_FOUND, "not_found");
      if (row.status !== "pending") throw conflict("This profile was already decided", "already_decided");
      const live = await withPersonalOwner(tx, a.userId, () => liveProfile(tx, proposal.scopeId));
      const currentVersion = live?.version ?? null;
      if (currentVersion !== a.body.baseVersion) {
        throw new HttpError(409, "memory_version_conflict", "Your profile changed since you opened it", {
          currentVersion,
          current: live?.content ?? null,
        });
      }
      const content = a.body.content ?? proposal.content;
      // `memory.profile_saved.edited` is the profile's real flag; `applyOwn`'s own `approval.decided` audit always
      // says `edited: true` (the person acted instead of approving).
      const edited = a.body.content !== undefined && a.body.content !== proposal.content;
      try {
        const file = await approvals.applyOwn(
          tx,
          { id: row.id, kind: MEMORY_PROFILE, userId: a.userId },
          () =>
            writeProfileAsOwner(tx, kindDeps, {
              agentId: proposal.requestedByAgentId,
              owner: { kind: "user", userId: a.userId },
              scopeId: proposal.scopeId,
              fileId: live?.id ?? null,
              baseVersion: a.body.baseVersion,
              content,
              edited,
            }),
        );
        return { scopeId: file.scopeId, path: file.path, version: file.version };
      } catch (err) {
        if (err instanceof HttpError && err.code === "approval_already_decided") {
          throw conflict("This profile was already decided", "already_decided");
        }
        throw err;
      }
    },
  };
}

/** The memory service's profile part (what `registerProfile` returns). */
export type ProfileService = ReturnType<typeof registerProfile>;

const SaveParams = z.object({ id: z.uuid() });

export function registerProfileRoutes(app: App, ctx: { core: Core; memory: MemoryService }): void {
  const { core, memory } = ctx;
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };

  app.post(
    "/memory/profile-proposals/:id/save",
    {
      ...user,
      schema: {
        tags: ["memory"],
        params: SaveParams,
        body: ProfileSaveRequest,
        response: { 200: ProfileSaveResponse },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const saved = await memory.profile.save(tx, {
          approvalId: req.params.id,
          userId: authOf(req).userId,
          body: req.body,
        });
        // Decided by the person's own request row (theirs only) and the owner-only memory write.
        markDecided(req);
        return saved;
      }),
  );
}

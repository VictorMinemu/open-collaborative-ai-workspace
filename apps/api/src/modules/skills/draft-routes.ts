import { SkillDraftCardView } from "@ocw/contracts";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { announceCardMessage } from "../chat";
import { skillDraftViewById } from "./card-view";
import { undoSkillDraft } from "./changes";
import type { SkillsCtx } from "./index";
import { notFound } from "./skill-detail";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** The id stays a loose string: a malformed one is the one 404, never a 400. */
const DraftParams = z.object({ draftId: z.string().max(100) });

/**
 * A person's own skill draft [07.27-25] (D-11, D-12, D-37; UI-SPEC § 7 Edit): `GET /api/v1/skill-drafts/:draftId`, the
 * draft the editor's Edit opens, answered as the `skill_draft` card's own view (`SkillDraftCardView`, the same function
 * the card uses, the caller as the viewer). A signed-in member's route behind the module grain `skill.use` (a unit's or
 * person's module access can deny it, D-10), `no-store`, one tenant transaction as the caller: the drafts' owner-only
 * policy decides, so anyone but the draft's asker (another member, an admin, another organization) and an unknown or
 * malformed id get the same 404 `skill_not_found` (existence hidden). A read: nothing is audited.
 */
export function registerSkillDraftUserRoutes(app: App, ctx: SkillsCtx): void {
  const { core, perms } = ctx;
  app.get(
    "/skill-drafts/:draftId",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser, perms.requirePermission("skill.use")],
      schema: { tags: ["skills"], params: DraftParams, response: { 200: SkillDraftCardView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      markDecided(req);
      const viewer = { ...tenant(req), userId: authOf(req).userId };
      const { draftId } = req.params;
      if (!UUID.test(draftId)) throw notFound();
      const view = await core.db.withTenant(viewer, (tx) =>
        skillDraftViewById(tx, ctx, { draftId, viewerId: viewer.userId }),
      );
      if (!view) throw notFound();
      return view;
    },
  );

  // ADR-0160: the receipt's Undo. The version before comes back, or a skill that was new goes away. Its person only, and
  // only while nothing else happened to the skill (else 409 `skill_nothing_to_undo`). Audited by the act it runs.
  app.post(
    "/skill-drafts/:draftId/undo",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser, perms.requirePermission("skill.use")],
      schema: { tags: ["skills"], params: DraftParams, response: { 200: SkillDraftCardView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      markDecided(req);
      const viewer = { ...tenant(req), userId: authOf(req).userId };
      const { draftId } = req.params;
      if (!UUID.test(draftId)) throw notFound();
      const view = await core.db.withTenant(viewer, async (tx) => {
        const messageId = await undoSkillDraft(tx, ctx, { draftId, actorUserId: viewer.userId });
        if (messageId) await announceCardMessage(tx, core, messageId);
        return skillDraftViewById(tx, ctx, { draftId, viewerId: viewer.userId });
      });
      if (!view) throw notFound();
      return view;
    },
  );
}

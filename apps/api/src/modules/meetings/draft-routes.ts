import {
  CheckMeetingReview,
  ConfirmMinutes,
  DeleteMeetingDraft,
  EditMeetingDraft,
  IdParams,
  MeetingDraft,
  MeetingDraftList,
  MeetingReviewStatus,
  PreviewMinutes,
  PublicationChannels,
  PublicationPreview,
  PublishedMinutes,
  SaveMeetingDraft,
} from "@ocw/contracts";
import { type App, authOf } from "../../core";
import { deleteDraft, listDrafts, reviewStatus, saveReviewedDraft, updateDraft, withDraft } from "./drafts";
import type { MeetingInference } from "./inference";
import { previewPublication, publicationChannels, publishMinutes } from "./publication";

export function registerDraftRoutes(app: App, ctx: MeetingInference) {
  const config = { authz: "user" as const };
  const onRequest = [ctx.core.identity.requireUser, ctx.perms.requirePermission("ai_chat.use")];
  const base = "/me/meetings/drafts";
  const member = { config, onRequest, bodyLimit: 70 * 1024 };
  const tags = ["meetings"],
    params = IdParams;
  app.post(
    "/me/meetings/review-status",
    { ...member, schema: { tags, body: CheckMeetingReview, response: { 200: MeetingReviewStatus } } },
    (req) => reviewStatus(ctx, authOf(req), req.body.proof),
  );
  app.post(
    base,
    { ...member, schema: { tags, body: SaveMeetingDraft, response: { 201: MeetingDraft } } },
    async (req, reply) => {
      const { proof, document } = req.body;
      return reply.status(201).send(await saveReviewedDraft(ctx, authOf(req), proof, document));
    },
  );
  app.get(base, { ...member, schema: { tags, response: { 200: MeetingDraftList } } }, (req) =>
    listDrafts(ctx, authOf(req)),
  );
  app.get(base + "/:id", { ...member, schema: { tags, params, response: { 200: MeetingDraft } } }, (req) =>
    withDraft(ctx, authOf(req), req.params.id, async (_tx, draft) => draft),
  );
  app.patch(
    base + "/:id",
    { ...member, schema: { tags, params, body: EditMeetingDraft, response: { 200: MeetingDraft } } },
    (req) => updateDraft(ctx, authOf(req), req.params.id, req.body.revision, req.body.document),
  );
  app.delete(
    base + "/:id",
    { ...member, schema: { tags, params, querystring: DeleteMeetingDraft } },
    async (req, reply) => {
      await deleteDraft(ctx, authOf(req), req.params.id, req.query.revision);
      return reply.status(204).send();
    },
  );
  app.get(
    base + "/:id/channels",
    { ...member, schema: { tags, params, response: { 200: PublicationChannels } } },
    (req) => publicationChannels(ctx, req, req.params.id),
  );
  app.post(
    base + "/:id/preview",
    { ...member, schema: { tags, params, body: PreviewMinutes, response: { 200: PublicationPreview } } },
    (req) => previewPublication(ctx, req, req.params.id, req.body),
  );
  app.post(
    base + "/:id/publish",
    { ...member, schema: { tags, params, body: ConfirmMinutes, response: { 200: PublishedMinutes } } },
    (req) => publishMinutes(ctx, req, req.params.id, req.body),
  );
}

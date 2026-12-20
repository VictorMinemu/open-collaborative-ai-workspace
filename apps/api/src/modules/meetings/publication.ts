import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  type MeetingDraft,
  MessageBody,
  PublicationField,
  PublicationPreview,
} from "@ocw/contracts";
import { meetingPublications as proofs, type Tx } from "@ocw/db";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { badRequest, conflict } from "../../lib/errors";
import { postReviewedMinutes, reviewedDestination, reviewedDestinations } from "../chat";
import { staleDraft, withDraft } from "./drafts";
import type { MeetingInference } from "./inference";
import type { MeetingIntake } from "./minutes";

const stale = () =>
  conflict("Review the current audience and notes before publishing.", "meeting_preview_changed");
const labels = {
  summary: "Summary",
  tasks: "Proposed tasks",
  followUps: "Follow-ups",
  decisions: "Decisions",
  uncertainties: "Uncertainties",
};
function render(draft: MeetingDraft, fields: PublicationField[]) {
  const parts = [];
  for (const field of fields) {
    const lines = draft.document[field];
    if (!lines.length) continue;
    const text = lines.map((line) => {
      const suggested = "owner" in line && line.owner ? " · Suggested owner " + line.owner : "";
      const date = "due" in line && line.due ? " · Suggested date " + line.due : "";
      return "• " + line.text + suggested + date;
    });
    parts.push([labels[field], ...text].join("\n"));
  }
  const parsed = MessageBody.safeParse(parts.join("\n\n"));
  if (!parsed.success)
    throw badRequest("Select at least one nonempty section that fits in a message.", "meeting_fields");
  return parsed.data;
}
async function preview(
  ctx: MeetingInference,
  req: FastifyRequest,
  tx: Tx,
  draft: MeetingDraft,
  intake: MeetingIntake,
  proof: { id: string; channelId: string; expiresAt: string },
  selected: PublicationField[],
) {
  const { organizationId, userId } = authOf(req);
  const destination = await reviewedDestination(tx, ctx.perms, req, proof.channelId);
  const { channel, audience, fingerprint } = destination;
  const fields = PublicationField.options.filter((f) => selected.includes(f));
  const body = render(draft, fields);
  const { expiresAt } = proof;
  const actionHash = sha256Hex(
    canonicalJson({
      organizationId,
      userId,
      proofId: proof.id,
      intakeId: intake.id,
      sourceVersion: intake.sourceVersion,
      sourceRevision: intake.revision,
      draftId: draft.id,
      revision: draft.revision,
      channel,
      audience,
      fingerprint,
      fields,
      body,
      expiresAt,
    }),
  );
  return {
    view: PublicationPreview.parse({ channel, audience, fields, body, actionHash, expiresAt }),
    destination,
  };
}

export function publicationChannels(ctx: MeetingInference, req: FastifyRequest, id: string) {
  return withDraft(ctx, authOf(req), id, (tx) => reviewedDestinations(tx, ctx.perms, req));
}
export function previewPublication(
  ctx: MeetingInference,
  req: FastifyRequest,
  id: string,
  input: { revision: number; channelId: string; fields: PublicationField[] },
) {
  const viewer = authOf(req);
  return withDraft(ctx, viewer, id, async (tx, draft, intake) => {
    if (draft.revision !== input.revision) throw staleDraft();
    const clock = await tx.execute<{ instant: Date | string }>(
      sql`select clock_timestamp()+interval '5 minutes' as instant`,
    );
    const expiresAt = new Date(
      Math.min(new Date(clock.rows[0]!.instant).getTime(), Date.parse(draft.expiresAt)),
    ).toISOString();
    const proof = { id: randomUUID(), channelId: input.channelId, expiresAt };
    const { view } = await preview(ctx, req, tx, draft, intake, proof, input.fields);
    await tx.insert(proofs).values({
      ...proof,
      organizationId: viewer.organizationId,
      ownerUserId: viewer.userId,
      draftId: id,
      revision: draft.revision,
      actionHash: view.actionHash,
    });
    await ctx.core.audit.record(tx, {
      action: "meeting.publication_reviewed",
      resourceType: "meeting_publication",
      resourceId: proof.id,
    });
    return view;
  });
}
export function publishMinutes(
  ctx: MeetingInference,
  req: FastifyRequest,
  id: string,
  input: { actionHash: string; fields: PublicationField[] },
) {
  return withDraft(ctx, authOf(req), id, async (tx, draft, intake) => {
    const [proof] = await tx
      .select()
      .from(proofs)
      .where(
        and(
          eq(proofs.draftId, id),
          eq(proofs.actionHash, input.actionHash),
          gt(proofs.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .for("update");
    if (!proof || proof.revision !== draft.revision) throw stale();
    const { view, destination } = await preview(
      ctx,
      req,
      tx,
      draft,
      intake,
      { id: proof.id, channelId: proof.channelId, expiresAt: new Date(proof.expiresAt).toISOString() },
      input.fields,
    );
    if (view.actionHash !== input.actionHash) throw stale();
    const messageId = await postReviewedMinutes(tx, ctx.core, req, destination, view.body, proof.messageId);
    if (!proof.messageId) {
      const [updated] = await tx
        .update(proofs)
        .set({ messageId })
        .where(
          and(
            eq(proofs.id, proof.id),
            isNull(proofs.messageId),
            gt(proofs.expiresAt, sql`clock_timestamp()`),
          ),
        )
        .returning({ id: proofs.id });
      if (!updated) throw stale();
      await ctx.core.audit.record(tx, {
        action: "meeting.published",
        resourceType: "meeting_publication",
        resourceId: proof.id,
        metadata: { messageId },
      });
    }
    return { messageId, channel: view.channel };
  });
}

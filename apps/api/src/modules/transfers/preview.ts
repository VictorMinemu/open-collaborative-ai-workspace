import { randomUUID } from "node:crypto";
import {
  type ReviewConfirmation,
  type TransferChoices,
  type TransferConfirm,
  type TransferDraft,
  type TransferPreviewRequest,
  TransferReview,
  type TransferSource,
} from "@ocw/contracts";
import { type Tx, tenantOf, transferReceipts } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf, type Core } from "../../core";
import { safeEqual as same } from "../../lib/crypto";
import { shareableTransferRevision } from "../ai-chat";
import { assertSafeChatText, selectTransferSource } from "../chat";
import { lockDelegationEpoch } from "../organization";
import { changed, digest, eligibleDestinations, transferAudience, unavailable } from "./audience";
import { transferReferences } from "./references";

export type Receipt = typeof transferReceipts.$inferSelect;

const sourceFacts = (
  core: Core,
  req: FastifyRequest,
  tx: Tx,
  source: TransferSource,
  selected?: TransferDraft["excerpts"],
) =>
  selectTransferSource(
    core,
    req,
    tx,
    source,
    (id) => shareableTransferRevision(core, req, tx, id),
    selected?.map((item) => item.id),
  );
export async function choices(
  core: Core,
  req: FastifyRequest,
  tx: Tx,
  source: TransferSource,
): Promise<TransferChoices> {
  const { userId } = authOf(req);
  const facts = await sourceFacts(core, req, tx, source);
  const available = await eligibleDestinations(core, tx, userId);
  const { references } = await transferReferences(core, tx, facts, userId);
  return {
    people: available.people.map((row) => row.person),
    agents: available.agents.map((row) => row.person),
    excerpts: facts.excerpts,
    references,
  };
}

export async function lockTransfer(tx: Tx, userId: string, recipientId: string | null) {
  const good = await tx.execute(sql`select app.lock_review_session() as current`);
  if (good.rows[0]?.current !== true) throw unavailable();
  return lockDelegationEpoch(tx, recipientId ? [userId, recipientId] : [userId]);
}

export async function projectTransfer(
  core: Core,
  req: FastifyRequest,
  tx: Tx,
  draft: TransferPreviewRequest,
  epoch: number,
) {
  const { organizationId, userId } = authOf(req);
  assertSafeChatText(draft.text);
  const facts = await sourceFacts(core, req, tx, draft.source, draft.excerpts);
  if (
    draft.excerpts.some(
      (handle) => !facts.excerpts.some((row) => row.id === handle.id && same(row.revision, handle.revision)),
    )
  )
    throw changed();
  const { participants, audienceDigest } = await transferAudience(core, tx, userId, draft.destination);
  const { references, links } = await transferReferences(
    core,
    tx,
    facts,
    userId,
    draft.references,
    draft.destination,
  );
  const atoms = {
    organizationId,
    ownerId: userId,
    conversationId: facts.conversationId,
    taskId: draft.source.kind === "task" ? draft.source.taskId : null,
    sourceRevision: facts.revision,
    audienceDigest,
    policyDigest: digest(["transfer", 1, epoch]),
    textDigest: digest(draft.text),
    excerpts: draft.excerpts,
    references: references.map(({ id, revision }) => ({ id, revision })),
    kind: draft.destination.kind,
    recipientId: draft.destination.kind === "invite" ? draft.destination.userId : null,
    targetAgentId: draft.destination.kind === "handoff" ? draft.destination.agentId : null,
  };
  return {
    atoms,
    links,
    preview: { text: draft.text, destination: draft.destination, participants, references },
  };
}
const commitment = (
  atoms: ReturnTypeOfProjection["atoms"],
  receipt: Pick<Receipt, "id" | "deliveryId" | "sessionId" | "expiresAt">,
) =>
  digest([
    "ocw.transfer.v1",
    receipt.id,
    receipt.deliveryId,
    receipt.sessionId,
    new Date(receipt.expiresAt).toISOString(),
    atoms,
  ]);
type ReturnTypeOfProjection = Awaited<ReturnType<typeof projectTransfer>>;

export async function previewTransfer(
  core: Core,
  req: FastifyRequest,
  tx: Tx,
  draft: TransferPreviewRequest,
  id: string,
) {
  const { userId, sessionId } = authOf(req);
  if (!sessionId) throw unavailable();
  const epoch = await lockTransfer(
    tx,
    userId,
    draft.destination.kind === "invite" ? draft.destination.userId : null,
  );
  const { atoms, preview } = await projectTransfer(core, req, tx, draft, epoch);
  const [clock] = (
    await tx.execute(sql`select floor(extract(epoch from clock_timestamp())*1000)::bigint as ms`)
  ).rows;
  if (!clock) throw changed();
  const createdAt = new Date(Number(clock.ms));
  const row = {
    id,
    sessionId,
    deliveryId: randomUUID(),
    createdAt: createdAt.toISOString(),
    expiresAt: new Date(createdAt.valueOf() + 300000).toISOString(),
    retainUntil: new Date(createdAt.valueOf() + 86400000).toISOString(),
  };
  const proof = commitment(atoms, row);
  await tx.insert(transferReceipts).values({ ...atoms, ...row, commitment: proof });
  return TransferReview.parse({
    ...preview,
    receipt: { receiptId: id, commitment: proof, expiresAt: row.expiresAt },
  });
}

/** Read the private row through its cookie-bound policy, then reload after waiting for all shared parent locks. */
export async function reviewed(tx: Tx, input: ReviewConfirmation) {
  const { userId, sessionId } = tenantOf(tx);
  if (!sessionId || !userId) throw unavailable();
  const where = and(
    eq(transferReceipts.id, input.receiptId),
    eq(transferReceipts.sessionId, sessionId),
    eq(transferReceipts.ownerId, userId),
  );
  const [candidate] = await tx
    .select({ recipientId: transferReceipts.recipientId })
    .from(transferReceipts)
    .where(where);
  if (!candidate) throw unavailable();
  const epoch = await lockTransfer(tx, userId, candidate.recipientId);
  const [row] = await tx.select().from(transferReceipts).where(where).for("update");
  if (!row || !same(row.commitment, input.commitment)) throw unavailable();
  const now = await tx.execute(sql`select ${row.retainUntil}::timestamptz>clock_timestamp() as retained,
 ${row.expiresAt}::timestamptz>clock_timestamp() as fresh`);
  if (!now.rows[0]?.retained) throw unavailable();
  if (row.cancelledAt || (!row.consumedAt && !now.rows[0]?.fresh)) throw changed();
  return { row, epoch };
}
export async function recheck(
  core: Core,
  req: FastifyRequest,
  tx: Tx,
  draft: TransferConfirm,
  row: Receipt,
  epoch: number,
) {
  const { atoms, links } = await projectTransfer(core, req, tx, draft, epoch);
  // Creating the destination itself advances the membership epoch. A replay may return a live destination only.
  if (row.consumedAt) atoms.policyDigest = row.policyDigest;
  if (!same(row.commitment, commitment(atoms, row)) || atoms.references.length !== draft.references.length)
    throw changed();
  return links;
}
export async function cancelTransfer(tx: Tx, input: ReviewConfirmation) {
  const { row } = await reviewed(tx, input);
  if (row.consumedAt) throw changed();
  await tx
    .update(transferReceipts)
    .set({ cancelledAt: sql`clock_timestamp()` })
    .where(and(eq(transferReceipts.id, row.id), isNull(transferReceipts.consumedAt)));
  return { ok: true as const };
}

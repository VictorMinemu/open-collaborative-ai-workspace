import { savedFileProvenance, type savedFiles, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { AttachmentRow } from "../artifact";

type SavedRow = typeof savedFiles.$inferSelect;
type Origin =
  | { kind: "generated" }
  | { kind: "authored"; blocked: boolean }
  | { kind: "attachment" | "copy"; source: AttachmentRow }
  | { kind: "change"; before: SavedRow; blocked: boolean; restoredFrom?: number | undefined };

async function proofAt(tx: Tx, row: SavedRow, version: number, digest: string) {
  const [proof] = await tx
    .select()
    .from(savedFileProvenance)
    .where(
      and(
        eq(savedFileProvenance.organizationId, row.organizationId),
        eq(savedFileProvenance.ownerId, row.ownerUserId),
        eq(savedFileProvenance.savedFileId, row.id),
        eq(savedFileProvenance.version, version),
        eq(savedFileProvenance.digest, digest),
      ),
    );
  return proof;
}

/** One positive test for directly authored versions. No ownership or filename fallback. */
export async function authoredSavedVersion(
  tx: Tx,
  row: SavedRow,
  version = row.version,
  digest = row.sha256,
) {
  const proof = await proofAt(tx, row, version, digest);
  return proof?.trusted &&
    !proof.inherited &&
    proof.authorId === row.ownerUserId &&
    proof.editorId === row.ownerUserId &&
    (proof.origin === "authored" || proof.origin === "edit" || proof.origin === "restore")
    ? proof
    : null;
}

/** A deliberate save of a user's own upload is a constrained reference to its still-live parent.
 * It never qualifies as directly authored Saved material for publication or an archive. */
export async function savedUploadParent(tx: Tx, row: SavedRow) {
  const proof = await proofAt(tx, row, row.version, row.sha256);
  return row.version === 1 &&
    proof?.origin === "upload" &&
    proof.inherited &&
    !proof.trusted &&
    proof.sourceDigest === row.sha256 &&
    proof.authorId === row.ownerUserId
    ? proof.sourceId
    : null;
}

/** Append evidence in the actual write transaction. Unknown and mixed lineage is sticky.
 * The private UI cannot submit an actor, digest, trust flag or source descriptor. */
export async function recordSavedVersion(tx: Tx, row: SavedRow, input: Origin) {
  const actor = tenantOf(tx);
  if (actor.userId !== row.ownerUserId || actor.organizationId !== row.organizationId)
    throw new Error("Missing file writer");
  const active =
    !!actor.sessionId &&
    (await tx.execute(sql`select app.delg_live_session() is not null as ok`)).rows[0]?.ok === true;
  const evidence: typeof savedFileProvenance.$inferInsert = {
    organizationId: row.organizationId,
    savedFileId: row.id,
    ownerId: row.ownerUserId,
    editorId: row.ownerUserId,
    version: row.version,
    digest: row.sha256,
    origin: "unknown",
    inherited: true,
    trusted: false,
  };
  if (input.kind === "generated") {
    // An export may combine several authors' messages. Keep the inherited,
    // untrusted defaults even when a member explicitly saved the export.
    if (row.version !== 1 || !row.exportKey) throw new Error("Invalid generated file");
    evidence.origin = "generated";
  } else if (input.kind === "authored") {
    if (row.version !== 1) throw new Error("Invalid initial file version");
    evidence.origin = "authored";
    evidence.authorId = active ? row.ownerUserId : null;
    evidence.inherited = false;
    evidence.trusted = active && !input.blocked;
  } else if (input.kind === "change") {
    const { before, restoredFrom } = input;
    if (before.id !== row.id || before.ownerUserId !== row.ownerUserId || row.version !== before.version + 1)
      throw new Error("Nonconsecutive file version");
    const prior = await authoredSavedVersion(tx, before);
    const selected =
      restoredFrom !== undefined ? await authoredSavedVersion(tx, before, restoredFrom, row.sha256) : prior;
    evidence.origin = restoredFrom === undefined ? "edit" : "restore";
    evidence.sourceId = row.id;
    evidence.sourceRevision = restoredFrom ?? before.version;
    evidence.sourceDigest = restoredFrom === undefined ? before.sha256 : row.sha256;
    evidence.inherited = !(active && prior && selected);
    evidence.authorId = selected?.authorId ?? null;
    evidence.trusted = !evidence.inherited && !input.blocked;
  } else {
    const from = input.source;
    const direct =
      active &&
      from.uploaderId === row.ownerUserId &&
      !from.copiedFromKind &&
      !from.eventId &&
      !from.workPromptId &&
      !!from.messageId &&
      !!from.sha256;
    evidence.origin = input.kind === "copy" ? "copy" : direct ? "upload" : "attachment";
    evidence.sourceId = from.id;
    evidence.sourceRevision = 1;
    evidence.sourceDigest = from.sha256;
    evidence.authorId = direct ? row.ownerUserId : null;
  }
  await tx.insert(savedFileProvenance).values(evidence);
}

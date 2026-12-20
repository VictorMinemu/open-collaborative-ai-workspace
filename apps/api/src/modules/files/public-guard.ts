import { Id, PublicFileList, ReviewDigest } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { reviewEvent } from "../../lib/delegation-boundary";
import { sharePrincipals } from "../organization";
import { publicTokenDigest } from "./public-links";
import { publicSiteDigest } from "./public-policy";
import { fileNotFound } from "./saved";

type Candidate = { organizationId: string; linkId: string; digest: string; site: string };
export type PublicStream = Candidate & { streamId: string; itemId: string };
const visitor = (row: Candidate) => ({ organizationId: row.organizationId, userId: null });

/** This constrained pre-tenant lookup only supplies coordinates for the new decision. */
export async function publicCandidate(core: Core, token: string): Promise<Candidate> {
  const origin = core.env.OCW_PUBLIC_FILE_ORIGIN;
  if (!origin) throw fileNotFound();
  const digest = publicTokenDigest(token);
  const { rows } = await core.db.pool.query("select * from app.lookup_public_file($1)", [digest]);
  if (rows.length !== 1) throw fileNotFound();
  return {
    organizationId: Id.parse(rows[0].organization_id),
    linkId: Id.parse(rows[0].link_id),
    digest,
    site: publicSiteDigest(origin),
  };
}
async function current(
  tx: Tx,
  core: Core,
  target: Candidate,
  itemId: string | null,
  streamId: string | null,
) {
  const { rows } = await tx.execute(
    sql`select * from app.live_public_files(${target.linkId},${target.digest},${target.site},${itemId},${streamId})`,
  );
  if (!rows.length) throw fileNotFound();
  const issuer = Id.parse(rows[0]?.issuer);
  if (!(await sharePrincipals(core, tx, issuer, [])).allowed) throw fileNotFound();
  return rows;
}
const readEvent = (target: Candidate, itemId?: string) => ({
  ...reviewEvent("public_files.read", { resourceId: target.linkId, ...(itemId ? { targetId: itemId } : {}) }),
  actorKind: "system" as const,
  actorId: null,
  userId: null,
});
export function listForVisitor(core: Core, target: Candidate) {
  return core.db.withTenant(visitor(target), async (tx) => {
    const rows = await current(tx, core, target, null, null);
    const result = PublicFileList.parse({
      items: rows.map((row) => ({ itemId: row.handle, name: row.label, bytes: Number(row.bytes) })),
    });
    await core.audit.record(tx, readEvent(target));
    return result;
  });
}
export function openPublicStream(core: Core, target: Candidate, itemId: string) {
  return core.db.withTenant(visitor(target), async (tx) => {
    await current(tx, core, target, itemId, null);
    const result = await tx.execute(
      sql`select app.open_public_stream(${target.linkId},${target.digest},${target.site},${itemId}) as id`,
    );
    const streamId = Id.parse(result.rows[0]?.id);
    await core.audit.record(tx, readEvent(target, itemId));
    return { ...target, streamId, itemId };
  });
}
export function checkPublicStream(core: Core, target: PublicStream) {
  return core.db.withTenant(visitor(target), async (tx) => {
    const [row] = await current(tx, core, target, target.itemId, target.streamId);
    if (!row || row.handle !== target.itemId || typeof row.object_key !== "string") throw fileNotFound();
    const file = PublicFileList.parse({
      items: [{ itemId: row.handle, name: row.label, bytes: Number(row.bytes) }],
    }).items[0]!;
    return { ...file, key: row.object_key, digest: ReviewDigest.parse(row.digest) };
  });
}
export async function closePublicStream(core: Core, target: PublicStream) {
  await core.db.withTenant(visitor(target), async (tx) => {
    await tx.execute(
      sql`select app.close_public_stream(${target.linkId},${target.digest},${target.streamId})`,
    );
  });
}

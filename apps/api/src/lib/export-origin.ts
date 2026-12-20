import { createHash } from "node:crypto";
import { canonicalJson } from "@ocw/contracts";
import { type personalExportItems, type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";

export type ExportKind = (typeof personalExportItems.$inferSelect)["sourceKind"];
export type OwnedEntry = {
  name: string;
  type: string;
  bytes: number;
  digest: string;
  location: { kind: "inline"; content: Uint8Array } | { kind: "object"; key: string };
};
export type OwnedSource = {
  sourceId: string;
  sourceKind: ExportKind;
  revision: number;
  label: string;
  entries: OwnedEntry[];
  revisionDigest: string;
  provenanceDigest: string;
  permissionDigest: string;
};
export const exportDigest = (data: unknown) => createHash("sha256").update(canonicalJson(data)).digest("hex");
export const documentDigest = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
export const inlineDocument = (name: string, type: string, content: Uint8Array): OwnedEntry => ({
  name,
  type,
  bytes: content.length,
  digest: documentDigest(content),
  location: { kind: "inline", content },
});
export async function bindExportSource(
  tx: Tx,
  source: Pick<OwnedSource, "sourceKind" | "sourceId" | "revision" | "entries" | "label">,
  proof: { revision: unknown; origin: unknown; rights: unknown },
): Promise<OwnedSource | null> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId || !source.entries.length) return null;
  const [membership] = (
    await tx.execute(sql`select m.role,m.xmin::text as version from app.org_members m
     where m.organization_id=${organizationId} and m.user_id=${userId} and m.deactivated_at is null`)
  ).rows;
  if (!membership) return null;
  const root = [organizationId, userId, source.sourceKind, source.sourceId];
  const descriptors = source.entries.map(({ name, type, bytes, digest }) => [name, type, bytes, digest]);
  return {
    ...source,
    provenanceDigest: exportDigest([...root, "origin", proof.origin]),
    revisionDigest: exportDigest([
      ...root,
      "content",
      source.revision,
      source.label,
      descriptors,
      proof.revision,
    ]),
    permissionDigest: exportDigest([...root, "access", membership, proof.rights]),
  };
}

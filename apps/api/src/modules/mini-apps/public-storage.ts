import { MiniAppPublicProjection } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { orgResource } from "../organization";
import { type MiniApps, unavailable } from "./context";
import { appHash } from "./mini-app-version";
import { requirePublicPolicy } from "./public-policy";
import { releasePolicies } from "./release-policy";

type Routed = { organizationId: string; appId: string; linkId: string };
type Stored = {
  release_id: string;
  collection_id: string;
  revision: number;
  payload: unknown;
  payload_hash: string;
  approved_at: string;
  issuer: string;
  reviewers: string[];
  policy_hash: string;
  access_hash: string;
  audience_revision: number;
  issuer_grants: string[];
};

/** This function has no access to source data. The anonymous scope is never rebound to
 * the requester. Only the exact approved artifact may become a response. */
export async function publicPayload(tx: Tx, ctx: MiniApps, routing: Routed, digest: string) {
  const { organizationId, appId, linkId } = routing;
  if (tenantOf(tx).organizationId !== organizationId || tenantOf(tx).userId) throw unavailable();
  const { generation, hash } = await requirePublicPolicy(tx, ctx);
  const { rows } = await tx.execute<Stored>(sql`
    select * from app.mini_app_public_payload(${appId}::uuid,${linkId}::uuid,${digest},${generation},${hash})
  `);
  const row = rows[0];
  if (!row || rows.length !== 1 || !row.reviewers?.length || !row.issuer_grants) throw unavailable();
  const projection = MiniAppPublicProjection.parse(row.payload);
  const subjects = [row.issuer, ...row.reviewers];
  const decisions = await ctx.perms.usersDecider(tx, subjects);
  for (const permission of ["mini_app.use", "mini_app.publish", "mini_app.share"] as const) {
    if (decisions.allowed(subjects, permission, orgResource).length !== subjects.length) throw unavailable();
  }
  const { policyHash } = await releasePolicies(tx, row.issuer, "public");
  const access = appHash("public-access", [
    organizationId,
    row.issuer,
    appId,
    row.collection_id,
    projection.mode,
    row.audience_revision,
    row.issuer_grants,
  ]);
  if (
    policyHash !== row.policy_hash ||
    access !== row.access_hash ||
    appHash("public-copy", projection) !== row.payload_hash ||
    Date.parse(projection.expiresAt) <= Date.now()
  )
    throw unavailable();
  return {
    ...routing,
    digest,
    generation,
    hash,
    revision: row.revision,
    collectionId: row.collection_id,
    releaseId: row.release_id,
    payloadHash: row.payload_hash,
    approvedAt: new Date(row.approved_at).toISOString(),
    projection,
  };
}
export type PublicPayload = Awaited<ReturnType<typeof publicPayload>>;
export async function publicAudit(
  tx: Tx,
  ctx: MiniApps,
  link: PublicPayload,
  action: "opened" | "submitted",
) {
  await ctx.core.audit.record(tx, {
    action: "mini_app.public_" + action,
    resourceType: "mini_app",
    resourceId: link.appId,
    actorKind: "system",
    metadata: { linkId: link.linkId, releaseId: link.releaseId, collectionId: link.collectionId },
  });
}

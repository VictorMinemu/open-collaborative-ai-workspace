import {
  Id,
  IsoDateTime,
  miniAppLimits as limits,
  type MiniAppCollection,
  MiniAppDigest,
  MiniAppImpactRequest,
  MiniAppPublicProjection,
  type MiniAppPublicProposal,
  miniAppFits,
} from "@ocw/contracts";
import { miniAppDocuments as docs, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { orgResource } from "../organization";
import { type releaseAt, sameScope } from "./access";
import { appAuthority } from "./authority";
import { limit, type MiniApps, stale, unavailable } from "./context";
import type { ReviewRow } from "./impact";
import { appHash } from "./mini-app-version";
import { requirePublicPolicy } from "./public-policy";

type Source = NonNullable<Awaited<ReturnType<typeof releaseAt>>>;
type PublicRequest = Extract<MiniAppImpactRequest, { kind: "public" }>;
export const publicBinding = z.object({
  public: z.strictObject({
    mode: z.enum(["read", "submit"]),
    collectionId: Id,
    expiresAt: IsoDateTime,
    payloadHash: MiniAppDigest,
    installation: z.int().positive(),
    accessHash: MiniAppDigest,
  }),
});

async function publicGrants(tx: Tx, appId: string, proposal: MiniAppPublicProposal, userId: string) {
  const { rows } = await tx.execute<{ grants: string[] | null }>(sql`
    select app.mini_app_public_grants(${appId}::uuid,${proposal.collectionId}::uuid,${userId}::uuid,${proposal.mode}) as grants
  `);
  return rows[0]?.grants ?? null;
}

export async function publicReviewers(tx: Tx, ctx: MiniApps, review: ReviewRow, candidates: string[]) {
  const req = MiniAppImpactRequest.parse(review.request);
  if (req.kind !== "public") throw unavailable();
  const state = await requirePublicPolicy(tx, ctx);
  if (publicBinding.parse(review.bindings).public.installation !== state.generation) throw stale();
  const managers = await ctx.perms.usersAllowed(tx, {
    candidates,
    permission: "mini_app.share",
    resourceFor: orgResource,
  });
  const eligible: string[] = [];
  for (const id of managers) if (await publicGrants(tx, review.appId, req.proposal, id)) eligible.push(id);
  return eligible;
}

export function publicDescriptor(c: MiniAppCollection) {
  if (c.mode !== "shared") return null;
  const source = c.source;
  const submit = source.kind === "submissions" && c.operations.includes("create");
  const allowed = source.kind === "documents" && c.operations.includes("get") ? source.publicFields : [];
  const fields = c.fields
    .filter((f) => submit || allowed.includes(f.id))
    .map(({ id, label, required }) => ({ id, label, required }));
  if (!fields.length) return null;
  return {
    id: c.id,
    alias: c.alias,
    label: c.label,
    fields,
    mode: submit ? ("submit" as const) : ("read" as const),
  };
}

/** The SQL projection precedes materialization. No private defaults, derived labels, authored
 * markup, source IDs, or hidden row values are copied to the anonymous artifact. */
async function readProjection(
  tx: Tx,
  appId: string,
  proposal: Extract<MiniAppPublicProposal, { mode: "read" }>,
) {
  const mask = JSON.stringify(proposal.fields);
  const selected = await tx
    .select({
      id: docs.id,
      values: sql`(
    select coalesce(jsonb_object_agg(e.key,e.value),'{}'::jsonb) from jsonb_each(${docs.body}) e
      where ${mask}::jsonb ? e.key)`,
    })
    .from(docs)
    .where(
      and(
        eq(docs.appId, appId),
        eq(docs.collectionId, proposal.collectionId),
        inArray(docs.id, proposal.rows),
      ),
    );
  const byId = new Map(selected.map((row) => [row.id, row.values]));
  if (selected.length !== proposal.rows.length || !proposal.rows.every((id) => byId.has(id)))
    throw unavailable();
  return proposal.rows.map((id) => byId.get(id));
}

export async function reviewPublicProjection(
  tx: Tx,
  ctx: MiniApps,
  requester: string,
  current: Source,
  req: PublicRequest,
  review?: ReviewRow,
) {
  const actor = tenantOf(tx).userId;
  if (!actor || !current.active || !sameScope(current.scope, req.scope)) throw unavailable();
  const { generation: installation } = await requirePublicPolicy(tx, ctx);
  const { appId } = current.scope;
  const { proposal } = req;
  const { collectionId, mode } = proposal;
  const c = current.compiled.manifest.collections.find((c) => c.id === collectionId);
  const descriptor = c && publicDescriptor(c);
  if (
    !c ||
    !descriptor ||
    descriptor.mode !== mode ||
    !proposal.fields.every((key) => descriptor.fields.some((f) => f.id === key))
  )
    throw unavailable();
  if (mode === "submit" && c.fields.some((f) => f.required && !proposal.fields.includes(f.id)))
    throw unavailable();
  for (const userId of new Set([requester, actor])) {
    const rights = await appAuthority(tx, ctx.perms, { userId });
    if (!rights.share || !rights.publish) throw unavailable();
  }
  const grants = await publicGrants(tx, appId, proposal, requester);
  if (!grants || (actor !== requester && !(await publicGrants(tx, appId, proposal, actor))))
    throw unavailable();
  const accessHash = appHash("public-access", [
    tenantOf(tx).organizationId,
    requester,
    appId,
    collectionId,
    mode,
    current.app.audienceRevision,
    grants,
  ]);
  const expiresAt = review
    ? publicBinding.parse(review.bindings).public.expiresAt
    : new Date(Date.now() + proposal.days * 86_400_000).toISOString();
  if (Date.parse(expiresAt) <= Date.now()) throw stale();
  const fields = proposal.fields.map((key) => {
    const source = c.fields.find((f) => f.id === key);
    if (!source) throw unavailable();
    const { default: _, ...field } = source;
    return { ...field, writable: mode === "submit" };
  });
  const projected = MiniAppPublicProjection.safeParse({
    title: current.compiled.manifest.title,
    destination: c.label,
    expiresAt,
    fields,
    mode,
    ...(proposal.mode === "read" ? { rows: await readProjection(tx, appId, proposal) } : {}),
  });
  if (!projected.success) throw unavailable();
  const projection = projected.data;
  if (!miniAppFits(projection, limits.initBytes - limits.requestBytes)) throw limit();
  const payloadHash = appHash("public-copy", projection);
  const binding = { mode, collectionId, expiresAt, payloadHash, installation, accessHash };
  return { binding, projection };
}

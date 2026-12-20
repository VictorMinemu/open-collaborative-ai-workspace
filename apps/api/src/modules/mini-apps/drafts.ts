import { randomUUID } from "node:crypto";
import {
  miniAppLimits as limits,
  MiniAppDraft,
  MiniAppDraftRequest,
  MiniAppDraftSummary,
  miniAppBytes,
} from "@ocw/contracts";
import {
  miniAppDrafts as drafts,
  miniApps,
  miniAppStages as stages,
  type Tx,
  tenantOf,
  miniAppVersions as versions,
} from "@ocw/db";
import { and, count, desc, eq, inArray, ne, notExists, sql } from "drizzle-orm";
import { readableAttachment } from "../artifact";
import { activeActor, checkedVersion, lockApp, releaseAt, sameScope } from "./access";
import { compileMiniApp } from "./compile";
import {
  type AppUser,
  appAudit,
  appFailure,
  appStorage,
  limit,
  type MiniApps,
  stale,
  unavailable,
  unsupported,
} from "./context";
import { attachmentSource, promoteAppObject, readAppObject, stageAppObject } from "./objects";

type Origin = { agentId: string; eventId: string };

export async function candidate(tx: Tx, ctx: MiniApps, userId: string, versionId: string) {
  const permissions = await activeActor(tx, ctx, { userId });
  const [row] = await tx
    .select({ draft: drafts, version: versions, stage: stages })
    .from(drafts)
    .innerJoin(versions, eq(versions.id, drafts.versionId))
    .innerJoin(stages, eq(stages.id, versions.stageId))
    .where(and(eq(drafts.versionId, versionId), ne(drafts.state, "discarded")));
  if (!row) throw unavailable();
  const { draft, version, stage } = row;
  const owner = draft.authorId === userId && permissions.draft;
  if (
    !owner &&
    !(permissions.publish && draft.state === "pending" && (await ctx.canReview?.(tx, versionId, userId)))
  )
    throw unavailable();
  const compiled = checkedVersion(version);
  const previous = draft.baseReleaseId ? await releaseAt(tx, draft.appId, draft.baseReleaseId) : null;
  const base = previous?.scope ?? null;
  if (draft.baseReleaseId && !base) throw unavailable();
  const editable = owner && (draft.state === "private" || draft.state === "rejected");
  const current = await releaseAt(tx, draft.appId);
  const canRequest =
    editable && sameScope(base ?? null, current?.scope ?? null) && (!current || current.active);
  const { appId, authorId, state } = draft;
  const { digest, sourceHash, schemaHash, bindingHash, manifest, view, provenance } = compiled;
  const detail = MiniAppDraft.parse({
    appId,
    authorId,
    state,
    versionId,
    base: base ?? null,
    title: manifest.title,
    submittedAt: new Date(draft.createdAt).toISOString(),
    digest,
    sourceHash,
    schemaHash,
    bindingHash,
    manifest,
    view,
    provenance,
    canRequest,
    canDiscard: editable,
    previous: previous?.compiled.manifest ?? null,
  });
  return { detail, stage };
}

export async function draftList(tx: Tx, ctx: MiniApps, userId: string) {
  await activeActor(tx, ctx, { userId }, "draft");
  const rows = await tx
    .select({ draft: drafts, version: versions })
    .from(drafts)
    .innerJoin(versions, eq(versions.id, drafts.versionId))
    .where(and(eq(drafts.authorId, userId), inArray(drafts.state, ["private", "rejected", "pending"])))
    .orderBy(desc(drafts.createdAt), desc(drafts.versionId))
    .limit(limits.draftsPerMember);
  const result: MiniAppDraftSummary[] = [];
  for (const { draft, version } of rows) {
    const { authorId, state, appId, versionId } = draft;
    const base = draft.baseReleaseId ? (await releaseAt(tx, appId, draft.baseReleaseId))?.scope : null;
    if (draft.baseReleaseId && !base) continue;
    const { digest, manifest } = checkedVersion(version);
    result.push(
      MiniAppDraftSummary.parse({
        appId,
        authorId,
        state,
        versionId,
        base: base ?? null,
        digest,
        title: manifest.title,
        submittedAt: new Date(draft.createdAt).toISOString(),
      }),
    );
  }
  return result;
}

async function authorizeDraft(
  tx: Tx,
  ctx: MiniApps,
  userId: string,
  input: MiniAppDraftRequest,
  origin?: Origin,
) {
  const actor = origin ? { userId, agentId: origin.agentId } : { userId };
  const permissions = await activeActor(tx, ctx, actor, "draft");
  if (input.base) {
    const current = await releaseAt(tx, input.base.appId);
    if (!current?.active || !sameScope(input.base, current.scope)) throw unavailable();
    if (current.app.createdBy !== userId && !permissions.publish) throw unavailable();
  }
  return actor;
}

async function serialDraft(tx: Tx, userId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${"mini-app-drafts:" + tenantOf(tx).organizationId + ":" + userId},0))`,
  );
}

async function retry(
  tx: Tx,
  ctx: MiniApps,
  userId: string,
  input: MiniAppDraftRequest,
  digest: string,
  origin?: Origin,
) {
  const [found] = await tx
    .select()
    .from(drafts)
    .where(and(eq(drafts.authorId, userId), eq(drafts.requestId, input.requestId)));
  if (!found) return null;
  if (
    found.state === "discarded" ||
    found.agentId !== (origin?.agentId ?? null) ||
    found.eventId !== (origin?.eventId ?? null)
  )
    throw stale();
  const { detail } = await candidate(tx, ctx, userId, found.versionId);
  if (detail.digest !== digest || !sameScope(detail.base, input.base ?? null)) throw stale();
  return detail;
}

/** Compile before reserving any bytes. Slow object IO never holds an application or quota lock. */
export async function prepareDraft(ctx: MiniApps, user: AppUser, raw: MiniAppDraftRequest, origin?: Origin) {
  const storage = appStorage(ctx);
  const parsed = MiniAppDraftRequest.safeParse(raw);
  if (!parsed.success) throw unsupported();
  const input = parsed.data;
  const { organizationId, userId } = user;
  await ctx.core.db.withTenant(user, (tx) => authorizeDraft(tx, ctx, userId, input, origin));
  const bytes =
    "source" in input ? Buffer.from(input.source) : await attachmentSource(ctx, user, input.attachmentId);
  const result = await compileMiniApp(bytes, input.manifest);
  if (!result.ok) throw unsupported();
  const compiled = result.value;
  const appId = input.base?.appId ?? randomUUID();
  const stage = {
    organizationId,
    appId,
    id: randomUUID(),
    authorId: userId,
    sourceHash: compiled.sourceHash,
    bytes: bytes.byteLength,
  };
  const existing = await ctx.core.db.withTenant(user, async (tx) => {
    await serialDraft(tx, userId);
    await authorizeDraft(tx, ctx, userId, input, origin);
    const found = await retry(tx, ctx, userId, input, compiled.digest, origin);
    if (found) return found;
    const [pending] = await tx
      .select({ n: count() })
      .from(stages)
      .where(
        and(
          eq(stages.authorId, userId),
          notExists(tx.select({ id: versions.id }).from(versions).where(eq(versions.stageId, stages.id))),
        ),
      );
    const [active] = await tx
      .select({ n: count() })
      .from(drafts)
      .where(and(eq(drafts.authorId, userId), inArray(drafts.state, ["private", "pending", "rejected"])));
    if ((active?.n ?? 0) >= limits.draftsPerMember || (pending?.n ?? 0) >= limits.draftsPerMember)
      throw limit();
    await tx.insert(stages).values(stage);
    return null;
  });
  if (!existing) {
    await stageAppObject(storage, stage, bytes);
    await promoteAppObject(storage, stage);
  }
  return async (tx: Tx) => {
    if (tenantOf(tx).organizationId !== organizationId) throw unavailable();
    await lockApp(tx, appId);
    await serialDraft(tx, userId);
    const actor = await authorizeDraft(tx, ctx, userId, input, origin);
    if ("attachmentId" in input) {
      const source = await readableAttachment(
        tx,
        { userId, conversations: ctx.conversations },
        input.attachmentId,
      );
      if (!source || source.sha256 !== compiled.sourceHash || source.sizeBytes !== stage.bytes)
        throw unavailable();
    }
    const same = await retry(tx, ctx, userId, input, compiled.digest, origin);
    if (same) return same;
    if (existing) throw stale();
    if (!input.base) await tx.insert(miniApps).values({ id: appId, organizationId, createdBy: userId });
    const versionId = randomUUID();
    const { digest, sourceHash, schemaHash, bindingHash, manifest, view } = compiled;
    await tx.insert(versions).values({
      id: versionId,
      appId,
      organizationId,
      authorId: userId,
      stageId: stage.id,
      digest,
      sourceHash,
      schemaHash,
      bindingHash,
      manifest,
      view,
      bytes: stage.bytes + miniAppBytes(JSON.stringify(compiled)),
    });
    await tx.insert(drafts).values({
      organizationId,
      appId,
      versionId,
      requestId: input.requestId,
      authorId: userId,
      baseReleaseId: input.base?.releaseId ?? null,
      ...origin,
    });
    await appAudit(tx, ctx, actor, "draft_created", appId, { versionId });
    return (await candidate(tx, ctx, userId, versionId)).detail;
  };
}

export async function stageMiniAppVersion(ctx: MiniApps, user: AppUser, input: MiniAppDraftRequest) {
  try {
    const commit = await prepareDraft(ctx, user, input);
    return await ctx.core.db.withTenant(user, commit);
  } catch (error) {
    appFailure(error);
  }
}

export async function inspectDraft(ctx: MiniApps, user: AppUser, versionId: string, exportSource = false) {
  const storage = appStorage(ctx);
  const read = (tx: Tx) => candidate(tx, ctx, user.userId, versionId);
  const before = await ctx.core.db.withTenant(user, read);
  const data = await readAppObject(storage, before.stage);
  return ctx.core.db.withTenant(user, async (tx) => {
    const { detail, stage } = await read(tx);
    if (stage.id !== before.stage.id || before.detail.digest !== detail.digest) throw unavailable();
    if (exportSource) await appAudit(tx, ctx, user, "source_read", detail.appId, { versionId });
    return { detail, source: data.toString("utf8") };
  });
}
export async function readMiniAppSource(ctx: MiniApps, user: AppUser, versionId: string) {
  return (await inspectDraft(ctx, user, versionId, true)).source;
}

export async function discardDraft(tx: Tx, ctx: MiniApps, userId: string, versionId: string) {
  const before = await candidate(tx, ctx, userId, versionId);
  await lockApp(tx, before.detail.appId);
  const { detail } = await candidate(tx, ctx, userId, versionId);
  if (!detail.canDiscard) throw unavailable();
  const [changed] = await tx
    .update(drafts)
    .set({ state: "discarded" })
    .where(
      and(
        eq(drafts.versionId, versionId),
        eq(drafts.authorId, userId),
        inArray(drafts.state, ["private", "rejected"]),
      ),
    )
    .returning({ id: drafts.versionId });
  if (!changed) throw unavailable();
  await appAudit(tx, ctx, { userId }, "draft_discarded", detail.appId, { versionId });
}

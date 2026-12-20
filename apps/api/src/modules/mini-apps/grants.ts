import {
  type MiniAppAccessRequest,
  MiniAppAccessView,
  type MiniAppCollection,
  type MiniAppRights,
  type MiniAppTarget,
} from "@ocw/contracts";
import {
  miniAppGrants as grants,
  miniApps,
  miniAppRights as rights,
  type Tx,
  tenantOf,
  unitMemberships,
} from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import { loadUnit, lockUnits, orgResource } from "../organization";
import { activeActor, lockApp, releaseAt, sameScope } from "./access";
import { appAudit, type MiniApps, stale, unavailable } from "./context";
import { appGrants } from "./grant-data";
import { lockIssuance } from "./invalidations";
import { invalidateAppAuthority } from "./lifecycle";
import { appHash } from "./mini-app-version";

const equal = (a: MiniAppTarget, b: MiniAppTarget) => a.kind === b.kind && a.id === b.id;
export function declaredRights(c: MiniAppCollection) {
  const recipient = c.source.kind === "submissions";
  return {
    id: c.id,
    label: c.label,
    recipient,
    writable: !recipient && c.operations.some((op) => op === "create" || op === "update" || op === "delete"),
    exportable: !recipient && c.operations.includes("export"),
  };
}

async function recipients(tx: Tx, ctx: MiniApps, target: MiniAppTarget) {
  let candidates: readonly string[] | "members";
  if (target.kind === "organization") {
    if (target.id !== tenantOf(tx).organizationId) return null;
    candidates = "members";
  } else if (target.kind === "person") candidates = [target.id];
  else {
    const team = await loadUnit(tx, target.id);
    if (team?.kind !== "team") return null;
    const people = await tx
      .select({ id: unitMemberships.userId })
      .from(unitMemberships)
      .where(eq(unitMemberships.unitId, target.id));
    candidates = people.map((p) => p.id);
  }
  const ids = await ctx.perms.usersAllowed(tx, {
    candidates,
    permission: "mini_app.use",
    resourceFor: orgResource,
  });
  return target.kind === "person" && !ids.length ? null : ids;
}

function validateRights(right: MiniAppRights, manifest: MiniAppCollection[]) {
  const found = manifest.find((c) => c.id === right.id);
  if (!found) throw unavailable();
  const allowed = declaredRights(found);
  if (
    right.recipient !== allowed.recipient ||
    (right.export && !allowed.exportable) ||
    (right.write && !allowed.writable)
  )
    throw unavailable();
}

export async function previewAccess(
  tx: Tx,
  ctx: MiniApps,
  userId: string,
  appId: string,
  request: MiniAppAccessRequest,
) {
  await activeActor(tx, ctx, { userId }, "share");
  const current = await releaseAt(tx, appId);
  if (!current?.active || !sameScope(request.scope, current.scope)) throw unavailable();
  const { audienceRevision } = current.app;
  if (request.audienceRevision !== audienceRevision) throw stale();
  const grantList = await appGrants(tx, appId, true);
  const { action } = request;
  const target = action.kind === "grant" ? action.grant.target : action.target;
  const prior = grantList.find((g) => equal(g.target, target));
  const ids = await recipients(tx, ctx, target);
  if (action.kind === "grant") {
    if (!ids) throw unavailable();
    for (const r of action.grant.collections) validateRights(r, current.compiled.manifest.collections);
  } else if (!prior) throw unavailable();
  const rest = grantList.filter((g) => !equal(g.target, target)).map(({ grantId: _, ...grant }) => grant);
  // Only the affected audience matters. Resolve current team overlaps once, never via one
  // permission lookup per stored grant or by counting a person once for every contributing grant.
  const teams = rest.filter((g) => g.target.kind === "team").map((g) => g.target.id);
  const membership = new Map<string, Set<string>>();
  if (teams.length && ids?.length) {
    const rows = await tx
      .select({ team: unitMemberships.unitId, person: unitMemberships.userId })
      .from(unitMemberships)
      .where(inArray(unitMemberships.unitId, teams));
    for (const { team, person } of rows) {
      const set = membership.get(team) ?? new Set<string>();
      set.add(person);
      membership.set(team, set);
    }
  }
  const next = action.kind === "grant" ? [...rest, action.grant] : rest;
  const collections = current.compiled.manifest.collections.map(declaredRights);
  const effective = collections.map(({ id }) => ({ id, readers: 0, writers: 0, exporters: 0 }));
  let retained = 0;
  const overlap = (ids ?? []).map((person) => {
    const inherited = rest.filter(
      (g) =>
        g.target.kind === "organization" ||
        (g.target.kind === "team" ? membership.get(g.target.id)?.has(person) : g.target.id === person),
    );
    if (inherited.length) retained++;
    const grants = action.kind === "grant" ? [...inherited, action.grant] : inherited;
    for (const [index, c] of collections.entries()) {
      const after = effective[index]!;
      const rights = grants.flatMap((g) =>
        g.collections.filter((r) => r.id === c.id && r.recipient === c.recipient),
      );
      if (rights.length) after.readers++;
      if (c.writable && rights.some((r) => r.write)) after.writers++;
      if (c.exportable && rights.some((r) => r.export)) after.exporters++;
    }
    return [person, inherited.map((g) => g.target)];
  });
  const preview = appHash("access-preview", {
    organizationId: tenantOf(tx).organizationId,
    userId,
    request,
    overlap,
    effective,
    grantList,
  });
  const view = MiniAppAccessView.parse({
    preview,
    grants: next,
    collections,
    effective,
    audienceRevision,
    affected: ids?.length ?? 0,
    retained,
  });
  return { view, target, prior };
}

// Grant replacements always receive a fresh id. A remove-and-regrant can never restore a previous mount.
export async function changeAccess(
  tx: Tx,
  ctx: MiniApps,
  userId: string,
  appId: string,
  request: MiniAppAccessRequest,
  preview: string,
) {
  await lockUnits(tx);
  await lockIssuance(tx);
  await lockApp(tx, appId);
  const { view, target, prior } = await previewAccess(tx, ctx, userId, appId, request);
  if (view.preview !== preview) throw stale();
  if (prior) await tx.delete(grants).where(and(eq(grants.id, prior.grantId), eq(grants.appId, appId)));
  const organizationId = tenantOf(tx).organizationId;
  const { action } = request;
  let grantId = prior?.grantId;
  if (action.kind === "grant") {
    const [saved] = await tx
      .insert(grants)
      .values({ organizationId, appId, targetKind: target.kind, targetId: target.id, grantedBy: userId })
      .returning({ id: grants.id });
    if (!saved) throw unavailable();
    grantId = saved.id;
    if (action.grant.collections.length)
      await tx.insert(rights).values(
        action.grant.collections.map((c) => ({
          organizationId,
          appId,
          grantId: saved.id,
          collectionId: c.id,
          canWrite: c.write,
          canExport: c.export,
          recipient: c.recipient,
        })),
      );
  }
  const [advanced] = await tx
    .update(miniApps)
    .set({ audienceRevision: request.audienceRevision + 1 })
    .where(and(eq(miniApps.id, appId), eq(miniApps.audienceRevision, request.audienceRevision)))
    .returning({ revision: miniApps.audienceRevision });
  if (!advanced) throw stale();
  await invalidateAppAuthority(tx, ctx, { appId, target });
  await appAudit(tx, ctx, { userId }, action.kind === "grant" ? "granted" : "revoked", appId, {
    ...(grantId ? { grantId } : {}),
    releaseId: request.scope.releaseId,
  });
  return { ...view, audienceRevision: advanced.revision };
}

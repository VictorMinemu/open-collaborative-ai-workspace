"use client";

import {
  canonicalJson,
  type Member,
  MiniAppAccessCommit,
  MiniAppAccessRequest,
  MiniAppAccessView,
  type MiniAppRights,
  type MiniAppScope,
  type MiniAppTarget,
  type OrgUnit,
} from "@ocw/contracts";
import { api } from "./api";
import { appPath } from "./mini-app-review-queries";

export interface Recipient extends MiniAppTarget {
  label: string;
  cue: string;
  memberCount?: number;
}
export type ReviewedAccess = { request: MiniAppAccessRequest; view: MiniAppAccessView };

export function matchRecipient<T extends MiniAppTarget>(targets: readonly T[], value: MiniAppTarget) {
  return targets.find((t) => t.kind === value.kind && t.id === value.id);
}

export function recipientsFor(
  organization: { id: string; name: string },
  members: Member[],
  units: OrgUnit[],
): Recipient[] {
  const targets: Recipient[] = [
    { kind: "organization", id: organization.id, label: organization.name, cue: "All eligible members" },
  ];
  for (const unit of units) {
    if (unit.kind !== "team") continue;
    const parent = units.find((u) => u.id === unit.parentId);
    const cue = unit.handle ? "@" + unit.handle : (parent?.name ?? "Team " + unit.id.slice(-8));
    targets.push({ kind: "team", id: unit.id, label: unit.name, memberCount: unit.memberCount, cue });
  }
  for (const member of members)
    if (member.status === "active") {
      targets.push({
        kind: "person",
        id: member.userId,
        label: member.displayName,
        cue: member.email ?? "Member " + member.userId.slice(-8),
      });
    }
  return targets;
}

/** A person or unit ID can only come from the current selection. An inactive recipient may
 * only be removed, via the exact grant returned by the server. */
export function accessChange(
  scope: MiniAppScope,
  audienceRevision: number,
  targets: readonly MiniAppTarget[],
  selected: MiniAppTarget,
  rights: MiniAppRights[] | null,
) {
  const found = matchRecipient(targets, selected);
  if (!found) throw new Error("Recipient unavailable");
  const target = { kind: found.kind, id: found.id };
  return MiniAppAccessRequest.parse({
    scope,
    audienceRevision,
    action: rights
      ? { kind: "grant", grant: { open: true, target, collections: rights } }
      : { kind: "revoke", target },
  });
}

export function boundAccess(current: MiniAppAccessRequest, { request, view }: ReviewedAccess) {
  if (current.audienceRevision !== view.audienceRevision || canonicalJson(current) !== canonicalJson(request))
    throw new Error("Review again");
  const action = request.action;
  const target = action.kind === "grant" ? action.grant.target : action.target;
  const grants = view.grants.filter((g) => matchRecipient([g.target], target));
  if (
    action.kind === "grant"
      ? grants.length !== 1 || canonicalJson(grants[0]) !== canonicalJson(action.grant)
      : grants.length !== 0
  )
    throw new Error("Review again");
  return MiniAppAccessCommit.parse({ ...request, preview: view.preview });
}
export async function previewAppAccess(
  request: MiniAppAccessRequest,
  signal: AbortSignal,
): Promise<ReviewedAccess> {
  const view = await api.post(appPath(request.scope.appId) + "/access/preview", {
    schema: MiniAppAccessView,
    body: request,
    signal,
  });
  boundAccess(request, { view, request });
  return { request, view };
}

export async function commitAppAccess(
  current: MiniAppAccessRequest,
  reviewed: ReviewedAccess,
  signal: AbortSignal,
) {
  const body = boundAccess(current, reviewed);
  const result = await api.post(appPath(current.scope.appId) + "/access", {
    schema: MiniAppAccessView,
    body,
    signal,
  });
  if (result.audienceRevision !== body.audienceRevision + 1 || result.preview !== body.preview)
    throw new Error("Review again");
  return result;
}

import {
  MINI_APP_PUBLIC_PATH,
  MiniAppDone,
  MiniAppLinkReveal,
  MiniAppOrigin,
  MiniAppPublicActivation,
  MiniAppPublicControl,
  type MiniAppPublicLink,
  type MiniAppPublicState,
} from "@ocw/contracts";

export type LinkChange =
  | { op: "activate"; approved: MiniAppPublicState["approved"][number] }
  | { op: "rotate" | "revoke"; link: MiniAppPublicLink };

/** Direct request only. Link disclosure must never enter mutation history, router state or a query key. */
export async function changePublicLink(scope: MiniAppScope, change: LinkChange, signal: AbortSignal) {
  const base = appPath(scope.appId) + "/public/" + change.op;
  const body =
    change.op === "activate"
      ? MiniAppPublicActivation.parse({ scope, previewId: change.approved.previewId })
      : MiniAppPublicControl.parse({ scope, linkId: change.link.id, revision: change.link.revision });
  if (change.op === "revoke") {
    await api.post(base, { body, schema: MiniAppDone, signal });
    return;
  }
  const result = await api.post(base, { body, schema: MiniAppLinkReveal, signal });
  const expected = change.op === "activate" ? change.approved : change.link;
  const { link } = result;
  const url = new URL(result.url);
  if (
    signal.aborted ||
    !link.active ||
    !link.canRotate ||
    link.mode !== expected.mode ||
    link.expiresAt !== expected.expiresAt ||
    (change.op === "rotate" && (link.id !== change.link.id || link.revision !== change.link.revision + 1)) ||
    (change.op === "activate" && link.revision !== 1) ||
    !MiniAppOrigin.safeParse(url.origin).success ||
    result.url !== url.origin + MINI_APP_PUBLIC_PATH + url.hash ||
    !/^#[A-Za-z0-9_-]{43}$/.test(url.hash)
  ) {
    throw new Error("This link is unavailable.");
  }
  return result;
}

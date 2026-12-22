import type {
  AuthzDenial,
  ConnectorAccountAudience,
  ConnectorAccountAudienceChange,
  ConnectorAccountAudienceRefusalCode,
} from "@ocw/contracts";
import { orgMembers, orgUnits, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { orgResource, type PermissionService, type PrincipalRef, unitResource } from "../organization";
import { mayConfigureBotAccount } from "./bot-accounts";

/**
 * Who may give a connector account to whom (Phase 07.40, D-02, R-03, R-06; CC-02): the one place account audience
 * rights are decided. A member gives an account only to themselves (`connector.connect`); a lead only to the units they
 * lead and below (`connector.share` on each unit, conferred by the resolver on the led subtree); an admin
 * (`mcp.manage`) to anyone; a bot's account follows D-30 (`mayConfigureBotAccount`). Deny rules and module access win
 * because every right is a resolver decision. Every target is looked up in the caller's own tenant first: a unit,
 * person or bot of another organization, a deactivated member or an unknown id answers `target_not_found` (404) with
 * no resolver reasons, so nothing about another organization can be learned. Never throws on a refusal.
 */

export interface AccountAudienceRefusal {
  code: ConnectorAccountAudienceRefusalCode;
  status: 403 | 404 | 409 | 422;
  /** The resolver's reason, only for `audience_not_allowed` on a visible target. */
  denial?: AuthzDenial;
}

export type AccountAudienceDecision =
  | { allowed: true; audience: ConnectorAccountAudience }
  | { allowed: false; refusal: AccountAudienceRefusal };

const notFound = (): AccountAudienceDecision => ({
  allowed: false,
  refusal: { code: "target_not_found", status: 404 },
});

const notAllowed = (denial?: AuthzDenial): AccountAudienceDecision => ({
  allowed: false,
  refusal: denial
    ? { code: "audience_not_allowed", status: 403, denial }
    : { code: "audience_not_allowed", status: 403 },
});

const missing = (permission: AuthzDenial["permission"]): AuthzDenial => ({
  permission,
  layer: "role",
  reason: "missing_permission",
});

/** The person a principal speaks for: the user, or the human an agent acts for. */
function selfUserId(principal: PrincipalRef): string | null {
  if (principal.kind === "user") return principal.userId;
  if (principal.kind === "agent") return principal.onBehalfOfUserId ?? null;
  return null;
}

/** The units among `ids` that exist in the caller's organization, with their paths. */
async function unitsInTenant(tx: Tx, ids: readonly string[]): Promise<Map<string, string[]>> {
  const rows = await tx
    .select({ id: orgUnits.id, path: orgUnits.path })
    .from(orgUnits)
    .where(and(eq(orgUnits.organizationId, tenantOf(tx).organizationId), inArray(orgUnits.id, [...ids])));
  return new Map(rows.map((r) => [r.id, r.path]));
}

/** The active members among `ids` in the caller's organization. */
async function activeMembersInTenant(tx: Tx, ids: readonly string[]): Promise<Set<string>> {
  const rows = await tx
    .select({ userId: orgMembers.userId })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.organizationId, tenantOf(tx).organizationId),
        inArray(orgMembers.userId, [...ids]),
        isNull(orgMembers.deactivatedAt),
      ),
    );
  return new Set(rows.map((r) => r.userId));
}

async function decideOne(
  tx: Tx,
  perms: PermissionService,
  principal: PrincipalRef,
  permission: "connector.connect" | "mcp.manage",
): Promise<AuthzDenial | null> {
  const d = await perms.decide(tx, principal, permission, orgResource());
  return d.allowed ? null : (d.denial ?? missing(permission));
}

/** `owner`: the creator alone, for anyone who may connect (module access on `connector.connect` still wins). */
async function decideOwner(tx: Tx, perms: PermissionService, principal: PrincipalRef) {
  const denied = await decideOne(tx, perms, principal, "connector.connect");
  return denied ? notAllowed(denied) : ({ allowed: true, audience: { kind: "owner" } } as const);
}

/** `units`: `connector.connect`, and per unit `connector.share` on that unit or `mcp.manage` on the organization. */
async function decideUnits(
  tx: Tx,
  perms: PermissionService,
  principal: PrincipalRef,
  audience: Extract<ConnectorAccountAudience, { kind: "units" }>,
  paths: Map<string, string[]>,
): Promise<AccountAudienceDecision> {
  const connect = await decideOne(tx, perms, principal, "connector.connect");
  if (connect) return notAllowed(connect);
  if ((await decideOne(tx, perms, principal, "mcp.manage")) === null) return { allowed: true, audience };
  for (const id of audience.unitIds) {
    const d = await perms.decide(
      tx,
      principal,
      "connector.share",
      unitResource({ id, path: paths.get(id) ?? [id] }),
    );
    if (!d.allowed) return notAllowed(d.denial ?? missing("connector.share"));
  }
  return { allowed: true, audience };
}

/**
 * Decides whether `principal` may give an account `audience`, in the caller's tenant transaction. Allowed answers carry
 * the normalized audience (`people` naming only the caller becomes `owner`).
 */
export function decideAccountAudience(
  tx: Tx,
  perms: PermissionService,
  principal: PrincipalRef,
  audience: ConnectorAccountAudience,
): Promise<AccountAudienceDecision> {
  return decide(tx, perms, principal, audience, true);
}

async function decide(
  tx: Tx,
  perms: PermissionService,
  principal: PrincipalRef,
  audience: ConnectorAccountAudience,
  normalizeSelf: boolean,
): Promise<AccountAudienceDecision> {
  switch (audience.kind) {
    case "owner":
      return decideOwner(tx, perms, principal);
    case "company": {
      const denied = await decideOne(tx, perms, principal, "mcp.manage");
      return denied ? notAllowed(denied) : { allowed: true, audience };
    }
    case "units": {
      const paths = await unitsInTenant(tx, audience.unitIds);
      if (audience.unitIds.some((id) => !paths.has(id))) return notFound();
      return decideUnits(tx, perms, principal, audience, paths);
    }
    case "people": {
      const active = await activeMembersInTenant(tx, audience.userIds);
      if (audience.userIds.some((id) => !active.has(id))) return notFound();
      const self = selfUserId(principal);
      if (normalizeSelf && self !== null && audience.userIds.every((id) => id === self)) {
        return decideOwner(tx, perms, principal);
      }
      const denied = await decideOne(tx, perms, principal, "mcp.manage");
      return denied ? notAllowed(denied) : { allowed: true, audience };
    }
    case "bot": {
      // D-30 is a person's right: an agent or a device never sets a bot's fixed account.
      if (principal.kind !== "user") return notAllowed();
      const verdict = await mayConfigureBotAccount(tx, perms, {
        userId: principal.userId,
        agentId: audience.agentId,
      });
      if (verdict === "not_found") return notFound();
      return verdict === "allowed" ? { allowed: true, audience } : notAllowed();
    }
  }
}

/**
 * Re-targeting a shared account (R-03): a personal (`owner`) or a bot account keeps its audience (409
 * `audience_fixed`). Otherwise the caller must be able to give the current audience AND the new one, so a lead never
 * moves an account out of an audience they could not have given. Targets of the current audience that are gone are
 * dropped; an audience with none left is decided like `company` (admins only). A change never turns a shared account
 * into a personal one: `people` naming only the caller is not normalized here, so it needs `mcp.manage`.
 */
export async function decideAudienceChange(
  tx: Tx,
  perms: PermissionService,
  principal: PrincipalRef,
  from: ConnectorAccountAudience,
  to: ConnectorAccountAudienceChange,
): Promise<AccountAudienceDecision> {
  const before = await decideAccountManage(tx, perms, principal, from);
  if (!before.allowed) return before;
  return decide(tx, perms, principal, to, false);
}

/**
 * Whether `principal` may manage (narrow, re-target or remove) a shared account whose audience is `current`: the
 * "from" half of `decideAudienceChange`. A personal or bot account answers 409 `audience_fixed` (their owner's and
 * D-30's rules apply instead); otherwise the caller must be able to give the current audience, without targets that are
 * gone and without self-normalization (none left = `company`, admins only).
 */
export async function decideAccountManage(
  tx: Tx,
  perms: PermissionService,
  principal: PrincipalRef,
  current: ConnectorAccountAudience,
): Promise<AccountAudienceDecision> {
  if (current.kind === "owner" || current.kind === "bot") {
    return { allowed: false, refusal: { code: "audience_fixed", status: 409 } };
  }
  return decide(tx, perms, principal, await liveAudience(tx, current), false);
}

/** The stored audience without targets that no longer exist in this tenant; none left = `company`. */
async function liveAudience(
  tx: Tx,
  from: Extract<ConnectorAccountAudience, { kind: "company" | "units" | "people" }>,
): Promise<ConnectorAccountAudience> {
  if (from.kind === "units") {
    const paths = await unitsInTenant(tx, from.unitIds);
    const unitIds = from.unitIds.filter((id) => paths.has(id));
    return unitIds.length > 0 ? { kind: "units", unitIds } : { kind: "company" };
  }
  if (from.kind === "people") {
    const active = await activeMembersInTenant(tx, from.userIds);
    const userIds = from.userIds.filter((id) => active.has(id));
    return userIds.length > 0 ? { kind: "people", userIds } : { kind: "company" };
  }
  return from;
}

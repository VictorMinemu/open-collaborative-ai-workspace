import {
  CONNECTOR_ACCOUNT_AAD_FORMS,
  ConnectorAccountAudienceKind,
  ConnectorAccountCustody,
  ConnectorAccountLabel,
  type ConnectorAccountMethod,
  connectorLabelKey,
} from "@ocw/contracts";
import {
  connectorAccountAudiences,
  connectorAccounts,
  orgMembers,
  orgUnits,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { badRequest, conflict, notFound } from "../../lib/errors";
import type { AccountCandidate } from "./account-choice";
import { accountAad, orgAccountServer, StoredBundle } from "./credentials";

/**
 * The account store of 07.40 (D-01, D-03, D-05; CC-01, CC-03): the caller's candidates for one call, read only through
 * `app.connector_account_candidates` (one SQL rule for every path), and the sealing of a new shared account. Neither
 * function decides who may create or use what for whom: the caller has decided that (07.40-05 adds the one decision).
 */

type AccountRow = typeof connectorAccounts.$inferSelect;

const CandidateRow = z.object({
  account_id: z.string(),
  label: z.string(),
  label_key: z.string(),
  custody: ConnectorAccountCustody,
  audience_kind: ConnectorAccountAudienceKind,
  rank: z.coerce.number().int(),
  is_default: z.boolean(),
  status: z.enum(["connected", "needs_reconnect"]),
  legacy_org: z.boolean(),
});

/**
 * The accounts `userId` may use on this server for `agentId`'s turn (ranked; never a secret reference or an issuer).
 * The transaction must be `userId`'s own (`withTenant({ organizationId, userId })`): any other lens answers nothing.
 */
export async function accountCandidates(
  tx: Tx,
  p: { serverId: string; userId: string; agentId: string | null },
): Promise<AccountCandidate[]> {
  const res = await tx.execute(
    sql`select account_id, label, label_key, custody, audience_kind, rank, is_default, status, legacy_org
          from app.connector_account_candidates(${p.serverId}::uuid, ${p.userId}::uuid, ${p.agentId}::uuid)
         order by rank desc, label_key asc, account_id asc`,
  );
  return (res.rows as unknown[]).map((raw) => {
    const r = CandidateRow.parse(raw);
    return {
      accountId: r.account_id,
      label: r.label,
      labelKey: r.label_key,
      custody: r.custody,
      audienceKind: r.audience_kind,
      rank: r.rank,
      isDefault: r.is_default,
      status: r.status,
      legacyOrg: r.legacy_org,
    };
  });
}

/** Who a shared account is for (stable ids only). Targets are bounded and de-duplicated. */
export type SharedAccountAudience =
  | { kind: "company" }
  | { kind: "units"; unitIds: string[] }
  | { kind: "people"; userIds: string[] };

/** The most unit or person targets one shared account may name. */
export const SHARED_ACCOUNT_TARGETS_MAX = 50;

const ORG_METHODS: ReadonlySet<ConnectorAccountMethod> = new Set(["oauth", "client_credentials"]);

/**
 * Seals a new shared organization-custody account on an organization-credential server and records its audience
 * (AAD form 4, `${org}:org:connector:${server}:${account}`): the id is minted first so the seal is bound to it. The
 * server row is locked (`for update`) as the organization sign-in does, so a concurrent mode or URL change waits. Unit
 * and person targets must be the tenant's (RLS) and active; the label is unique among the server's shared accounts.
 * Audited `connector.account_created` (ids and counts only, never a label, token or provider name). The caller has
 * decided that `createdBy` may share with this audience.
 */
export async function storeSharedAccount(
  tx: Tx,
  core: Core,
  p: {
    serverId: string;
    label: string;
    audience: SharedAccountAudience;
    method: ConnectorAccountMethod;
    bundle: StoredBundle;
    createdBy: string;
    /** Client credentials: the scopes the token was granted (the row shows them), else the bundle's. */
    grantedScopes?: string[];
  },
): Promise<AccountRow> {
  const { organizationId } = tenantOf(tx);
  const bundle = StoredBundle.parse(p.bundle);
  if (!ORG_METHODS.has(p.method) || bundle.kind !== p.method)
    throw new Error("not a shared organization credential");
  const label = ConnectorAccountLabel.safeParse(p.label);
  if (!label.success) throw badRequest("That account name cannot be used", "account_label_invalid");
  const labelKey = connectorLabelKey(label.data);
  if (!(await orgAccountServer(tx, p.serverId, true))) throw notFound("Connector not found");

  const targets = await audienceTargets(tx, p.audience);
  const [taken] = await tx
    .select({ id: connectorAccounts.id })
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.serverId, p.serverId),
        eq(connectorAccounts.custody, "org"),
        eq(connectorAccounts.labelKey, labelKey),
      ),
    )
    .limit(1);
  if (taken) throw conflict("That account name is taken", "account_label_taken");

  const minted = await tx.execute(sql`select uuidv7()::text as id`);
  const id = String((minted.rows[0] as { id: string }).id);
  const aadForm = CONNECTOR_ACCOUNT_AAD_FORMS.org;
  const secretId = await core.secrets.putSealed(tx, {
    name: "Shared connector sign-in",
    kind: "connector_credential",
    provider: p.serverId,
    value: JSON.stringify(bundle),
    aad: accountAad({
      organizationId,
      serverId: p.serverId,
      id,
      aadForm,
      ownerUserId: null,
      agentId: null,
    }),
  });
  const cc = bundle.kind === "client_credentials" ? bundle : null;
  const oauth = bundle.kind === "oauth" ? bundle : null;
  const expiresAt = cc?.expiresAt ?? oauth?.expiresAt ?? null;
  const now = new Date().toISOString();
  const [row] = await tx
    .insert(connectorAccounts)
    .values({
      id,
      organizationId,
      serverId: p.serverId,
      custody: "org",
      method: p.method,
      audienceKind: p.audience.kind,
      label: label.data,
      labelKey,
      aadForm,
      status: "connected",
      secretId,
      issuer: cc?.issuer ?? oauth?.issuer ?? null,
      clientId: cc?.clientId ?? oauth?.clientId ?? null,
      tokenEndpoint: cc?.tokenEndpoint ?? null,
      scopes: p.grantedScopes ?? oauth?.scopes ?? cc?.scopes ?? [],
      accountLabel: oauth?.accountLabel ? oauth.accountLabel.slice(0, 200) : null,
      accessExpiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      createdBy: p.createdBy,
      connectedAt: now,
      updatedAt: now,
    })
    .returning();
  if (!row) throw new Error("shared account insert returned no row");
  if (targets.length > 0) {
    await tx.insert(connectorAccountAudiences).values(
      targets.map((t) => ({
        organizationId,
        accountId: id,
        kind: t.kind,
        targetId: t.id,
        createdBy: p.createdBy,
      })),
    );
  }
  await core.audit.record(tx, {
    action: "connector.account_created",
    resourceType: "connector_account",
    resourceId: id,
    metadata: {
      serverId: p.serverId,
      audience: p.audience.kind,
      targetCount: targets.length,
      method: p.method,
    },
  });
  return row;
}

/** The audience's targets, checked against the tenant (RLS): live units, active members. Unknown ids are a 404. */
async function audienceTargets(
  tx: Tx,
  audience: SharedAccountAudience,
): Promise<Array<{ kind: "unit" | "user"; id: string }>> {
  if (audience.kind === "company") return [];
  const ids = [...new Set(audience.kind === "units" ? audience.unitIds : audience.userIds)];
  if (ids.length === 0 || ids.length > SHARED_ACCOUNT_TARGETS_MAX)
    throw badRequest("Choose between 1 and 50 teams or people", "audience_invalid");
  if (audience.kind === "units") {
    const found = await tx.select({ id: orgUnits.id }).from(orgUnits).where(inArray(orgUnits.id, ids));
    if (found.length !== ids.length) throw notFound("Team not found");
    return ids.map((id) => ({ kind: "unit" as const, id }));
  }
  const found = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(and(inArray(orgMembers.userId, ids), isNull(orgMembers.deactivatedAt)));
  if (found.length !== ids.length) throw notFound("Member not found");
  return ids.map((id) => ({ kind: "user" as const, id }));
}

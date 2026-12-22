import {
  accountMethodForMode,
  CONNECTOR_ACCOUNT_AAD_FORMS,
  type ConnectorAccount,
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
import { accountAad, orgAccountServer, perMemberServer, StoredBundle } from "./credentials";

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

/**
 * 07.40-02 (D-02, D-04; R-02, R-04): one typed wrapper per audience question, each over the one SQL function that
 * decides it (`app.connector_account_*`, SECURITY DEFINER, organization taken from the tenant transaction). Rows are
 * Zod-parsed; ids, kinds, booleans and counts only. None of them decides who may ASK: the caller has.
 */

/** Is `userId` in the account's audience (the server's own audience included)? Another organization's id is false. */
export async function accountInAudience(tx: Tx, p: { accountId: string; userId: string }): Promise<boolean> {
  const res = await tx.execute(
    sql`select app.connector_account_in_audience(${p.accountId}::uuid, ${p.userId}::uuid) as ok`,
  );
  return z.object({ ok: z.boolean() }).parse(res.rows[0]).ok;
}

/**
 * R-02: true only when EVERY reader of a conversation is in the account's audience. No readers is never covered. The
 * caller passes the conversation's full reader list (people only, never a bot).
 */
export async function accountCovers(
  tx: Tx,
  p: { accountId: string; readerIds: readonly string[] },
): Promise<boolean> {
  if (p.readerIds.length === 0) return false;
  const readers = sql.join(
    p.readerIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const res = await tx.execute(
    sql`select app.connector_account_covers(${p.accountId}::uuid, array[${readers}]::uuid[]) as ok`,
  );
  return z.object({ ok: z.boolean() }).parse(res.rows[0]).ok;
}

const OfferRow = z.object({
  server_id: z.string(),
  account_id: z.string(),
  custody: ConnectorAccountCustody,
  audience_kind: ConnectorAccountAudienceKind,
});

/** One account a person (or the turn's bot) may use: ids and kinds only, never a label, status or owner. */
export interface AccountOffer {
  serverId: string;
  accountId: string;
  custody: ConnectorAccountCustody;
  audienceKind: ConnectorAccountAudienceKind;
}

/**
 * Every account `userId` may use, plus `agentId`'s own account, across the organization's servers (pending choices
 * excluded). The transaction must be `userId`'s own or carry no person (an actorless turn delivery); another person's
 * lens answers nothing. The conversation rule (who reads) is the caller's, on top.
 */
export async function accountOffers(
  tx: Tx,
  p: { userId: string; agentId: string | null },
): Promise<AccountOffer[]> {
  const res = await tx.execute(
    sql`select server_id, account_id, custody, audience_kind
          from app.connector_account_offers(${p.userId}::uuid, ${p.agentId}::uuid)
         order by server_id asc, account_id asc`,
  );
  return (res.rows as unknown[]).map((raw) => {
    const r = OfferRow.parse(raw);
    return {
      serverId: r.server_id,
      accountId: r.account_id,
      custody: r.custody,
      audienceKind: r.audience_kind,
    };
  });
}

/** R-04 "who can use X": how many active members are in the account's audience (0 for a bot's or a foreign account). */
export async function accountPeople(tx: Tx, p: { accountId: string }): Promise<number> {
  const res = await tx.execute(sql`select app.connector_account_people(${p.accountId}::uuid) as n`);
  return z.object({ n: z.coerce.number().int().nonnegative() }).parse(res.rows[0]).n;
}

/**
 * Deletes, in the caller's organization, the accounts of one server and/or one bot whose custody is listed (and their
 * earlier-table rows while those still exist) and returns the ids of their sealed secrets, which the caller removes.
 * Needs a server or a bot and at least one custody (the SQL function refuses otherwise). Only `mcp.manage` paths and
 * bot deletion call it.
 */
export async function clearAccounts(
  tx: Tx,
  p: { serverId: string | null; agentId: string | null; custodies: readonly ConnectorAccountCustody[] },
): Promise<string[]> {
  if (p.serverId === null && p.agentId === null) throw new Error("clearAccounts needs a server or a bot");
  if (p.custodies.length === 0) throw new Error("clearAccounts needs a custody");
  const custodies = sql.join(
    [...new Set(p.custodies)].map((c) => sql`${ConnectorAccountCustody.parse(c)}`),
    sql`, `,
  );
  const res = await tx.execute(
    sql`select secret_id from app.clear_connector_accounts(${p.serverId}::uuid, ${p.agentId}::uuid, array[${custodies}]::text[])`,
  );
  return (res.rows as unknown[]).map((raw) => z.object({ secret_id: z.string() }).parse(raw).secret_id);
}

/** Who a shared account is for (stable ids only). Targets are bounded and de-duplicated. */
export type SharedAccountAudience =
  | { kind: "company" }
  | { kind: "units"; unitIds: string[] }
  | { kind: "people"; userIds: string[] };

/** The most unit or person targets one shared account may name. */
export const SHARED_ACCOUNT_TARGETS_MAX = 50;

const ORG_METHODS: ReadonlySet<ConnectorAccountMethod> = new Set(["oauth", "client_credentials"]);

type ServerRow = NonNullable<Awaited<ReturnType<typeof orgAccountServer>>>;

/**
 * The server a new shared account of `method` goes on, held (`for update`) until commit so a concurrent mode or URL
 * change waits: an organization-credential server takes an OAuth or client-credentials account (07.40-01), a per-member
 * server only its own method (a key on a key service, 07.40-13). Absent or not this tenant's: 404. Another method:
 * 409 `wrong_auth_mode` (the server's mode changed since the caller read it).
 */
async function sharedAccountServer(
  tx: Tx,
  serverId: string,
  method: ConnectorAccountMethod,
): Promise<ServerRow> {
  const org = await orgAccountServer(tx, serverId, true);
  const server = org ?? (await perMemberServer(tx, serverId, true));
  if (!server) throw notFound("Connector not found", "connector_not_found");
  const fits = org ? ORG_METHODS.has(method) : accountMethodForMode(server.authMode) === method;
  if (!fits) throw conflict("This connector no longer signs in this way", "wrong_auth_mode");
  return server;
}

/**
 * Seals a new shared organization-custody account and records its audience (AAD form 4,
 * `${org}:org:connector:${server}:${account}`): the id is minted first so the seal is bound to it. It goes on an
 * organization-credential server (OAuth or client credentials) or, with its own method, on a per-member server (a key
 * on a key service, 07.40-13). The server row is locked (`for update`) as the organization sign-in does, so a
 * concurrent mode or URL change waits. Unit and person targets must be the tenant's (RLS) and active; the label is
 * unique among the server's shared accounts.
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
  if (bundle.kind !== p.method) throw new Error("not a shared organization credential");
  const label = ConnectorAccountLabel.safeParse(p.label);
  if (!label.success) throw badRequest("That account name cannot be used", "account_label_invalid");
  const labelKey = connectorLabelKey(label.data);
  await sharedAccountServer(tx, p.serverId, p.method);

  const targets = await audienceTargets(tx, p.audience);
  await assertSharedLabelFree(tx, p.serverId, label.data);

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
      accountId: id,
      audience: p.audience.kind,
      targetCount: targets.length,
      method: p.method,
    },
  });
  return row;
}

/**
 * 409 `account_label_taken` when `label` (compared by its key, so case and accents do not make a new name) names one of
 * the server's shared accounts already. A route calls it before any network call; `storeSharedAccount` again at seal.
 */
export async function assertSharedLabelFree(tx: Tx, serverId: string, label: string): Promise<void> {
  const parsed = ConnectorAccountLabel.safeParse(label);
  if (!parsed.success) throw badRequest("That account name cannot be used", "account_label_invalid");
  const [taken] = await tx
    .select({ id: connectorAccounts.id })
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.serverId, serverId),
        eq(connectorAccounts.custody, "org"),
        eq(connectorAccounts.labelKey, connectorLabelKey(parsed.data)),
      ),
    )
    .limit(1);
  if (taken) throw conflict("That account name is taken", "account_label_taken");
}

/**
 * An account as the account sheet shows it, from its `connector_accounts` row (07.40 D-05): never its secret, issuer
 * or the provider's error text.
 */
export function accountDto(
  r: Pick<
    AccountRow,
    "id" | "label" | "isDefault" | "accountLabel" | "connectedAt" | "lastUsedAt" | "scopes"
  > & {
    status: "connected" | "needs_reconnect";
  },
): ConnectorAccount {
  return {
    id: r.id,
    label: r.label,
    isDefault: r.isDefault,
    accountLabel: r.accountLabel,
    createdAt: new Date(r.connectedAt).toISOString(),
    lastUsedAt: r.lastUsedAt ? new Date(r.lastUsedAt).toISOString() : null,
    scopes: r.status === "connected" ? r.scopes : [],
    status: r.status,
  };
}

/**
 * 07.40-13 (D-06): seals a shared account whose credential was checked against `checkedUrl` (the key listed the tools,
 * or the client-credentials grant succeeded) and answers it as the account sheet shows it. A server whose URL is no
 * longer the checked one is another target: 409 `url_changed`, nothing stored (07.14 CR-01). The caller decided the
 * audience in this transaction (`decideAccountAudience`).
 */
export async function createSharedAccount(
  tx: Tx,
  core: Core,
  p: Parameters<typeof storeSharedAccount>[2] & { checkedUrl: string | null },
): Promise<ConnectorAccount> {
  const { checkedUrl, ...store } = p;
  const server = await sharedAccountServer(tx, p.serverId, p.method);
  if (server.url !== checkedUrl)
    throw conflict("This connector's URL changed while saving. Add the account again.", "url_changed");
  const row = await storeSharedAccount(tx, core, store);
  return accountDto({ ...row, status: "connected" });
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

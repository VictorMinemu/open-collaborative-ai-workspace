import {
  ACCOUNT_LIST_LIMITS,
  type AgentChannelUsableAccount,
  accountMethodForMode,
  CONNECTOR_ACCOUNT_AAD_FORMS,
  CONNECTOR_WHO_CAN_USE_MAX,
  type ConnectorAccount,
  type ConnectorAccountAudience,
  ConnectorAccountAudienceKind,
  type ConnectorAccountAudienceView,
  ConnectorAccountCustody,
  type ConnectorAccountEntry,
  ConnectorAccountLabel,
  type ConnectorAccountMethod,
  type ConnectorWhoCanUse,
  connectorLabelKey,
  FORMER_MEMBER_NAME,
  FORMER_TEAM_NAME,
  rendersInCell,
} from "@ocw/contracts";
import {
  connectorAccountAudiences,
  connectorAccounts,
  mcpServers,
  orgMembers,
  orgUnits,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { egressFor } from "../../lib/egress";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { mcpServerUsable } from "../mcp";
import { orgResource, type PermissionService } from "../organization";
import { type AccountCandidate, accountCallNames, accountName } from "./account-choice";
import { decideAccountManage } from "./account-rights";
import { botAccountRights } from "./bot-accounts";
import {
  accountAad,
  accountVersionOf,
  checkAccountLabel,
  clientSecretFor,
  freeLabel,
  isApiClientCredentials,
  memberAccounts,
  orgAccountServer,
  perMemberServer,
  removeMemberAccount,
  revokeProviderAccount,
  StoredBundle,
} from "./credentials";
import { revokeToken, type TokenBundle } from "./oauth";
import type { ProviderAccountRef, ProviderContext } from "./providers/types";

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
  const rows = (res.rows as unknown[]).map((raw) => CandidateRow.parse(raw));
  // ADR-0166: what the provider calls the person's own accounts. Never read for a shared or a bot's account.
  const own = rows.filter((r) => r.audience_kind === "owner").map((r) => r.account_id);
  const addresses = new Map(
    own.length === 0
      ? []
      : (
          await tx
            .select({ id: connectorAccounts.id, address: connectorAccounts.accountLabel })
            .from(connectorAccounts)
            .where(and(inArray(connectorAccounts.id, own), eq(connectorAccounts.ownerUserId, p.userId)))
        ).map((r) => [r.id, r.address] as const),
  );
  return rows.map((r) => {
    const address = addresses.get(r.account_id);
    return {
      ...(address ? { address } : {}),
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

/** ADR-0191: whose account it is, for the person who may use it. */
export interface AccountWhose {
  whose: NonNullable<AgentChannelUsableAccount["whose"]>;
  teams?: string[];
}

const WHOSE = { owner: "own", company: "company", units: "teams", people: "people" } as const;

/**
 * ADR-0191: whose each of `userId`'s own candidates is. A team account names only the teams this person is in (the ones
 * that give them the account), never the others it is shared with, and only when `named`: the caller passes false where
 * anybody else reads the answer. A bot's account has no entry.
 */
export async function whoseAccounts(
  tx: Tx,
  p: { userId: string; accounts: readonly AccountCandidate[]; named: boolean },
): Promise<Map<string, AccountWhose>> {
  const out = new Map<string, AccountWhose>();
  for (const a of p.accounts)
    if (a.audienceKind !== "bot") out.set(a.accountId, { whose: WHOSE[a.audienceKind] });
  const units = p.accounts.filter((a) => a.audienceKind === "units").map((a) => a.accountId);
  if (!p.named || units.length === 0) return out;
  const { rows } = await tx.execute(sql`
    select a.account_id, t.name
      from app.connector_account_audiences a
      join app.org_units t on t.organization_id = a.organization_id and t.id = a.target_id
     where a.kind = 'unit' and a.account_id = any(${sql.param(units)}::uuid[])
       and exists (select 1 from app.unit_memberships um
                     join app.org_units u on u.organization_id = um.organization_id and u.id = um.unit_id
                    where um.organization_id = a.organization_id and um.user_id = ${p.userId}::uuid
                      and t.id = any(u.path))
     order by t.name, t.id`);
  for (const raw of rows) {
    const { account_id: id, name } = z.object({ account_id: z.string(), name: z.string() }).parse(raw);
    const entry = out.get(id);
    const shown = name
      .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
      .trim()
      .slice(0, 80);
    if (!entry || !shown || (entry.teams?.length ?? 0) >= ACCOUNT_LIST_LIMITS.teams) continue;
    entry.teams = [...(entry.teams ?? []), shown];
  }
  return out;
}

/** ADR-0191: `accounts` as the agent reads them: the name that reaches each one, whose it is and whether it works. */
export async function describeAccounts(
  tx: Tx,
  p: { userId: string; accounts: readonly AccountCandidate[]; named: boolean },
): Promise<Array<AgentChannelUsableAccount & { default: boolean }>> {
  const names = accountCallNames(p.accounts);
  const whose = await whoseAccounts(tx, p);
  return p.accounts.map((a) => {
    const named = accountName(a);
    return {
      ...named,
      name: names.get(a.accountId) ?? named.name,
      default: a.audienceKind === "owner" && a.isDefault,
      ...whose.get(a.accountId),
      ...(a.status === "needs_reconnect" ? { needsReconnect: true as const } : {}),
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
  /** The turn's bot's fixed account only (`turnAccountOffers`): whether it needs reconnecting (07.40 review LO-04). */
  status?: "connected" | "needs_reconnect";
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
  const fits = org
    ? ORG_METHODS.has(method)
    : accountMethodForMode(server.authMode) === method || isApiClientCredentials(server, method);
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
  return (await createSharedAccountVersioned(tx, core, p)).account;
}

/**
 * `createSharedAccount`, with the stored row's `accountVersionOf` computed in the same transaction (07.41-25 security
 * review): a connect receipt's Undo is bound to exactly the credential this sealed, never to one read back later.
 */
export async function createSharedAccountVersioned(
  tx: Tx,
  core: Core,
  p: Parameters<typeof createSharedAccount>[2],
): Promise<{ account: ConnectorAccount; version: string }> {
  const { checkedUrl, ...store } = p;
  const server = await sharedAccountServer(tx, p.serverId, p.method);
  if (server.url !== checkedUrl)
    throw conflict("This connector's URL changed while saving. Add the account again.", "url_changed");
  const row = await storeSharedAccount(tx, core, store);
  return { account: accountDto({ ...row, status: "connected" }), version: accountVersionOf(row) };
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

// ------------------------------------------------- 07.40-16: change, revoke, disconnect and "who can use X" (D-06)

/** A row whose audience the manage routes may change: a shared organization-custody account sealed since 07.40. */
export const isSharedAccount = (row: Pick<AccountRow, "custody" | "aadForm" | "method">): boolean =>
  row.custody === "org" && (row.aadForm === CONNECTOR_ACCOUNT_AAD_FORMS.org || row.method === "provider");

/** The audience stored for an account, by stable ids (targets in id order; a gone target is still listed). */
export async function accountAudienceOf(
  tx: Tx,
  row: Pick<AccountRow, "id" | "audienceKind" | "agentId">,
): Promise<ConnectorAccountAudience> {
  switch (row.audienceKind) {
    case "owner":
      return { kind: "owner" };
    case "company":
      return { kind: "company" };
    case "bot":
      if (!row.agentId) throw new Error("a bot account without its bot");
      return { kind: "bot", agentId: row.agentId };
    case "units":
      return { kind: "units", unitIds: await targetIdsOf(tx, row.id, "unit") };
    case "people":
      return { kind: "people", userIds: await targetIdsOf(tx, row.id, "user") };
  }
}

async function targetIdsOf(tx: Tx, accountId: string, kind: "unit" | "user"): Promise<string[]> {
  const rows = await tx
    .select({ id: connectorAccountAudiences.targetId })
    .from(connectorAccountAudiences)
    .where(
      and(
        eq(connectorAccountAudiences.organizationId, tenantOf(tx).organizationId),
        eq(connectorAccountAudiences.accountId, accountId),
        eq(connectorAccountAudiences.kind, kind),
      ),
    )
    .orderBy(asc(connectorAccountAudiences.targetId));
  return rows.map((r) => r.id);
}

const targetsOfAudience = (a: ConnectorAccountAudience): string[] =>
  a.kind === "units" ? [...a.unitIds].sort() : a.kind === "people" ? [...a.userIds].sort() : [];

const sameAudience = (a: ConnectorAccountAudience, b: ConnectorAccountAudience): boolean =>
  a.kind === b.kind && targetsOfAudience(a).join(",") === targetsOfAudience(b).join(",");

/**
 * Re-targets a shared account (R-03: company ↔ units ↔ people): its targets are replaced and its audience kind set in
 * the caller's transaction, then `connector.account_audience_changed` is audited once with the kinds, the target count
 * and how many people could use it before and after (ids and counts only). False, with nothing written or audited, when
 * the audience is already `to`. The caller holds the row (`for update`) and has decided both audiences
 * (`decideAudienceChange`). Targets must be the tenant's and active (404 otherwise).
 */
export async function changeAccountAudience(
  tx: Tx,
  core: Core,
  p: { row: AccountRow; from: ConnectorAccountAudience; to: SharedAccountAudience; changedBy: string },
): Promise<boolean> {
  if (!isSharedAccount(p.row)) throw new Error("only a shared account changes its audience");
  if (sameAudience(p.from, p.to)) return false;
  const { organizationId } = tenantOf(tx);
  const targets = await audienceTargets(tx, p.to);
  const peopleBefore = await accountPeople(tx, { accountId: p.row.id });
  await tx
    .delete(connectorAccountAudiences)
    .where(
      and(
        eq(connectorAccountAudiences.organizationId, organizationId),
        eq(connectorAccountAudiences.accountId, p.row.id),
      ),
    );
  await tx
    .update(connectorAccounts)
    .set({ audienceKind: p.to.kind, updatedAt: new Date().toISOString() })
    .where(eq(connectorAccounts.id, p.row.id));
  if (targets.length > 0) {
    await tx.insert(connectorAccountAudiences).values(
      targets.map((t) => ({
        organizationId,
        accountId: p.row.id,
        kind: t.kind,
        targetId: t.id,
        createdBy: p.changedBy,
      })),
    );
  }
  await core.audit.record(tx, {
    action: "connector.account_audience_changed",
    resourceType: "connector_account",
    resourceId: p.row.id,
    metadata: {
      serverId: p.row.serverId,
      accountId: p.row.id,
      from: p.from.kind,
      to: p.to.kind,
      targetCount: targets.length,
      peopleBefore,
      peopleAfter: await accountPeople(tx, { accountId: p.row.id }),
    },
  });
  return true;
}

/**
 * Removes one unit or person from a shared account's audience and audits `connector.account_access_revoked` once (ids
 * and counts only). The caller holds the row, checked that the target is in the audience and is not the last one
 * (T-07.40-16-05: an audience is never left empty), and decided the change.
 */
export async function revokeAccountTarget(
  tx: Tx,
  core: Core,
  p: { row: AccountRow; kind: "unit" | "user"; targetId: string },
): Promise<void> {
  if (!isSharedAccount(p.row)) throw new Error("only a shared account narrows its audience");
  const peopleBefore = await accountPeople(tx, { accountId: p.row.id });
  const gone = await tx
    .delete(connectorAccountAudiences)
    .where(
      and(
        eq(connectorAccountAudiences.organizationId, tenantOf(tx).organizationId),
        eq(connectorAccountAudiences.accountId, p.row.id),
        eq(connectorAccountAudiences.kind, p.kind),
        eq(connectorAccountAudiences.targetId, p.targetId),
      ),
    )
    .returning({ id: connectorAccountAudiences.targetId });
  if (gone.length !== 1) throw notFound("Not in this account's audience", "target_not_found");
  await tx
    .update(connectorAccounts)
    .set({ updatedAt: new Date().toISOString() })
    .where(eq(connectorAccounts.id, p.row.id));
  await core.audit.record(tx, {
    action: "connector.account_access_revoked",
    resourceType: "connector_account",
    resourceId: p.row.id,
    metadata: {
      serverId: p.row.serverId,
      accountId: p.row.id,
      kind: p.kind,
      targetId: p.targetId,
      peopleBefore,
      peopleAfter: await accountPeople(tx, { accountId: p.row.id }),
    },
  });
}

/** What a disconnected shared account's grant needs to be revoked at its issuer, after the delete has committed. */
export type SharedGrant =
  | { providerRef: ProviderAccountRef; actor: ProviderContext }
  | {
      bundle: TokenBundle;
      clientSecret: string | undefined;
    };

/**
 * The grant to revoke for a shared account's sealed bundle (RFC 7009): an OAuth grant's refresh token (else its access
 * token) with the confidential client's secret, while that client is still known; a client-credentials token with its
 * own client secret, at the endpoint published with the pinned issuer. A key, a seal that does not open or a bundle of
 * another method has nothing to revoke.
 */
async function sharedGrantOf(tx: Tx, core: Core, row: AccountRow): Promise<SharedGrant | null> {
  if (row.method === "provider" && row.providerExternalId) {
    const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, row.serverId));
    if (server?.connectionProvider && server.providerToolkit)
      return {
        actor: tenantOf(tx),
        providerRef: {
          accountId: row.id,
          toolkit: server.providerToolkit,
          externalAccountId: row.providerExternalId,
          provider: server.connectionProvider,
        },
      };
  }
  if (!row.secretId) return null;
  let bundle: StoredBundle;
  try {
    bundle = StoredBundle.parse(
      JSON.parse(
        await core.secrets.revealSealed(
          tx,
          row.secretId,
          accountAad({
            organizationId: row.organizationId,
            serverId: row.serverId,
            id: row.id,
            aadForm: row.aadForm,
            ownerUserId: null,
            agentId: null,
          }),
        ),
      ),
    );
  } catch {
    return null;
  }
  if (bundle.kind !== row.method) return null;
  if (bundle.kind === "oauth") {
    if (!bundle.revocationEndpoint) return null;
    const clientSecret = await clientSecretFor(tx, core, row.serverId, bundle.issuer, bundle.clientId);
    if (bundle.authMethod !== "none" && clientSecret === undefined) return null;
    return {
      bundle: {
        accessToken: bundle.accessToken,
        ...(bundle.refreshToken ? { refreshToken: bundle.refreshToken } : {}),
        expiresAt: bundle.expiresAt,
        scopes: bundle.scopes,
        issuer: bundle.issuer,
        clientId: bundle.clientId,
        resource: bundle.resource,
        tokenEndpoint: bundle.tokenEndpoint,
        revocationEndpoint: bundle.revocationEndpoint,
        authMethod: bundle.authMethod,
        accountLabel: null,
      },
      clientSecret,
    };
  }
  if (bundle.kind === "client_credentials") {
    if (!bundle.accessToken || !bundle.revocationEndpoint) return null;
    return {
      bundle: {
        accessToken: bundle.accessToken,
        expiresAt: bundle.expiresAt ?? null,
        scopes: bundle.scopes,
        issuer: bundle.issuer ?? "",
        clientId: bundle.clientId,
        resource: bundle.resource,
        tokenEndpoint: bundle.tokenEndpoint,
        revocationEndpoint: bundle.revocationEndpoint,
        authMethod: bundle.authMethod,
        accountLabel: null,
      },
      clientSecret: bundle.clientSecret,
    };
  }
  return null;
}

/**
 * Disconnects a shared account (D-06): in the caller's transaction, with the row held (`for update`, so a refresh waits
 * and then finds nothing), its grant is read, the row (and with it its targets) and its sealed secret are deleted, and
 * `connector.account_disconnected` is audited once (ids, audience kind and method only). Returns what to revoke at the
 * issuer once the transaction has committed (`revokeSharedGrant`), never inside it. The caller decided the right.
 */
export async function disconnectSharedAccount(
  tx: Tx,
  core: Core,
  row: AccountRow,
): Promise<SharedGrant | null> {
  if (!isSharedAccount(row)) throw new Error("not a shared account");
  const grant = await sharedGrantOf(tx, core, row);
  await tx.delete(connectorAccounts).where(eq(connectorAccounts.id, row.id));
  if (row.secretId) await core.secrets.remove(tx, row.secretId);
  await core.audit.record(tx, {
    action: "connector.account_disconnected",
    resourceType: "connector_account",
    resourceId: row.id,
    metadata: { serverId: row.serverId, accountId: row.id, audience: row.audienceKind, method: row.method },
  });
  return grant;
}

/** Best-effort revocation of a disconnected shared account's grant, outside any transaction; logged as a code only. */
export async function revokeSharedGrant(
  core: Core,
  serverId: string,
  grant: SharedGrant | null,
): Promise<boolean> {
  if (!grant) return false;
  if ("providerRef" in grant) return revokeProviderAccount(core, grant.actor, serverId, grant.providerRef);
  const revoked = await revokeToken(egressFor(core.env), grant.bundle, grant.clientSecret).catch(() => false);
  core.log.info({ serverId, revoked }, "shared connector account revoked at its issuer after a disconnect");
  return revoked;
}

// ---------------------------------------------------------------- "who can use X" (R-04, R-07)

interface Viewer {
  userId: string;
  /** The accounts the viewer's own next call on this server may resolve (`accountCandidates`). */
  usable: ReadonlySet<string>;
}

/** Unit and person names for one viewer: a deleted unit or a deactivated member is a "Former" one. */
async function targetNames(
  tx: Tx,
  kind: "unit" | "user",
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { organizationId } = tenantOf(tx);
  const rows =
    kind === "unit"
      ? await tx
          .select({ id: orgUnits.id, name: orgUnits.name })
          .from(orgUnits)
          .where(and(eq(orgUnits.organizationId, organizationId), inArray(orgUnits.id, [...ids])))
      : await tx
          .select({ id: orgMembers.userId, name: orgMembers.displayName })
          .from(orgMembers)
          .where(
            and(
              eq(orgMembers.organizationId, organizationId),
              inArray(orgMembers.userId, [...ids]),
              isNull(orgMembers.deactivatedAt),
            ),
          );
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** The audience as a viewer who may manage the account sees it: every target named. */
async function namedView(tx: Tx, audience: ConnectorAccountAudience): Promise<ConnectorAccountAudienceView> {
  if (audience.kind === "units") {
    if (audience.unitIds.length === 0) return { kind: "units" };
    const names = await targetNames(tx, "unit", audience.unitIds);
    return {
      kind: "units",
      units: audience.unitIds.map((id) => ({ id, name: names.get(id) ?? FORMER_TEAM_NAME })),
    };
  }
  if (audience.kind === "people") {
    if (audience.userIds.length === 0) return { kind: "people" };
    const names = await targetNames(tx, "user", audience.userIds);
    return {
      kind: "people",
      people: audience.userIds.map((id) => ({ id, name: names.get(id) ?? FORMER_MEMBER_NAME })),
    };
  }
  if (audience.kind === "bot") throw new Error("a bot audience is named from its bot");
  return audience;
}

/**
 * One account as `viewer` sees it, or null when they may not see it (R-04). A personal account is its owner's alone (RLS
 * already hides everyone else's). A bot's account is seen only by who may set it (D-30). A shared account is seen by
 * the people it serves, its creator and whoever may manage it; only a manager sees its targets by name and how many
 * people may use it, everyone else its kind alone. Never a secret reference, an issuer, scopes or another person's label.
 */
async function entryFor(
  tx: Tx,
  perms: PermissionService,
  viewer: Viewer,
  row: AccountRow,
): Promise<ConnectorAccountEntry | null> {
  if (row.status === "pending") return null;
  const principal = { kind: "user" as const, userId: viewer.userId };
  let audience: ConnectorAccountAudienceView;
  let canManage: boolean;
  let own: boolean;
  if (row.custody === "member") {
    if (row.ownerUserId !== viewer.userId) return null;
    audience = { kind: "owner" };
    canManage = true;
    own = true;
  } else if (row.custody === "bot") {
    if (!row.agentId) return null;
    const rights = await botAccountRights(tx, perms, { userId: viewer.userId, agentId: row.agentId });
    if (!rights || rights.refused !== null) return null;
    audience = { kind: "bot", agentId: row.agentId, name: rights.bot.name };
    canManage = true;
    own = row.createdBy === viewer.userId;
  } else {
    const stored = await accountAudienceOf(tx, row);
    canManage = (await decideAccountManage(tx, perms, principal, stored)).allowed;
    own = row.createdBy === viewer.userId;
    if (!canManage && !own && !viewer.usable.has(row.id)) return null;
    audience = canManage
      ? await namedView(tx, stored)
      : { kind: stored.kind as "company" | "units" | "people" };
  }
  return {
    id: row.id,
    label: row.label,
    audience,
    status: row.status,
    own,
    canManage,
    people: canManage ? await accountPeople(tx, { accountId: row.id }) : null,
  };
}

/** The server "who can use X" answers for: 404 outside the tenant or when the caller may neither use nor manage it. */
async function whoServer(tx: Tx, perms: PermissionService, userId: string, serverId: string) {
  const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId)).limit(1);
  const admin = (await perms.decide(tx, { kind: "user", userId }, "mcp.manage", orgResource())).allowed;
  if (!server || (!admin && !(await mcpServerUsable(tx, server.id, userId))))
    throw notFound("Connector not found", "connector_not_found");
  return { server, admin };
}

/**
 * "Who can use X" for one server (D-06, R-04, R-07), in the caller's own tenant transaction: the accounts the caller
 * may see (`entryFor`), ordered by label, at most `CONNECTOR_WHO_CAN_USE_MAX`; how many people hold a personal account
 * on it, for `mcp.manage` only (else null; never their labels); and whether the server's credential is rendered in the
 * cell (`org_secret`, R-07): such a server holds no account and its visibility is its server audience.
 */
export async function whoCanUse(
  tx: Tx,
  perms: PermissionService,
  p: { userId: string; serverId: string },
): Promise<ConnectorWhoCanUse> {
  const { server, admin } = await whoServer(tx, perms, p.userId, p.serverId);
  if (rendersInCell(server.authMode))
    return { serverId: server.id, accounts: [], personalAccounts: null, cellManaged: true };
  const candidates = await accountCandidates(tx, { serverId: server.id, userId: p.userId, agentId: null });
  const viewer: Viewer = { userId: p.userId, usable: new Set(candidates.map((c) => c.accountId)) };
  const rows = await tx
    .select()
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.organizationId, tenantOf(tx).organizationId),
        eq(connectorAccounts.serverId, server.id),
      ),
    )
    .orderBy(asc(connectorAccounts.labelKey), asc(connectorAccounts.id));
  const accounts: ConnectorAccountEntry[] = [];
  for (const row of rows) {
    if (accounts.length >= CONNECTOR_WHO_CAN_USE_MAX) break;
    const entry = await entryFor(tx, perms, viewer, row);
    if (entry) accounts.push(entry);
  }
  let personalAccounts: number | null = null;
  if (admin) {
    const res = await tx.execute(
      sql`select connections from app.connector_connection_counts(${server.id}::uuid)`,
    );
    personalAccounts = z
      .object({ connections: z.coerce.number().int().nonnegative() })
      .array()
      .parse(res.rows)
      .reduce((n, r) => n + r.connections, 0);
  }
  return { serverId: server.id, accounts, personalAccounts, cellManaged: false };
}

/** One account as `userId` sees it after a change they made (their own tenant transaction). */
export async function accountEntryFor(
  tx: Tx,
  perms: PermissionService,
  userId: string,
  accountId: string,
): Promise<ConnectorAccountEntry | null> {
  const [row] = await tx.select().from(connectorAccounts).where(eq(connectorAccounts.id, accountId)).limit(1);
  if (!row) return null;
  const candidates = await accountCandidates(tx, { serverId: row.serverId, userId, agentId: null });
  return entryFor(tx, perms, { userId, usable: new Set(candidates.map((c) => c.accountId)) }, row);
}

/** Save only the opaque provider identity. All principal and audience checks run again in the callback transaction. */
export async function storeProviderAccount(
  tx: Tx,
  core: Core,
  p: {
    userId: string;
    serverId: string;
    accountId: string;
    externalAccountId: string;
    label: string | null;
    /** What the provider calls a personal account (ADR-0166); a shared one keeps the name it was given. */
    address?: string | null;
    audience: ConnectorAccountAudience;
  },
) {
  const { organizationId } = tenantOf(tx);
  const { audience } = p;
  const personal = audience.kind === "owner";
  const address = personal ? (p.address ?? null) : null;
  const own = personal ? await memberAccounts(tx, p.userId, p.serverId, true) : [];
  // Signing in again to the same mailbox takes the place of the sign-in that stopped working: its name and its default.
  const replaced = address
    ? own.find((r) => r.status === "needs_reconnect" && r.method === "provider" && r.accountLabel === address)
    : undefined;
  if (replaced)
    await removeMemberAccount(tx, core, replaced, { method: "provider", replacedBy: p.accountId });
  const rows = personal
    ? own.filter((r) => r !== replaced)
    : await tx
        .select({
          id: connectorAccounts.id,
          label: connectorAccounts.label,
          labelKey: connectorAccounts.labelKey,
        })
        .from(connectorAccounts)
        .where(and(eq(connectorAccounts.serverId, p.serverId), eq(connectorAccounts.custody, "org")));
  const { label, labelKey } = freeLabel(
    p.label ?? replaced?.label ?? address,
    personal ? "Account 1" : "Company",
    new Set(rows.map((r) => r.labelKey)),
  );
  if (personal) checkAccountLabel(rows, p.label ?? label);
  else if (audience.kind !== "bot") await assertSharedLabelFree(tx, p.serverId, p.label ?? label);
  const targets =
    audience.kind === "owner" || audience.kind === "bot" ? [] : await audienceTargets(tx, audience);
  const [row] = await tx
    .insert(connectorAccounts)
    .values({
      id: p.accountId,
      organizationId,
      serverId: p.serverId,
      method: "provider",
      providerExternalId: p.externalAccountId,
      custody: personal ? "member" : audience.kind === "bot" ? "bot" : "org",
      ownerUserId: personal ? p.userId : null,
      agentId: audience.kind === "bot" ? audience.agentId : null,
      audienceKind: audience.kind,
      createdBy: p.userId,
      status: "connected",
      isDefault: personal && (rows.length === 0 || !!replaced?.isDefault),
      label,
      labelKey,
      accountLabel: address,
      connectedAt: new Date().toISOString(),
    })
    .returning();
  if (!row) throw new Error("provider account not saved");
  if (targets.length)
    await tx.insert(connectorAccountAudiences).values(
      targets.map((t) => ({
        organizationId,
        accountId: row.id,
        kind: t.kind,
        targetId: t.id,
        createdBy: p.userId,
      })),
    );
  await core.audit.record(tx, {
    action: "connector.account_created",
    resourceType: "connector_account",
    resourceId: row.id,
    metadata: {
      accountId: row.id,
      serverId: p.serverId,
      method: row.method,
      audience: row.audienceKind,
      targetCount: targets.length,
      ...(replaced ? { replacedAccountId: replaced.id } : {}),
    },
  });
  return { row, replaced: replaced?.providerExternalId ? replaced : null };
}

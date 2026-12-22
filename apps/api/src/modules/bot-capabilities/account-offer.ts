import type { ConnectorAccountAudienceKind, ConnectorAccountCustody } from "@ocw/contracts";
import { connectorAccounts, memberAccountShares, type Tx } from "@ocw/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { type AccountOffer, accountCovers, accountOffers } from "../connectors";
import { conversationReaders, memberAccountAllowed, type TurnAudience } from "./turn-policy";

/**
 * 07.40-11 (D-04, R-02; CC-03, CC-04): which of a person's connector accounts may answer in one conversation. One
 * filter for the turn's offer (turn policy) and the call (the connector proxy), so what a bot is offered and what it
 * may call cannot drift. Ids and kinds only: never a label, a status or a secret.
 */

/** The account fields the conversation rule reads (an `AccountOffer` or an `AccountCandidate` both carry them). */
export interface UsableAccount {
  accountId: string;
  custody: ConnectorAccountCustody;
  audienceKind: ConnectorAccountAudienceKind;
}

/** The conversation as the member-account rule judges it (`memberAccountFacts`): null when there is none. */
export interface AccountHereFacts {
  scopeKind: string;
  aiChatShared: boolean | null;
  judged: { id: string; kind: string };
}

/** Why no account of a connector may answer here: today's withhold reasons, never a new one. */
export type AccountWithheldReason = "member_account" | "not_every_participant" | "shared_with_group";

export interface AccountsHere<T> {
  kept: T[];
  /** Set only when every account was dropped: the most specific reason (the person's own account first). */
  reason: AccountWithheldReason | null;
}

const REASON_ORDER: readonly AccountWithheldReason[] = [
  "member_account",
  "not_every_participant",
  "shared_with_group",
];

/** Why the organization's own checks withhold a tool in an AI chat others read (`organizationGroupCheck`). */
export type AccountGroupReason = Extract<
  AccountWithheldReason,
  "not_every_participant" | "shared_with_group"
>;

/**
 * Keeps each account only where what it returns may be read by this conversation's readers:
 * - the turn's bot's own account (`bot`, 07.26 D-31): when the bot holds one on this server it is the only account
 *   considered (every call of that bot uses it, whoever asks; never the asker's own instead), kept only when the
 *   organization-resource checks (`group`) pass;
 * - a `company` account: kept only when the organization-resource checks (`group`: `shared_with_group`,
 *   `not_every_participant` over the AI chat's readers) pass. 07.40-14 (gate parity): applied here, once, so an owner
 *   account kept beside it never lets a company account answer where those checks would withhold it, and the offer
 *   (turn policy) and the call (the connector proxy) keep exactly the same accounts;
 * - the person's own account (`owner`): only where `memberAccountAllowed` holds (their DM with the bot, an AI chat
 *   nobody else reads, or an active share of that exact account in this conversation, or `sharedHere`);
 * - a team (`units`) or named-people (`people`) account (R-02): only when every reader of the conversation is in its
 *   audience (`app.connector_account_covers`); an unbounded or unknown set of readers drops it.
 * Anything else, and every account without a conversation, is dropped (fail closed).
 */
export async function accountsUsableHere<T extends UsableAccount>(
  tx: Tx,
  p: {
    humanUserId: string;
    facts: AccountHereFacts | null;
    /** The AI chat's readers as the caller has them (`audienceOf`); channels and DMs pass null. */
    audience: TurnAudience | null;
    /** An extra explicit choice that covers the person's own account here (an approved one-call grant). */
    sharedHere?: (account: T) => boolean;
    /** The conversation's readers when the caller has already read them (`conversationReaders`). */
    readers?: () => Promise<TurnAudience>;
    /**
     * The organization-resource checks for this tool (`organizationGroupCheck` / `accountGroupCheck`): null when a
     * `company` or `bot` account may answer here, else why not. Asked at most once.
     */
    group: () => Promise<AccountGroupReason | null>;
  },
  all: readonly T[],
): Promise<AccountsHere<T>> {
  let accounts = all;
  const facts = p.facts;
  // 07.26 D-31: the bot's fixed account excludes every other account of the server.
  const bots = accounts.filter((a) => a.audienceKind === "bot");
  if (bots.length > 0) accounts = bots;
  const owners = accounts.filter((a) => a.audienceKind === "owner").map((a) => a.accountId);
  const shared =
    facts && owners.length > 0
      ? new Set(
          (
            await tx
              .select({ id: memberAccountShares.resourceId })
              .from(memberAccountShares)
              .where(
                and(
                  eq(memberAccountShares.userId, p.humanUserId),
                  eq(memberAccountShares.conversationId, facts.judged.id),
                  eq(memberAccountShares.resourceKind, "connector"),
                  inArray(memberAccountShares.resourceId, owners),
                  isNull(memberAccountShares.revokedAt),
                ),
              )
          ).map((r) => r.id),
        )
      : new Set<string>();
  let readers: TurnAudience | null = null;
  const readersHere = async (judged: AccountHereFacts["judged"]): Promise<TurnAudience> => {
    readers ??= p.readers ? await p.readers() : await conversationReaders(tx, judged, p.audience);
    return readers;
  };

  let group: AccountGroupReason | null | undefined;
  const groupHere = async (): Promise<AccountGroupReason | null> => {
    if (group === undefined) group = await p.group();
    return group;
  };

  const kept: T[] = [];
  const dropped = new Set<AccountWithheldReason>();
  for (const account of accounts) {
    switch (account.audienceKind) {
      case "bot":
      case "company": {
        const reason = await groupHere();
        if (reason) dropped.add(reason);
        else kept.push(account);
        break;
      }
      case "owner": {
        const allowed =
          facts !== null &&
          memberAccountAllowed({
            scopeKind: facts.scopeKind,
            aiChatShared: facts.aiChatShared,
            hasShare: shared.has(account.accountId) || p.sharedHere?.(account) === true,
          });
        if (allowed) kept.push(account);
        else dropped.add("member_account");
        break;
      }
      case "units":
      case "people": {
        if (!facts) {
          dropped.add("shared_with_group");
          break;
        }
        const here = await readersHere(facts.judged);
        if (here.unbounded || here.userIds.length === 0) dropped.add("shared_with_group");
        else if (
          !(await accountCovers(tx, { accountId: account.accountId, readerIds: [...new Set(here.userIds)] }))
        )
          dropped.add("not_every_participant");
        else {
          // Gate parity: before 07.40 a shared account reached the organization-resource checks for this tool (every
          // listed reader may use it), and being in the account's audience does not replace them.
          const reason = await groupHere();
          if (reason) dropped.add(reason);
          else kept.push(account);
        }
        break;
      }
      default:
        dropped.add("shared_with_group");
    }
  }
  if (kept.length > 0 || dropped.size === 0) return { kept, reason: null };
  // A company or bot account withheld by the organization's checks says so first: before 07.40-14 it reached those
  // checks whatever else the server held, and the turn named their reason.
  if (group) return { kept, reason: group };
  return { kept, reason: REASON_ORDER.find((r) => dropped.has(r)) ?? "shared_with_group" };
}

/**
 * The accounts a turn may be offered, per server: the person's own and shared accounts (`app.connector_account_offers`,
 * the server's own audience included), and the turn's bot's own accounts that are not pending (07.26 D-46; reading
 * them does not depend on whose lens the transaction has, as the bot accounts were tenant-readable before). A fixed
 * account that needs reconnecting is kept with its status (07.40 review LO-04): it excludes every other account at the
 * offer exactly as at the call (`app.connector_account_candidates`), and turn policy withholds the tool
 * (`needs_reconnect`) instead of deciding on the asker's own or shared accounts. The conversation rule
 * (`accountsUsableHere`) is applied on top.
 */
export async function turnAccountOffers(
  tx: Tx,
  p: { userId: string; agentId: string },
): Promise<Map<string, AccountOffer[]>> {
  const offers = (await accountOffers(tx, p)).filter((o) => o.audienceKind !== "bot");
  const bots = await tx
    .select({
      serverId: connectorAccounts.serverId,
      accountId: connectorAccounts.id,
      status: connectorAccounts.status,
    })
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.agentId, p.agentId),
        eq(connectorAccounts.custody, "bot"),
        inArray(connectorAccounts.status, ["connected", "needs_reconnect"]),
      ),
    );
  const byServer = new Map<string, AccountOffer[]>();
  const add = (o: AccountOffer) => byServer.set(o.serverId, [...(byServer.get(o.serverId) ?? []), o]);
  for (const o of offers) add(o);
  for (const b of bots)
    add({
      ...b,
      custody: "bot",
      audienceKind: "bot",
      status: b.status === "needs_reconnect" ? "needs_reconnect" : "connected",
    });
  return byServer;
}

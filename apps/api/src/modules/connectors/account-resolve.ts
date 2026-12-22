import type {
  ConnectorAccountAudienceKind,
  ConnectorAccountChoice,
  ConnectorAccountCustody,
  ConnectorCallSurface,
} from "@ocw/contracts";
import { conversations, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";
import { conversationReaders } from "../bot-capabilities";
import { type AccountCandidate, pickAccount } from "./account-choice";
import { accountCandidates, accountCovers } from "./account-store";
import type { AccountKey } from "./credentials";

/**
 * 07.40 review MD-03 (D-04; CC-04): the connector paths outside the bot proxy (watched-record checks and write-backs,
 * `ocw_connector_find`'s state of shared accounts) resolve an account the way the proxy does: the caller's candidates
 * (`app.connector_account_candidates`: their own lens only, the server's audience included), in the custodies the path
 * runs with, kept by who reads the result, then `pickAccount`, then an `AccountKey`. Ids and kinds only.
 */

/** The account a call used, as every audit row of it records (D-04): its id, its audience and the surface. */
export interface AccountUse {
  accountId: string;
  audience: ConnectorAccountAudienceKind;
  surface: ConnectorCallSurface;
}

/** Who reads what the call returns: the caller alone, or every reader of a conversation. */
export type AccountReaders = { kind: "caller" } | { kind: "conversation"; conversationId: string };

export type ResolvedAccount =
  | { account: AccountCandidate; key: AccountKey; use: AccountUse }
  /** No candidate may answer here; `any` says whether the caller has accounts that this audience rule dropped. */
  | { none: true; any: boolean }
  | { refused: "account_choice_required" | "account_not_found"; accounts: string[] };

/**
 * The people who read a conversation, judged as the member-account rule judges it (a thread through its parent): a
 * private channel's, a DM's or a group's human members; anything else (a public channel, an AI chat, an unknown
 * conversation) is unbounded, which no team or named-people account ever covers (R-02, fail closed).
 */
async function readersOf(tx: Tx, conversationId: string): Promise<readonly string[] | null> {
  const row = async (id: string) =>
    (
      await tx
        .select({
          id: conversations.id,
          kind: conversations.kind,
          parent: conversations.parentConversationId,
        })
        .from(conversations)
        .where(eq(conversations.id, id))
        .limit(1)
    )[0];
  let conv = await row(conversationId);
  if (conv?.kind === "thread" && conv.parent) conv = await row(conv.parent);
  if (!conv) return null;
  const here = await conversationReaders(tx, { id: conv.id, kind: conv.kind }, null);
  return here.unbounded || here.userIds.length === 0 ? null : [...new Set(here.userIds)];
}

/**
 * Resolves the account one call by `userId` uses on a server. The transaction must be `userId`'s own. Owner accounts
 * are kept only when the caller alone reads the result (a conversation's own-account rule, the share, stays with the
 * path that already decides it); company accounts always; team and named-people accounts when the caller alone reads,
 * or when every reader of the conversation is in their audience. A tie or a name refuses as the proxy does.
 */
export async function resolveAccount(
  tx: Tx,
  p: {
    server: { id: string; accountChoice: ConnectorAccountChoice };
    userId: string;
    custodies: ReadonlySet<ConnectorAccountCustody>;
    readers: AccountReaders;
    surface: ConnectorCallSurface;
    /**
     * The account an approval or an earlier step of the same operation is bound to: exactly that account when it may
     * still answer here, else a refusal (never another account).
     */
    boundAccountId?: string;
  },
): Promise<ResolvedAccount> {
  const all = (
    await accountCandidates(tx, { serverId: p.server.id, userId: p.userId, agentId: null })
  ).filter((c) => p.custodies.has(c.custody));
  if (all.length === 0) return { none: true, any: false };
  const readers =
    p.readers.kind === "conversation" ? await readersOf(tx, p.readers.conversationId) : undefined;
  const kept: AccountCandidate[] = [];
  for (const c of all) {
    if (c.audienceKind === "company") kept.push(c);
    else if (c.audienceKind === "owner") {
      if (readers === undefined) kept.push(c);
    } else if (c.audienceKind === "units" || c.audienceKind === "people") {
      if (readers === undefined) kept.push(c);
      else if (readers !== null && (await accountCovers(tx, { accountId: c.accountId, readerIds: readers })))
        kept.push(c);
    }
  }
  const pick = pickAccount({
    candidates: kept,
    accountChoice: p.server.accountChoice,
    ...(p.boundAccountId !== undefined ? { boundAccountId: p.boundAccountId } : {}),
  });
  if ("none" in pick) return { none: true, any: true };
  if ("account" in pick && p.boundAccountId !== undefined && pick.account.accountId !== p.boundAccountId)
    return { refused: "account_not_found", accounts: [] };
  if ("refused" in pick) {
    return {
      refused: pick.refused === "account_choice_required" ? "account_choice_required" : "account_not_found",
      accounts: pick.accounts,
    };
  }
  const account = pick.account;
  return {
    account,
    key: {
      principal: "account",
      accountId: account.accountId,
      custody: account.custody,
      organizationId: tenantOf(tx).organizationId,
      serverId: p.server.id,
      actingUserId: p.userId,
    },
    use: { accountId: account.accountId, audience: account.audienceKind, surface: p.surface },
  };
}

/**
 * 07.40 security review (TOCTOU): whether `accountId` is still the organization account `userId` resolves to on this
 * server for the readers of `conversationId`. A check or a write-back asks again before it stores or discloses a result
 * read with that account. The transaction must be `userId`'s own.
 */
export async function orgAccountHolds(
  tx: Tx,
  p: {
    server: { id: string; accountChoice: ConnectorAccountChoice };
    userId: string;
    conversationId: string;
    accountId: string;
  },
): Promise<boolean> {
  const resolved = await resolveAccount(tx, {
    server: p.server,
    userId: p.userId,
    custodies: ORG_ONLY,
    readers: { kind: "conversation", conversationId: p.conversationId },
    surface: "watched_record",
    boundAccountId: p.accountId,
  });
  return "account" in resolved && resolved.account.accountId === p.accountId;
}

const ORG_ONLY: ReadonlySet<ConnectorAccountCustody> = new Set(["org"]);

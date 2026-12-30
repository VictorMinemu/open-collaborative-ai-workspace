import type { mcpServers, Tx } from "@ocw/db";
import { audienceOf } from "../ai-chat";
import {
  type AccountGroupReason,
  accountGroupCheck,
  accountsOfferedTo,
  accountsUsableHere,
  companyServicesFor,
  conversationReaders,
  memberAccountFacts,
} from "../bot-capabilities";
import {
  type AccountCandidate,
  type AccountFilter,
  accountCandidates,
  accountCovers,
  type BotTurnPrincipal,
  custodiesOf,
} from "../connectors";
import type { PermissionService } from "../organization";
import type { AgentTurnRow } from "./claim";
import type { ConnectOrigin } from "./connect-origin";

/** The turn as the call service sees it, its conversation read once per request (turn policy reads the same facts). */
export interface Here {
  principal: BotTurnPrincipal;
  /** The organization's own checks for one tool. */
  group: (tool: string) => Promise<AccountGroupReason | null>;
}

export async function hereOf(
  tx: Tx,
  perms: PermissionService,
  organizationId: string,
  turn: AgentTurnRow,
): Promise<Here> {
  const audience = turn.conversationKind === "ai_chat" ? await audienceOf(tx, turn.conversationId) : null;
  const facts = await memberAccountFacts(
    tx,
    {
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      conversationKind: turn.conversationKind,
      humanUserId: turn.userId,
    },
    audience,
  );
  return {
    principal: {
      kind: "bot_turn",
      organizationId,
      humanUserId: turn.userId,
      agentId: turn.agentId,
      eventId: turn.eventId,
      facts: { scopeKind: facts.scopeKind, aiChatShared: facts.aiChatShared, judged: facts.judged },
      audience,
    },
    group: await accountGroupCheck(tx, perms, { agentId: turn.agentId, humanUserId: turn.userId, audience }),
  };
}

/** Only the person and their agent read this conversation, so an answer may say which of their teams shares an account. */
export const alone = ({ principal }: Here): boolean => principal.facts?.scopeKind === "dm";

/**
 * 07.40 (D-03, D-04, R-02; gate parity): the one conversation filter turn policy offered `tool` with
 * (`accountsUsableHere`, the organization's checks included), for the listing and the call alike. The call service gives
 * it the candidates of the turn's human on one server (their own, the turn's bot's, and the shared ones whose audience
 * holds them, in the custodies the server's mode runs with) and it keeps their order (bot, own, then shared by rank).
 */
export const usableHere =
  ({ principal, group }: Here, tool: string, only: ReadonlySet<string> | undefined): AccountFilter =>
  async (tx, all) => {
    const { humanUserId, facts, audience } = principal;
    const here = { humanUserId, facts, audience, group: () => group(tool) };
    // ADR-0166: a private default runs only with the accounts turn policy offered it for. A bot's fixed account still
    // excludes every other one, so a default never reaches it.
    const { kept } = await accountsUsableHere(tx, here, all);
    return only ? kept.filter((a) => only.has(a.accountId)) : kept;
  };

/**
 * ADR-0191: the accounts on `server` that a request from `origin` may use, and so the only ones its answer may name:
 * the asker's candidates, where every reader of the conversation may use what they return, and, for a personal agent,
 * the ones it is offered. A bot's fixed account is never one of them. `named` = their teams may be named too.
 */
export async function accountsForRequest(
  tx: Tx,
  perms: PermissionService,
  origin: ConnectOrigin,
  server: typeof mcpServers.$inferSelect,
): Promise<{ accounts: AccountCandidate[]; named: boolean }> {
  const custodies = custodiesOf(server);
  const mine = async (userId: string, agentId: string | null) =>
    (await accountCandidates(tx, { serverId: server.id, userId, agentId })).filter((a) =>
      custodies.has(a.custody),
    );
  const people = (accounts: AccountCandidate[]) => accounts.filter((a) => a.audienceKind !== "bot");
  // A session's prompt acts for its author alone, and others may read the session: no team is named there.
  if (origin.kind === "work_prompt")
    return { accounts: people(await mine(origin.authorUserId, null)), named: false };
  const { turn } = origin;
  const here = await hereOf(tx, perms, turn.organizationId, turn);
  let kept = people(
    await usableHere(here, `${server.safeName}__`, undefined)(tx, await mine(turn.userId, turn.agentId)),
  );
  const { facts, audience } = here.principal;
  if (!alone(here) && facts && kept.some((a) => a.audienceKind === "company")) {
    // "The whole company" is still only who may use the service: a reader outside it does not learn of the account.
    const { userIds, unbounded } = await conversationReaders(tx, facts.judged, audience);
    const covered: AccountCandidate[] = [];
    for (const a of kept)
      if (
        a.audienceKind !== "company" ||
        (!unbounded &&
          (await accountCovers(tx, { accountId: a.accountId, readerIds: [...new Set(userIds)] })))
      )
        covered.push(a);
    kept = covered;
  }
  const offered = await accountsOfferedTo(tx, {
    agentId: turn.agentId,
    userId: turn.userId,
    serverId: server.id,
    companyServices: companyServicesFor(turn),
  });
  return {
    accounts: offered ? kept.filter((a) => offered.has(a.accountId)) : kept,
    named: alone(here),
  };
}

import { randomUUID } from "node:crypto";
import {
  AgentChannelConnections,
  AgentChannelConnectionsResponse,
  BUILTIN_TOOLS,
  CONNECT_LIMITS,
  CONNECTIONS_FLAGS,
  CONNECTOR_PROXY_MODES,
  ConnectAudienceWords,
  ConnectChoiceQuestion,
  type ConnectCopyKey,
  type ConnectionsAction,
  type ConnectLanguage,
  type ConnectListedAccount,
  type ConnectOutcome,
  type ConnectorAccountAudience,
  type ConnectRefusal,
  type ConnectWidget,
  connectModelSentence,
  connectText,
} from "@ocw/contracts";
import { agentToolCalls, agentTurns, connectorAccounts, mcpServers, type Tx } from "@ocw/db";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { App, Core } from "../../core";
import { canonicalHash } from "../../lib/canonical-json";
import { HttpError } from "../../lib/errors";
import { mayConfigureBotAccount, whoCanUse } from "../connectors";
// 07.40's manage decisions and audience reader are not on the connectors module's public index yet (plan 11 owns that
// file in this wave); they are the same functions its manage routes use, imported read-only from their own files.
import {
  type AccountAudienceDecision,
  decideAccountManage,
  decideAudienceChange,
} from "../connectors/account-rights";
import { accountAudienceOf, isSharedAccount } from "../connectors/account-store";
import { usableMcpServerSql } from "../mcp";
import { orgResource, type PermissionService } from "../organization";
import { type CellPrincipal, cellOf } from "./auth";
import {
  type AgentTurnRow,
  auditUnknownTurn,
  cellAuditBase,
  claimToolCall,
  finishToolCall,
  liveTurn,
} from "./claim";
import { connectForBot } from "./connect";
import {
  type AudienceCandidate,
  audienceKeyOf,
  lineOfAccountView,
  resolveAudienceWords,
} from "./connect-audience";
import {
  CONNECT_STATION,
  type ConnectStation,
  keyInChat,
  serviceKeyOf,
  understand,
} from "./connect-pipeline";
import {
  actionHashOf,
  type ConnectStoredChange,
  type ConnectStoredChoice,
  type ConnectStoredOption,
  expiresAtFor,
  loadConnectRequest,
  optionById,
  optionsFor,
  sortedAudience,
  transitionConnectRequest,
} from "./connect-requests";
import { postConnectCard, updateConnectCard } from "./connect-view";

/**
 * Phase 07.41 (D-01, D-03; CC-10, CC-12; R-03, R-05, R-06): `ocw_connections`, the cell route `POST
 * /agent-channel/v1/connections`. People manage who can use a connection by talking, with the Connections page's rules
 * (07.40's `whoCanUse`, `decideAudienceChange`, `decideAccountManage`), and every change goes through ONE hash-bound
 * confirm card: this route decides and posts, it never applies (the confirm route of plan 16 decides again and applies).
 *
 * The claim order is `ocw_connect`'s (connect.ts):
 * - tx0, user-less: the delivered turn of THIS agent (`not_in_turn`, `private_turn`, `turn_stopped`; audited only).
 * - tx1, as the turn's human: the live turn → the tool (`tool_not_offered`) → under the advisory locks
 *   `ocw:connections:<agentId>` then `ocw:connections:user:<userId>`, at most `connectionsPerTurn` allowed calls in this
 *   turn and `connectionsPerDay` of the asker in 24 hours (`limit_reached`) → the turn's taint read `for update` (R-05:
 *   after outside content a `grant` widens access and is refused `outside_content`; list, revoke and disconnect only
 *   read or narrow) → the claim (`CONNECTIONS_FLAGS`). Every refusal there is a denied claim row; nothing else exists.
 * - tx2, as the turn's human: the service among the servers the asker may use (or manage), the accounts 07.40 lets them
 *   see (`whoCanUse`), the account (by label; two or more left = a choice card, R-06), the audience words (names to
 *   stable ids, `resolveAudienceWords`; an ambiguous name = a choice card), and the change pre-decided as the asker
 *   (07.40's refusal = `not_allowed` with its sentence, no card).
 * - then the card (its own transaction, `postConnectCard`), `finishToolCall` (counts only) and
 *   `connector.connections_requested` (ids and codes only).
 *
 * `list` answers inline: up to 20 accounts as `{label, audience: {kind, names ≤ 3, more}}`, never an id, a URL or an
 * email beyond the account's own label. A viewer who may not manage an account reads its audience's kind alone.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.connections;

type AccountRow = typeof connectorAccounts.$inferSelect;
type ServerRow = typeof mcpServers.$inferSelect;
type SharedAudience = Extract<ConnectorAccountAudience, { kind: "company" | "units" | "people" }>;

/** How a choice card for `ocw_connections` remembers the call it answers, so plan 20's `choose` can resume it. */
export interface ConnectionsChoiceContext {
  action: Exclude<ConnectionsAction, "list">;
  /** The audience words of the call (null for a disconnect). */
  for: AgentChannelConnections["for"] | null;
  /** 07.41-20: the ambiguous words already answered, by word key (`audienceKeyOf`) → the stable id picked. */
  picked?: Record<string, string>;
}

/** The stored context of a connections choice card, as the choose route reads it back (07.41-20). */
const StoredConnectionsChoice = z.object({
  question: ConnectChoiceQuestion,
  multi: z.literal(false),
  connections: z.object({
    action: z.enum(["grant", "revoke", "disconnect"]),
    for: ConnectAudienceWords.nullable(),
    picked: z.record(z.string(), z.string()).optional(),
  }),
});

/** The value of one option of a connections choice card (server-held; the viewer sees the label only). */
export type ConnectionsOptionValue = { accountId: string } | { kind: "unit" | "user" | "bot"; id: string };

/** What one call ended with. */
export type ConnectionsStep =
  | {
      kind: "card";
      /** A confirm or a choice; 07.41-25: a bot grant's sign-in or key card (`connectForBot`). */
      widget: ConnectWidget;
      requestId: string | null;
      /** Null for a bot grant's which-bot card (no server is found before the answer). */
      serverId: string | null;
      service: string;
      label: string | null;
    }
  | { kind: "listed"; serverId: string; service: string; accounts: ConnectListedAccount[] }
  | {
      kind: "outcome";
      outcome: ConnectOutcome;
      serverId: string | null;
      service: string;
      label: string | null;
    }
  | { kind: "refused"; code: ConnectRefusal; sentence?: string; serverId: string | null };

/** The pre-decided change of one confirm card, by stable ids. */
export type ConnectionsPlan =
  | { kind: "change"; change: ConnectStoredChange }
  | { kind: "nothing" }
  | { kind: "refused"; sentence: ConnectCopyKey };

/** The hash a confirm tap must carry (D-03): bound to the request, the account and the change (ids sorted). */
export function connectionsHashOf(p: {
  requestId: string;
  accountId: string;
  change: ConnectStoredChange;
}): string {
  return canonicalHash({
    v: 1,
    requestId: p.requestId,
    accountId: p.accountId,
    change: {
      kind: p.change.kind,
      target: sortedAudience(p.change.target),
      before: sortedAudience(p.change.before),
      after: p.change.after ? sortedAudience(p.change.after) : null,
    },
  });
}

/** 07.40's refusal code as the model's sentence (the decision's own reason; never a route-made one). */
function sentenceOfRefusal(decision: Extract<AccountAudienceDecision, { allowed: false }>): ConnectCopyKey {
  switch (decision.refusal.code) {
    case "audience_fixed":
      return "model_audience_fixed";
    case "audience_empty":
      return "model_audience_empty";
    default:
      return "model_not_allowed";
  }
}

const targetsOf = (a: ConnectorAccountAudience): string[] =>
  a.kind === "units" ? a.unitIds : a.kind === "people" ? a.userIds : [];

const withTargets = (kind: "units" | "people", ids: readonly string[]): SharedAudience =>
  kind === "units"
    ? { kind: "units", unitIds: [...new Set(ids)].sort() }
    : { kind: "people", userIds: [...new Set(ids)].sort() };

/**
 * Pre-decides one change as the asker, in their tenant transaction, exactly as the Connections page's manage routes
 * decide it (07.40-16), so a refusal is known before any card exists. `target` is the resolved audience words (grant,
 * revoke); a disconnect needs none.
 * - grant: a shared account only (a personal or bot account keeps its audience); the target's ids are added to the
 *   current audience of the same kind (company: everyone); `decideAudienceChange(from, to)`.
 * - revoke: a shared account only; the target's ids present in the current audience are removed, never the last one;
 *   `decideAccountManage` on the current audience and on what remains.
 * - disconnect: the asker's own personal account, or a shared or organization account they may manage.
 */
export async function planConnectionsChange(
  tx: Tx,
  perms: PermissionService,
  p: {
    asker: string;
    row: AccountRow;
    action: Exclude<ConnectionsAction, "list">;
    target: ConnectorAccountAudience | null;
  },
): Promise<ConnectionsPlan> {
  const principal = { kind: "user" as const, userId: p.asker };
  const { row } = p;
  if (row.custody === "bot") {
    // 07.41-25 (gap A): a bot's fixed account keeps its one audience (the bot); removing the bot's use of it (revoke or
    // disconnect) is the bot's Disconnect, which D-30 decides. A grant never moves it.
    const agentId = row.agentId;
    if (p.action === "grant" || !agentId) return { kind: "refused", sentence: "model_audience_fixed" };
    if (p.action === "revoke" && (p.target?.kind !== "bot" || p.target.agentId !== agentId))
      return { kind: "nothing" };
    if ((await mayConfigureBotAccount(tx, perms, { userId: p.asker, agentId })) !== "allowed")
      return { kind: "refused", sentence: "model_not_allowed" };
    const bot: ConnectorAccountAudience = { kind: "bot", agentId };
    return { kind: "change", change: { kind: "disconnect", target: bot, before: bot, after: null } };
  }
  if (p.action === "disconnect") {
    if (row.custody === "member") {
      if (row.ownerUserId !== p.asker) return { kind: "refused", sentence: "model_not_allowed" };
      const own: ConnectorAccountAudience = { kind: "owner" };
      return { kind: "change", change: { kind: "disconnect", target: own, before: own, after: null } };
    }
    if (row.custody !== "org") return { kind: "refused", sentence: "model_audience_fixed" };
    const before = await accountAudienceOf(tx, row);
    const decided = await decideAccountManage(tx, perms, principal, before);
    if (!decided.allowed) return { kind: "refused", sentence: sentenceOfRefusal(decided) };
    return { kind: "change", change: { kind: "disconnect", target: before, before, after: null } };
  }

  if (!isSharedAccount(row)) return { kind: "refused", sentence: "model_audience_fixed" };
  const from = await accountAudienceOf(tx, row);
  if (from.kind !== "company" && from.kind !== "units" && from.kind !== "people")
    return { kind: "refused", sentence: "model_audience_fixed" };
  // "Me" names the asker as a person: a shared account never becomes a personal one here.
  const target: ConnectorAccountAudience | null =
    p.target?.kind === "owner" ? { kind: "people", userIds: [p.asker] } : p.target;
  if (!target || target.kind === "bot") return { kind: "nothing" };

  if (p.action === "grant") {
    let to: SharedAudience;
    let added: ConnectorAccountAudience;
    if (from.kind === "company") return { kind: "nothing" };
    if (target.kind === "company") {
      to = { kind: "company" };
      added = { kind: "company" };
    } else if (target.kind === from.kind) {
      const have = new Set(targetsOf(from));
      const fresh = targetsOf(target).filter((id) => !have.has(id));
      if (fresh.length === 0) return { kind: "nothing" };
      to = withTargets(from.kind, [...have, ...fresh]);
      added = withTargets(from.kind, fresh);
    } else {
      return { kind: "refused", sentence: "model_audience_mixed" };
    }
    const decided = await decideAudienceChange(tx, perms, principal, from, to);
    if (!decided.allowed) return { kind: "refused", sentence: sentenceOfRefusal(decided) };
    return { kind: "change", change: { kind: "grant", target: added, before: from, after: to } };
  }

  // revoke
  if (from.kind === "company" || target.kind !== from.kind) return { kind: "nothing" };
  const removing = new Set(targetsOf(target));
  const present = targetsOf(from).filter((id) => removing.has(id));
  if (present.length === 0) return { kind: "nothing" };
  const rest = targetsOf(from).filter((id) => !removing.has(id));
  if (rest.length === 0) return { kind: "refused", sentence: "model_audience_empty" };
  const manage = await decideAccountManage(tx, perms, principal, from);
  if (!manage.allowed) return { kind: "refused", sentence: sentenceOfRefusal(manage) };
  const remaining = withTargets(from.kind, rest);
  const narrowed = await decideAccountManage(tx, perms, principal, remaining);
  if (!narrowed.allowed) return { kind: "refused", sentence: sentenceOfRefusal(narrowed) };
  return {
    kind: "change",
    change: { kind: "revoke", target: withTargets(from.kind, present), before: from, after: remaining },
  };
}

/**
 * The service the person named, by exact normalised name, among the organization's proxied servers that are on and
 * that the asker may use, or (with `mcp.manage`) the company's own servers (`install_origin = 'admin'`), never another
 * member's install the admin may not use (07.41 review MD-07). With several of the same name, the first of:
 * 1. a company server the asker may use;
 * 2. the asker's own install;
 * 3. another server the asker may use (a member's install its lead opened to the asker's team);
 * 4. a company server the asker manages but may not use.
 * Within one rank, the catalog's order (name, then id). Null = not found.
 */
async function serverNamed(tx: Tx, perms: PermissionService, asker: string, serviceKey: string) {
  const admin = (await perms.decide(tx, { kind: "user", userId: asker }, "mcp.manage", orgResource()))
    .allowed;
  const rows = await tx
    .select({ server: mcpServers, usable: usableMcpServerSql(asker) })
    .from(mcpServers)
    .where(and(inArray(mcpServers.authMode, [...CONNECTOR_PROXY_MODES]), eq(mcpServers.orgEnabled, true)))
    .orderBy(asc(mcpServers.name), asc(mcpServers.id));
  const rank = ({ server, usable }: (typeof rows)[number]): number | null => {
    const company = server.installOrigin === "admin";
    if (usable === true) return company ? 0 : server.createdBy === asker ? 1 : 2;
    return admin && company ? 3 : null;
  };
  let best: { server: ServerRow; rank: number } | null = null;
  for (const row of rows) {
    if (serviceKeyOf(row.server.name) !== serviceKey) continue;
    const r = rank(row);
    if (r !== null && (best === null || r < best.rank)) best = { server: row.server, rank: r };
  }
  return best?.server ?? null;
}

/** The accounts of the server one action may act on, as the asker may see them (07.40's `whoCanUse`). */
async function visibleRows(
  tx: Tx,
  perms: PermissionService,
  asker: string,
  server: ServerRow,
): Promise<{ who: Awaited<ReturnType<typeof whoCanUse>>; rows: AccountRow[] } | null> {
  let who: Awaited<ReturnType<typeof whoCanUse>>;
  try {
    who = await whoCanUse(tx, perms, { userId: asker, serverId: server.id });
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) return null;
    throw err;
  }
  const ids = who.accounts.map((a) => a.id);
  const rows =
    ids.length === 0
      ? []
      : await tx
          .select()
          .from(connectorAccounts)
          .where(inArray(connectorAccounts.id, ids))
          .orderBy(asc(connectorAccounts.labelKey), asc(connectorAccounts.id));
  return { who, rows };
}

/** What tx2 decided: an answer, or a card to post (its request fields, minus what the post adds). */
type Decided =
  | { step: ConnectionsStep }
  | {
      card: {
        widget: "confirm" | "choice";
        station: ConnectStation;
        server: ServerRow;
        account: AccountRow | null;
        change: ConnectStoredChange | (ConnectStoredChoice & { connections: ConnectionsChoiceContext });
        options: ReturnType<typeof optionsFor>;
        audience: ConnectorAccountAudience | null;
      };
    };

function choiceOf(
  question: ConnectChoiceQuestion,
  context: ConnectionsChoiceContext,
  total: number,
): ConnectStoredChoice & { connections: ConnectionsChoiceContext } {
  return {
    kind: "choice",
    question,
    multi: false,
    searchable: null,
    commit: null,
    selectedIds: [],
    total,
    connections: context,
  };
}

async function decide(
  tx: Tx,
  perms: PermissionService,
  p: {
    asker: string;
    body: AgentChannelConnections;
    serviceKey: string;
    service: string;
    labelKey: string | null;
    language: ConnectLanguage;
  },
): Promise<Decided> {
  const server = await serverNamed(tx, perms, p.asker, p.serviceKey);
  if (!server)
    return {
      step: { kind: "outcome", outcome: "not_found", serverId: null, service: p.service, label: null },
    };
  return decideOn(tx, perms, {
    asker: p.asker,
    server,
    service: p.service,
    action: p.body.action,
    words: p.body.for,
    labelKey: p.labelKey,
    language: p.language,
  });
}

/**
 * The decision on one server (`decide`'s, and 07.41-20's resume of a choice card): the accounts the asker may see, the
 * account (by label, or the one the person tapped, `accountId`), the audience words (with the names already picked,
 * `picked`) and the change pre-decided as the asker.
 */
async function decideOn(
  tx: Tx,
  perms: PermissionService,
  p: {
    asker: string;
    server: ServerRow;
    service: string;
    action: ConnectionsAction;
    words: AgentChannelConnections["for"] | undefined;
    labelKey: string | null;
    accountId?: string;
    picked?: Record<string, string>;
    language: ConnectLanguage;
  },
): Promise<Decided> {
  const { server } = p;
  const notFound = (): Decided => ({
    step: { kind: "outcome", outcome: "not_found", serverId: null, service: p.service, label: null },
  });
  const service = server.name.slice(0, CONNECT_LIMITS.serviceMax);
  const visible = await visibleRows(tx, perms, p.asker, server);
  if (!visible) return notFound();
  const nothing = (label: string | null = null): Decided => ({
    step: { kind: "outcome", outcome: "nothing_to_change", serverId: server.id, service, label },
  });

  const { action } = p;
  if (action === "list") {
    const accounts = visible.who.accounts.slice(0, CONNECT_LIMITS.listAccountsMax).map((a) => {
      const line = lineOfAccountView(a.audience, p.language);
      return {
        label: a.label.slice(0, CONNECT_LIMITS.labelMax),
        audience: { kind: line.kind, names: line.names, more: line.more },
      };
    });
    if (accounts.length === 0) return nothing();
    return { step: { kind: "listed", serverId: server.id, service, accounts } };
  }

  // 07.41-25 (gap A): "remove the Soporte bot" names one bot's fixed account by the bot, among the accounts the asker
  // may see (07.40's `whoCanUse` lists a bot's account only to those D-30 allows); a grant for a bot is `connectForBot`'s.
  if (p.words?.kind === "bot" && action !== "grant") {
    const resolved = await resolveAudienceWords(tx, p.asker, p.words, {
      perms,
      ...(p.picked ? { picked: p.picked } : {}),
    });
    if ("unknown" in resolved)
      return {
        step: {
          kind: "refused",
          code: "not_allowed",
          sentence: connectText(p.language, "model_bot_not_found", { name: resolved.unknown.word }),
          serverId: server.id,
        },
      };
    if ("ambiguous" in resolved) {
      const picks = resolved.ambiguous.candidates.slice(0, CONNECT_LIMITS.storedOptionsMax);
      return {
        card: {
          widget: "choice",
          station: CONNECT_STATION.rights,
          server,
          account: null,
          change: choiceOf(
            "which_bot",
            {
              action,
              for: p.words,
              ...(p.picked && Object.keys(p.picked).length > 0 ? { picked: p.picked } : {}),
            },
            picks.length,
          ),
          options: optionsFor(
            picks.map((c: AudienceCandidate) => ({
              label: c.name.slice(0, 120),
              detail: c.detail ? c.detail.slice(0, 120) : null,
              value: { kind: "bot", id: c.id } satisfies ConnectionsOptionValue,
            })),
          ),
          audience: null,
        },
      };
    }
    const target = resolved.audience;
    const held = visible.rows.find(
      (r) => r.custody === "bot" && target.kind === "bot" && r.agentId === target.agentId,
    );
    if (!held) return nothing();
    const plan = await planConnectionsChange(tx, perms, { asker: p.asker, row: held, action, target });
    if (plan.kind === "nothing") return nothing(held.label);
    if (plan.kind === "refused")
      return {
        step: {
          kind: "refused",
          code: "not_allowed",
          sentence: connectText(p.language, plan.sentence, { label: held.label, service }),
          serverId: server.id,
        },
      };
    return {
      card: {
        widget: "confirm",
        station: CONNECT_STATION.signIn,
        server,
        account: held,
        change: plan.change,
        options: [],
        audience: plan.change.after,
      },
    };
  }

  // The accounts this action may name: a grant or a revoke only a shared account (07.40: a personal account, the
  // organization's primary account and a bot's keep their audience); a disconnect also the organization's accounts and
  // the asker's own. A bot's fixed account follows D-30 on its own page.
  const named = visible.rows.filter((r) =>
    p.accountId !== undefined ? r.id === p.accountId : p.labelKey === null || r.labelKey === p.labelKey,
  );
  const own = (r: AccountRow) => r.custody === "member" && r.ownerUserId === p.asker;
  const eligible = named.filter((r) =>
    action === "disconnect" ? r.custody === "org" || own(r) : isSharedAccount(r),
  );
  if (eligible.length === 0) {
    // Only accounts whose audience is fixed: say so rather than "nothing to change".
    const fixed = named.find((r) => r.custody === "org" || own(r));
    if (!fixed) return nothing();
    return {
      step: {
        kind: "refused",
        code: "not_allowed",
        sentence: connectText(p.language, "model_audience_fixed", { label: fixed.label, service }),
        serverId: server.id,
      },
    };
  }
  const context: ConnectionsChoiceContext = {
    action,
    for: action === "disconnect" ? null : (p.words ?? null),
    ...(p.picked && Object.keys(p.picked).length > 0 ? { picked: p.picked } : {}),
  };
  if (eligible.length > 1) {
    // R-06: which account; the person picks once, plan 20's choose resumes the call with it.
    const picks = eligible.slice(0, CONNECT_LIMITS.storedOptionsMax);
    return {
      card: {
        widget: "choice",
        station: CONNECT_STATION.find,
        server,
        account: null,
        change: choiceOf("which_account", context, picks.length),
        options: optionsFor(
          picks.map((r) => ({
            label: r.label.slice(0, 120),
            value: { accountId: r.id } satisfies ConnectionsOptionValue,
          })),
        ),
        audience: null,
      },
    };
  }
  const row = eligible[0] as AccountRow;

  let target: ConnectorAccountAudience | null = null;
  if (action !== "disconnect") {
    const resolved = await resolveAudienceWords(tx, p.asker, p.words, {
      perms,
      ...(p.picked ? { picked: p.picked } : {}),
    });
    if ("unknown" in resolved)
      return {
        step: {
          kind: "refused",
          code: "not_allowed",
          sentence: connectText(p.language, "model_name_not_found", { name: resolved.unknown.word }),
          serverId: server.id,
        },
      };
    if ("ambiguous" in resolved) {
      const { kind, candidates } = resolved.ambiguous;
      const picks = candidates.slice(0, CONNECT_LIMITS.storedOptionsMax);
      return {
        card: {
          widget: "choice",
          station: CONNECT_STATION.rights,
          server,
          account: row,
          change: choiceOf(kind === "teams" ? "which_team" : "which_people", context, picks.length),
          options: optionsFor(
            picks.map((c: AudienceCandidate) => ({
              label: c.name.slice(0, 120),
              detail: c.detail ? c.detail.slice(0, 120) : null,
              value: { kind: kind === "teams" ? "unit" : "user", id: c.id } satisfies ConnectionsOptionValue,
            })),
          ),
          audience: null,
        },
      };
    }
    target = resolved.audience;
  }

  const plan = await planConnectionsChange(tx, perms, { asker: p.asker, row, action, target });
  if (plan.kind === "nothing") return nothing(row.label);
  if (plan.kind === "refused")
    return {
      step: {
        kind: "refused",
        code: "not_allowed",
        sentence: connectText(p.language, plan.sentence, { label: row.label, service }),
        serverId: server.id,
      },
    };
  return {
    card: {
      widget: "confirm",
      station: CONNECT_STATION.signIn,
      server,
      account: row,
      change: plan.change,
      options: [],
      audience: plan.change.after,
    },
  };
}

/** Posts the decided card with its request row (one transaction); never applies anything. */
async function postCard(
  core: Core,
  p: {
    organizationId: string;
    turn: AgentTurnRow;
    tainted: boolean;
    language: ConnectLanguage;
    card: Extract<Decided, { card: unknown }>["card"];
  },
): Promise<ConnectionsStep> {
  const { card, turn } = p;
  const service = card.server.name.slice(0, CONNECT_LIMITS.serviceMax);
  const label = card.account ? card.account.label.slice(0, CONNECT_LIMITS.labelMax) : null;
  const requestId = randomUUID();
  const actionHash =
    card.widget === "confirm" && card.account
      ? connectionsHashOf({
          requestId,
          accountId: card.account.id,
          change: card.change as ConnectStoredChange,
        })
      : actionHashOf({ requestId, serverId: card.server.id, label, audience: null, wayIn: null });
  const changeKey = canonicalHash({ change: card.change, options: card.options.map((o) => o.value) }).slice(
    0,
    24,
  );
  const posted = await postConnectCard(core, {
    organizationId: p.organizationId,
    turn,
    // One card per (turn, account, change): a retry of the same call answers the card already posted.
    idempotencyKey: `${turn.eventId}:connections:${card.account?.id ?? card.server.id}:${changeKey}`,
    request: {
      id: requestId,
      agentId: turn.agentId,
      turnEventId: turn.eventId,
      conversationId: turn.conversationId,
      threadRootId: turn.messageId,
      intent: "connections",
      station: card.station,
      widget: card.widget,
      state: "idle",
      service,
      serverId: card.server.id,
      label,
      accountId: card.account?.id ?? null,
      audience: card.audience as Record<string, unknown> | null,
      options: card.options,
      change: card.change as unknown as Record<string, unknown>,
      actionHash,
      tainted: p.tainted,
      language: p.language,
      expiresAt: expiresAtFor(card.widget),
    },
  });
  if (!posted.posted) return { kind: "refused", code: "turn_stopped", serverId: card.server.id };
  return {
    kind: "card",
    widget: card.widget,
    requestId: posted.requestId,
    serverId: card.server.id,
    service,
    label,
  };
}

/**
 * 07.41-20 (R-06, D-03): the person's answer to a connections choice card (plan 20's choose), resumed in one
 * transaction as the asker. The tapped option's value is read from the request's own stored options: an account
 * (`which_account`) or one candidate of an ambiguous name (`which_team` / `which_people`, settled by its id against
 * the word the card asked about). Everything is decided again now, as at the call (`decideOn`: the accounts the asker
 * may see, the words, 07.40's decision), and the same card moves on: to the confirmation of the change (a fresh hash
 * bound to the account and the change), or to the next ambiguous name. Nothing is applied here. Null = the request is
 * not an open connections choice, or the option is not one of its own.
 */
export async function resumeConnectionsChoice(
  core: Core,
  perms: PermissionService,
  ctx: { organizationId: string; userId: string },
  requestId: string,
  optionId: string,
): Promise<ConnectionsStep | null> {
  return core.db.withTenant(ctx, async (tx) => {
    const request = await loadConnectRequest(tx, requestId, { lock: true });
    if (request?.intent !== "connections" || request.widget !== "choice") return null;
    if (request.state !== "idle" && request.state !== "pending") return null;
    if (request.expiresAt !== null && new Date(request.expiresAt).getTime() <= Date.now()) return null;
    const stored = StoredConnectionsChoice.safeParse(request.change);
    const option = optionById((request.options ?? []) as ConnectStoredOption[], optionId);
    if (!stored.success || !option || !request.serverId) return null;
    const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, request.serverId));
    if (!server) return null;
    const { question, connections } = stored.data;
    const value = option.value as ConnectionsOptionValue;
    const language = request.language as ConnectLanguage;
    let accountId: string | undefined;
    let picked = { ...(connections.picked ?? {}) };
    if ("accountId" in value) {
      if (question !== "which_account") return null;
      accountId = value.accountId;
    } else if (value.kind === "bot") {
      // 07.41-25: which bot's fixed account; the tapped id must still be one of the word's matches.
      if (question !== "which_bot" || connections.for?.kind !== "bot") return null;
      const open = await resolveAudienceWords(tx, ctx.userId, connections.for, { picked, perms });
      if (!("ambiguous" in open) || !open.ambiguous.candidates.some((c) => c.id === value.id)) return null;
      picked = { ...picked, [audienceKeyOf(open.ambiguous.word)]: value.id };
    } else {
      if (question !== "which_team" && question !== "which_people") return null;
      if (!request.accountId) return null;
      accountId = request.accountId;
      // The word this card asked about is the first one still ambiguous; the tapped id must be one of its matches.
      const open = await resolveAudienceWords(tx, ctx.userId, connections.for ?? undefined, {
        picked,
        perms,
      });
      if (!("ambiguous" in open) || !open.ambiguous.candidates.some((c) => c.id === value.id)) return null;
      picked = { ...picked, [audienceKeyOf(open.ambiguous.word)]: value.id };
    }
    const decided = await decideOn(tx, perms, {
      asker: ctx.userId,
      server,
      service: request.service,
      action: connections.action,
      words: connections.for ?? undefined,
      labelKey: null,
      accountId,
      picked,
      language,
    });
    if ("step" in decided) return decided.step;
    const { card } = decided;
    const label = card.account ? card.account.label.slice(0, CONNECT_LIMITS.labelMax) : null;
    const actionHash =
      card.widget === "confirm" && card.account
        ? connectionsHashOf({
            requestId: request.id,
            accountId: card.account.id,
            change: card.change as ConnectStoredChange,
          })
        : actionHashOf({ requestId: request.id, serverId: server.id, label, audience: null, wayIn: null });
    const moved = await transitionConnectRequest(tx, {
      requestId: request.id,
      expectedUpdatedAt: request.updatedAt,
      set: {
        station: card.station,
        widget: card.widget,
        state: "idle",
        serverId: server.id,
        label,
        accountId: card.account?.id ?? null,
        audience: card.audience as Record<string, unknown> | null,
        options: card.options,
        change: card.change as unknown as Record<string, unknown>,
        actionHash,
        expiresAt: expiresAtFor(card.widget),
        resultCode: null,
      },
    });
    if (!moved) return null;
    await updateConnectCard(tx, core, moved);
    return {
      kind: "card",
      widget: card.widget,
      requestId: moved.id,
      serverId: server.id,
      service: moved.service,
      label,
    };
  });
}

/** A claim refusal's reason as the model's closed code. */
function refusalOfClaim(reason: string | null): ConnectRefusal {
  switch (reason) {
    case "turn_stopped":
      return "turn_stopped";
    case "tainted":
      return "outside_content";
    case "cap_reached":
      return "limit_reached";
    default:
      return "not_in_turn";
  }
}

export function registerConnectionsRoutes(scope: App, core: Core, deps: { perms: PermissionService }): void {
  scope.post(
    "/connections",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelConnections,
        response: { 200: AgentChannelConnectionsResponse },
      },
    },
    async (req): Promise<AgentChannelConnectionsResponse> => {
      const body = req.body;
      const cell = cellOf(req);
      const understood = understand(body);
      const language = understood.language;
      const service = understood.service.slice(0, CONNECT_LIMITS.serviceMax);
      const refusal = (code: ConnectRefusal, sentence?: string): AgentChannelConnectionsResponse => ({
        ok: false,
        code,
        sentence: (sentence ?? connectModelSentence(language, code, { service })).slice(0, 300),
      });
      // Ids and codes only: never the service, a label or audience words.
      const metadata: Record<string, unknown> = { eventId: body.eventId, action: body.action };
      const unknownTurn = async (tx: Tx, code: ConnectRefusal): Promise<AgentChannelConnectionsResponse> => {
        await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: code, metadata });
        return refusal(code);
      };
      const refuse = async (
        tx: Tx,
        p: { cell: CellPrincipal; turn: AgentTurnRow; code: ConnectRefusal },
      ): Promise<AgentChannelConnectionsResponse> => {
        await claimToolCall(tx, core, {
          cell: p.cell,
          turn: p.turn,
          tool: TOOL,
          flags: CONNECTIONS_FLAGS,
          web: false,
          sourceKind: "builtin",
          sourceId: null,
          target: null,
          reason: p.code,
          metadata,
        });
        return refusal(p.code);
      };

      // tx0 (no user): the turn of this agent and its human.
      const found = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx): Promise<AgentChannelConnectionsResponse | { userId: string }> => {
          const [turn] = await tx
            .select({
              agentId: agentTurns.agentId,
              userId: agentTurns.userId,
              stoppedAt: agentTurns.stoppedAt,
              privateKind: agentTurns.privateKind,
            })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, body.eventId));
          if (!turn || turn.agentId !== body.agentId) return unknownTurn(tx, "not_in_turn");
          if (turn.privateKind) return unknownTurn(tx, "private_turn");
          if (turn.stoppedAt) return unknownTurn(tx, "turn_stopped");
          return { userId: turn.userId };
        },
      );
      if (!("userId" in found)) return found;
      const ctx = { organizationId: cell.organizationId, userId: found.userId };

      // tx1, as the turn's human: the live turn, the tool, the caps, the taint and the claim.
      const claimed = await core.db.withTenant(
        ctx,
        async (
          tx,
        ): Promise<
          AgentChannelConnectionsResponse | { turn: AgentTurnRow; callId: string; tainted: boolean }
        > => {
          const turn = await liveTurn(tx, core, body);
          if (!turn || turn.privateKind) return unknownTurn(tx, "not_in_turn");
          const base = { cell, turn };
          if (!turn.tools.includes(TOOL)) return refuse(tx, { ...base, code: "tool_not_offered" });
          // 07.41-21 follow-up (Pitfall 5): a key typed in chat as any name (the service, the account, a team or a
          // person) is refused before the caps, the taint and the claim: never looked up, stored, audited or echoed (the
          // denied row and its audit carry the event id, the action and the code only).
          if (keyInChat(body, understood)) return refuse(tx, { ...base, code: "key_in_chat" });

          // T-07.41-13-05: one bot's calls, then one asker's, serialise here (always in this order), so the counts are
          // read under them and two concurrent calls never both pass a cap. Only allowed claims count.
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:connections:${turn.agentId}`}))`);
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${`ocw:connections:user:${turn.userId}`}))`,
          );
          const allowed = and(eq(agentToolCalls.tool, TOOL), eq(agentToolCalls.decision, "allowed"));
          const [inTurn] = await tx
            .select({ n: count() })
            .from(agentToolCalls)
            .where(and(allowed, eq(agentToolCalls.eventId, turn.eventId)));
          if (Number(inTurn?.n ?? 0) >= CONNECT_LIMITS.connectionsPerTurn)
            return refuse(tx, { ...base, code: "limit_reached" });
          const [inDay] = await tx
            .select({ n: count() })
            .from(agentToolCalls)
            .where(
              and(
                allowed,
                eq(agentToolCalls.userId, turn.userId),
                sql`${agentToolCalls.createdAt} > now() - interval '24 hours'`,
              ),
            );
          if (Number(inDay?.n ?? 0) >= CONNECT_LIMITS.connectionsPerDay)
            return refuse(tx, { ...base, code: "limit_reached" });

          // R-05 (T-07.41-13-01): the turn's taint as it stands, under its row lock. After outside content a grant
          // widens access: refused before anything is read. A list reads; revoke and disconnect narrow.
          const [fresh] = await tx
            .select({ tainted: agentTurns.tainted })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .for("update");
          const tainted = fresh?.tainted === true;
          if (tainted && body.action === "grant") return refuse(tx, { ...base, code: "outside_content" });

          const claim = await claimToolCall(tx, core, {
            cell,
            turn,
            tool: TOOL,
            flags: CONNECTIONS_FLAGS,
            web: false,
            sourceKind: "builtin",
            sourceId: null,
            target: null,
            reason: null,
            metadata,
            // R-05: reading or narrowing is allowed after outside content; the audit says so.
            ...(tainted ? { outsideContent: true } : {}),
          });
          if (!claim.allowed) return refusal(refusalOfClaim(claim.reason));
          return { turn, callId: claim.callId, tainted };
        },
      );
      if (!("turn" in claimed)) return claimed;
      const { turn } = claimed;

      const started = Date.now();
      const step = await (async (): Promise<ConnectionsStep> => {
        if (body.action === "grant" && body.for?.kind === "bot") {
          // 07.41-25 (gap A): "give Atlas access to soporte@" connects the bot's fixed account: `ocw_connect`'s own path.
          const connected = await connectForBot(core, deps.perms, {
            organizationId: cell.organizationId,
            turn,
            tainted: claimed.tainted,
            body: {
              service: body.service,
              ...(body.account ? { account: body.account } : {}),
              ...(body.language ? { language: body.language } : {}),
              for: body.for,
            },
          });
          if ("refuse" in connected)
            return {
              kind: "refused",
              code: connected.refuse,
              ...(connected.unknownName
                ? { sentence: connectText(language, "model_bot_not_found", { name: connected.unknownName }) }
                : {}),
              serverId: null,
            };
          const s = connected.step;
          if (s.kind === "refused") return { kind: "refused", code: s.code, serverId: null };
          if (s.kind === "outcome")
            return {
              kind: "outcome",
              outcome: s.outcome,
              serverId: s.serverId,
              service: s.service,
              label: s.label,
            };
          return {
            kind: "card",
            widget: s.widget,
            requestId: s.requestId,
            serverId: s.serverId,
            service: s.service,
            label: s.label,
          };
        }
        const decided = await core.db.withTenant(ctx, (tx) =>
          decide(tx, deps.perms, {
            asker: turn.userId,
            body,
            serviceKey: understood.serviceKey,
            service,
            labelKey: understood.labelKey,
            language,
          }),
        );
        if ("step" in decided) return decided.step;
        return postCard(core, {
          organizationId: cell.organizationId,
          turn,
          tainted: claimed.tainted,
          language,
          card: decided.card,
        });
      })().catch((err: unknown): ConnectionsStep => {
        // A code only: the log never carries the service, a label or a name.
        req.log.warn(
          { eventId: turn.eventId, code: (err as { code?: string })?.code ?? "error" },
          "connections failed",
        );
        return { kind: "outcome", outcome: "not_available_here", serverId: null, service, label: null };
      });

      const code =
        step.kind === "card"
          ? "card_posted"
          : step.kind === "listed"
            ? "listed"
            : step.kind === "outcome"
              ? step.outcome
              : step.code;
      const requestId = step.kind === "card" ? step.requestId : null;
      await core.db.withTenant(ctx, async (tx) => {
        await finishToolCall(tx, core, {
          cell,
          callId: claimed.callId,
          status: step.kind === "refused" ? "blocked" : "ok",
          durationMs: Date.now() - started,
          metadata: { eventId: turn.eventId, action: body.action, outcome: code },
        });
        await core.audit.record(tx, {
          ...cellAuditBase(cell),
          action: "connector.connections_requested",
          actorKind: "agent",
          actorId: turn.agentId,
          agentId: turn.agentId,
          userId: turn.userId,
          resourceType: "connect_request",
          resourceId: requestId ?? turn.eventId,
          result: step.kind === "refused" ? "denied" : "success",
          // Ids and codes only: never the service, a label, a name or an audience.
          metadata: {
            eventId: turn.eventId,
            action: body.action,
            requestId,
            serverId: step.serverId,
            outcome: code,
          },
        });
      });

      switch (step.kind) {
        case "refused":
          return refusal(step.code, step.sentence);
        case "listed":
          return { ok: true, outcome: "listed", service: step.service, accounts: step.accounts };
        case "card":
          return {
            ok: true,
            outcome: "card_posted",
            service: step.service,
            ...(step.label ? { label: step.label } : {}),
            card: step.widget,
          };
        case "outcome":
          return {
            ok: true,
            outcome: step.outcome,
            service: step.service,
            ...(step.label ? { label: step.label.slice(0, CONNECT_LIMITS.labelMax) } : {}),
          };
      }
    },
  );
}

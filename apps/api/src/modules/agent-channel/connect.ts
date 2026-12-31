import { randomUUID } from "node:crypto";
import {
  ACCOUNT_LIST_LIMITS,
  AgentChannelConnect,
  AgentChannelConnectResponse,
  ApiConnectorDefinition,
  BUILTIN_TOOLS,
  CONNECT_FLAGS,
  CONNECT_LIMITS,
  CONNECTOR_ACCOUNTS_MAX,
  CONNECTOR_DIRECTORY,
  ConnectAudienceWords,
  type ConnectChoiceQuestion,
  type ConnectLanguage,
  type ConnectOutcome,
  type ConnectorAccountAudience,
  type ConnectRefusal,
  type ConnectUnreviewed,
  type ConnectUsableAccount,
  ConnectWay,
  type ConnectWidget,
  ConnectWorkspace,
  composioToolkitFor,
  connectModelSentence,
  connectOwnApiSentence,
  connectorLabelKey,
  connectText,
  directoryByAlias,
  isApiConnector,
  isOrgCredentialMode,
  isPerMemberMode,
  isProviderHostedMode,
  type McpServerAudience,
  normalizeConnectorUrl,
  usesOAuthSignIn,
} from "@ocw/contracts";
import { agentTurns, connectorAccounts, mcpServers, type Tx, tenantOf, unitMemberships } from "@ocw/db";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { App, Core } from "../../core";
import { canonicalHash } from "../../lib/canonical-json";
import { companyServiceState } from "../bot-capabilities";
import {
  type AccountCandidate,
  accountCallNames,
  accountEntryFor,
  addressFor,
  advancedWayIn,
  apiMemberTarget,
  askerCatalog,
  attachAdvancedWaiter,
  botCredentialHeld,
  decideAccountAudience,
  describeAccounts,
  installForAsker,
  isInstallableUrl,
  latestApiVersion,
  markSigninKind,
  matchToolkits,
  memberAccounts,
  memberRegistryInstallsOn,
  nameRestricted,
  type ProviderToolkit,
  previewWayIn,
  previewWayInAt,
  providerToolkits,
  type RegistryMirrorEntry,
  registryMirrorEntry,
  resolveAccount,
  roomForOwnAccount,
  ruleRowsOf,
  sameServiceName,
  searchRegistryMirror,
  serverAudienceFit,
  wideningOf,
} from "../connectors";
import { usableMcpServerSql } from "../mcp";
import { createPermissionService, orgResource, type PermissionService } from "../organization";
import { accountsForRequest } from "./accounts-here";
import { type CellPrincipal, cellOf } from "./auth";
import {
  type AgentTurnRow,
  auditUnknownTurn,
  cellAuditBase,
  claimToolCall,
  finishToolCall,
  liveTurn,
} from "./claim";
import { audienceKeyOf, resolveAudienceWords } from "./connect-audience";
import { continuationMarks } from "./connect-marks";
import {
  askerOf,
  auditWorkCall,
  type ConnectOrigin,
  countWorkCall,
  enterWorkCall,
  lockAskerCalls,
  originKeyOf,
  originOfRequest,
  overConnectLimit,
  surfaceOf,
  type WorkPromptOrigin,
} from "./connect-origin";
import {
  type AudienceFacts,
  type AudienceStep,
  allowedAfterOutsideContent,
  audienceStation,
  CONNECT_STATION,
  type ConnectAudienceChoiceValue,
  type ConnectAudienceDraft,
  type ConnectInstallPlan,
  type ConnectStation,
  type ConnectUnderstood,
  type ConnectWayIn,
  type FindCandidate,
  type FindCatalogServer,
  type FindMirrorHit,
  type FindPick,
  findStation,
  type HostedCandidate,
  installPlan,
  isPersonalMicrosoft,
  isSecretShaped,
  keyInChat,
  type RegistryBinding,
  registryBindingMatches,
  registryCandidate,
  registryDisplayName,
  registryInstallName,
  signinKindOf,
  templateStation,
  understand,
  wayInOf,
  wayInStation,
  widensAccess,
} from "./connect-pipeline";
import {
  type AnyConnectRequestRow,
  actionHashOf,
  type ConnectRequestRow,
  type ConnectServerWidening,
  ConnectStoredChoice,
  type ConnectStoredOption,
  createConnectRequest,
  expiresAtFor,
  loadAnyConnectRequest,
  optionById,
  optionsFor,
  sortedAudience,
  sortedServerAudience,
  supersede,
  transition,
  transitionConnectRequest,
} from "./connect-requests";
import { connectServiceName, postRequestCard, updateConnectCard } from "./connect-view";
import { ownWhatsAppSentence } from "./connect-whatsapp";
import { publicListGate } from "./public-list";

/**
 * Phase 07.41 (D-01, D-02, D-05; CC-10, CC-11; R-03, R-05): `ocw_connect`, the cell route `POST
 * /agent-channel/v1/connect`. The model sends closed words (a service name, an account label, audience words, a
 * language); the API runs D-02's stations itself and posts ONE platform-owned `connect` card; the model reads one
 * closed code plus the service name and label back, never a URL, a host, registry text, a key or a token.
 *
 * The claim order is connector find's (07.26-14):
 * - tx0, user-less: the delivered turn of THIS agent; unknown or another agent's = `not_in_turn`, a private turn =
 *   `private_turn`, a stopped turn = `turn_stopped` (`auditUnknownTurn`, nothing else written).
 * - tx1, as the turn's human: the live turn → the tool on the turn (`tool_not_offered`) → under the advisory locks
 *   `ocw:connect:<agentId>` then `ocw:connect:user:<userId>`, at most `connectPerTurn` allowed calls in this turn and
 *   `connectPerDay` of the asker in 24 hours (`limit_reached`) → the turn's taint read `for update` (R-05: after outside
 *   content only the asker's own account, else `outside_content`) → station 2, the rights (`connector.connect` through
 *   07.40's `decideAccountAudience`; deny = `not_allowed`) → the claim (`CONNECT_FLAGS`). Every refusal is a denied
 *   claim row: no request row and no card exist.
 * - then `advanceConnect`'s stations: 3 (the company catalog, the reviewed directory with its aliases and the public-list
 *   mirror, ranked by `findStation`; the asker's own account already connected), 2's switch for public-list installs
 *   (R-02), 4 (the way-in preview at the address, outside any transaction, through the egress guard; a key needs none),
 *   5 (07.41-15: a member's silent install, visible only to them, `installForAsker`) and 6 (the sign-in, key or choice
 *   card and its request row; a new request supersedes the asker's open card for the same service here).
 * - last: `finishToolCall` (counts only) and `connector.connect_requested` (ids and codes only).
 *
 * 07.41-18, station 2 for every audience (R-03, R-05): the person's words resolve to stable ids in the asker's tenant
 * (`resolveAudienceWords`) and 07.40's `decideAccountAudience` decides them, as the asker, in tx1 (`audienceStation`).
 * Who does not say means just them (ADR-0182); an admin or a lead who said "for others" without saying whom gets "Who is
 * it for?"; asking for more than one may give
 * is the "Just for me" / "Ask an admin" choice; an ambiguous name asks which; an unknown one is refused with its
 * sentence. These station 2 cards are posted before any find, with no audience on the request (plan 20 decides it).
 * A decided shared audience runs the stations like the asker's own, then the server's own audience must cover it, or
 * be one the asker may widen (`serverAudienceFit`: an admin, or a lead on their own install), else the over-reach
 * choice. The widening is stored on the request, stated on the card when it opens the service to the whole company,
 * bound into the hash, checked again at the tap and written only where the shared account is sealed.
 *
 * 07.42-14 (ADR-0117 §6): `startConnect` also answers a Work Zone prompt, as its author. The turn's checks above become
 * the prompt's (`enterWorkCall`: the live prompt, the same limits and the session's taint) and the allowed call is a
 * `connect_work_calls` row; the rights, the stations and the card are the same, and the card lives in the session.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.connect;
const SHARED_CUSTODY: ReadonlySet<"org"> = new Set(["org"]);

/** What one run of the stations ended with. */
export type ConnectStep =
  | {
      kind: "card";
      widget: ConnectWidget;
      station: ConnectStation;
      requestId: string | null;
      serverId: string | null;
      service: string;
      label: string | null;
    }
  | {
      kind: "outcome";
      outcome: ConnectOutcome;
      apiRequestId?: string | undefined;
      /** ADR-0194: public-list servers of a similar name that were not offered (`has_api` only). */
      unreviewed?: number | undefined;
      station: ConnectStation;
      serverId: string | null;
      service: string;
      label: string | null;
      /** ADR-0191: with `already_connected`, the accounts this request may use and its answer may name. */
      accounts?: ConnectUsableAccount[] | undefined;
    }
  | { kind: "refused"; code: ConnectRefusal; station: ConnectStation; sentence?: string };

/** A catalog server as stations 3 and 4 read it. */
type CatalogServer = typeof mcpServers.$inferSelect;

/** The pipeline's working state between stations. */
interface ConnectDraft {
  organizationId: string;
  /** The bot's turn or the Work Zone prompt the request answers: who asks, and where the card lives. */
  origin: ConnectOrigin;
  understood: ConnectUnderstood;
  /** The originating turn read outside content (R-05). */
  tainted: boolean;
  /** Station 2's decided audience (stable ids). */
  audience: ConnectorAccountAudience;
  /** The request row when resuming after a person's decision; null on the first run (station 6 creates it). */
  request: AnyConnectRequestRow | null;
  /** A person's decision runs the stations again: a card that must be asked anew does not need its prompt running. */
  resumed?: boolean;
  server: CatalogServer | null;
  wayIn: ConnectWayIn | null;
  /**
   * 07.41-15 review: the candidate the person tapped on a service choice card (its server-held option value). Station 3
   * then runs for exactly this pick; a public-list row is installed only this way, never on a name or title match.
   */
  pick?: FindPick;
  /** What the tapped public-list option showed (host, version, registry time): checked before any preview or install. */
  shown?: RegistryBinding;
  /** 07.41-20: a template's values the person already chose (a which-workspace tap), by variable name. */
  chosen?: Readonly<Record<string, string>>;
}

/**
 * R-05 (07.41-15 review): after outside content only the catalog and the reviewed directory connect. A public-list row
 * answers `outside_content` before anything is filled, fetched or installed, and no card is posted.
 */
const outsideContent = (station: ConnectStation): ConnectStep => ({
  kind: "refused",
  code: "outside_content",
  station,
});

const outcome = (
  draft: ConnectDraft,
  o: ConnectOutcome,
  station: ConnectStation,
  service = draft.server?.name ?? draft.understood.service,
): ConnectStep => ({
  kind: "outcome",
  outcome: o,
  station,
  serverId: draft.server?.id ?? null,
  service: service.slice(0, CONNECT_LIMITS.serviceMax),
  label: draft.understood.label,
});

/**
 * Station 3, the company catalog server the find station picked: a member sign-in or key server goes on to the way in
 * unless the asker's own account (same label, or any when no label was said) is already connected; an
 * organization-held account in the asker's audience is already theirs; a server the organization's own headers or an
 * inventory adapter answer is usable already.
 */
async function catalogStation(
  tx: Tx,
  perms: PermissionService,
  draft: ConnectDraft,
  server: CatalogServer,
): Promise<{ server: CatalogServer } | { choice: ChoiceSpec } | { step: ConnectStep }> {
  const found = await accountStation(tx, perms, draft, server);
  // Nothing to use yet, or not a chat with somebody's own assistant: the answer stands.
  if ("step" in found && !(found.step.kind === "outcome" && found.step.outcome === "already_connected"))
    return found;
  return (await useStation(tx, perms, draft, server)) ?? found;
}

/**
 * ADR-0182: the service is there for this person and only a yes is missing, so the chat asks for it instead of sending
 * anybody to Settings. Null when this assistant may use it already, or when there is nothing to turn on.
 */
async function useStation(
  tx: Tx,
  perms: PermissionService,
  draft: ConnectDraft,
  server: CatalogServer,
): Promise<{ choice: ChoiceSpec } | { step: ConnectStep } | null> {
  if (draft.origin.kind !== "bot_turn" || draft.audience.kind === "bot") return null;
  const asker = askerOf(draft.origin);
  const state = await companyServiceState(tx, {
    agentId: draft.origin.turn.agentId,
    userId: asker,
    serverId: server.id,
  });
  const { language } = draft.understood;
  const ask = (allow: boolean): { choice: ChoiceSpec } => ({
    choice: {
      question: allow ? "allow_service" : "use_service",
      station: CONNECT_STATION.rights,
      options: [
        {
          label: connectText(language, allow ? "allow_service_option" : "use_service_option"),
          detail: null,
          value: { kind: "use_service", serverId: server.id, allow },
        },
      ],
      candidate: null,
    },
  });
  if (state === "off") return ask(false);
  // What a person installed for themselves, or took from the public list, keeps its own rules (R-02).
  if (state !== "not_allowed" || server.installOrigin === "member" || server.registryName !== null)
    return null;
  const admin = await perms.decide(tx, { kind: "user", userId: asker }, "mcp.manage", orgResource());
  if (!admin.allowed)
    return {
      step: {
        kind: "refused",
        code: "not_allowed",
        station: CONNECT_STATION.rights,
        sentence: connectText(language, "model_service_kept_out", {
          service: server.name.slice(0, CONNECT_LIMITS.serviceMax),
        }),
      },
    };
  // It opens the service to other people's assistants: never asked for after outside content (R-05).
  return draft.tainted ? { step: outsideContent(CONNECT_STATION.rights) } : ask(true);
}

/**
 * The accounts side of `catalogStation`: what is connected already, or the server to go on with.
 *
 * ADR-0191: an account that serves is used, never connected again. Anything the asker may use counts, their own and the
 * shared ones, and `already_connected` names them. An account the asker may not use is never named, nor told apart from
 * one that does not exist.
 */
async function accountStation(
  tx: Tx,
  perms: PermissionService,
  draft: ConnectDraft,
  server: CatalogServer,
): Promise<{ server: CatalogServer } | { step: ConnectStep }> {
  const asker = askerOf(draft.origin);
  const found = { ...draft, server };
  const already = (accounts?: ConnectUsableAccount[]) => ({
    step: { ...outcome(found, "already_connected", CONNECT_STATION.find), ...(accounts ? { accounts } : {}) },
  });
  const org = isOrgCredentialMode(server.authMode);
  if (!org && !isPerMemberMode(server.authMode) && !isProviderHostedMode(server.authMode))
    // A server the organization's own headers or an inventory adapter answer: nobody signs in, it is usable already.
    return already();
  if (!org && draft.audience.kind === "bot") {
    // 07.41-25 (gap A): one fixed account per bot and server (07.26 D-29). One already there (connected, or waiting to
    // be reconnected on the bot's page) answers `already_connected`: a card never replaces it (security review), so
    // the card's hash binds "no account yet", which the tap and the seal check again.
    return (await botCredentialHeld(tx, draft.audience.agentId, server.id)) ? already() : { server };
  }
  const { accounts, named } = await accountsForRequest(tx, perms, draft.origin, server);
  const listed = async () =>
    (await describeAccounts(tx, { userId: asker, accounts, named })).map(
      ({ default: _default, address, ...account }): ConnectUsableAccount => ({
        ...account,
        // A session's answers never carry an address (`ocw-mcp/connect.ts`).
        ...(address && draft.origin.kind === "bot_turn" ? { address } : {}),
      }),
    );
  if (org) {
    const shared = await resolveAccount(tx, {
      server,
      userId: asker,
      custodies: SHARED_CUSTODY,
      readers: { kind: "caller" },
      surface: surfaceOf(draft.origin),
    });
    return "account" in shared || accounts.some((a) => a.status === "connected")
      ? already(await listed())
      : { step: outcome(found, "not_available_here", CONNECT_STATION.find) };
  }
  const { labelKey } = draft.understood;
  if (draft.audience.kind !== "owner") return sharedNameStation(tx, perms, found, { already, listed });

  const names = accountCallNames(accounts);
  const isNamed = (a: AccountCandidate) =>
    [a.label, a.address, names.get(a.accountId)].some((n) => n && connectorLabelKey(n) === labelKey);
  // Without a name, a person's own account of an API is their default one: another that works does not stop them from
  // signing in to it again.
  const servesUnnamed = (a: AccountCandidate) =>
    a.audienceKind !== "owner" || a.isDefault || !isApiConnector(server.transport);
  // One that must sign in again: the person's own goes on to its card; nobody else's sign-in helps a shared one.
  const serves = labelKey
    ? accounts.some((a) => isNamed(a) && (a.status === "connected" || a.audienceKind !== "owner"))
    : accounts.some((a) => a.status === "connected" && servesUnnamed(a));
  if (serves) return already(await listed());
  const own = await memberAccounts(tx, asker, server.id);
  // By its name, or by the address the provider says it is (ADR-0166).
  const isAsked = (a: (typeof own)[number]) =>
    !labelKey ||
    a.labelKey === labelKey ||
    (!!a.accountLabel && connectorLabelKey(a.accountLabel) === labelKey);
  const mine = own.some(
    (a) =>
      a.status === "connected" &&
      isAsked(a) &&
      (labelKey !== null || !isApiConnector(server.transport) || a.isDefault),
  );
  if (mine) return already(accounts.length ? await listed() : undefined);
  // The person hears it here, not after signing in at the provider. Signing in again to one that stopped working takes
  // its place, so that is still offered; saving the account checks the limit again.
  if (
    !roomForOwnAccount(own, { label: draft.understood.label, hosted: isProviderHostedMode(server.authMode) })
  )
    return {
      step: {
        kind: "refused",
        code: "not_allowed",
        station: CONNECT_STATION.find,
        sentence: connectText(draft.understood.language, "model_account_cap", {
          service: server.name.slice(0, CONNECT_LIMITS.serviceMax),
          n: CONNECTOR_ACCOUNTS_MAX,
        }),
      },
    };
  return { server };
}

/**
 * 07.41-18: a new account for others takes a name no shared account on this server has (names are unique among them);
 * without a name, it gets the first free one. ADR-0191: the one that has it is said only to who may use or manage it.
 */
async function sharedNameStation(
  tx: Tx,
  perms: PermissionService,
  draft: ConnectDraft & { server: CatalogServer },
  say: {
    already: (accounts?: ConnectUsableAccount[]) => { step: ConnectStep };
    listed: () => Promise<ConnectUsableAccount[]>;
  },
): Promise<{ server: CatalogServer } | { step: ConnectStep }> {
  const { server, understood } = draft;
  if (!understood.labelKey) return { server };
  const [shared] = await tx
    .select({ id: connectorAccounts.id })
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.serverId, server.id),
        eq(connectorAccounts.custody, "org"),
        eq(connectorAccounts.labelKey, understood.labelKey),
      ),
    )
    .limit(1);
  if (!shared) return { server };
  const { accounts, named } = await accountsForRequest(tx, perms, draft.origin, server);
  if (accounts.some((a) => a.accountId === shared.id)) return say.already(await say.listed());
  const seen = named ? await accountEntryFor(tx, perms, askerOf(draft.origin), shared.id) : null;
  if (seen) {
    const whose = {
      company: "company",
      units: "teams",
      people: "people",
      owner: "own",
      bot: "people",
    } as const;
    return say.already([{ name: seen.label, whose: whose[seen.audience.kind], canUse: false }]);
  }
  return {
    step: {
      kind: "refused",
      code: "not_allowed",
      station: CONNECT_STATION.find,
      sentence: connectText(understood.language, "model_account_name", {
        service: server.name.slice(0, CONNECT_LIMITS.serviceMax),
      }),
    },
  };
}

/** The server-held value of a choice option this station posts (plan 20 resumes from it). */
type ChoiceValue =
  | { kind: "service"; pick: FindPick; shown?: RegistryBinding }
  | { kind: "template"; variable: string; value: string }
  | ConnectAudienceChoiceValue;

/** A choice card station 3 asks with, before any server exists. */
interface ChoiceSpec {
  question: ConnectChoiceQuestion;
  station: ConnectStation;
  options: ReadonlyArray<{ label: string; detail: string | null; value: ChoiceValue }>;
  /** What the resume needs that the options do not carry (a public-list row's name, its address, the workspace). */
  candidate: Record<string, unknown> | null;
  /**
   * 07.41-18: the request's audience while this card asks (default: the draft's decided one). Station 2's questions
   * store none: the person's answer decides it (plan 20).
   */
  audience?: ConnectorAccountAudience | null;
}

/** What station 3 hands on: a catalog server (station 4 follows), an install plan, a choice card, or a step. */
type Located =
  /** The public-list row changed since its card was shown: ask again with what it says now. */
  | { rebind: ChoiceSpec }
  | { server: CatalogServer }
  | { install: InstallDraft }
  /** ADR-0174: a service of the company's connection provider (its sign-in card follows). */
  | { hosted: ProviderToolkit }
  | { choice: ChoiceSpec }
  | { step: ConnectStep };

/** A service no catalog server holds yet: a reviewed directory entry or one public-list row. */
interface InstallDraft {
  source: "directory" | "registry";
  plan: ConnectInstallPlan;
  auth: "oauth" | "key";
  /** The public-list row (its way in is cached on it); null for a directory entry. */
  registry: RegistryMirrorEntry | null;
}

/**
 * ADR-0174: what the company's connection provider offers this person for `said`. Nothing after outside content (R-05:
 * nobody of the company vetted a service found this way), nor for a bot's fixed account.
 */
async function hostedToolkits(
  core: Core,
  perms: PermissionService,
  draft: ConnectDraft,
): Promise<ProviderToolkit[]> {
  if (draft.audience.kind === "bot") return [];
  if (draft.tainted && !allowedAfterOutsideContent("provider")) return [];
  const ctx = { organizationId: draft.organizationId, userId: askerOf(draft.origin) };
  return providerToolkits(core, perms, ctx, draft.understood.service);
}

/** The member URL rules as the template station applies them. */
const memberUrlOptions = (core: Core) => ({
  production: core.env.NODE_ENV === "production",
  testHosts: core.env.OCW_EGRESS_TEST_HOSTS,
});

/**
 * The name a public-list install gets: the person's own words when the row's title says exactly them, else the row's
 * name slug (`registryDisplayName`, 07.41-15 review). No registry free text ever becomes a catalog name, a card body
 * or an answer (T-07.41-15-04).
 */
function installNameOf(understood: ConnectUnderstood, entry: RegistryMirrorEntry): string {
  return registryDisplayName(entry, understood.service);
}

/** A public-list pick: its row, its address (filled when templated) and the install plan, or why not. */
async function registryStation(
  core: Core,
  draft: ConnectDraft,
  name: string,
  chosen: Readonly<Record<string, string>> = {},
  /** A tap's binding (undefined = not a tap): a row that changed since the card installs nothing and is asked again. */
  expected?: RegistryBinding | null,
): Promise<Located> {
  // Never a template filled from the model's workspace, nor a preview or install, after outside content.
  if (draft.tainted && !allowedAfterOutsideContent("registry"))
    return { step: outsideContent(CONNECT_STATION.find) };
  const entry = await registryMirrorEntry(core, name);
  if (!entry) return { step: outcome(draft, "not_found", CONNECT_STATION.find) };
  if (expected !== undefined) {
    const current = { host: entry.host, version: entry.version, updatedAtRegistry: entry.updatedAtRegistry };
    if (!registryBindingMatches(expected, current)) {
      const hit: FindMirrorHit = {
        name: entry.name,
        title: entry.title,
        host: entry.host,
        urlKey: entry.templated ? null : normalizeConnectorUrl(entry.template),
        kind: entry.kind,
        templated: entry.templated,
        version: entry.version,
        updatedAtRegistry: entry.updatedAtRegistry,
      };
      return { rebind: serviceChoice(draft, [registryCandidate(hit, draft.understood.service)]) };
    }
  }
  let url = entry.template;
  if (entry.templated) {
    const filled = templateStation(
      { template: entry.template, variables: entry.urlVariables },
      { workspace: draft.understood.workspace, chosen },
      memberUrlOptions(core),
    );
    if ("stop" in filled) return { step: outcome(draft, filled.stop, CONNECT_STATION.find) };
    if ("choose" in filled) {
      return {
        choice: {
          question: "which_workspace",
          station: CONNECT_STATION.find,
          options: filled.choose.choices.slice(0, CONNECT_LIMITS.storedOptionsMax).map((value) => ({
            label: value,
            detail: null,
            value: { kind: "template", variable: filled.choose.variable, value },
          })),
          candidate: {
            source: "registry",
            name: entry.name,
            workspace: draft.understood.workspace,
            chosen: { ...chosen },
            // 07.41-20: the row the service tap was bound to; the value tap is checked against it again.
            ...(expected ? { shown: expected } : {}),
          },
        },
      };
    }
    url = filled.url;
  }
  const auth = entry.kind === "key" || entry.headers.some((h) => h.isSecret) ? "key" : "oauth";
  return {
    install: {
      source: "registry",
      registry: entry,
      auth,
      plan: installPlan({
        name: installNameOf(draft.understood, entry),
        url,
        transport: entry.remoteType,
        auth,
        headers: entry.headers,
      }),
    },
  };
}

/**
 * ADR-0194: whether this request may end in the company's own connection: a bot's turn that has `ocw_api_draft`, never
 * for a bot's fixed account, by somebody who may add services (the rule `advancedStep` applies to `has_api`).
 */
async function ownApiPossible(core: Core, perms: PermissionService, draft: ConnectDraft): Promise<boolean> {
  if (draft.origin.kind !== "bot_turn" || draft.audience.kind === "bot") return false;
  if (!draft.origin.turn.tools.includes(BUILTIN_TOOLS.apiDraft)) return false;
  const userId = askerOf(draft.origin);
  return core.db.withTenant({ organizationId: draft.organizationId, userId }, (tx) =>
    mayAddServices(tx, perms, userId),
  );
}

/** Members add services while the organization lets them; whoever manages services always may (R-02). */
async function mayAddServices(tx: Tx, perms: PermissionService, userId: string): Promise<boolean> {
  if (await memberRegistryInstallsOn(tx)) return true;
  return (await perms.decide(tx, { kind: "user", userId }, "mcp.manage", orgResource())).allowed;
}

/**
 * Station 3 for every source (D-02, D-04): the asker's catalog (usable, enabled, proxied servers by name; every server's
 * address key, to never duplicate one), the reviewed directory with its aliases and the public-list mirror, ranked by
 * `findStation`. A catalog pick runs the catalog checks; a directory pick becomes an install plan; public-list rows,
 * even one, become a choice card the person confirms (07.41-15 review: never installed on a name or title match);
 * anything else is a closed stop.
 *
 * One public-list row is checked as far as it can be before the tap, so the card is never a dead end: its address
 * (template, member rules), the catalog at that address (the asker's own server is used as is; someone else's is
 * `not_available_here`) and the organization's switch ("Ask an admin" instead). Nothing is fetched or installed here.
 */
async function locate(core: Core, perms: PermissionService, draft: ConnectDraft): Promise<Located> {
  const asker = askerOf(draft.origin);
  const ctx = { organizationId: draft.organizationId, userId: asker };
  const rows = await core.db.withTenant(ctx, (tx) => askerCatalog(tx, asker));
  // A hosted server left by an earlier request must never shadow a company application
  // registered later, including a suite such as Microsoft 365 reached by an alias.
  const entry = directoryByAlias(draft.understood.service);
  // ADR-0166: a personal account can never sign in to a work-only service, so its server is not one of the choices.
  const entryUrl = entry && normalizeConnectorUrl(entry.url);
  const wrongKind = (server: { url: string | null }) =>
    entry?.accounts === "work" &&
    isPersonalMicrosoft(draft.understood.label) &&
    !!server.url &&
    normalizeConnectorUrl(server.url) === entryUrl;
  const registered =
    entry &&
    rows.some(
      ({ server, memberInstalled }) =>
        !memberInstalled &&
        !wrongKind(server) &&
        !isProviderHostedMode(server.authMode) &&
        (sameServiceName(server.name, entry.name) ||
          sameServiceName(server.name, draft.understood.service) ||
          (server.url && normalizeConnectorUrl(server.url) === entryUrl)),
    );
  const catalog: FindCatalogServer[] = rows
    .filter(
      ({ server }) =>
        !wrongKind(server) &&
        (!(registered || !core.env.composioBaseUrl) || !isProviderHostedMode(server.authMode)),
    )
    .map(({ server, usable, memberInstalled }) => ({
      serverId: server.id,
      name: server.name,
      urlKey: server.url ? normalizeConnectorUrl(server.url) : null,
      ownApi: isApiConnector(server.transport),
      // `askerCatalog` already applied the one effective usability (`catalogUsable`, 07.41-15 review H).
      usable,
      memberInstalled,
    }));
  // The mirror is local; off (no registry) or unreadable reads as no rows.
  const mirror = await searchRegistryMirror(core, draft.understood.service).catch(
    () => ({ state: "off" }) as const,
  );
  const search = {
    words: draft.understood.service,
    catalog,
    mirror: mirror.state === "ok" ? mirror.hits : [],
    ownApi: await ownApiPossible(core, perms, draft),
    way: draft.understood.way,
    tainted: draft.tainted,
  };
  // The provider is asked only when nothing the company holds or reviewed already answers.
  let found = findStation(search);
  if (!("pick" in found) && !("stop" in found && found.stop === "not_available_here"))
    found = findStation({ ...search, toolkits: await hostedToolkits(core, perms, draft) });

  if ("stop" in found) {
    const step = outcome(draft, found.stop, CONNECT_STATION.find);
    if (step.kind === "outcome" && found.unreviewed) step.unreviewed = found.unreviewed;
    return { step };
  }
  if ("choose" in found) {
    // Public-list candidates only: after outside content, none is offered (no card).
    if (draft.tainted && !allowedAfterOutsideContent("registry"))
      return { step: outsideContent(CONNECT_STATION.find) };
    const [only] = found.choose;
    if (found.choose.length === 1 && only?.pick.source === "registry") {
      const checked = await registryStation(core, draft, only.pick.name);
      if ("step" in checked) return checked;
      if ("install" in checked) {
        const gate = await installGate(core, perms, draft, checked.install);
        if (!("open" in gate)) return gate;
      }
    }
    return { choice: serviceChoice(draft, found.choose) };
  }
  return locatePick(core, perms, draft, found.pick);
}

/**
 * The service choice card (station 3): each public-list candidate reads its row's title (the publisher's words), the
 * WHOLE host it answers at, the namespace the public list verified, and "not reviewed". Its server-held value is the
 * pick, resumed by `advanceConnect` after the tap.
 */
function serviceChoice(
  draft: ConnectDraft,
  candidates: ReadonlyArray<FindCandidate | HostedCandidate>,
): ChoiceSpec {
  const language = draft.understood.language;
  return {
    question: "which_service",
    station: CONNECT_STATION.find,
    options: candidates
      .map((c) =>
        "host" in c
          ? {
              label: c.label,
              detail: connectText(language, "registry_option_detail", {
                host: c.host,
                publisher: c.publisher,
              }),
              value: {
                kind: "service",
                pick: c.pick,
                // The tap installs only this exact row: what the person read and the row's version and registry time.
                shown: { host: c.host, version: c.version, updatedAtRegistry: c.updatedAtRegistry },
              } as const,
            }
          : {
              label: c.label,
              // ADR-0182: the person chooses knowing another company will keep that account.
              detail: connectText(language, "source_option_composio"),
              value: { kind: "service", pick: c.pick } as const,
            },
      )
      // Never cut: an option that can't be shown whole is not offered.
      .filter((o) => o.detail === null || o.detail.length <= CONNECT_LIMITS.optionDetailMax),
    // A templated row's address is filled after the tap from the workspace the person named (D-04).
    candidate: draft.understood.workspace ? { workspace: draft.understood.workspace } : null,
  };
}

/** Station 3 for one pick: the catalog checks, the reviewed directory's install plan, or the public-list row's. */
async function locatePick(
  core: Core,
  perms: PermissionService,
  draft: ConnectDraft,
  pick: FindPick,
): Promise<Located> {
  const ctx = { organizationId: draft.organizationId, userId: askerOf(draft.origin) };
  if (draft.tainted && !allowedAfterOutsideContent(pick.source))
    return { step: outsideContent(CONNECT_STATION.find) };
  if (pick.source === "catalog") {
    return core.db.withTenant(ctx, async (tx) => {
      const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, pick.serverId));
      if (!server) return { step: outcome(draft, "not_found", CONNECT_STATION.find) };
      return catalogStation(tx, perms, draft, server);
    });
  }
  if (pick.source === "provider") {
    const toolkit = (await hostedToolkits(core, perms, draft)).find((t) => t.slug === pick.slug);
    return toolkit ? { hosted: toolkit } : { step: outcome(draft, "not_found", CONNECT_STATION.find) };
  }
  if (pick.source === "directory") {
    const entry = CONNECTOR_DIRECTORY.find((e) => e.id === pick.entryId);
    if (entry?.kind !== "mcp" || entry.auth === "none")
      return { step: outcome(draft, "not_available_here", CONNECT_STATION.find) };
    return {
      install: {
        source: "directory",
        registry: null,
        auth: entry.auth,
        plan: installPlan({
          name: entry.name,
          url: entry.url,
          transport: entry.transport ?? "streamable-http",
          auth: entry.auth,
          headers: [],
        }),
      },
    };
  }
  // A tapped option (draft.pick): bound to what its card showed; a template value tap adds its value (07.41-20).
  return registryStation(
    core,
    draft,
    pick.name,
    draft.chosen ?? {},
    draft.pick ? (draft.shown ?? null) : undefined,
  );
}

/**
 * Station 2's switch and the catalog at the address, for a service no catalog server holds yet, before any fetch or
 * install: the address must pass the member rules; a catalog server with the same address key is the asker's own (its
 * catalog checks follow) or someone else's (`not_available_here`); a public-list service with the organization's switch
 * off (and an asker without `mcp.manage`) becomes the "Ask an admin" choice (R-02). `open` = installable.
 */
async function installGate(
  core: Core,
  perms: PermissionService,
  draft: ConnectDraft,
  install: InstallDraft,
): Promise<{ server: CatalogServer } | { choice: ChoiceSpec } | { step: ConnectStep } | { open: true }> {
  const asker = askerOf(draft.origin);
  const ctx = { organizationId: draft.organizationId, userId: asker };
  const { plan } = install;
  const urlKey = normalizeConnectorUrl(plan.url);
  if (!urlKey || !isInstallableUrl(core, plan.url))
    return { step: outcome(draft, "not_available_here", CONNECT_STATION.wayIn) };

  type Gate =
    | { kind: "step"; step: ConnectStep }
    | { kind: "choice"; choice: ChoiceSpec }
    | { kind: "existing"; server: CatalogServer }
    | { kind: "held" | "open" | "switch_off" };
  const gate = await core.db.withTenant(ctx, async (tx): Promise<Gate> => {
    const catalog = await askerCatalog(tx, asker);
    // 07.41-15 review (D, F): the asker's own server at the address is used as is; an admin's decision (by address, or
    // by the person's words or the plan's name, `nameRestricted`) holds; another member's personal install does not:
    // the asker gets their own server (`installForAsker` reads the same rules again in its transaction).
    const at = addressFor(catalog, urlKey);
    if (at.kind === "existing") {
      const checked = await catalogStation(tx, perms, draft, at.server);
      if ("step" in checked) return { kind: "step", step: checked.step };
      return "choice" in checked
        ? { kind: "choice", choice: checked.choice }
        : { kind: "existing", server: checked.server };
    }
    if (at.kind === "held") return { kind: "held" };
    if (nameRestricted(ruleRowsOf(catalog), [draft.understood.service, plan.name])) return { kind: "held" };
    if (install.source !== "registry") return { kind: "open" };
    // Station 2's switch (R-02, set through `PUT /api/v1/bot-policy`); `installForAsker` reads it again when it installs.
    if (await memberRegistryInstallsOn(tx)) return { kind: "open" };
    const admin = await perms.decide(tx, { kind: "user", userId: asker }, "mcp.manage", orgResource());
    return { kind: admin.allowed ? "open" : "switch_off" };
  });
  if (gate.kind === "step") return { step: gate.step };
  if (gate.kind === "choice") return { choice: gate.choice };
  if (gate.kind === "existing") return { server: gate.server };
  if (gate.kind === "held") return { step: outcome(draft, "not_available_here", CONNECT_STATION.find) };
  if (gate.kind === "switch_off") {
    return {
      choice: {
        question: "registry_off_ask_admin",
        station: CONNECT_STATION.rights,
        options: [
          {
            label: connectText(draft.understood.language, "ask_admin"),
            detail: null,
            value: { kind: "ask_admin" },
          },
        ],
        // The proposal "Ask an admin" files (07.41-20); it stays on the server (owner-only row), never in a view.
        candidate: {
          ask: {
            source: "registry",
            url: plan.url,
            ...(install.registry
              ? { registryName: install.registry.name, registryVersion: install.registry.version }
              : {}),
          } satisfies ConnectAskAdmin,
        },
      },
    };
  }
  return { open: true };
}

/**
 * Stations 2 (the switch), 4 and 5 for a service no catalog server holds yet. In order, nothing installed before the
 * last: the address must pass the member rules; a catalog server at the same address key is the asker's to use (back
 * to the catalog checks) or "your company has it, but not for you" (`not_available_here`); a public-list service with
 * the organization's switch off (and an asker without `mcp.manage`) becomes the "Ask an admin" choice (R-02; the
 * reviewed directory still installs); the way in is previewed outside any transaction through the egress guard (a key
 * service needs none) and cached on the public-list row; a stop installs nothing. Then `installForAsker`.
 */
async function installStations(
  core: Core,
  perms: PermissionService,
  draft: ConnectDraft,
  install: InstallDraft,
): Promise<
  { server: CatalogServer; wayIn: ConnectWayIn | null } | { choice: ChoiceSpec } | { step: ConnectStep }
> {
  const asker = askerOf(draft.origin);
  const ctx = { organizationId: draft.organizationId, userId: asker };
  const { plan } = install;
  // Defense in depth: no preview (`previewWayInAt`) and no install of a public-list address after outside content.
  if (draft.tainted && !allowedAfterOutsideContent(install.source))
    return { step: outsideContent(CONNECT_STATION.wayIn) };
  const gate = await installGate(core, perms, draft, install);
  if ("step" in gate || "choice" in gate) return gate;
  // The asker's own server at this address: the catalog's way in (station 4) follows.
  if ("server" in gate) return { server: gate.server, wayIn: null };

  // Station 4: the way in, before anything is installed.
  const way = wayInStation(
    install.auth === "key" ? null : await previewWayInAt(core, plan.url),
    install.auth,
  );
  if (install.registry) {
    const kind = signinKindOf(way, install.registry);
    // Best effort: false = the row moved on meanwhile (the next check finds again).
    if (kind) await markSigninKind(core, install.registry, kind).catch(() => false);
  }
  if ("stop" in way) return { step: outcome(draft, way.stop, CONNECT_STATION.wayIn) };

  // Station 5: the silent install, visible only to the asker.
  const { registry } = install;
  const installed = await core.db.withTenant(ctx, async (tx) => {
    const done = await installForAsker(core, tx, {
      source: install.source,
      askerId: asker,
      perms,
      words: [draft.understood.service],
      // 07.41-15 review (G): never a bare publisher slug, nor a reviewed or existing name, as the catalog name.
      ...(registry
        ? {
            nameFor: (names: readonly string[]) =>
              registryInstallName(registry, draft.understood.service, names),
            registryName: registry.name,
          }
        : {}),
      plan,
    });
    if (done.kind === "held" || done.kind === "refused" || done.kind === "switch_off") return null;
    const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, done.serverId));
    return server ?? null;
  });
  if (!installed) return { step: outcome(draft, "not_available_here", CONNECT_STATION.install) };
  return { server: installed, wayIn: way.wayIn };
}

/** The widget a way in asks with: the vendor's sign-in, or the sealed key field. */
const widgetOf = (wayIn: ConnectWayIn): "sign_in" | "secret" => (wayIn === "key" ? "secret" : "sign_in");

/**
 * Posts (first run) or moves (a resume) the request's one card to `spec`'s widget. A new request supersedes the
 * asker's open cards for the same service and label in this conversation (UI-SPEC "superseded"), which are updated.
 */
async function cardStep(
  core: Core,
  perms: PermissionService,
  d: ConnectDraft,
  spec: {
    widget: ConnectWidget;
    station: ConnectStation;
    server: CatalogServer | null;
    wayIn: ConnectWayIn | null;
    service: string;
    options?: ReturnType<typeof optionsFor>;
    change?: Record<string, unknown> | null;
    candidate?: Record<string, unknown> | null;
    /** The request's audience while this card asks (07.41-18); default the draft's. */
    audience?: ConnectorAccountAudience | null;
    /** The server audience this card's tap would widen the server to (07.41-18 review), bound into the hash. */
    serverAudience?: McpServerAudience | null;
    /** A public-list server's host and namespace this card shows (07.41-20 review), bound into the hash. */
    unreviewed?: ConnectUnreviewed | null;
    apiReconnect?: { accountId: string; accountVersion: string };
    draftSha256?: string;
    idempotencyKey: string;
  },
): Promise<ConnectStep> {
  const asker = askerOf(d.origin);
  const ctx = { organizationId: d.organizationId, userId: asker };
  const audience = spec.audience === undefined ? d.audience : spec.audience;
  const expiresAt = expiresAtFor(spec.widget);
  const label = d.understood.label;
  const serverId = spec.server?.id ?? null;
  const service = spec.service.slice(0, CONNECT_LIMITS.serviceMax);
  const card = (requestId: string | null): ConnectStep => ({
    kind: "card",
    widget: spec.widget,
    station: spec.station,
    requestId,
    serverId,
    service,
    label,
  });
  const hashOf = (requestId: string) =>
    actionHashOf({
      requestId,
      serverId,
      label,
      audience,
      wayIn: spec.wayIn,
      serverAudience: spec.serverAudience,
      unreviewed: spec.unreviewed,
      draftSha256: spec.draftSha256,
      apiReconnect: spec.apiReconnect,
    });

  if (d.request) {
    const request = d.request;
    const moved = await core.db.withTenant(ctx, async (tx) => {
      const row = await transitionConnectRequest<AnyConnectRequestRow>(tx, {
        requestId: request.id,
        expectedUpdatedAt: request.updatedAt,
        set: {
          station: spec.station,
          widget: spec.widget,
          state: "idle",
          serverId,
          wayIn: spec.wayIn,
          audience,
          actionHash: hashOf(request.id),
          expiresAt,
          resultCode: null,
          // ADR-0174: "zoho" matched several services of the provider; from the tap on, the card names the one chosen.
          ...(d.pick?.source === "provider" && spec.server ? { service } : {}),
          ...(spec.options ? { options: spec.options } : {}),
          ...(spec.change !== undefined ? { change: spec.change } : {}),
          ...(spec.candidate !== undefined ? { candidate: spec.candidate } : {}),
        },
      });
      if (row) {
        await attachAdvancedWaiter(core, tx, row);
        await updateConnectCard(tx, core, row);
      }
      return row;
    });
    return moved ? card(moved.id) : { kind: "refused", code: "not_in_turn", station: spec.station };
  }

  const requestId = randomUUID();
  const posted = await postRequestCard(core, perms, {
    origin: d.origin,
    idempotencyKey: spec.idempotencyKey,
    widens: widensAccess(d.understood.audience) || d.audience.kind !== "owner",
    resumed: d.resumed === true,
    request: {
      id: requestId,
      intent: "connect",
      station: spec.station,
      widget: spec.widget,
      state: "idle",
      service,
      serverId,
      label,
      audience,
      wayIn: spec.wayIn,
      actionHash: hashOf(requestId),
      tainted: d.tainted,
      language: d.understood.language,
      expiresAt,
      ...(spec.options ? { options: spec.options } : {}),
      ...(spec.change ? { change: spec.change } : {}),
      ...(spec.candidate ? { candidate: spec.candidate } : {}),
    },
  });
  if ("refused" in posted) return { kind: "refused", code: posted.refused, station: spec.station };
  const newId = posted.requestId;
  const { origin } = d;
  // A session's card replaced its older one as it was posted.
  if (newId && origin.kind === "bot_turn") {
    // Asking again replaces the older unanswered card here (a retry of the same call answers the same card: no id).
    await core.db.withTenant(ctx, async (tx) => {
      const replaced = await supersede(tx, {
        askerId: asker,
        service,
        label,
        newRequestId: newId,
        conversationId: origin.turn.conversationId,
      });
      for (const row of replaced) await updateConnectCard(tx, core, row);
    });
  }
  return card(newId);
}

/**
 * 07.41-15 review: the tapped public-list row changed since its card (a new version, time or host). Nothing is
 * installed: a NEW choice card asks again with what the row says now, and the old card is superseded (a pending one
 * goes back to idle first, an allowed move, so the supersede of the new card's posting takes it).
 */
async function rebindStep(
  core: Core,
  perms: PermissionService,
  d: ConnectDraft,
  spec: ChoiceSpec,
): Promise<ConnectStep> {
  const old = d.request;
  if (old?.state === "pending") {
    const ctx = { organizationId: d.organizationId, userId: askerOf(d.origin) };
    await core.db.withTenant(ctx, async (tx) => {
      const row = await loadAnyConnectRequest(tx, old.id, { lock: true });
      if (row?.state === "pending") await transition(tx, row, { widget: row.widget, state: "idle" });
    });
  }
  return choiceStep(core, perms, { ...d, request: null, pick: undefined, shown: undefined }, spec);
}

/**
 * 07.41 review LO-03: what an idempotency key binds besides the turn, so a second call in the same turn for another
 * audience or way in posts its own card instead of answering the first one: a short digest of the sorted audience and
 * the way in. The tap stays bound by the action hash either way.
 */
function cardBindingOf(audience: ConnectorAccountAudience, wayIn: ConnectWayIn | null): string {
  return canonicalHash({ a: sortedAudience(audience), w: wayIn }).slice(0, 16);
}

/** A choice card of station 2 or 3 (several services, a template value, or "Ask an admin"). */
function choiceStep(
  core: Core,
  perms: PermissionService,
  d: ConnectDraft,
  spec: ChoiceSpec,
): Promise<ConnectStep> {
  const options = optionsFor(spec.options.map((o) => ({ label: o.label, detail: o.detail, value: o.value })));
  const change: ConnectStoredChoice = {
    kind: "choice",
    question: spec.question,
    multi: false,
    searchable: null,
    commit: null,
    selectedIds: [],
    total: options.length,
  };
  // The person's own way in ("the public list") outlives a question asked on the way there.
  const candidate = d.understood.way ? { ...spec.candidate, way: d.understood.way } : spec.candidate;
  const key = canonicalHash({ q: spec.question, v: spec.options.map((o) => o.value), c: candidate });
  return cardStep(core, perms, d, {
    widget: "choice",
    station: spec.station,
    server: null,
    wayIn: null,
    service: d.understood.service,
    options,
    change: change as unknown as Record<string, unknown>,
    candidate,
    ...(spec.audience !== undefined ? { audience: spec.audience } : {}),
    // One choice card per (turn, question, options, audience, way in): a retry answers the card already posted.
    idempotencyKey: `${originKeyOf(d.origin)}:choice:${key.slice(0, 32)}:${cardBindingOf(d.audience, d.wayIn)}`,
  });
}

async function advancedStep(
  core: Core,
  perms: PermissionService,
  d: ConnectDraft,
  prior: ConnectStep,
  serverId?: string,
  hosted?: ProviderToolkit,
): Promise<ConnectStep> {
  if (!serverId && (prior.kind !== "outcome" || !["advanced_not_yet", "has_api"].includes(prior.outcome)))
    return prior;
  if (d.audience.kind === "bot") return outcome(d, "not_available_here", CONNECT_STATION.wayIn);
  const own = !serverId && prior.kind === "outcome" && prior.outcome === "has_api";
  // R-05, ADR-0194: after outside content only the company's own connection goes on for others. The mark stays, and
  // the person confirms the address and who it is for on its card.
  if (d.tainted && d.audience.kind !== "owner" && !own) return outsideContent(CONNECT_STATION.rights);
  const ctx = { organizationId: d.organizationId, userId: askerOf(d.origin) };
  const said = d.understood.service;
  const entryId = directoryByAlias(said)?.id ?? "";
  // A service that turned out to need a registered app: the provider may have one for it.
  const toolkit =
    hosted ??
    (serverId ||
    (prior.kind === "outcome" && prior.outcome !== "advanced_not_yet") ||
    composioToolkitFor(entryId, said)
      ? undefined
      : (matchToolkits(await hostedToolkits(core, perms, d), said).exact ?? undefined));
  const direct = own && (d.understood.way === "own_api" || (d.tainted && d.audience.kind !== "owner"));
  const next = direct
    ? ({ kind: "unavailable" } as const)
    : await core.db.withTenant(ctx, (tx) =>
        advancedWayIn(core, tx, {
          ...ctx,
          entryId,
          said,
          ...(serverId ? { serverId } : {}),
          ...(toolkit ? { toolkit } : {}),
        }),
      );
  if (next.kind === "unavailable") {
    if (prior.kind !== "outcome" || prior.outcome !== "has_api") return prior;
    if (d.origin.kind !== "bot_turn") return outcome(d, "not_found", CONNECT_STATION.find);
    const { turn } = d.origin;
    return core.db.withTenant(ctx, async (tx): Promise<ConnectStep> => {
      if (!(await mayAddServices(tx, perms, ctx.userId)))
        return outcome(d, "registry_off_ask_admin", CONNECT_STATION.rights);
      // The original turn may have ended while the person chose the audience.
      // Resume it as a card action, preserving the original restrictions.
      if (d.request) {
        const request = d.request;
        if (
          request.widget !== "choice" ||
          request.state !== "pending" ||
          !request.cardMessageId ||
          !request.turnEventId ||
          request.serverId
        )
          return outcome(d, "not_found", CONNECT_STATION.find);
        const marks = await continuationMarks(tx, {
          tainted: request.tainted,
          turnEventId: request.turnEventId,
        });
        const row = await transitionConnectRequest(tx, {
          requestId: request.id,
          expectedUpdatedAt: request.updatedAt,
          set: {
            state: "done",
            station: CONNECT_STATION.find,
            outcome: "has_api",
            audience: d.audience,
            expiresAt: expiresAtFor("choice"),
          },
        });
        if (!row) return { kind: "refused", code: "not_in_turn", station: CONNECT_STATION.find };
        await updateConnectCard(tx, core, row);
        await core.chatAgent.emitCardAction(
          tx,
          {
            messageId: request.cardMessageId,
            outcome: "approved",
            actorUserId: ctx.userId,
            turnUserId: ctx.userId,
            apiDraft: {
              requestId: row.id,
              language: row.language,
              ...(prior.unreviewed ? { unreviewed: prior.unreviewed } : {}),
            },
            ...marks,
          },
          tenantOf(tx).afterCommit,
        );
        return { ...prior, apiRequestId: row.id };
      }
      const live = await liveTurn(tx, core, turn, "update");
      if (!live || live.agentId !== turn.agentId || live.userId !== ctx.userId || live.privateKind)
        return { kind: "refused", code: "not_in_turn", station: CONNECT_STATION.rights };
      const row = await createConnectRequest(tx, {
        id: randomUUID(),
        agentId: turn.agentId,
        turnEventId: turn.eventId,
        conversationId: turn.conversationId,
        threadRootId: turn.messageId,
        intent: "connect",
        widget: "choice",
        state: "idle",
        station: CONNECT_STATION.find,
        service: prior.service,
        label: prior.label,
        audience: d.audience,
        tainted: d.tainted || live.tainted,
        language: d.understood.language,
        outcome: "has_api",
        expiresAt: expiresAtFor("choice"),
      });
      const previous = await supersede(tx, {
        askerId: ctx.userId,
        service: prior.service,
        label: prior.label,
        newRequestId: row.id,
        conversationId: turn.conversationId,
      });
      for (const old of previous) await updateConnectCard(tx, core, old);
      return { ...prior, apiRequestId: row.id };
    });
  }
  if (next.kind === "refused") return outcome(d, "not_available_here", CONNECT_STATION.wayIn);
  const { server } = next;
  if (!serverId) {
    const current = await core.db.withTenant(ctx, (tx) => catalogStation(tx, perms, d, server));
    if ("step" in current) return current.step;
    if ("choice" in current) return choiceStep(core, perms, d, current.choice);
  }
  return runStations(
    core,
    perms,
    { ...d, server, wayIn: "advanced" },
    CONNECT_STATION.signIn,
    next.kind === "ready" ? "sign_in" : next.kind,
  );
}

/**
 * Runs the stations from `from` on. Each station that reads the database does so in the asker's own transaction; the
 * way-in preview (station 4) runs outside any transaction, through the egress guard. Station 6 posts the sign-in or
 * key card with its new request row (first run), or moves the existing row and its card on (a resume).
 */
async function runStations(
  core: Core,
  perms: PermissionService,
  draft: ConnectDraft,
  from: ConnectStation,
  advancedWidget?: "sign_in" | "waiting_admin" | "turn_on",
): Promise<ConnectStep> {
  const ctx = { organizationId: draft.organizationId, userId: askerOf(draft.origin) };
  let d = draft;
  let previewed = false;
  let unreviewed: { host: string; publisher: string } | null = null;

  if (from <= CONNECT_STATION.find || !d.server) {
    const found = d.pick ? await locatePick(core, perms, d, d.pick) : await locate(core, perms, d);
    if ("step" in found) return advancedStep(core, perms, d, found.step);
    // R-05: for anyone but the asker, nothing that was found is previewed, installed or offered after outside content.
    if (d.tainted && d.audience.kind !== "owner") return outsideContent(CONNECT_STATION.find);
    if ("hosted" in found)
      return advancedStep(
        core,
        perms,
        d,
        outcome(d, "advanced_not_yet", CONNECT_STATION.find),
        undefined,
        found.hosted,
      );
    if ("choice" in found) return choiceStep(core, perms, d, found.choice);
    if ("rebind" in found) return rebindStep(core, perms, d, found.rebind);
    if ("install" in found) {
      // 07.41-25 (gap A): a bot's fixed account is set only on a server the company already has (07.26 D-29); nothing
      // is installed for it by chat.
      if (d.audience.kind === "bot") return outcome(d, "not_available_here", CONNECT_STATION.find);
      const done = await installStations(core, perms, d, found.install);
      if ("step" in done) return advancedStep(core, perms, d, done.step);
      if ("choice" in done) return choiceStep(core, perms, d, done.choice);
      d = { ...d, server: done.server, wayIn: done.wayIn ?? d.wayIn };
      previewed = done.wayIn !== null;
    } else {
      d = { ...d, server: found.server };
    }
  }
  const server = d.server;
  if (!server) return outcome(d, "not_found", CONNECT_STATION.find);

  // 07.41-15 review (J): the disclosure comes from the server itself, on every path that reaches it (a fresh install,
  // the catalog pick, the asker's own server at the address, a resume). A server installed from the public list shows
  // its host and "not reviewed", or no card at all; after outside content it is the public list until connected, and
  // nothing (not even the way-in preview) reaches its address.
  // One gate with `ocw_connector_find` (`publicListGate`, review K).
  const gate = await core.db.withTenant(ctx, (tx) =>
    publicListGate(tx, server, askerOf(d.origin), d.tainted),
  );
  if (!gate.ok) {
    return gate.reason === "outside_content"
      ? outsideContent(CONNECT_STATION.signIn)
      : outcome(d, "not_available_here", CONNECT_STATION.signIn);
  }
  unreviewed = gate.unreviewed;

  if (!advancedWidget && isProviderHostedMode(server.authMode))
    return advancedStep(core, perms, d, outcome(d, "not_available_here", CONNECT_STATION.wayIn), server.id);
  const apiVersion = isApiConnector(server.transport)
    ? await core.db.withTenant(ctx, (tx) => latestApiVersion(tx, server.id))
    : null;
  if (isApiConnector(server.transport)) {
    if (!apiVersion) return outcome(d, "not_available_here", CONNECT_STATION.wayIn);
    const { auth } = ApiConnectorDefinition.parse(apiVersion.definition);
    d = {
      ...d,
      wayIn: auth.kind === "oauth_company_app" && auth.flow === "authorization_code" ? "company_app" : "key",
    };
  } else if (!previewed && (from <= CONNECT_STATION.wayIn || !d.wayIn)) {
    // A key server needs no preview: its way in is the sealed field (plan 21).
    const way = usesOAuthSignIn(server.authMode)
      ? wayInOf(await previewWayIn(core, ctx, server.id))
      : ({ wayIn: "key" } as const);
    if ("stop" in way) return advancedStep(core, perms, d, outcome(d, way.stop, CONNECT_STATION.wayIn));
    d = { ...d, wayIn: way.wayIn };
  }
  const wayIn = d.wayIn;
  if (!wayIn) return outcome(d, "not_available_here", CONNECT_STATION.wayIn);

  // 07.41-18 (station 2 on the server): a shared audience the server's own audience does not cover must be one the asker
  // may widen it to; otherwise "Just for me" / "Ask an admin". The widening is decided here, stored on the request
  // (`ConnectServerWidening`), stated on the card when it opens the service to the whole company, bound into the
  // action hash, and written only where the shared account is sealed (security review).
  let widening: { serverAudience: McpServerAudience | null } | undefined;
  // 07.41-25: a bot's fixed account never widens the server (the bot's callers are decided per call, as today).
  if (d.audience.kind !== "owner" && d.audience.kind !== "bot") {
    const audience = d.audience;
    const fit = await core.db.withTenant(ctx, (tx) =>
      serverAudienceFit(tx, perms, { serverId: server.id, askerId: askerOf(d.origin), audience }),
    );
    if (fit.kind === "refused")
      // The service is in the catalog already (the asker's to use): a proposal would be refused, so no Ask an admin.
      // 07.41-25 (gap B): a lead who would lose their own install hears why, and that an admin can share it.
      return choiceStep(
        core,
        perms,
        d,
        overReachChoice(
          d.understood.language,
          wordsOf(d.understood.audience),
          null,
          fit.reason === "keeps_own_use" ? "keeps_own_use" : "over_reach",
        ),
      );
    widening = { serverAudience: wideningOf(fit) };
  }

  const target =
    apiVersion && d.audience.kind === "owner"
      ? await core.db.withTenant(ctx, (tx) => apiMemberTarget(tx, ctx.userId, server.id, d.understood.label))
      : null;
  if (target === "connected") return outcome(d, "already_connected", CONNECT_STATION.find);
  const binding = target ? { apiReconnect: target } : {};
  // Station 6: the sign-in (or key) card, bound to the server, the label, the audience and the way in.
  return cardStep(core, perms, d, {
    widget: advancedWidget ?? widgetOf(wayIn),
    station: CONNECT_STATION.signIn,
    server,
    wayIn,
    // 07.41-23 follow-up: the person's word when it is a known alias of this server's directory entry ("Outlook"), as a
    // card that asked a question first keeps it; else the server's name. One name on every card of the request.
    service: connectServiceName(d.understood.service, server.name),
    // 07.41-15 review: a public-list install's host and namespace, shown on the card (`ConnectStoredCandidate`).
    ...(apiVersion
      ? {
          draftSha256: apiVersion.definitionSha256,
          ...binding,
          candidate: { ...binding, apiVersionId: apiVersion.id, draftSha256: apiVersion.definitionSha256 },
        }
      : {}),
    ...(unreviewed ? { candidate: { unreviewed }, unreviewed } : {}),
    ...(widening
      ? {
          serverAudience: widening.serverAudience,
          change: widening.serverAudience
            ? ({
                kind: "server_audience",
                to: sortedServerAudience(widening.serverAudience),
              } satisfies ConnectServerWidening)
            : null,
        }
      : {}),
    // One card per (turn, server, label, audience, way in): a retry of the same call answers the card already posted.
    idempotencyKey: `${originKeyOf(d.origin)}:${server.id}:${d.understood.labelKey ?? ""}:${cardBindingOf(d.audience, wayIn)}`,
  });
}

/**
 * 07.41-20 (R-02): what "Ask an admin" files, kept server-side on the request (`candidate.ask`), never in a view: the
 * address of one reviewed directory entry or one public-list row, with what labels it for the admins.
 */
export const ConnectAskAdmin = z.strictObject({
  source: z.enum(["directory", "registry"]),
  url: z.string().min(1).max(2048),
  directoryId: z.string().min(1).max(120).optional(),
  registryName: z.string().min(1).max(200).optional(),
  registryVersion: z.string().min(1).max(100).optional(),
});
export type ConnectAskAdmin = z.infer<typeof ConnectAskAdmin>;

/** The proposal a request's "Ask an admin" option files, or null when the request holds none. */
export function askAdminOf(request: Pick<ConnectRequestRow, "candidate">): ConnectAskAdmin | null {
  const parsed = ConnectAskAdmin.safeParse((request.candidate as { ask?: unknown } | null)?.ask);
  return parsed.success ? parsed.data : null;
}

/**
 * Whether a member proposal for `url` could be accepted now, as `createConnectorProposal` decides it (R-02): an address
 * a member may propose, held by no catalog server the asker may use (`already_available`). In the asker's transaction.
 */
async function proposable(core: Core, tx: Tx, asker: string, url: string): Promise<boolean> {
  const key = normalizeConnectorUrl(url);
  if (!key || !isInstallableUrl(core, url)) return false;
  const held = await tx
    .select({ url: mcpServers.url })
    .from(mcpServers)
    .where(and(isNotNull(mcpServers.url), usableMcpServerSql(asker)));
  return !held.some((r) => r.url !== null && normalizeConnectorUrl(r.url) === key);
}

/**
 * 07.41-20 (R-02): what station 2's over-reach may offer to ask an admin for, found without fetching or installing
 * anything: one reviewed directory entry, or one public-list row at a fixed address, that the asker's company does not
 * hold for them yet. A catalog service (the company has it), several candidates, a template or a tainted turn offer no
 * proposal: "Ask an admin" is never shown when it would be refused.
 */
async function askAdminTargetOf(core: Core, draft: ConnectDraft): Promise<ConnectAskAdmin | null> {
  if (draft.tainted) return null;
  const asker = askerOf(draft.origin);
  const ctx = { organizationId: draft.organizationId, userId: asker };
  const rows = await core.db.withTenant(ctx, (tx) => askerCatalog(tx, asker));
  const mirror = await searchRegistryMirror(core, draft.understood.service).catch(
    () => ({ state: "off" }) as const,
  );
  const found = findStation({
    words: draft.understood.service,
    catalog: rows.map(({ server, usable, memberInstalled }) => ({
      serverId: server.id,
      name: server.name,
      urlKey: server.url ? normalizeConnectorUrl(server.url) : null,
      usable,
      memberInstalled,
    })),
    mirror: mirror.state === "ok" ? mirror.hits : [],
  });
  let target: ConnectAskAdmin | null = null;
  if ("pick" in found && found.pick.source === "directory") {
    const { entryId } = found.pick;
    const entry = CONNECTOR_DIRECTORY.find((e) => e.id === entryId);
    if (entry?.kind === "mcp") target = { source: "directory", directoryId: entry.id, url: entry.url };
  } else if ("choose" in found && found.choose.length === 1) {
    const only = found.choose[0]?.pick;
    const entry = only?.source === "registry" ? await registryMirrorEntry(core, only.name) : null;
    if (entry && !entry.templated)
      target = {
        source: "registry",
        url: entry.template,
        registryName: entry.name,
        registryVersion: entry.version,
      };
  }
  if (!target) return null;
  const url = target.url;
  return (await core.db.withTenant(ctx, (tx) => proposable(core, tx, asker, url))) ? target : null;
}

/** 07.41-20: what a person's decision resumes a connect request with. */
export type ConnectResume =
  /** A tapped option of the request's own open choice card, by its opaque id (its value is read server-side). */
  | { optionId: string }
  /** A multi-select's commit: the teams or people the choose route read from the card's own options. */
  | { audience: ConnectorAccountAudience };

/** What a decision changes in the pipeline's state before the stations run again. */
interface Resumed {
  pick?: FindPick;
  shown?: RegistryBinding;
  chosen?: Readonly<Record<string, string>>;
  /** The audience the person chose (decided again as the asker before anything runs). */
  audience?: ConnectorAccountAudience;
  /** Another ambiguous word: the same card asks which, again. */
  again?: ChoiceSpec;
  refuse?: ConnectRefusal;
}

/** What a template value card keeps for its resume (`registryStation`'s which-workspace candidate). */
const TemplateCandidate = z.object({
  name: z.string().min(1).max(200),
  chosen: z.record(z.string(), z.string()).optional(),
  shown: z
    .object({ host: z.string(), version: z.string(), updatedAtRegistry: z.string() })
    .nullable()
    .optional(),
});

/** What a station 2 name card keeps for its resume: the call's words and the names already picked (by key). */
const NameCandidate = z.object({
  for: ConnectAudienceWords,
  picked: z.record(z.string(), z.string()).optional(),
});

/**
 * The open choice card's option `optionId`, read from the request's own stored options: the request must be a connect
 * request whose card is a choice, idle or pending (the choose route moves it to pending first) and not expired.
 */
function openOption(
  request: AnyConnectRequestRow,
  optionId: string,
): { choice: ConnectStoredChoice; value: ChoiceValue } | null {
  if (request.intent !== "connect") return null;
  if (request.widget !== "choice" || (request.state !== "idle" && request.state !== "pending")) return null;
  if (request.expiresAt !== null && new Date(request.expiresAt).getTime() <= Date.now()) return null;
  const detail = ConnectStoredChoice.safeParse(request.change);
  if (!detail.success) return null;
  const option = optionById((request.options ?? []) as ConnectStoredOption[], optionId);
  if (!option) return null;
  return { choice: detail.data, value: option.value as ChoiceValue };
}

/**
 * What the person's decision means for the pipeline, in the asker's transaction; null when it resumes nothing (not an
 * open choice of this kind, or an id the card does not hold). An ambiguous name's candidate is re-resolved by its id
 * against the words the card kept (`resolveAudienceWords` with `picked`): another ambiguous word asks again, an id that
 * no longer names that word is refused.
 */
async function resumedOf(
  tx: Tx,
  perms: PermissionService,
  asker: string,
  request: AnyConnectRequestRow,
  resume: ConnectResume,
): Promise<Resumed | null> {
  if ("audience" in resume) {
    if (request.intent !== "connect" || request.widget !== "choice") return null;
    if (request.state !== "idle" && request.state !== "pending") return null;
    if (request.expiresAt !== null && new Date(request.expiresAt).getTime() <= Date.now()) return null;
    const detail = ConnectStoredChoice.safeParse(request.change);
    if (!detail.success || !detail.data.multi) return null;
    return { audience: resume.audience };
  }
  const open = openOption(request, resume.optionId);
  if (!open) return null;
  const { choice, value } = open;
  switch (value.kind) {
    case "service":
      if (choice.question !== "which_service") return null;
      return value.shown ? { pick: value.pick, shown: value.shown } : { pick: value.pick };
    case "template": {
      if (choice.question !== "which_workspace") return null;
      const kept = TemplateCandidate.safeParse(request.candidate);
      if (!kept.success) return null;
      return {
        pick: { source: "registry", name: kept.data.name },
        // A tap without its row's binding is bound to nothing: the row is asked again (`rebind`).
        ...(kept.data.shown ? { shown: kept.data.shown } : {}),
        chosen: { ...(kept.data.chosen ?? {}), [value.variable]: value.value },
      };
    }
    case "audience":
      if (
        choice.question !== "who_for" &&
        choice.question !== "over_reach" &&
        choice.question !== "keeps_own_use"
      )
        return null;
      return { audience: value.audience };
    case "use_service":
      // The choose route turned it on first; what is left (the person's own sign-in) runs for exactly this service.
      return choice.question === "allow_service" || choice.question === "use_service"
        ? { pick: { source: "catalog", serverId: value.serverId } }
        : null;
    case "name": {
      if (
        choice.multi ||
        (choice.question !== "which_team" &&
          choice.question !== "which_people" &&
          choice.question !== "which_bot")
      )
        return null;
      const kept = NameCandidate.safeParse(request.candidate);
      if (!kept.success) return null;
      const picked = { ...(kept.data.picked ?? {}), [audienceKeyOf(value.word)]: value.id };
      const resolved = await resolveAudienceWords(tx, asker, kept.data.for, { picked, perms });
      if ("audience" in resolved) return { audience: resolved.audience };
      if ("unknown" in resolved) return { refuse: "not_allowed" };
      const { ambiguous } = resolved;
      return {
        again: {
          question: questionOfNames(ambiguous.kind),
          station: CONNECT_STATION.rights,
          options: ambiguous.candidates.slice(0, CONNECT_LIMITS.storedOptionsMax).map((c) => ({
            label: c.name.slice(0, 120),
            detail: c.detail ? c.detail.slice(0, CONNECT_LIMITS.optionDetailMax) : null,
            value: { kind: "name", word: ambiguous.word, id: c.id },
          })),
          candidate: { for: kept.data.for, picked },
          audience: null,
        },
      };
    }
    default:
      // "A team" / "Some people" and "Ask an admin" are the choose route's own (no station runs for them).
      return null;
  }
}

/**
 * Resumes a request after a person's decision (plans 05, 15, 18, 20): loads it as its asker (`ctx.userId`; anyone else
 * finds nothing), rebuilds the pipeline's state from the row and runs the stations from station 3 (find) on: every
 * resume finds the service again for the answer, then previews its way in (07.41 review IN-05: no caller ever skipped
 * further). Station 2 is re-decided as the asker, so a right lost since the card was posted stops the request.
 *
 * `chosen` (07.41-15 review, 07.41-20) is the person's decision. An option is read from the request's own stored
 * options by its opaque id (never a value from the caller): a service pick runs station 3 for exactly that pick (a
 * public-list row is checked again, previewed and installed only now, bound to what its card showed); a template value
 * fills the row's address with it (bound the same way); an audience ("Just me", "Whole company", "Just for me") or an
 * ambiguous name's candidate becomes the audience, decided again now; a multi-select's teams or people likewise. An id
 * that is not an open option of that kind, or a request that is not an open choice, resumes nothing.
 *
 * 07.42-14: a session's request resumes the same way, with the origin its row keeps. Its prompt may have ended: the
 * person taps when they like, as in chat.
 */
export async function advanceConnect(
  core: Core,
  ctx: { organizationId: string; userId: string },
  requestId: string,
  chosen?: ConnectResume,
): Promise<ConnectStep> {
  const perms = createPermissionService(core);
  const loaded = await core.db.withTenant(ctx, async (tx) => {
    const request = await loadAnyConnectRequest(tx, requestId);
    if (!request) return null;
    const origin = await originOfRequest(tx, request);
    if (!origin) return null;
    const server = request.serverId
      ? ((await tx.select().from(mcpServers).where(eq(mcpServers.id, request.serverId)))[0] ?? null)
      : null;
    const resumed: Resumed | null = chosen ? await resumedOf(tx, perms, ctx.userId, request, chosen) : {};
    if (!resumed) return null;
    const audience = resumed.audience ??
      (request.audience as ConnectorAccountAudience | null) ?? { kind: "owner" };
    const rights = await decideAccountAudience(tx, perms, { kind: "user", userId: ctx.userId }, audience);
    return { request, origin, server, rights, resumed };
  });
  if (!loaded) return { kind: "refused", code: "not_in_turn", station: CONNECT_STATION.rights };
  const { request, origin, resumed } = loaded;
  // 07.41 gap 2: a workspace kept before station 1 refused key-shaped names (07.41-21) is refused here the same way,
  // never filled, stored or echoed (dropping it would ask the person for the workspace again).
  if (keptKeyShapedWorkspace(request.candidate))
    return { kind: "refused", code: "key_in_chat", station: CONNECT_STATION.understand };
  const understood = understand({
    service: request.service,
    ...(request.label ? { account: request.label } : {}),
    language: request.language,
    // The workspace the person named, kept on the request by a service or template choice (D-04).
    ...(workspaceOf(request.candidate) ? { workspace: workspaceOf(request.candidate) as string } : {}),
    ...wayOf(request.candidate),
  });
  if (resumed.refuse) return { kind: "refused", code: resumed.refuse, station: CONNECT_STATION.rights };
  if (resumed.again) {
    const draft: ConnectDraft = {
      organizationId: ctx.organizationId,
      origin,
      understood,
      tainted: request.tainted,
      audience: { kind: "owner" },
      request,
      resumed: true,
      server: null,
      wayIn: null,
    };
    return choiceStep(core, perms, draft, resumed.again);
  }
  if (!loaded.rights.allowed)
    return { kind: "refused", code: "not_allowed", station: CONNECT_STATION.rights };
  // R-05: a request from a tainted turn is for its asker, or ends in the company's own connection (ADR-0194,
  // `runStations`); never for a bot's fixed account, nor from a Work Zone prompt.
  if (
    request.tainted &&
    loaded.rights.audience.kind !== "owner" &&
    (loaded.rights.audience.kind === "bot" || origin.kind !== "bot_turn")
  )
    return { kind: "refused", code: "outside_content", station: CONNECT_STATION.rights };
  return runStations(
    core,
    perms,
    {
      organizationId: ctx.organizationId,
      origin,
      understood,
      tainted: request.tainted,
      audience: loaded.rights.audience,
      request,
      resumed: true,
      server: loaded.server,
      wayIn: request.wayIn,
      ...(resumed.pick ? { pick: resumed.pick } : {}),
      ...(resumed.shown ? { shown: resumed.shown } : {}),
      ...(resumed.chosen ? { chosen: resumed.chosen } : {}),
    },
    CONNECT_STATION.find,
  );
}

/** True when the workspace a choice card kept looks like a key, whatever its shape (a row from before 07.41-21). */
function keptKeyShapedWorkspace(candidate: unknown): boolean {
  const kept = (candidate as { workspace?: unknown } | null)?.workspace;
  return typeof kept === "string" && isSecretShaped(kept);
}

/** The way in a choice card kept for its resume (ADR-0194), if any. */
function wayOf(candidate: unknown): { way?: ConnectWay } {
  const parsed = ConnectWay.safeParse((candidate as { way?: unknown } | null)?.way);
  return parsed.success ? { way: parsed.data } : {};
}

/** The workspace a choice card kept for its resume, re-checked as the call's own field (one safe label), if any. */
function workspaceOf(candidate: unknown): string | null {
  const parsed = ConnectWorkspace.safeParse((candidate as { workspace?: unknown } | null)?.workspace);
  // 07.41-21 review: a stored workspace that looks like a key is never resumed with (station 1 refuses it anyway).
  return parsed.success && !isSecretShaped(parsed.data) ? parsed.data : null;
}

// ---------------------------------------------------------------- 07.41-18: station 2 (who it is for)

/** The call's audience words again (the request keeps them for plan 20's resume of a station 2 card). */
function wordsOf(draft: ConnectAudienceDraft): Record<string, unknown> {
  switch (draft.kind) {
    case "owner":
      return { kind: "me" };
    case "company":
      return { kind: "company" };
    case "teams":
    case "people":
      return { kind: draft.kind, names: [...draft.names] };
    case "bot":
      return { kind: "bot", name: draft.name };
  }
}

/** The choice question that asks which of several names was meant. */
function questionOfNames(kind: "teams" | "people" | "bots"): "which_team" | "which_people" | "which_bot" {
  return kind === "teams" ? "which_team" : kind === "people" ? "which_people" : "which_bot";
}

/** True when the asker leads at least one unit of their organization (a lead may connect for the units they lead). */
async function leadsAnyUnit(tx: Tx, asker: string): Promise<boolean> {
  const [row] = await tx
    .select({ unitId: unitMemberships.unitId })
    .from(unitMemberships)
    .where(
      and(
        eq(unitMemberships.organizationId, tenantOf(tx).organizationId),
        eq(unitMemberships.userId, asker),
        eq(unitMemberships.role, "lead"),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Station 2's facts, read in tx1 as the asker: 07.40's owner decision (may they connect at all), their role, the words
 * resolved by stable ids in their tenant and 07.40's decision on the resolved audience. Only what the answer needs is
 * read (a member's own connection reads no role, no name).
 */
async function audienceFactsOf(
  tx: Tx,
  perms: PermissionService,
  p: {
    asker: string;
    words: ConnectAudienceWords | undefined;
    said: ConnectAudienceDraft | null;
    tainted: boolean;
  },
): Promise<AudienceFacts> {
  const user = { kind: "user" as const, userId: p.asker };
  const owner = await decideAccountAudience(tx, perms, user, { kind: "owner" });
  if (p.said?.kind === "bot") {
    // 07.41-25 (gap A): who may set a bot's fixed account is D-30's (`decideAccountAudience`'s bot branch); connecting by
    // chat at all stays the asker's own right, as every connect card's tap checks it. Nothing is resolved after outside
    // content.
    const facts: AudienceFacts = {
      said: p.said,
      tainted: p.tainted,
      mayConnect: owner.allowed,
      admin: false,
      lead: false,
      resolution: null,
      decision: null,
    };
    if (p.tainted || !owner.allowed) return facts;
    const resolution = await resolveAudienceWords(tx, p.asker, p.words, { perms });
    facts.resolution = resolution;
    if (!("audience" in resolution)) return facts;
    const decided = await decideAccountAudience(tx, perms, user, resolution.audience);
    facts.decision = decided.allowed
      ? { allowed: true, audience: decided.audience }
      : { allowed: false, code: decided.refusal.code };
    return facts;
  }
  const facts: AudienceFacts = {
    said: p.said,
    tainted: p.tainted,
    mayConnect: owner.allowed,
    admin: false,
    lead: false,
    resolution: null,
    decision: null,
  };
  if (!owner.allowed || p.said?.kind === "owner" || (p.said !== null && p.tainted)) return facts;
  if (p.said === null && p.tainted) return facts;
  facts.admin = (await perms.decide(tx, user, "mcp.manage", orgResource())).allowed;
  facts.lead = !facts.admin && (await leadsAnyUnit(tx, p.asker));
  if (p.said === null) return facts;
  const resolution = await resolveAudienceWords(tx, p.asker, p.words, { perms });
  facts.resolution = resolution;
  if (!("audience" in resolution)) return facts;
  const decided = await decideAccountAudience(tx, perms, user, resolution.audience);
  facts.decision = decided.allowed
    ? { allowed: true, audience: decided.audience }
    : { allowed: false, code: decided.refusal.code };
  return facts;
}

/**
 * The over-reach choice (UI-SPEC flow D): "Just for me", and "Ask an admin" only when a proposal could be accepted
 * (`ask`, 07.41-20, R-02); the words and the proposal are kept server-side for the choose route.
 */
function overReachChoice(
  language: ConnectUnderstood["language"],
  words: Record<string, unknown>,
  ask: ConnectAskAdmin | null,
  question: "over_reach" | "keeps_own_use" = "over_reach",
): ChoiceSpec {
  return {
    question,
    station: CONNECT_STATION.rights,
    options: [
      {
        label: connectText(language, "just_for_me"),
        detail: null,
        value: { kind: "audience", audience: { kind: "owner" } },
      },
      ...(ask
        ? [{ label: connectText(language, "ask_admin"), detail: null, value: { kind: "ask_admin" } as const }]
        : []),
    ],
    candidate: { for: words, ...(ask ? { ask } : {}) },
    audience: null,
  };
}

/** The station 2 card for a question `audienceStation` asked. */
function audienceChoice(
  language: ConnectUnderstood["language"],
  step: Extract<AudienceStep, { choose: string }>,
  words: Record<string, unknown>,
  ask: ConnectAskAdmin | null,
): ChoiceSpec {
  switch (step.choose) {
    case "over_reach":
      return overReachChoice(language, words, ask);
    case "who_for": {
      const option = {
        me: { key: "who_me", value: { kind: "audience", audience: { kind: "owner" } } },
        company: { key: "who_company", value: { kind: "audience", audience: { kind: "company" } } },
        team: { key: "who_team", value: { kind: "pick_audience", pick: "teams" } },
        people: { key: "who_people", value: { kind: "pick_audience", pick: "people" } },
      } as const;
      return {
        question: "who_for",
        station: CONNECT_STATION.rights,
        options: step.options.map((o) => ({
          label: connectText(language, option[o].key),
          detail: null,
          value: option[o].value as ConnectAudienceChoiceValue,
        })),
        candidate: null,
        audience: null,
      };
    }
    case "which_team":
    case "which_people":
    case "which_bot":
      return {
        question: step.choose,
        station: CONNECT_STATION.rights,
        options: step.candidates.slice(0, CONNECT_LIMITS.storedOptionsMax).map((c) => ({
          label: c.name.slice(0, 120),
          detail: c.detail ? c.detail.slice(0, CONNECT_LIMITS.optionDetailMax) : null,
          value: { kind: "name", word: step.word, id: c.id },
        })),
        candidate: { for: words },
        audience: null,
      };
  }
}

/**
 * 07.41-25 (gap A): `ocw_connections`' "give <bot> access to <account>" is the bot's fixed account connected by chat, so
 * it runs exactly `ocw_connect`'s station 2 and stations 3–6 for the bot (this file's one path), on a turn the
 * connections route already claimed: D-30 decides, an unseen bot reads as not found, several ask which, and the card is
 * the same sign-in or key card. Never applies anything.
 */
export async function connectForBot(
  core: Core,
  perms: PermissionService,
  p: {
    organizationId: string;
    origin: ConnectOrigin;
    tainted: boolean;
    body: Pick<AgentChannelConnect, "service" | "account" | "language"> & {
      for?: ConnectAudienceWords | undefined;
    };
  },
): Promise<{ step: ConnectStep } | { refuse: ConnectRefusal; unknownName?: string }> {
  const understood = understand(p.body);
  if (understood.audience.kind !== "bot") return { refuse: "not_allowed" };
  // R-05: a bot audience widens access; the caller refuses it after outside content first, and so does station 2.
  const asker = askerOf(p.origin);
  const ctx = { organizationId: p.organizationId, userId: asker };
  const station2 = await core.db.withTenant(ctx, async (tx) =>
    audienceStation(
      await audienceFactsOf(tx, perms, {
        asker,
        words: p.body.for,
        said: understood.audience,
        tainted: p.tainted,
      }),
    ),
  );
  if ("refuse" in station2)
    return station2.unknownName
      ? { refuse: station2.refuse, unknownName: station2.unknownName }
      : { refuse: station2.refuse };
  const draft: ConnectDraft = {
    organizationId: p.organizationId,
    origin: p.origin,
    understood,
    tainted: p.tainted,
    audience: "audience" in station2 ? station2.audience : { kind: "owner" },
    request: null,
    server: null,
    wayIn: null,
  };
  if ("choose" in station2) {
    if (station2.choose !== "which_bot") return { refuse: "not_allowed" };
    return {
      step: await choiceStep(
        core,
        perms,
        draft,
        audienceChoice(understood.language, station2, wordsOf(understood.audience), null),
      ),
    };
  }
  return { step: await runStations(core, perms, draft, CONNECT_STATION.find) };
}

// ---------------------------------------------------------------- the entry point

/** The words of one call. */
export type ConnectInput = Pick<AgentChannelConnect, "service" | "account" | "for" | "workspace" | "way">;

/** A cell's call, before its turn is found. Only a bot says the language: a Work Zone card uses its author's last one. */
export interface BotTurnCall {
  kind: "bot_turn";
  cell: CellPrincipal;
  eventId: string;
  agentId: string;
  language?: ConnectLanguage;
  log: Core["log"];
}

/** What a call ended with. `language` is the one its card and its sentences are in. */
export type ConnectAnswer = { language: ConnectLanguage } & (
  | {
      kind: "card";
      /** Null only when a bot's retry met the card its first call posted. */
      requestId: string | null;
      service: string;
      label: string | null;
      widget: ConnectWidget;
    }
  | {
      kind: "outcome";
      outcome: ConnectOutcome;
      apiRequestId?: string | undefined;
      unreviewed?: number | undefined;
      service: string;
      label: string | null;
      accounts?: ConnectUsableAccount[] | undefined;
    }
  | ConnectRefused
);
export interface ConnectRefused {
  kind: "refused";
  code: ConnectRefusal;
  sentence: string;
}

/** A call its caller may make, before any station ran. `finish` records how it ended. */
interface Begun {
  draft: ConnectDraft;
  station2: Exclude<AudienceStep, { refuse: string }>;
  finish(step: ConnectStep, code: string): Promise<void>;
}
type Begin = Begun | (ConnectRefused & { language: ConnectLanguage });

const refusedAnswer = (
  understood: ConnectUnderstood,
  code: ConnectRefusal,
  sentence?: string,
): ConnectRefused & { language: ConnectLanguage } => ({
  kind: "refused",
  code,
  sentence:
    sentence ??
    connectModelSentence(understood.language, code, {
      service: understood.service.slice(0, CONNECT_LIMITS.serviceMax),
    }),
  language: understood.language,
});

/** Station 2, who it is for (07.41-18): 07.40's rule on the person's words, decided as the asker. */
async function rightsStation(
  tx: Tx,
  perms: PermissionService,
  p: { asker: string; words: ConnectInput["for"]; understood: ConnectUnderstood; tainted: boolean },
): Promise<{ refuse: ConnectRefusal; sentence?: string } | { station2: Begun["station2"] }> {
  const { understood } = p;
  // ADR-0182: who did not say means themselves; only "for others", without saying whom, is asked on the card.
  const ask = p.words?.kind === "ask";
  const station2 = audienceStation(
    await audienceFactsOf(tx, perms, {
      asker: p.asker,
      words: p.words?.kind === "ask" ? undefined : p.words,
      said: ask ? null : understood.audience,
      tainted: p.tainted,
    }),
  );
  if (!("refuse" in station2)) return { station2 };
  if (!station2.unknownName) return { refuse: station2.refuse };
  return {
    refuse: station2.refuse,
    // 07.41-25: an unseen, another organization's or an unknown bot reads the same (LO-07).
    sentence: connectText(
      understood.language,
      understood.audience.kind === "bot" ? "model_bot_not_found" : "model_name_not_found",
      { name: station2.unknownName },
    ),
  };
}

const draftOf = (
  origin: ConnectOrigin,
  organizationId: string,
  p: { understood: ConnectUnderstood; tainted: boolean; station2: Begun["station2"] },
): ConnectDraft => ({
  organizationId,
  origin,
  understood: p.understood,
  tainted: p.tainted,
  audience: "audience" in p.station2 ? p.station2.audience : { kind: "owner" },
  request: null,
  server: null,
  wayIn: null,
});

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

async function beginForBot(
  core: Core,
  perms: PermissionService,
  call: BotTurnCall,
  input: ConnectInput,
): Promise<Begin> {
  const { cell } = call;
  const understood = understand({ ...input, language: call.language });
  // Ids only: never the service, a label or audience words.
  const metadata: Record<string, unknown> = { eventId: call.eventId };
  const unknownTurn = async (tx: Tx, code: ConnectRefusal) => {
    await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: code, metadata });
    return refusedAnswer(understood, code);
  };
  /** A refusal decided on a live turn before the claim: recorded and audited as a denied call. */
  const refuse = async (tx: Tx, turn: AgentTurnRow, code: ConnectRefusal, sentence?: string) => {
    await claimToolCall(tx, core, {
      cell,
      turn,
      tool: TOOL,
      flags: CONNECT_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason: code,
      metadata,
    });
    return refusedAnswer(understood, code, sentence);
  };

  // tx0 (no user): the turn of this agent and its human.
  const found = await core.db.withTenant(
    { organizationId: cell.organizationId, userId: null },
    async (tx) => {
      const [turn] = await tx
        .select({
          agentId: agentTurns.agentId,
          userId: agentTurns.userId,
          stoppedAt: agentTurns.stoppedAt,
          privateKind: agentTurns.privateKind,
        })
        .from(agentTurns)
        .where(eq(agentTurns.eventId, call.eventId));
      if (!turn || turn.agentId !== call.agentId) return unknownTurn(tx, "not_in_turn");
      if (turn.privateKind) return unknownTurn(tx, "private_turn");
      if (turn.stoppedAt) return unknownTurn(tx, "turn_stopped");
      return { userId: turn.userId };
    },
  );
  if (!("userId" in found)) return found;
  const ctx = { organizationId: cell.organizationId, userId: found.userId };

  // tx1, as the turn's human: the live turn, the tool, the caps, the taint, the rights and the claim.
  return core.db.withTenant(ctx, async (tx): Promise<Begin> => {
    const turn = await liveTurn(tx, core, call);
    if (!turn || turn.privateKind) return unknownTurn(tx, "not_in_turn");
    const origin: ConnectOrigin = { kind: "bot_turn", turn };
    if (!turn.tools.includes(TOOL)) return refuse(tx, turn, "tool_not_offered");
    // Station 1 (07.41-21, Pitfall 5): a key typed in chat as any name (the service, the account, the workspace,
    // a team or a person) is never looked up, stored or echoed; the fixed sentence says to paste it in the card.
    if (keyInChat(input, understood)) return refuse(tx, turn, "key_in_chat");

    // T-07.41-02-05: one bot's calls, then one asker's, serialise here (always in this order), so the counts are read
    // under them and two concurrent calls never both pass a cap. Only allowed claims count.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:connect:${turn.agentId}`}))`);
    await lockAskerCalls(tx, "connect", turn.userId);
    if (await overConnectLimit(tx, origin, "connect")) return refuse(tx, turn, "limit_reached");

    // R-05: the turn's taint as it stands, under its row lock.
    const [fresh] = await tx
      .select({ tainted: agentTurns.tainted })
      .from(agentTurns)
      .where(eq(agentTurns.eventId, turn.eventId))
      .for("update");
    const tainted = fresh?.tainted === true;
    // ADR-0194: people normally ask after the agent read the service's documentation. Whom it is for is resolved and
    // decided as always, and only the company's own connection may go on with it (`runStations`): its card states the
    // address and the audience, and the person confirms both. A bot's fixed account never.
    const widens = widensAccess(understood.audience);
    if (tainted && widens && understood.audience.kind === "bot") return refuse(tx, turn, "outside_content");

    const rights = await rightsStation(tx, perms, {
      asker: turn.userId,
      words: input.for,
      understood,
      tainted: tainted && !widens,
    });
    if ("refuse" in rights) return refuse(tx, turn, rights.refuse, rights.sentence);
    // Who may not share it gets no card to ask an admin for it after outside content, as before.
    if (tainted && "choose" in rights.station2 && rights.station2.choose === "over_reach")
      return refuse(tx, turn, "outside_content");
    const own = await ownWhatsAppSentence(
      tx,
      { core, perms },
      { service: understood.service, asker: turn.userId, language: understood.language, turn },
    );
    if (own) return refuse(tx, turn, "not_allowed", own);

    const claim = await claimToolCall(tx, core, {
      cell,
      turn,
      tool: TOOL,
      flags: CONNECT_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason: null,
      metadata,
      // R-05: connecting the asker's own account is allowed after outside content; the audit says so.
      ...(tainted ? { outsideContent: true } : {}),
    });
    if (!claim.allowed) return refusedAnswer(understood, refusalOfClaim(claim.reason));
    const started = Date.now();
    return {
      draft: draftOf(origin, cell.organizationId, { understood, tainted, station2: rights.station2 }),
      station2: rights.station2,
      finish: (step, code) =>
        core.db.withTenant(ctx, async (tx) => {
          await finishToolCall(tx, core, {
            cell,
            callId: claim.callId,
            status: step.kind === "refused" ? "blocked" : "ok",
            durationMs: Date.now() - started,
            metadata: { eventId: turn.eventId, outcome: code, station: step.station },
          });
          await core.audit.record(tx, {
            ...cellAuditBase(cell),
            action: "connector.connect_requested",
            actorKind: "agent",
            actorId: turn.agentId,
            agentId: turn.agentId,
            userId: turn.userId,
            resourceType: "connect_request",
            resourceId: step.kind === "card" && step.requestId ? step.requestId : turn.eventId,
            result: step.kind === "refused" ? "denied" : "success",
            // Ids and codes only (T-07.41-02-06): never the service, a label, a URL or an audience.
            metadata: { eventId: turn.eventId, ...endedWith(step, code) },
          });
        }),
    };
  });
}

/** What an audit says about how the stations ended: ids and codes only. */
const endedWith = (step: ConnectStep, code: string) => ({
  requestId: step.kind === "card" ? step.requestId : null,
  serverId: step.kind === "refused" ? null : step.serverId,
  outcome: code,
  station: step.station,
});

/** The same for a Work Zone prompt, as its author: no turn, no tool row, one `connect_work_calls` row. */
async function beginForPrompt(
  core: Core,
  perms: PermissionService,
  origin: WorkPromptOrigin,
  input: ConnectInput,
): Promise<Begin> {
  const { organizationId, authorUserId: userId } = origin;
  return core.db.withTenant({ organizationId, userId }, async (tx): Promise<Begin> => {
    const entered = await enterWorkCall(tx, core, perms, {
      origin,
      tool: "connect",
      input,
      widens: (understood) => widensAccess(understood.audience),
    });
    const { understood } = entered;
    if ("refuse" in entered) return refusedAnswer(understood, entered.refuse);
    const { live } = entered;
    const rights = await rightsStation(tx, perms, {
      asker: userId,
      words: input.for,
      understood,
      tainted: live.tainted,
    });
    const denied = async (code: ConnectRefusal, sentence?: string) => {
      await auditWorkCall(tx, core, origin, live, {
        tool: "connect",
        requestId: null,
        denied: true,
        metadata: { outcome: code },
      });
      return refusedAnswer(understood, code, sentence);
    };
    if ("refuse" in rights) return denied(rights.refuse, rights.sentence);
    const own = await ownWhatsAppSentence(
      tx,
      { core, perms },
      { service: understood.service, asker: userId, language: understood.language, turn: null },
    );
    if (own) return denied("not_allowed", own);
    await countWorkCall(tx, origin, "connect");
    return {
      draft: draftOf(origin, organizationId, { understood, ...live, station2: rights.station2 }),
      station2: rights.station2,
      finish: (step, code) =>
        core.db.withTenant({ organizationId, userId }, (tx) =>
          auditWorkCall(tx, core, origin, live, {
            tool: "connect",
            requestId: step.kind === "card" ? step.requestId : null,
            denied: step.kind === "refused",
            metadata: endedWith(step, code),
          }),
        ),
    };
  });
}

/**
 * One `ocw_connect` call, from a bot's turn or a Work Zone prompt (07.42-14, ADR-0117 §6): the caller's own checks, then
 * the same stations and the same card. Never a URL, a host, registry text, a key or a token in the answer.
 */
export async function startConnect(
  core: Core,
  perms: PermissionService,
  caller: BotTurnCall | WorkPromptOrigin,
  input: ConnectInput,
): Promise<ConnectAnswer> {
  const begun =
    caller.kind === "bot_turn"
      ? await beginForBot(core, perms, caller, input)
      : await beginForPrompt(core, perms, caller, input);
  if (!("draft" in begun)) return begun;
  const { draft, station2 } = begun;
  const { understood } = draft;
  const { language } = understood;
  const step = await (async () =>
    "choose" in station2
      ? // A station 2 question is the card; nothing is found, previewed or installed before the answer. An
        // over-reach offers "Ask an admin" only when a proposal for the service could be accepted (07.41-20).
        choiceStep(
          core,
          perms,
          draft,
          audienceChoice(
            language,
            station2,
            wordsOf(understood.audience),
            station2.choose === "over_reach" ? await askAdminTargetOf(core, draft) : null,
          ),
        )
      : runStations(core, perms, draft, CONNECT_STATION.find))().catch((err: unknown): ConnectStep => {
    // A code only: the model reads a closed stop, the log never carries the service or a URL.
    const where = caller.kind === "bot_turn" ? { eventId: caller.eventId } : { promptId: caller.promptId };
    (caller.kind === "bot_turn" ? caller.log : core.log).warn(
      { ...where, code: (err as { code?: string })?.code ?? "error" },
      "connect failed",
    );
    // 07.41 review LO-01: something failed on the way, so try again later (never "connecting is off here").
    return {
      kind: "outcome",
      outcome: "service_down",
      station: CONNECT_STATION.find,
      serverId: null,
      service: understood.service,
      label: understood.label,
    };
  });
  await begun.finish(
    step,
    step.kind === "card" ? "card_posted" : step.kind === "outcome" ? step.outcome : step.code,
  );
  if (step.kind === "refused") return refusedAnswer(understood, step.code, step.sentence);
  const { service } = step;
  const label = step.label?.slice(0, CONNECT_LIMITS.labelMax) ?? null;
  return step.kind === "card"
    ? { kind: "card", requestId: step.requestId, service, label, widget: step.widget, language }
    : {
        kind: "outcome",
        outcome: step.outcome,
        apiRequestId: step.apiRequestId,
        unreviewed: step.unreviewed,
        service,
        label,
        accounts: step.accounts,
        language,
      };
}

export function registerConnectRoutes(scope: App, core: Core, deps: { perms: PermissionService }): void {
  scope.post(
    "/connect",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelConnect,
        response: { 200: AgentChannelConnectResponse },
      },
    },
    async (req): Promise<AgentChannelConnectResponse> => {
      const { eventId, agentId, language, ...input } = req.body;
      const answer = await startConnect(
        core,
        deps.perms,
        {
          kind: "bot_turn",
          cell: cellOf(req),
          eventId,
          agentId,
          ...(language ? { language } : {}),
          log: req.log,
        },
        input,
      );
      if (answer.kind === "refused") return { ok: false, code: answer.code, sentence: answer.sentence };
      if (answer.kind === "outcome" && answer.outcome === "has_api") {
        if (!answer.apiRequestId) return { ok: true, outcome: "not_available_here", service: answer.service };
        return {
          ok: true,
          outcome: "has_api",
          requestId: answer.apiRequestId,
          sentence: connectOwnApiSentence(answer.language, answer.unreviewed),
        };
      }
      const { service } = answer;
      const label = answer.label ? { label: answer.label } : {};
      return answer.kind === "card"
        ? { ok: true, outcome: "card_posted", service, ...label, card: answer.widget }
        : {
            ok: true,
            outcome: answer.outcome === "has_api" ? "not_available_here" : answer.outcome,
            service,
            ...label,
            ...accountsOf(answer.accounts ?? []),
          };
    },
  );
}

/** The accounts of an answer, and how many it leaves out. */
function accountsOf(accounts: readonly ConnectUsableAccount[]) {
  const shown = accounts.slice(0, ACCOUNT_LIST_LIMITS.accounts + ACCOUNT_LIST_LIMITS.more);
  const left = accounts.length - shown.length;
  return {
    ...(shown.length > 0 ? { accounts: shown } : {}),
    ...(left > 0 ? { accountsNotShown: left } : {}),
  };
}

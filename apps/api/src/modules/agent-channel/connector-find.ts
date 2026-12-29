import {
  AgentChannelConnectorFind,
  AgentChannelConnectorFindResponse,
  BUILTIN_TOOLS,
  CONNECTOR_FIND_FLAGS,
  CONNECTOR_FIND_LIMITS,
  CONNECTOR_FIND_SENTENCES,
  CONNECTOR_PROXY_MODES,
  type ConnectorDirectoryEntry,
  ConnectorFindCandidate,
  ConnectorFindModelItem,
  ConnectorFindModelResult,
  ConnectorFindOffer,
  ConnectorFindPersonResponse,
  type ConnectorFindRefusal,
  ConnectorFindRequest,
  type ConnectorFindState,
  ConnectorRegistryName,
  type ConnectorRegistryState,
  findDirectoryEntries,
  isOrgCredentialMode,
  isPerMemberMode,
  normalizeConnectorUrl,
} from "@ocw/contracts";
import { agents, agentToolCalls, agentTurns, mcpServers, type Tx, vaultItems } from "@ocw/db";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, type Core, tenant } from "../../core";
import { egressFor } from "../../lib/egress";
import {
  createMcpRegistryClient,
  type McpRegistryClient,
  type McpRegistryRecord,
  type McpRegistrySearch,
  redisMcpRegistryCache,
} from "../../lib/mcp-registry";
import {
  botConnectionFor,
  credentialKeyOf,
  credentialStatusFor,
  isUnreviewedProviderServer,
  matchToolkits,
  mayConfigureBotAccount,
  mayUseUnreviewed,
  providerToolkits,
  resolveAccount,
} from "../connectors";
import { effectiveVaultItems } from "../keychain";
import { isMemberProposableUrl, usableMcpServerSql } from "../mcp";
import type { PermissionService } from "../organization";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, claimToolCall, finishToolCall, liveTurn } from "./claim";
import { type ConnectCardReason, postConnectCard } from "./connect-card";
import { isOwnWhatsApp } from "./connect-whatsapp";
import { type ConnectorOfferDraft, postConnectorOfferCard, postConnectorSetupCard } from "./connector-cards";
import { publicListGate } from "./public-list";

/**
 * Phase 07.26 (D-25, D-26, D-34, D-51, D-59, D-61; AGS4-04, AGS4-07): finding a connector for what the person wants to
 * do.
 *
 * - `registerConnectorFindRoutes`: `POST /agent-channel/v1/connectors/find` (`ocw_connector_find`), the cell tool a bot
 *   calls on its turn, decided as the turn's human in the file-send order:
 *   - tx0, user-less: the delivered turn of THIS agent in the cell's organization; none = `not_in_turn`
 *     (`auditUnknownTurn`).
 *   - tx1, as the turn's human: the live turn (`not_in_turn`) → the tool on the turn (`not_offered`) → under the bot's
 *     advisory lock `ocw:connector_find:<agentId>`, the allowed finds of this turn under 5 (`find_turn_limit`) and the
 *     bot's allowed finds of the last 24 hours under 50 (`find_daily_limit`), both refusals recorded as denied claims →
 *     the claim (`CONNECTOR_FIND_FLAGS`: it never taints, and it is allowed after outside content, D-25). Committed.
 *   - outside any transaction: the public MCP registry, only through plan 03's client (egress, 5 s, 1 MiB, Redis
 *     cache, `off` / `too_short` decided by the client). This file never makes an outbound call itself.
 *   - tx2, as the human: `findConnectors` (catalog → directory merged with the registry → the asker's keys), the call's
 *     counts (`bot.tool_call.completed`, ids and counts only). Then at most one card: the unchanged Connect card for an
 *     unconnected per-member catalog server, else one platform-owned `connector_offer` card.
 * - `registerConnectorFindUserRoutes`: the person's own search, `POST /api/v1/connectors/find` (`connector.connect`,
 *   per-member rate limit): the same search with no bot, answering the model's result and the offer view; no card.
 *
 * D-26: the model's result is built by `modelResultOf` from an allowlist of fields (name, host, auth, state, checked),
 * strictly parsed, so a registry publisher's title, description, repository or website can never reach it. Those appear
 * only on the offer card, for the person, as plain text. Audit rows and log lines carry ids and counts only: never the
 * query, a name or a description.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.connectorFind;
const PER_GROUP = CONNECTOR_FIND_LIMITS.perGroup;
/** The card shows at most 100 characters of a publisher's description (UI-SPEC § 6.1, C1). */
const DESCRIPTION_MAX = 100;
/** The person's route: searches per member and minute (each may reach the registry once per uncached query). */
const PERSON_FINDS_PER_MINUTE = 20;

type FindAuth = "oauth" | "key" | "none" | "unknown";

const refusal = (code: ConnectorFindRefusal): AgentChannelConnectorFindResponse => ({
  ok: false,
  code,
  sentence: CONNECTOR_FIND_SENTENCES[code],
});

// ---------------------------------------------------------------- pure builders (D-25, D-26, D-61)

/** A catalog server matched for the asker, with the asker's state (D-25 step 1). */
export interface CatalogHit {
  serverId: string;
  name: string;
  host: string;
  auth: FindAuth;
  /** What the model reads: the turn's bot's fixed account when it has one (`bot_account`, D-33), else `askerState`. */
  state: ConnectorFindState;
  /** The asker's own account (or the organization's): what decides the Connect card. */
  askerState: ConnectorFindState;
  /** A per-member mode: the asker connects their own account (the Connect card). */
  perMember: boolean;
  /** Members can connect it now (a member sign-in that is not refused for a missing client or plain http). */
  usable: boolean;
  /** Personal agents may be given its tools (a personal agent's fixed account needs it, 07.26-28). */
  personalAllowed: boolean;
  /** 07.41-15 review (K): the public-list row a member installed it from; null for a reviewed or admin server. */
  registryName: string | null;
  /** False when nobody of the company reviewed it: a member brought it from the public list or the provider. */
  checked: boolean;
  /** Its host and verified namespace, shown as "not reviewed" on its Connect card (`publicListGate`); null otherwise. */
  unreviewed: { host: string; publisher: string } | null;
}

/** A directory entry matched by the query, with the registry record of the same normalised URL (D-25 step 3). */
export interface DirectoryHit {
  entry: ConnectorDirectoryEntry;
  record: McpRegistryRecord | null;
}

/** One of the asker's keychain keys whose allowed host is a REST entry's host (D-25 step 4). */
export interface KeyMatch {
  label: string;
  botAllowed: boolean;
}

export interface FindGroups {
  catalog: CatalogHit[];
  /** MCP entries first, then REST entries (`findDirectoryEntries` order). */
  directory: DirectoryHit[];
  /** Registry records not merged into a directory entry, names pattern-checked. */
  registry: McpRegistryRecord[];
  registryState: ConnectorRegistryState;
  keys: Array<KeyMatch & { host: string }>;
  /** ADR-0174: services of the company's connection provider, by name; `ocw_connect` signs in to them. */
  hosted: Array<{ name: string; host: string }>;
}

/** The lowercase host of an https URL we hold (directory entries, catalog servers); null when it has none. */
export function hostOf(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).hostname.toLowerCase().replace(/\.$/u, "") || null;
  } catch {
    return null;
  }
}

const validRegistryName = (r: McpRegistryRecord) => ConnectorRegistryName.safeParse(r.name).success;

/**
 * The groups of one find (pure): the directory entries matched by the query, each MCP entry merged with the registry
 * record of the same normalised URL (never by name: the registry holds lookalikes), the other valid registry records,
 * and the asker's key matches. A registry name failing the pattern is dropped here (D-26).
 */
export function mergeGroups(input: {
  catalog: CatalogHit[];
  entries: readonly ConnectorDirectoryEntry[];
  registry: McpRegistrySearch;
  keys: Array<KeyMatch & { host: string }>;
  hosted?: Array<{ name: string; host: string }>;
}): FindGroups {
  const directory: DirectoryHit[] = input.entries.map((entry) => ({ entry, record: null }));
  const byUrl = new Map<string, DirectoryHit>();
  for (const hit of directory) {
    const key = hit.entry.kind === "mcp" ? normalizeConnectorUrl(hit.entry.url) : null;
    if (key !== null && !byUrl.has(key)) byUrl.set(key, hit);
  }
  const registry: McpRegistryRecord[] = [];
  const records = input.registry.state === "ok" ? input.registry.records : [];
  for (const record of records) {
    if (!validRegistryName(record)) continue;
    const merged = byUrl.get(record.url);
    if (merged) {
      if (merged.record === null) merged.record = record;
      continue;
    }
    registry.push(record);
  }
  return {
    catalog: input.catalog,
    directory,
    registry,
    registryState: input.registry.state,
    keys: input.keys,
    // One already in the catalog reads as the catalog server it is, with the asker's own state.
    hosted: (input.hosted ?? []).filter(
      (h) => !input.catalog.some((c) => c.name.toLowerCase() === h.name.toLowerCase()),
    ),
  };
}

/** Keeps the items that pass the strict model item schema, at most 5. */
function modelGroup(items: unknown[]): ConnectorFindModelItem[] {
  const out: ConnectorFindModelItem[] = [];
  for (const item of items) {
    const parsed = ConnectorFindModelItem.safeParse(item);
    if (parsed.success) out.push(parsed.data);
    if (out.length === PER_GROUP) break;
  }
  return out;
}

/**
 * The find's result for the MODEL (D-26): each item is a new object picked field by field (name, host, auth, state,
 * checked), never a spread record, and the whole result is parsed by the strict contract, so a registry publisher's
 * title, description, repository or website can never cross. A registry item is its pattern-checked name and its
 * remote's host only.
 */
export function modelResultOf(
  groups: FindGroups,
  card?: ConnectorFindModelResult["card"],
): ConnectorFindModelResult {
  return ConnectorFindModelResult.parse({
    catalog: modelGroup([
      ...groups.catalog.map((c) => ({
        name: c.name,
        host: c.host,
        auth: c.auth,
        state: c.state,
        // A member's public-list install was never checked by anyone (07.41-15 review K).
        checked: c.checked,
      })),
      // The company turned these on together: each is one sign-in away.
      ...groups.hosted.map((h) => ({ ...h, auth: "unknown", state: "not_connected", checked: false })),
    ]),
    directory: modelGroup(
      groups.directory.map((d) => ({
        name: d.entry.name,
        host: hostOf(d.entry.url),
        auth: d.entry.auth,
        state: "not_in_catalog",
        checked: true,
      })),
    ),
    registry: modelGroup(
      groups.registry.filter(validRegistryName).map((r) => ({
        name: r.name,
        host: r.host,
        auth: "unknown",
        state: "not_in_catalog",
        checked: false,
      })),
    ),
    keys: modelGroup(
      groups.keys.map((k) => ({
        name: k.label,
        host: k.host,
        auth: "key",
        state: k.botAllowed ? "key_usable" : "key_not_usable",
        checked: true,
      })),
    ),
    registryState: groups.registryState,
    ...(card ? { card } : {}),
  });
}

/**
 * The asker's own keys whose allowed hosts include `restHost` exactly (case-insensitive, no wildcard), in name order,
 * each with whether this bot may use it (`botUsable`: the ids `effectiveVaultItems` gives for the bot and the asker).
 */
export function keyMatchesOf(
  p: {
    ownKeys: ReadonlyArray<{ id: string; name: string; allowedHosts: readonly string[] }>;
    botUsable: ReadonlySet<string>;
  },
  restHost: string,
): KeyMatch[] {
  const host = restHost.toLowerCase();
  return p.ownKeys
    .filter((k) => k.allowedHosts.some((h) => h.toLowerCase() === host))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((k) => ({ label: k.name, botAllowed: p.botUsable.has(k.id) }));
}

function directoryCandidate(hit: DirectoryHit): ConnectorFindCandidate | null {
  const { entry, record } = hit;
  const parsed = ConnectorFindCandidate.safeParse({
    source: "directory",
    name: entry.name,
    description: record?.description ? record.description.slice(0, DESCRIPTION_MAX) : null,
    host: hostOf(entry.url),
    url: entry.url,
    auth: entry.auth,
    ...(entry.transport ? { transport: entry.transport } : {}),
    docsUrl: entry.docsUrl,
    ...(record?.repository ? { repository: record.repository } : {}),
    checked: true,
    directoryId: entry.id,
    ...(record ? { registryName: record.name, registryVersion: record.version } : {}),
  });
  return parsed.success ? parsed.data : null;
}

function registryCandidate(record: McpRegistryRecord): ConnectorFindCandidate | null {
  const parsed = ConnectorFindCandidate.safeParse({
    source: "registry",
    name: record.name,
    description: record.description ? record.description.slice(0, DESCRIPTION_MAX) : null,
    host: record.host,
    url: record.url,
    auth: "unknown",
    transport: record.transport,
    ...(record.websiteUrl ? { docsUrl: record.websiteUrl } : {}),
    ...(record.repository ? { repository: record.repository } : {}),
    checked: false,
    registryName: record.name,
    registryVersion: record.version,
  });
  return parsed.success ? parsed.data : null;
}

/**
 * The offer card the find posts (D-25, D-61), or null: none when the catalog had a match (the asker connects there).
 * Candidates: the directory's MCP servers first ("Checked by OCW", a merged registry record adds its name and version),
 * then the registry's ("Not reviewed"), at most 5 of each. The variant is decided for the asker: `add` with
 * `mcp.manage`, `propose` with `connector.connect`, `key` when only a REST API matched (or the asker may do neither
 * with the servers but the service has a REST API); none for an asker with nothing to do. `selectedIndex` is the first
 * checked candidate, never a registry-only one (null then).
 */
export function offerOf(
  groups: FindGroups,
  viewer: { canAdd: boolean; canPropose: boolean },
  query: string,
): ConnectorOfferDraft | null {
  if (groups.catalog.length > 0) return null;
  const mcp = groups.directory.filter((d) => d.entry.kind === "mcp").slice(0, PER_GROUP);
  const rest = groups.directory.find((d) => d.entry.kind === "rest") ?? null;
  const candidates = [
    ...mcp.map(directoryCandidate),
    ...groups.registry.filter(validRegistryName).slice(0, PER_GROUP).map(registryCandidate),
  ].filter((c): c is ConnectorFindCandidate => c !== null);
  const restHost = rest ? hostOf(rest.entry.url) : null;
  const serviceName = (mcp[0]?.entry.name ?? rest?.entry.name.replace(/ API$/u, "") ?? query.trim()).slice(
    0,
    80,
  );
  const servers = candidates.length > 0 && (viewer.canAdd || viewer.canPropose);
  if (!servers && !restHost) return null;
  const offered = servers ? candidates : [];
  const selected = offered.findIndex((c) => c.checked);
  return {
    query,
    serviceName,
    variant: !servers ? "key" : viewer.canAdd ? "add" : "propose",
    candidates: offered,
    selectedIndex: selected === -1 ? null : selected,
    restHost,
  };
}

/** The person's route view of an offer (`ConnectorFindOffer`), with the asker's first matching key. */
function personOfferOf(offer: ConnectorOfferDraft | null, keys: KeyMatch[]): ConnectorFindOffer | null {
  if (!offer) return null;
  const [key] = keys;
  return ConnectorFindOffer.parse({
    serviceName: offer.serviceName,
    variant: offer.variant,
    candidates: offer.candidates,
    selectedIndex: offer.selectedIndex,
    ...(key ? { key: { label: key.label.slice(0, 120), botAllowed: key.botAllowed } } : {}),
  });
}

// ---------------------------------------------------------------- reads (as the asker)

/**
 * The asker's own personal keys and, with a bot, the ids of the keys that bot may use for them
 * (`effectiveVaultItems`). The tx carries `userId` = the asker (owner-only RLS).
 */
async function ownKeysOf(
  tx: Tx,
  perms: PermissionService | null,
  p: { userId: string; agentId: string | null },
): Promise<{
  ownKeys: Array<{ id: string; name: string; allowedHosts: string[] }>;
  botUsable: Set<string>;
}> {
  const ownKeys = await tx
    .select({ id: vaultItems.id, name: vaultItems.name, allowedHosts: vaultItems.allowedHosts })
    .from(vaultItems)
    .where(and(eq(vaultItems.scope, "personal"), eq(vaultItems.ownerUserId, p.userId)))
    .orderBy(asc(vaultItems.name));
  if (ownKeys.length === 0 || p.agentId === null || perms === null) return { ownKeys, botUsable: new Set() };
  const usable = await effectiveVaultItems(tx, perms, { agentId: p.agentId, humanUserId: p.userId });
  return { ownKeys, botUsable: new Set(usable.map((k) => k.id)) };
}

/**
 * The viewer's own keys for one REST host, each with whether `agentId` may use it (the offer card's per-viewer view,
 * `connector-cards.ts`). Read live in the viewer's transaction; never stored on a card.
 */
export async function keysForViewer(
  tx: Tx,
  perms: PermissionService,
  p: { userId: string; agentId: string | null; restHost: string },
): Promise<KeyMatch[]> {
  return keyMatchesOf(await ownKeysOf(tx, perms, p), p.restHost);
}

/**
 * The first of the viewer's own personal keys (name order) whose allowed hosts include `restHost` exactly, with its id
 * (the offer card's Add a key, `connector-cards.ts`). Read in the viewer's transaction (owner-only RLS).
 */
export async function ownKeyFor(
  tx: Tx,
  p: { userId: string; restHost: string },
): Promise<{ id: string; label: string } | null> {
  const host = p.restHost.toLowerCase();
  const { ownKeys } = await ownKeysOf(tx, null, { userId: p.userId, agentId: null });
  const hit = ownKeys.find((k) => k.allowedHosts.some((h) => h.toLowerCase() === host));
  return hit ? { id: hit.id, label: hit.name } : null;
}

const SHARED_CUSTODY: ReadonlySet<"org"> = new Set(["org"]);

/**
 * D-25 step 1: the tenant's proxied, enabled servers whose name or directory host matches, with the asker's state; with
 * a bot, a per-member server the bot holds a fixed account for (connected or needing a reconnect) reads `bot_account`
 * for the model (D-33), while the asker's own state still decides the Connect card.
 */
async function catalogHits(
  tx: Tx,
  p: {
    organizationId: string;
    asker: string;
    agentId: string | null;
    query: string;
    entries: readonly ConnectorDirectoryEntry[];
    tainted: boolean;
    unreviewedAllowed: boolean;
  },
): Promise<CatalogHit[]> {
  const q = p.query.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
  const directoryHosts = new Set(p.entries.flatMap((e) => hostOf(e.url) ?? []));
  const servers = await tx
    .select()
    .from(mcpServers)
    .where(
      and(
        usableMcpServerSql(p.asker),
        inArray(mcpServers.authMode, [...CONNECTOR_PROXY_MODES]),
        eq(mcpServers.orgEnabled, true),
      ),
    )
    .orderBy(asc(mcpServers.name), asc(mcpServers.id));
  const hits: CatalogHit[] = [];
  for (const server of servers) {
    const host = hostOf(server.url);
    if (!host) continue;
    if (!server.name.toLowerCase().includes(q) && !directoryHosts.has(host)) continue;
    // 07.41-15 review (K): the same gate as `ocw_connect` (`publicListGate`). After outside content a public-list server
    // the asker has not connected is not found at all; otherwise it carries its "not reviewed" disclosure.
    const gate = await publicListGate(tx, server, p.asker, p.tainted);
    if (!gate.ok) continue;
    let askerState: ConnectorFindState = isOrgCredentialMode(server.authMode)
      ? "organization"
      : await credentialStatusFor(
          tx,
          credentialKeyOf(server, { organizationId: p.organizationId, userId: p.asker }),
        );
    // 07.40 review MD-03 / W-3: without an own account, a shared organization-held account in the asker's audience
    // (company, team or named people; the account resolution the proxy uses) is the asker's state, never a Connect card.
    if (askerState === "not_connected") {
      const shared = await resolveAccount(tx, {
        server,
        userId: p.asker,
        custodies: SHARED_CUSTODY,
        readers: { kind: "caller" },
        surface: "bot_turn",
      });
      if ("account" in shared) askerState = shared.account.status;
    }
    // ADR-0174: one a member brought in is offered to the others only while they could have brought it themselves.
    if (askerState === "not_connected" && isUnreviewedProviderServer(server) && !p.unreviewedAllowed)
      continue;
    const botAccount =
      p.agentId !== null && isPerMemberMode(server.authMode)
        ? await botConnectionFor(tx, p.agentId, server.id)
        : null;
    const refusedSignIn =
      server.authMode === "per_member_oauth" &&
      (server.oauthStatus === "needs_client" ||
        server.oauthStatus === "https_required" ||
        server.oauthStatus === "error");
    hits.push({
      serverId: server.id,
      name: server.name,
      host,
      auth: server.authMode === "per_member_secret" ? "key" : "oauth",
      state: botAccount ? "bot_account" : askerState,
      askerState,
      perMember: isPerMemberMode(server.authMode),
      usable: !refusedSignIn,
      personalAllowed: server.personalAllowed,
      registryName: server.registryName,
      checked: server.registryName === null && !isUnreviewedProviderServer(server),
      unreviewed: gate.unreviewed,
    });
    if (hits.length === PER_GROUP) break;
  }
  return hits;
}

/**
 * D-33: the Set up card's server for this asker and bot, or null. The first per-member catalog match only, when the bot
 * may hold a fixed account for it (a personal agent only on a server that allows personal agents, whose tools it could
 * never be given otherwise) and D-30 allows the asker now (`mayConfigureBotAccount`: a personal agent's owner; for a team
 * bot `bot.configure` on it and `mcp.manage`).
 */
async function setupFor(
  tx: Tx,
  perms: PermissionService,
  p: { asker: string; agentId: string; catalog: readonly CatalogHit[] },
): Promise<{ serverId: string; name: string } | null> {
  const target = p.catalog.find((c) => c.perMember);
  // 07.41-15 review (K): a fixed account for everyone who talks to the bot is never offered on a member's public-list
  // install (not reviewed); the person connects their own account through its disclosed Connect card instead.
  if (!target || target.registryName !== null) return null;
  if (!target.personalAllowed) {
    const [bot] = await tx
      .select({ scope: agents.scope })
      .from(agents)
      .where(eq(agents.id, p.agentId))
      .limit(1);
    if (bot?.scope !== "team") return null;
  }
  const may = await mayConfigureBotAccount(tx, perms, { userId: p.asker, agentId: p.agentId });
  return may === "allowed" ? { serverId: target.serverId, name: target.name } : null;
}

export interface FoundConnectors {
  /** The model's result, without `card` (the caller adds the card it posted). */
  result: ConnectorFindModelResult;
  groups: FindGroups;
  /** The offer card to post (none when the catalog matched). */
  offer: ConnectorOfferDraft | null;
  /** The catalog server whose Connect card to post: the first usable per-member server the asker has not connected. */
  connect: {
    serverId: string;
    name: string;
    reason: ConnectCardReason;
    /** A public-list install's host and namespace, shown as "not reviewed" on the card (07.41-15 review K). */
    unreviewed: { host: string; publisher: string } | null;
  } | null;
  /**
   * D-33: the catalog server whose Set up card to post instead of any Connect card: the first per-member match, when the
   * turn's bot may hold a fixed account for it and the asker may configure that account (D-30). Never without a bot.
   */
  setup: { serverId: string; name: string } | null;
  /** The asker's keys for the service's REST host (the person's offer view). */
  keys: KeyMatch[];
}

/**
 * One find as `asker` (D-25), in the asker's transaction; `registry` is the registry client's answer, fetched by the
 * caller outside any transaction. The catalog first (with the asker's own state), then OCW's directory merged with the
 * registry by normalised URL, then the asker's keys for the directory's REST hosts (with whether `agentId` may use
 * them; none usable without a bot). The variant of the offer is decided for the asker by the resolver.
 */
export async function findConnectors(
  tx: Tx,
  perms: PermissionService,
  p: {
    organizationId: string;
    asker: string;
    agentId: string | null;
    query: string;
    registry: McpRegistrySearch;
    /** The turn's taint as it stands (a person's own find: false), for the public-list gate (07.41-15 review K). */
    tainted: boolean;
    /** ADR-0174: the provider's services with this name, read by the caller outside any transaction. */
    hosted?: Array<{ name: string; host: string }>;
  },
): Promise<FoundConnectors> {
  const entries = findDirectoryEntries(p.query);
  const catalog = await catalogHits(tx, {
    organizationId: p.organizationId,
    asker: p.asker,
    agentId: p.agentId,
    query: p.query,
    entries,
    tainted: p.tainted,
    unreviewedAllowed: await mayUseUnreviewed(tx, perms, p.asker),
  });
  const restHosts = [...new Set(entries.flatMap((e) => (e.kind === "rest" ? (hostOf(e.url) ?? []) : [])))];
  const owned =
    restHosts.length > 0 ? await ownKeysOf(tx, perms, { userId: p.asker, agentId: p.agentId }) : null;
  const keys = owned
    ? restHosts.flatMap((host) => keyMatchesOf(owned, host).map((k) => ({ ...k, host })))
    : [];
  const groups = mergeGroups({
    catalog,
    entries,
    registry: p.registry,
    keys,
    ...(p.hosted ? { hosted: p.hosted } : {}),
  });
  const first = catalog.find(
    (c) =>
      c.perMember && c.usable && (c.askerState === "not_connected" || c.askerState === "needs_reconnect"),
  );
  const setup =
    p.agentId === null ? null : await setupFor(tx, perms, { asker: p.asker, agentId: p.agentId, catalog });
  let offer: ConnectorOfferDraft | null = null;
  // Nobody is asked to add an unreviewed server for a service the company's provider already signs in to.
  if (catalog.length === 0 && (groups.hosted.length === 0 || entries.length > 0)) {
    const principal = { kind: "user" as const, userId: p.asker };
    const canAdd = (await perms.decide(tx, principal, "mcp.manage")).allowed;
    const canPropose = canAdd || (await perms.decide(tx, principal, "connector.connect")).allowed;
    offer = offerOf(groups, { canAdd, canPropose }, p.query);
  }
  return {
    result: modelResultOf(groups),
    groups,
    offer,
    connect:
      first && !setup
        ? {
            serverId: first.serverId,
            name: first.name,
            reason: first.askerState === "needs_reconnect" ? "needs_reconnect" : "not_connected",
            unreviewed: first.unreviewed,
          }
        : null,
    setup,
    keys: keys.map(({ label, botAllowed }) => ({ label, botAllowed })),
  };
}

// ---------------------------------------------------------------- routes

/** Plan 03's registry client for this server: egress only, the shared Redis cache, member-proposable remotes only. */
function registryClientOf(core: Core): McpRegistryClient {
  const testHosts = core.env.OCW_EGRESS_TEST_HOSTS;
  const production = core.env.NODE_ENV === "production";
  return createMcpRegistryClient({
    egress: egressFor(core.env),
    cache: redisMcpRegistryCache(core.bus),
    baseUrl: core.env.mcpRegistryUrl,
    testHosts,
    remoteAllowed: (url) => isMemberProposableUrl(url, { production, testHosts }).ok,
  });
}

/** Counts only, for the call's completion audit (never a name, a host or the query). */
const countsOf = (result: ConnectorFindModelResult) => ({
  catalog: result.catalog.length,
  directory: result.directory.length,
  registry: result.registry.length,
  keys: result.keys.length,
  registryState: result.registryState,
});

export function registerConnectorFindRoutes(
  scope: App,
  core: Core,
  deps: { perms: PermissionService },
): void {
  const registry = registryClientOf(core);
  const providerHost = hostOf(core.env.composioBaseUrl);

  /** ADR-0174: the provider's services these words name; none when it is off or after outside content. */
  async function hostedHits(ctx: { organizationId: string; userId: string }, query: string) {
    if (!providerHost) return [];
    const { exact, close } = matchToolkits(await providerToolkits(core, deps.perms, ctx, query), query);
    return (exact ? [exact] : close).map((t) => ({ name: t.name, host: providerHost }));
  }

  /** A refusal decided on a live turn, before the claim: recorded and audited, the turn not counted. */
  async function refuse(
    tx: Tx,
    p: {
      cell: CellPrincipal;
      turn: AgentTurnRow;
      metadata: Record<string, unknown>;
      code: ConnectorFindRefusal;
    },
  ): Promise<AgentChannelConnectorFindResponse> {
    await claimToolCall(tx, core, {
      cell: p.cell,
      turn: p.turn,
      tool: TOOL,
      flags: CONNECTOR_FIND_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason: p.code,
      metadata: p.metadata,
    });
    return refusal(p.code);
  }

  scope.post(
    "/connectors/find",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelConnectorFind,
        response: { 200: AgentChannelConnectorFindResponse },
      },
    },
    async (req): Promise<AgentChannelConnectorFindResponse> => {
      const body = req.body;
      const cell = cellOf(req);
      // Ids only: never the query.
      const metadata: Record<string, unknown> = { eventId: body.eventId };
      const notInTurn = async (tx: Tx): Promise<AgentChannelConnectorFindResponse> => {
        await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: "not_in_turn", metadata });
        return refusal("not_in_turn");
      };

      // tx0 (no user): the turn of this agent and its human.
      const found = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx): Promise<AgentChannelConnectorFindResponse | { userId: string }> => {
          const [turn] = await tx
            .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, body.eventId));
          if (!turn || turn.agentId !== body.agentId) return notInTurn(tx);
          return { userId: turn.userId };
        },
      );
      if (!("userId" in found)) return found;
      const ctx = { organizationId: cell.organizationId, userId: found.userId };

      // tx1, as the turn's human: the live turn, the tool, the caps and the claim.
      const claimed = await core.db.withTenant(
        ctx,
        async (
          tx,
        ): Promise<
          AgentChannelConnectorFindResponse | { turn: AgentTurnRow; callId: string; tainted: boolean }
        > => {
          const turn = await liveTurn(tx, core, body);
          if (!turn || turn.privateKind) return notInTurn(tx);
          const base = { cell, turn, metadata };
          if (!turn.tools.includes(TOOL)) return refuse(tx, { ...base, code: "not_offered" });

          // T-0726-14-D: one bot's finds serialise here, so the counts below are read under it and two concurrent calls
          // never both pass a cap. Only allowed claims count (a refusal does not).
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${`ocw:connector_find:${turn.agentId}`}))`,
          );
          const allowed = and(
            eq(agentToolCalls.agentId, turn.agentId),
            eq(agentToolCalls.tool, TOOL),
            eq(agentToolCalls.decision, "allowed"),
          );
          const [inTurn] = await tx
            .select({ n: count() })
            .from(agentToolCalls)
            .where(and(allowed, eq(agentToolCalls.eventId, turn.eventId)));
          if (Number(inTurn?.n ?? 0) >= CONNECTOR_FIND_LIMITS.perTurn) {
            return refuse(tx, { ...base, code: "find_turn_limit" });
          }
          const [inDay] = await tx
            .select({ n: count() })
            .from(agentToolCalls)
            .where(and(allowed, sql`${agentToolCalls.createdAt} > now() - interval '24 hours'`));
          if (Number(inDay?.n ?? 0) >= CONNECTOR_FIND_LIMITS.perDay) {
            return refuse(tx, { ...base, code: "find_daily_limit" });
          }

          // D-25: a find is allowed after outside content (its answer is trusted fields only and the card it may post is
          // the platform's); the turn's taint as it stands, under its row lock, and the audit says so.
          const [fresh] = await tx
            .select({ tainted: agentTurns.tainted })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .for("update");
          const outsideContent = fresh?.tainted === true;
          const claim = await claimToolCall(tx, core, {
            cell,
            turn,
            tool: TOOL,
            flags: CONNECTOR_FIND_FLAGS,
            web: false,
            sourceKind: "builtin",
            sourceId: null,
            target: null,
            reason: null,
            metadata,
            ...(outsideContent ? { outsideContent: true } : {}),
          });
          if (!claim.allowed) return refusal("not_in_turn");
          return { turn, callId: claim.callId, tainted: outsideContent };
        },
      );
      if (!("turn" in claimed)) return claimed;
      const { turn } = claimed;

      // Outside any transaction: the registry, only through the client (egress, cache, off, too short).
      const started = Date.now();
      // The person's own WhatsApp is linked by the workspace (ADR-0145): no stranger's server is ever suggested for it.
      const answer: McpRegistrySearch = isOwnWhatsApp(body.query)
        ? { state: "ok", records: [] }
        : await registry.search(body.query);
      const hosted = isOwnWhatsApp(body.query) || claimed.tainted ? [] : await hostedHits(ctx, body.query);

      const outcome = await core.db.withTenant(ctx, async (tx) => {
        const result = await findConnectors(tx, deps.perms, {
          organizationId: cell.organizationId,
          asker: turn.userId,
          agentId: turn.agentId,
          query: body.query,
          registry: answer,
          tainted: claimed.tainted,
          hosted,
        });
        await finishToolCall(tx, core, {
          cell,
          callId: claimed.callId,
          status: "ok",
          durationMs: Date.now() - started,
          metadata: { eventId: turn.eventId, ...countsOf(result.result) },
        });
        return result;
      });

      // At most one card, after the commit (each posts in its own transaction and never throws).
      let card: ConnectorFindModelResult["card"];
      if (turn.privateKind) return refusal("not_in_turn");
      if (outcome.setup) {
        const posted = await postConnectorSetupCard(core, {
          organizationId: cell.organizationId,
          turn,
          server: { id: outcome.setup.serverId, name: outcome.setup.name },
        });
        if (posted) card = "setup";
      } else if (outcome.connect) {
        await postConnectCard(core, {
          organizationId: cell.organizationId,
          turn,
          server: { id: outcome.connect.serverId, name: outcome.connect.name },
          reason: outcome.connect.reason,
          unreviewed: outcome.connect.unreviewed,
        });
        card = "connect";
      } else if (outcome.offer) {
        const posted = await postConnectorOfferCard(core, {
          organizationId: cell.organizationId,
          turn,
          offer: outcome.offer,
        });
        if (posted) card = "offer";
      }
      return { ok: true, result: modelResultOf(outcome.groups, card) };
    },
  );
}

export function registerConnectorFindUserRoutes(
  app: App,
  core: Core,
  deps: { perms: PermissionService },
): void {
  const registry = registryClientOf(core);
  app.register(
    async (raw) => {
      // Child scopes lose the Zod type provider in their inferred type; restore it.
      const scope = raw as unknown as App;
      scope.post(
        "/connectors/find",
        {
          config: {
            authz: "user" as const,
            // Per member, counted after requireUser and connector.connect (the bucket is the member's, not the IP's).
            rateLimit: {
              max: PERSON_FINDS_PER_MINUTE,
              timeWindow: "1 minute",
              hook: "preHandler" as const,
              keyGenerator: (r: FastifyRequest) => `connector-find:${r.auth?.userId ?? r.ip}`,
            },
          },
          preHandler: [core.identity.requireUser, deps.perms.requirePermission("connector.connect")],
          schema: {
            tags: ["connectors"],
            body: ConnectorFindRequest,
            response: { 200: ConnectorFindPersonResponse },
          },
        },
        async (req, reply): Promise<ConnectorFindPersonResponse> => {
          const ctx = tenant(req);
          const asker = req.auth?.userId;
          if (!asker) throw new Error("connectors/find without an authenticated member");
          // Outside any transaction: the registry, only through the client.
          const answer = await registry.search(req.body.query);
          const found = await core.db.withTenant(ctx, (tx) =>
            findConnectors(tx, deps.perms, {
              organizationId: ctx.organizationId,
              asker,
              // R10: the person's own search; the keys' bot flag needs a bot and is false here.
              agentId: null,
              query: req.body.query,
              registry: answer,
              // The person's own search: no turn, no outside content.
              tainted: false,
            }),
          );
          reply.header("cache-control", "no-store");
          return {
            query: req.body.query,
            result: found.result,
            offer: personOfferOf(found.offer, found.keys),
          };
        },
      );
    },
    { prefix: "/api/v1" },
  );
}

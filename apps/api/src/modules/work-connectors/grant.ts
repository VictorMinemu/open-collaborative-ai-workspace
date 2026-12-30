import {
  type AppToolName,
  type BridgeTool,
  CONNECTOR_BRIDGE_LIMITS,
  CONNECTOR_PROXY_MODES,
  ConnectorBridgeGrant,
  connectorLabelKey,
  isApiConnector,
  isInventoryMode,
  isRemoteMcp,
} from "@ocw/contracts";
import { mcpServers, mcpServerTools, type Tx } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import { canonicalHash } from "../../lib/canonical-json";
import type { ApprovalService } from "../approval";
import type { WorkApps, WorkAppTool } from "../apps";
import {
  effectiveTools,
  findBot,
  loadBotFacts,
  loadCatalog,
  loadGrants,
  loadPolicy,
  readCapabilities,
} from "../bot-capabilities";
import {
  type AccountCandidate,
  type AccountFilter,
  accountCallNames,
  accountCovers,
  type ConnectorCallService,
  type WorkPromptPrincipal,
} from "../connectors";
import { structuralInputSchema, usableMcpServerSql } from "../mcp";
import { agentResource, orgResource, type PermissionService } from "../organization";
import type { StoredPolicy } from "../tool-approval";
import { withoutSchemaAddresses } from "./addresses";
import { type CallPeople, type Verdict, verdictsFor } from "./approval-hold";
import { cleanWords, mintBridgeNames } from "./names";
import {
  hasAccountField,
  injectAccountChoice,
  sanitizeToolSchema,
  type ToolInputSchema,
  takeAccountChoice,
} from "./schema-sanitize";

/**
 * Phase 07.42-05 and -10 (ADR-0117 §1, §2, §5; D-02, D-05, R-05): the connector tools one prompt offers. The grant goes
 * to the device and holds tool names, words and schemas only. What a name stands for (`entries`) stays in this process.
 *
 * `usableTools` and `accountFilterOf` are the rules of the grant AND of every call: a call decides them again.
 * Everything here runs in the author's own transaction; in anyone else's there is no account, so no tool.
 */

type ServerRow = typeof mcpServers.$inferSelect;
type ToolRow = typeof mcpServerTools.$inferSelect;
export interface UsableTool {
  server: ServerRow;
  tool: ToolRow;
}

/** Tandem's own tools need a service's id in the ledger, and no service of the catalog can have this one. */
export const MINI_APPS_SERVICE_ID = "00000000-0000-4000-8000-000000000173";

export interface ConnectorEntry {
  serverId: string;
  /** A tool of the author's mini apps (ADR-0186), answered here and never by a service. */
  app?: AppToolName;
  /** The service's own name for the tool. */
  toolName: string;
  /** `<safe>__<tool>`: how rules, approvals and the audit name it. */
  logicalTool: string;
  /** False = it may change something. The API's classification, never the publisher's of an unreviewed server. */
  readOnly: boolean;
  title: string;
  /** The model's arguments as the service gets them. `requestedLabel` is absent when no account was named. */
  prepare(args: Record<string, unknown>): { arguments: Record<string, unknown>; requestedLabel?: string };
}

export interface MintedGrant {
  grant: ConnectorBridgeGrant;
  entries: ReadonlyMap<string, ConnectorEntry>;
}

export interface GrantDeps {
  calls: Pick<ConnectorCallService, "candidatesFor">;
  perms: Pick<PermissionService, "filterFor">;
  /** Who can be asked to allow a call. Without it nobody can, so what would ask is refused. */
  approvals?: Pick<ApprovalService, "request" | "consumeGrant" | "closeGone"> | null;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A bot's prompt keeps the accounts that also cover the person who asked the bot (07.42 R-03); a person's keeps all. */
export function accountFilterOf(principal: WorkPromptPrincipal): AccountFilter {
  return async (tx, all) => {
    if (principal.requesterUserId === principal.authorUserId) return all;
    const kept: typeof all = [];
    for (const account of all) {
      const covered = await accountCovers(tx, {
        accountId: account.accountId,
        readerIds: [principal.requesterUserId],
      });
      if (covered) kept.push(account);
    }
    return kept;
  };
}

/**
 * The catalog tools the prompt's people may use now, before any account is looked at: the server is on, ready, in the
 * author's audience and answered through the API's proxy with an account; and no permission rule denies the tool to the
 * author or to the person who asked their bot. A bot's prompt also needs the bot's own leave (`botAllows`). `only`
 * narrows it to one service, or to the one tool of a call.
 */
export async function usableTools(
  tx: Tx,
  principal: CallPeople,
  perms: GrantDeps["perms"],
  only?: { serverId: string; toolName?: string },
): Promise<UsableTool[]> {
  let rows: UsableTool[] = await tx
    .select({ server: mcpServers, tool: mcpServerTools })
    .from(mcpServerTools)
    .innerJoin(mcpServers, eq(mcpServers.id, mcpServerTools.serverId))
    .where(
      and(
        inArray(
          mcpServers.authMode,
          CONNECTOR_PROXY_MODES.filter((mode) => !isInventoryMode(mode)),
        ),
        eq(mcpServers.orgEnabled, true),
        eq(mcpServers.status, "ready"),
        usableMcpServerSql(principal.authorUserId),
        only && eq(mcpServers.id, only.serverId),
        only?.toolName === undefined ? undefined : eq(mcpServerTools.name, only.toolName),
      ),
    );
  rows = rows.filter(({ server }) => isRemoteMcp(server.transport) || isApiConnector(server.transport));
  for (const userId of new Set([principal.authorUserId, principal.requesterUserId]))
    rows = await perms.filterFor(tx, { kind: "user", userId }, rows, "bot.tool.use", ({ tool }) => ({
      ...orgResource(),
      tool: tool.openclawName,
    }));
  return principal.sponsorAgentId ? botAllows(tx, principal, principal.sponsorAgentId, perms, rows) : rows;
}

/**
 * What a turn of the sponsoring bot would keep of `rows`: the tools switched on for it that its scope and the
 * organization's policy admit, then the resolver's decision for the bot acting for the person who asked, so a denial
 * that names only the bot holds here too.
 */
async function botAllows(
  tx: Tx,
  principal: CallPeople,
  agentId: string,
  perms: GrantDeps["perms"],
  rows: UsableTool[],
): Promise<UsableTool[]> {
  const bot = rows.length > 0 ? await findBot(tx, agentId) : null;
  if (!bot || bot.status === "disabled") return [];
  const effective = effectiveTools({
    scope: bot.scope,
    caps: readCapabilities(bot),
    policy: await loadPolicy(tx),
    catalog: await loadCatalog(tx),
    grants: await loadGrants(tx, agentId),
    humanToolAllowed: () => null,
  });
  const key = (serverId: string, name: string) => `${serverId}:${name}`;
  const own = new Set(
    effective.filter((t) => t.effective && t.sourceKind === "mcp").map((t) => key(t.sourceId, t.tool)),
  );
  const resource = agentResource(await loadBotFacts(tx, bot), principal.requesterUserId);
  return perms.filterFor(
    tx,
    { kind: "agent", agentId, onBehalfOfUserId: principal.requesterUserId },
    rows.filter(({ server, tool }) => own.has(key(server.id, tool.openclawName))),
    "bot.tool.use",
    ({ tool }) => ({ ...resource, tool: tool.openclawName }),
  );
}

/** The mini app tools of a prompt (ADR-0186), with the same rules of the organization as in the person's own chat. */
export async function usableApps(
  tx: Tx,
  principal: WorkPromptPrincipal,
  apps: Pick<WorkApps, "offered"> | null | undefined,
  perms: GrantDeps["perms"],
): Promise<readonly WorkAppTool[]> {
  const offered = (await apps?.offered(tx, principal)) ?? [];
  const allowed = await perms.filterFor(
    tx,
    { kind: "user", userId: principal.authorUserId },
    [...offered],
    "bot.tool.use",
    ({ tool }) => ({ ...orgResource(), tool }),
  );
  const agentId = principal.sponsorAgentId;
  if (!agentId || !allowed.length) return allowed;
  const bot = await findBot(tx, agentId);
  if (!bot || bot.status === "disabled") return [];
  const resource = agentResource(await loadBotFacts(tx, bot), principal.requesterUserId);
  return perms.filterFor(
    tx,
    { kind: "agent", agentId, onBehalfOfUserId: principal.requesterUserId },
    allowed,
    "bot.tool.use",
    ({ tool }) => ({ ...resource, tool }),
  );
}

/**
 * 07.41 review MD-05, ADR-0117 §5: a public-list server was reviewed by nobody. The model gets the catalog's name, the
 * tool's identifier and the structure of its schema, and the tool counts as one that changes something. Decided from
 * the server on every read, because rows stored before that rule still hold the publisher's words.
 */
const reviewed = (server: ServerRow) => server.registryName === null;

export const isReadOnly = ({ server, tool }: UsableTool) =>
  reviewed(server) && tool.readOnly && !tool.destructive;

/** What a model may read of a tool, before it has a name; null when its schema cannot be made safe. */
function wordsOf({ server, tool }: UsableTool) {
  // The device gets structural parameters, never the imported definition's prose.
  const words = reviewed(server) && !isApiConnector(server.transport);
  const stored = tool.inputSchema ?? {};
  // The reduction of an unreviewed tool comes first: nothing after it sees what the publisher wrote.
  const inputSchema = sanitizeToolSchema(
    withoutSchemaAddresses(words ? stored : structuralInputSchema(stored)),
  );
  return (
    inputSchema && {
      inputSchema,
      toolTitle: words ? tool.title : null,
      description: words
        ? cleanWords(tool.description ?? tool.title ?? "", CONNECTOR_BRIDGE_LIMITS.descriptionChars)
        : "",
    }
  );
}

export interface OfferedTool {
  row: UsableTool;
  tool: BridgeTool & { inputSchema: ToolInputSchema };
  prepare: ConnectorEntry["prepare"];
}

/**
 * `rows` as the device sees them, in the same order and without those no grant can carry. The names are unique among the
 * tools given here, so all tools of a grant go in together. `labels` are the accounts the author may name on a server.
 */
export function offeredTools(
  rows: readonly UsableTool[],
  labels: (serverId: string) => readonly string[] = () => [],
): OfferedTool[] {
  const kept = rows.flatMap((row) => {
    const words = wordsOf(row);
    return words ? [{ row, words }] : [];
  });
  const names = mintBridgeNames(
    kept.map(({ row: { server, tool }, words }) => ({
      serverId: server.id,
      serverName: server.name,
      toolName: tool.name,
      toolTitle: words.toolTitle,
    })),
  );
  return kept.map(({ row, words }, i) => ({
    row,
    tool: {
      ...(names[i] as { name: string; title: string }),
      description: words.description,
      inputSchema: injectAccountChoice(words.inputSchema, labels(row.server.id)).schema,
      readOnly: isReadOnly(row),
    },
    // Our field is taken out even where it was not offered: a model may remember it from an earlier turn.
    prepare: hasAccountField(words.inputSchema) ? (args) => ({ arguments: args }) : takeAccountChoice,
  }));
}

/** The names that tell `accounts` apart, the most specific first; none when there is nothing to choose. */
function choicesOf(accounts: readonly AccountCandidate[]): string[] {
  const byKey = new Map<string, string>();
  for (const name of accountCallNames(accounts).values()) {
    const key = connectorLabelKey(name);
    if (!byKey.has(key)) byKey.set(key, name);
  }
  return byKey.size > 1 ? [...byKey.values()] : [];
}

/** `verdictsFor` catalog rows, with the API's own classification of what only reads. */
export async function verdictsOf(
  tx: Tx,
  principal: WorkPromptPrincipal,
  rows: readonly UsableTool[],
  requester: readonly StoredPolicy[],
  { approvals }: Pick<GrantDeps, "approvals">,
): Promise<(row: UsableTool) => Verdict> {
  const verdicts = await verdictsFor(
    tx,
    principal,
    rows.map((row) => ({ name: row.tool.openclawName, readOnly: isReadOnly(row) })),
    requester,
  );
  return (row) => {
    const verdict = verdicts.get(row.tool.openclawName) ?? "approval_required";
    return verdict === "ask" && !approvals ? "approval_required" : verdict;
  };
}

/**
 * The digest identifies the tool set of THIS author. A device keeps a runtime's tool server while the digest is the
 * same, so a call left running by an earlier author's turn is refused instead of using the new author's accounts. The
 * person who asked a bot and the bot count too: they decide which of the author's accounts answer.
 */
const digestOf = (principal: WorkPromptPrincipal, tools: readonly BridgeTool[]) =>
  canonicalHash({
    author: principal.authorUserId,
    requester: principal.requesterUserId,
    agent: principal.sponsorAgentId,
    tools,
  });

/**
 * Every tool the prompt may offer, by service name and then tool name, cut to the size of one grant. A tool that asks a
 * person is offered, and so is one that plan mode refuses, because the refusal tells the model why. One whose approval
 * nobody could give is not. `requester` is what `requesterRules` read.
 */
export async function mintConnectorGrant(
  tx: Tx,
  principal: WorkPromptPrincipal,
  deps: GrantDeps,
  requester: readonly StoredPolicy[],
  own: readonly WorkAppTool[] = [],
): Promise<MintedGrant> {
  const usable = await usableTools(tx, principal, deps.perms);
  const verdictOf = await verdictsOf(tx, principal, usable, requester, deps);
  const rows = usable
    .filter((row) => verdictOf(row) !== "approval_required")
    .sort(
      (a, b) =>
        byText(a.server.name, b.server.name) ||
        byText(a.server.id, b.server.id) ||
        byText(a.tool.name, b.tool.name),
    );
  const filter = accountFilterOf(principal);
  const accounts = new Map<string, AccountCandidate[]>();
  for (const { server } of rows)
    if (!accounts.has(server.id))
      accounts.set(server.id, (await deps.calls.candidatesFor(tx, { principal, server, filter })).kept);
  const offered = offeredTools(
    rows.filter(({ server }) => accounts.get(server.id)?.length),
    (serverId) => choicesOf(accounts.get(serverId) ?? []),
  );
  const tools: BridgeTool[] = [];
  const entries = new Map<string, ConnectorEntry>();
  // The envelope around the tools: version, generation, digest and punctuation.
  let bytes = 512;
  // First, so that no number of services leaves them out. Their names have no `__`, which every service's has.
  for (const { tool: app, name, title, description, inputSchema } of own) {
    const tool: BridgeTool = { name, title, description, inputSchema, readOnly: false };
    bytes += Buffer.byteLength(JSON.stringify(tool)) + 1;
    tools.push(tool);
    entries.set(name, {
      serverId: MINI_APPS_SERVICE_ID,
      app,
      toolName: app,
      logicalTool: app,
      readOnly: false,
      title,
      prepare: (args) => ({ arguments: args }),
    });
  }
  for (const { row, tool, prepare } of offered.slice(0, CONNECTOR_BRIDGE_LIMITS.tools - own.length)) {
    bytes += Buffer.byteLength(JSON.stringify(tool)) + 1;
    if (bytes > CONNECTOR_BRIDGE_LIMITS.grantBytes) break;
    tools.push(tool);
    entries.set(tool.name, {
      serverId: row.server.id,
      toolName: row.tool.name,
      logicalTool: row.tool.openclawName,
      readOnly: tool.readOnly,
      title: tool.title,
      prepare,
    });
  }
  // The strict schema, not the tolerant field: a grant the device would drop whole must fail here.
  const grant = ConnectorBridgeGrant.parse({
    version: 1,
    generation: principal.generation,
    digest: digestOf(principal, tools),
    tools,
  });
  return { grant, entries };
}

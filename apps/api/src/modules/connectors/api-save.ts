import {
  ApiConnectorDefinition,
  ConnectorAccountAudience,
  connectorLabelKey,
  isApiConnector,
  type McpServerAudience,
  normalizeConnectorUrl,
} from "@ocw/contracts";
import { connectRequests, mcpServers, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, forbidden, HttpError } from "../../lib/errors";
import { mcpServerUsable, setServerAudience } from "../mcp";
import { createPermissionService, orgResource } from "../organization";
import { decideAccountAudience } from "./account-rights";
import { createSharedAccountVersioned } from "./account-store";
import { closeApiDraft, loadApiDraft, verifyApiDefinition } from "./api-drafts";
import { grantApiClientCredentials } from "./api-oauth";
import { apiKeyCheck, keyStanding } from "./api-run";
import {
  createApiConnectorServer,
  createApiConnectorVersion,
  latestApiVersion,
  pinAccountVersion,
} from "./api-versions";
import { auditBotAccountConnected } from "./bot-accounts";
import { addressFor, nameRestricted, ruleRowsOf } from "./catalog-rules";
import {
  askerCatalog,
  type ConnectSecretResult,
  memberRegistryInstallsOn,
  sharedLabelFor,
  widenServerAudience,
} from "./connect-api";
import { accountVersionOf, memberAccounts, storeBotConnection, storeConnection } from "./credentials";

type Context = { organizationId: string; userId: string };
type Decision = { requestId: string; actionHash: string };
type Save = Decision & {
  value: string;
  consented: McpServerAudience | null;
  complete: (tx: Tx, accountId: string, accountVersion: string, serverId: string) => Promise<boolean>;
};
function stale(): never {
  throw conflict("This connection changed. Review it again.", "changed_since");
}
function denied(): never {
  throw forbidden("This connection is no longer available.", "not_allowed");
}

/** A label names one personal account. Without it, only the default can be replaced. */
export async function apiMemberTarget(
  tx: Tx,
  userId: string,
  serverId: string,
  label: string | null,
  lock = false,
) {
  const accounts = await memberAccounts(tx, userId, serverId, lock);
  const match = accounts.find((a) => (label ? a.labelKey === connectorLabelKey(label) : a.isDefault));
  if (!match) return null;
  if (match.audienceKind !== "owner" || match.status !== "needs_reconnect") return "connected" as const;
  return { accountId: match.id, accountVersion: accountVersionOf(match) };
}

// Both the preflight and the committing transaction must see exactly the reviewed service and audience.
async function reviewed(
  tx: Tx,
  core: Core,
  { userId }: Context,
  input: Decision,
  oauth: boolean,
  lock = false,
) {
  const query = tx.select().from(connectRequests).where(eq(connectRequests.id, input.requestId));
  const [row] = await (lock ? query.for("update") : query);
  if (
    !row ||
    row.askerUserId !== userId ||
    (row.intent !== "connect" &&
      !(row.intent === "connections" && row.serverId && typeof row.candidate?.apiAgain === "string")) ||
    row.actionHash !== input.actionHash ||
    !row.expiresAt ||
    Date.parse(row.expiresAt) <= Date.now() ||
    (oauth
      ? row.widget !== "sign_in" || row.wayIn !== "company_app" || !["idle", "failed"].includes(row.state)
      : row.widget !== "secret" || row.wayIn !== "key" || row.state !== "pending")
  )
    stale();
  const perms = createPermissionService(core);
  const actor = { kind: "user" as const, userId };
  const audience = ConnectorAccountAudience.parse(row.audience);
  const rights = await decideAccountAudience(tx, perms, actor, audience);
  // R-05, ADR-0194: after outside content it is for others only on the card of the connection just drafted, where the
  // person confirmed the address and the audience.
  const drafted = row.candidate?.apiDraftId ?? row.candidate?.publishedFromDraft;
  if (
    !rights.allowed ||
    rights.audience.kind !== audience.kind ||
    (row.tainted && audience.kind !== "owner" && typeof drafted !== "string")
  )
    denied();
  const sha = row.candidate?.draftSha256;
  if (typeof sha !== "string") stale();
  if (row.serverId) {
    const q = tx.select().from(mcpServers).where(eq(mcpServers.id, row.serverId));
    const [server] = await (lock ? q.for("update") : q);
    if (!server || !isApiConnector(server.transport) || !(await mcpServerUsable(tx, row.serverId, userId)))
      denied();
    const version = await latestApiVersion(tx, row.serverId);
    const reconnect = row.candidate?.apiReconnect;
    const target =
      audience.kind === "owner" ? await apiMemberTarget(tx, userId, row.serverId, row.label, lock) : null;
    if (target === "connected") stale();
    if (target) {
      if (
        !reconnect ||
        typeof reconnect !== "object" ||
        !("accountId" in reconnect) ||
        !("accountVersion" in reconnect) ||
        reconnect.accountId !== target.accountId ||
        reconnect.accountVersion !== target.accountVersion
      )
        stale();
    } else if (reconnect !== undefined) stale();
    if (!version || version.id !== row.candidate?.apiVersionId || version.definitionSha256 !== sha) stale();
    return {
      row,
      audience,
      server,
      version,
      target,
      draft: null,
      definition: ApiConnectorDefinition.parse(version.definition),
    };
  }
  const draftId = row.candidate?.apiDraftId;
  if (typeof draftId !== "string" || audience.kind === "bot") denied();
  const draft = await loadApiDraft(tx, draftId);
  if (
    !draft ||
    draft.state !== "staged" ||
    draft.ownerUserId !== userId ||
    draft.serverId ||
    draft.connectRequestId !== row.id ||
    draft.draftSha256 !== sha ||
    // It is saved under the name on the card, or not at all.
    draft.payload.name !== row.service ||
    Date.parse(draft.expiresAt) <= Date.now()
  )
    stale();
  if (
    !(await memberRegistryInstallsOn(tx)) &&
    !(await perms.decide(tx, actor, "mcp.manage", orgResource())).allowed
  )
    denied();
  const key = normalizeConnectorUrl(draft.payload.baseUrl);
  if (!key) denied();
  if (lock)
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${"ocw:connect:install:" + row.organizationId + ":" + key}))`,
    );
  const catalog = await askerCatalog(tx, userId);
  if (nameRestricted(ruleRowsOf(catalog), [row.service]) || addressFor(catalog, key).kind !== "open")
    denied();
  return { row, audience, draft, target: null, definition: draft.payload, server: null, version: null };
}
type Reviewed = Awaited<ReturnType<typeof reviewed>>;
async function publish(tx: Tx, core: Core, review: Reviewed, oauth: boolean) {
  if (review.server) return { server: review.server, version: review.version };
  const { row, audience, draft, definition } = review;
  const userId = row.askerUserId;
  const server = await createApiConnectorServer(tx, {
    name: definition.name,
    baseUrl: definition.baseUrl,
    createdBy: userId,
    authMode: oauth ? "per_member_oauth" : "per_member_secret",
    installOrigin: audience.kind === "company" || audience.kind === "people" ? "admin" : "member",
  });
  await setServerAudience(
    core,
    tx,
    server.id,
    audience.kind === "owner"
      ? { kind: "user", userId }
      : audience.kind === "units"
        ? audience
        : { kind: "everyone" },
  );
  const version = await createApiConnectorVersion(
    tx,
    {
      serverId: server.id,
      definition,
      origin: draft.source.kind === "openapi" ? "import" : "agent",
      source: draft.source,
      outsideContent: draft.outsideContent,
      authorUserId: userId,
      authorAgentId: draft.agentId,
    },
    core,
  );
  if (version.definitionSha256 !== draft.draftSha256) stale();
  await closeApiDraft(tx, draft.id, "saved");
  await tx
    .update(connectRequests)
    .set({
      serverId: server.id,
      candidate: {
        publishedFromDraft: draft.id,
        apiVersionId: version.id,
        draftSha256: version.definitionSha256,
      },
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(connectRequests.id, row.id));
  await core.audit.record(tx, {
    action: "connector.api_saved",
    resourceType: "mcp_server",
    resourceId: server.id,
    metadata: {
      requestId: row.id,
      draftId: draft.id,
      versionId: version.id,
      tools: definition.tools.length,
      outsideContent: draft.outsideContent,
    },
  });
  return { server, version };
}

export async function prepareApiOAuthSignIn(core: Core, ctx: Context, input: Decision) {
  const before = await core.db.withTenant(ctx, (tx) => reviewed(tx, core, ctx, input, true));
  const { definition } = await verifyApiDefinition(core, before.definition);
  if (definition.auth.kind !== "oauth_company_app" || definition.auth.flow !== "authorization_code") stale();
  return core.db.withTenant(ctx, async (tx) =>
    publish(tx, core, await reviewed(tx, core, ctx, input, true, true), true),
  );
}

export async function saveApiConnectorDraft(
  core: Core,
  ctx: Context,
  input: Save,
): Promise<ConnectSecretResult> {
  const before = await core.db.withTenant(ctx, (tx) => reviewed(tx, core, ctx, input, false));
  const { definition } = await verifyApiDefinition(core, before.definition);
  const { auth, baseUrl } = definition;
  if (
    auth.kind === "basic" &&
    (!input.value.includes(":") || input.value.startsWith(":") || input.value.endsWith(":"))
  )
    return { kind: "rejected" };
  if (auth.kind === "oauth_company_app" && auth.flow !== "client_credentials") stale();
  const bundle =
    auth.kind === "oauth_company_app"
      ? await grantApiClientCredentials(core, definition, input.value)
      : { kind: "secret" as const, serverUrl: baseUrl, value: input.value };
  if (!bundle) return { kind: "rejected" };
  // The key is tried with a real read before it is saved (ADR-0194): the one the draft named, stated on the card.
  const check = apiKeyCheck(definition);
  if (check) {
    const credential = bundle.kind === "secret" ? bundle.value : bundle.accessToken;
    if (!credential) stale();
    const standing = await keyStanding(core, { check, credential });
    // Many services answer 403 to a key they don't know: no read worked, so nothing says this one is good.
    if (standing === "refused" || standing === "known") return { kind: "rejected" };
    if (standing === "down" || standing === "unknown")
      throw new HttpError(503, "service_unavailable", "The service is unavailable. Try again later.");
  }
  return core.db.withTenant(ctx, async (tx) => {
    const review = await reviewed(tx, core, ctx, input, false, true);
    const { server, version } = await publish(tx, core, review, false);
    const { row, audience } = review;
    const { userId } = ctx;
    const serverId = server.id;
    let accountId: string, accountVersion: string;
    if (audience.kind === "owner") {
      const { target } = review;
      const account = await storeConnection(tx, core, {
        serverId,
        userId,
        bundle,
        apiVersionId: version.id,
        ...(target
          ? { account: { mode: "reconnect" as const, connectionId: target.accountId } }
          : row.label
            ? { account: { mode: "new" as const, label: row.label } }
            : {}),
      });
      accountId = account.id;
      accountVersion = accountVersionOf(account);
      await core.audit.record(tx, {
        action: "connector.connected",
        resourceType: "connector_connection",
        resourceId: accountId,
        metadata: { serverId, connectionId: accountId, method: bundle.kind },
      });
    } else if (audience.kind === "bot") {
      const account = await storeBotConnection(tx, core, {
        agentId: audience.agentId,
        serverId,
        bundle,
        apiVersionId: version.id,
        connectedBy: userId,
        connectedAs: null,
        onlyNew: true,
      });
      await auditBotAccountConnected(core, tx, account);
      accountId = account.id;
      accountVersion = accountVersionOf(account);
    } else {
      if (
        review.server &&
        !(await widenServerAudience(core, tx, createPermissionService(core), {
          serverId,
          askerId: userId,
          audience,
          consented: input.consented,
        }))
      )
        denied();
      const label = await sharedLabelFor(tx, server, row.label);
      if (!label) denied();
      const created = await createSharedAccountVersioned(tx, core, {
        serverId,
        label,
        audience,
        method: bundle.kind,
        bundle,
        createdBy: userId,
        checkedUrl: baseUrl,
      });
      accountId = created.account.id;
      accountVersion = created.version;
    }
    await pinAccountVersion(tx, { accountId, versionId: version.id }, core);
    if (!(await input.complete(tx, accountId, accountVersion, serverId))) stale();
    return { kind: "saved", accountId };
  });
}
/** Both entry points rely on the request's bound version, never a caller-chosen server. */
export const connectApiAccount = saveApiConnectorDraft;

import {
  type AppService,
  type AppServiceAllow,
  type AppServiceCall,
  AppServiceReply,
  type AppServiceView,
  isApiConnector,
} from "@ocw/contracts";
import { appServiceGrants, apps, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { CanonicalHashError, canonicalHash } from "../../lib/canonical-json";
import { conflict, notFound } from "../../lib/errors";
import {
  type AppActor,
  assertGrain,
  authorsOf,
  invalid,
  namedServices,
  people as namesOf,
  type OpenApp,
  openApp,
  strangers,
} from "../apps";
import {
  type AccountCandidate,
  type AccountFilter,
  type AccountKey,
  type ConnectorCallAudit,
  type ConnectorCallOutcome,
  type MiniAppPrincipal,
  type PreparedApiConnectorCall,
  prepareApiConnectorCall,
  touchCredential,
} from "../connectors";
import { humanizeKey } from "../tool-approval";
import {
  isReadOnly,
  responseOf,
  sharedRuleAsking,
  showable,
  type UsableTool,
  usableTools,
  verdictsFor,
  whatIsSent,
} from "../work-connectors";
import type { AppServices } from "./index";
import { alone, changes } from "./write";

/**
 * One call of a mini app to a connected service, as the person who has it open (ADR-0186).
 *
 * The page is somebody else's code, so nothing it says is trusted: it names a service and a tool the app declared, and
 * the person has allowed these tools with one account of theirs. Then the rules every connector call follows decide.
 * What may change something is never sent on the page's word: the answer is `confirm` with a hash of the exact call, the
 * host page shows it, and only the host page can send the hash back, because the frame has no way to.
 */

/** Every account they have: a call answers to them alone. */
const every: AccountFilter = async (_tx, accounts) => accounts;
const principalOf = (actor: AppActor, appId: string): MiniAppPrincipal => ({
  kind: "mini_app",
  organizationId: actor.organizationId,
  userId: actor.userId,
  appId,
});
const own = (actor: AppActor, appId: string, serverId: string) =>
  and(
    eq(appServiceGrants.appId, appId),
    eq(appServiceGrants.userId, actor.userId),
    eq(appServiceGrants.serverId, serverId),
  );

/** For people. A name such as `create_ticket` reads as words. */
const titleOf = ({ tool }: UsableTool) => tool.title || humanizeKey(tool.name);
/** For these tools, and a page nobody new has written in: whoever did may have changed what it does. */
const covers = (
  grant: typeof appServiceGrants.$inferSelect,
  authors: readonly string[],
  { userId }: AppActor,
  tool: string,
) => grant.tools.includes(tool) && authors.every((id) => id === userId || grant.authorIds.includes(id));
const kindOf = ({ audienceKind }: AccountCandidate) =>
  audienceKind === "owner" ? "own" : audienceKind === "company" ? "company" : "shared";

function serviceOf(open: OpenApp, key: string): AppService {
  const found = open.services.find((s) => s.key === key);
  if (!found)
    throw invalid([
      `This app does not use a service "${key}". It uses: ${open.services.map((s) => s.key).join(", ") || "none"}.`,
    ]);
  return found;
}

async function viewOf(
  tx: Tx,
  { perms, calls }: AppServices,
  actor: AppActor,
  open: OpenApp,
  authors: readonly string[],
  service: AppService,
  name: string,
): Promise<AppServiceView> {
  const rows = (await usableTools(tx, alone(actor.userId), perms, { serverId: service.serverId })).filter(
    ({ tool }) => service.tools.includes(tool.name),
  );
  const [first] = rows;
  if (!first) return { key: service.key, name, tools: [], accounts: [], allowed: null, asksAgain: false };
  const { kept } = await calls.candidatesFor(tx, {
    principal: principalOf(actor, open.app.id),
    server: first.server,
    filter: every,
  });
  const [grant] = await tx
    .select()
    .from(appServiceGrants)
    .where(own(actor, open.app.id, service.serverId));
  const account = grant && kept.find((a) => a.accountId === grant.accountId);
  return {
    key: service.key,
    name,
    tools: rows.map((row) => ({
      name: row.tool.name,
      title: titleOf(row),
      changes: changes(row),
    })),
    accounts: kept.map((a) => ({
      id: a.accountId,
      label: a.label,
      kind: kindOf(a),
      usable: a.status === "connected",
    })),
    allowed: account ? { accountId: account.accountId, label: account.label } : null,
    asksAgain: Boolean(
      grant && account && !rows.every(({ tool }) => covers(grant, authors, actor, tool.name)),
    ),
  };
}

export async function viewServices(tx: Tx, ctx: AppServices, actor: AppActor, appId: string) {
  const open = await openApp(tx, appId);
  const names = await namedServices(tx, open);
  const authors = await authorsOf(tx, appId);
  const services: AppServiceView[] = [];
  for (const [i, service] of open.services.entries())
    services.push(await viewOf(tx, ctx, actor, open, authors, service, names[i]!.name));
  const writers = await namesOf(
    tx,
    authors.filter((id) => id !== actor.userId),
  );
  return { versionId: open.version.id, writtenBy: [...writers.values()].map((p) => p.name).sort(), services };
}

/** The person lets the app use one account of theirs for exactly the tools they were shown. */
export async function allowService(
  tx: Tx,
  ctx: AppServices,
  actor: AppActor,
  appId: string,
  key: string,
  { versionId, accountId, tools }: AppServiceAllow,
) {
  // Before the version: somebody who saves in between then fails its check, or is not among those allowed.
  const authorIds = await authorsOf(tx, appId);
  const open = await openApp(tx, appId);
  const service = serviceOf(open, key);
  const view = await viewOf(tx, ctx, actor, open, authorIds, service, key);
  const shown = new Set(tools);
  if (
    open.version.id !== versionId ||
    view.tools.length !== shown.size ||
    !view.tools.every((t) => shown.has(t.name))
  )
    throw conflict("The app changed just now. Look at it again.", "app_changed");
  if (!view.accounts.some((a) => a.id === accountId))
    throw notFound("This account is not available any more.", "account_not_found");
  await tx
    .insert(appServiceGrants)
    .values({
      organizationId: actor.organizationId,
      appId,
      userId: actor.userId,
      serverId: service.serverId,
      accountId,
      tools,
      authorIds,
    })
    .onConflictDoUpdate({
      target: [
        appServiceGrants.organizationId,
        appServiceGrants.appId,
        appServiceGrants.userId,
        appServiceGrants.serverId,
      ],
      set: { accountId, tools, authorIds, createdAt: sql`now()` },
    });
  await ctx.core.audit.record(tx, {
    action: "app.service_allowed",
    resourceType: "app",
    resourceId: appId,
    metadata: { serverId: service.serverId, accountId, tools },
  });
}

export async function stopService(tx: Tx, ctx: AppServices, actor: AppActor, appId: string, key: string) {
  const service = serviceOf(await openApp(tx, appId), key);
  const gone = await tx
    .delete(appServiceGrants)
    .where(own(actor, appId, service.serverId))
    .returning({ serverId: appServiceGrants.serverId });
  if (gone.length)
    await ctx.core.audit.record(tx, {
      action: "app.service_stopped",
      resourceType: "app",
      resourceId: appId,
      metadata: { serverId: service.serverId },
    });
}

const reply = (r: Partial<AppServiceReply> & { status: string }) => AppServiceReply.parse(r);
const RECONNECT = "This account has to be connected again in Settings › Connections.";
const REFUSALS = {
  not_available: "You cannot use this service here. An administrator of your company can change that.",
  needs_reconnect: RECONNECT,
  approval_needed:
    "Your company wants somebody else to approve this, and an app cannot ask them. Ask your own agent to do it.",
  invalid: "The app asked the service for something it does not understand.",
  too_long: "The app tries to send more than Tandem can show you whole, so nothing was sent.",
  unknown: "The service did not answer in time, and may have done it. Look there before you try again.",
} as const;
const refused = (code: keyof typeof REFUSALS) => reply({ status: "refused", code, message: REFUSALS[code] });

type Ready = {
  key: AccountKey;
  row: UsableTool;
  api: PreparedApiConnectorCall | undefined;
  readOnly: boolean;
  account: ConnectorCallAudit;
};

export async function callService(
  ctx: AppServices,
  actor: AppActor,
  { appId, key, call }: { appId: string; key: string; call: AppServiceCall },
): Promise<AppServiceReply> {
  const { core, perms, calls } = ctx;
  const tenant = { organizationId: actor.organizationId, userId: actor.userId };
  const principal = principalOf(actor, appId);
  const people = alone(actor.userId);
  const record = (
    tx: Tx,
    tool: string,
    said: { result: "success" | "error" | "denied"; code: string | null },
    more: { account?: ConnectorCallAudit; durationMs?: number; apiAudit?: ConnectorCallOutcome["apiAudit"] },
  ) =>
    core.audit.record(tx, {
      action: "app.service_called",
      resourceType: "app",
      resourceId: appId,
      result: said.result,
      metadata: {
        ...(more.account ?? { accountId: null, surface: "mini_app" }),
        ...more.apiAudit,
        tool,
        code: said.code,
        confirmed: call.confirm !== undefined,
        durationMs: more.durationMs ?? 0,
      },
    });

  const decided = await core.db.withTenant(tenant, async (tx): Promise<AppServiceReply | Ready> => {
    await assertGrain(tx, ctx.apps, actor);
    const open = await openApp(tx, appId);
    const service = serviceOf(open, key);
    if (!service.tools.includes(call.tool))
      throw invalid([
        `This app does not use the tool "${call.tool}" of "${key}". It uses: ${service.tools.join(", ")}.`,
      ]);
    const [row] = await usableTools(tx, people, perms, { serverId: service.serverId, toolName: call.tool });
    if (!row) return refused("not_available");
    const { server, tool } = row;
    const deny = async (code: keyof typeof REFUSALS, account?: ConnectorCallAudit) => {
      await record(tx, tool.openclawName, { result: "denied", code }, account ? { account } : {});
      return refused(code);
    };

    const [grant] = await tx
      .select()
      .from(appServiceGrants)
      .where(own(actor, appId, service.serverId));
    if (!grant || !covers(grant, await authorsOf(tx, appId), actor, tool.name))
      return reply({ status: "allow" });
    const pick = await calls.resolveCallAccount(tx, {
      principal,
      server,
      boundAccountId: grant.accountId,
      chosenAccountId: null,
      mustName: false,
      filter: every,
    });
    // Never another account than the one they allowed.
    if (!("account" in pick) || pick.account.accountId !== grant.accountId) return reply({ status: "allow" });
    const account = calls.auditFields(principal, pick.account);
    if (pick.status !== "connected") return deny("needs_reconnect", account);

    const built = isApiConnector(server.transport)
      ? await prepareApiConnectorCall(tx, {
          serverId: server.id,
          accountId: grant.accountId,
          toolName: tool.name,
          args: call.arguments,
        })
      : null;
    if (built && !built.ok)
      return deny(built.reason === "arguments_invalid" ? "invalid" : "not_available", account);
    const api = built?.prepared;
    const readOnly = !changes(row, api?.tool.readOnly ?? isReadOnly(row));
    // A page other people wrote or filled can ask for what they want, so the rules for outside content hold.
    const tainted = (await strangers(tx, appId, actor.userId)).data;
    const verdict = (
      await verdictsFor(
        tx,
        { ...people, tainted, permissionMode: "default" },
        [{ name: tool.openclawName, readOnly }],
        [],
      )
    ).get(tool.openclawName);
    if (verdict !== "run" && verdict !== "ask") return deny("approval_needed", account);
    if (verdict === "ask") {
      const rule = await sharedRuleAsking(tx, people, tool.openclawName, tainted);
      if (rule && (rule.approverKind !== "requester" || rule.quorumRules?.length))
        return deny("approval_needed", account);
      if (!showable(call.arguments)) return deny("too_long", account);
      let hash: string;
      try {
        hash = canonicalHash({
          v: 1,
          appId,
          userId: actor.userId,
          serverId: server.id,
          accountId: grant.accountId,
          tool: tool.name,
          arguments: call.arguments,
          api: api?.versionSha256 ?? null,
        });
      } catch (error) {
        if (!(error instanceof CanonicalHashError)) throw error;
        return deny("invalid", account);
      }
      if (call.confirm !== hash)
        return reply({
          status: "confirm",
          confirm: {
            hash,
            service: server.name,
            action: titleOf(row),
            account: pick.account.label,
            ...whatIsSent(call.arguments),
          },
        });
    }
    return { key: pick.key, row, api, readOnly, account };
  });
  if ("status" in decided) return decided;

  const { row, readOnly, account, api } = decided;
  const { server, tool } = row;
  const result = await calls.execute({
    key: decided.key,
    server,
    tool: tool.name,
    arguments: call.arguments,
    fixed: null,
    api,
  });
  const response = responseOf(result, { readOnly, address: server.url });
  await core.db.withTenant(tenant, async (tx) => {
    // The page may put what it read into its rows, so an agent that reads them has read outside content. Rows of
    // anybody but the owner say so by themselves, and a viewer writes none.
    if (result.kind === "answer")
      await tx
        .update(apps)
        .set({ outsideData: true })
        .where(and(eq(apps.id, appId), eq(apps.outsideData, false)));
    await record(
      tx,
      tool.openclawName,
      response.status === "ok"
        ? { result: "success", code: response.isError ? "service_error" : null }
        : response.status === "refused"
          ? { result: "denied", code: response.code }
          : { result: "error", code: response.status },
      { account, durationMs: result.durationMs, apiAudit: result.apiAudit },
    );
    if (result.sent) await touchCredential(tx, decided.key);
  });
  if (response.status === "ok")
    return reply({
      status: "ok",
      text: response.content,
      truncated: response.truncated,
      isError: response.isError,
    });
  if (response.status !== "refused") return refused("unknown");
  return response.code === "needs_reconnect" || response.code === "not_connected"
    ? refused("needs_reconnect")
    : reply({ status: "refused", code: response.code, message: response.message });
}

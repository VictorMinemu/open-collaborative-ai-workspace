import {
  API_CONNECTOR_LIMITS,
  API_DRAFT_LIMITS,
  ApiConnectorDefinition,
  ApiScanFinding,
  ApiScanWarningCode,
  type ApiSchemaField,
  type ApiTool,
  apiInputLimits,
  apiPathPlaceholders,
  ConnectApiPreview,
  canonicalJson,
  hasInvisible,
  isApiWrite,
  revealInvisible,
  sameApiSignIn,
} from "@ocw/contracts";
import {
  apiConnectorVersions,
  connectorAccounts,
  connectRequests,
  apiConnectorDrafts as drafts,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, count, desc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, HttpError } from "../../lib/errors";
import { accountEntryFor } from "./account-store";
import { apiHostResolves } from "./api-host";
import { apiKeyCheck } from "./api-run";
import {
  checkApiDefinition,
  checkApiEdit,
  latestApiVersion,
  mayEditApiConnector,
  refusedDefinition,
} from "./api-versions";
import { nameRestricted, ruleRowsOf } from "./catalog-rules";
import { askerCatalog } from "./connect-api";
import { proposalDepsOf } from "./proposals";

type Draft = typeof drafts.$inferSelect;
type Input = {
  eventId: string;
  agentId: string | null;
  conversationId: string;
  connectRequestId: string | null;
  createRequest?: ((tx: Tx) => Promise<string>) | undefined;
  serverId?: string | null | undefined;
  baseVersionId?: string | null | undefined;
  definition: unknown;
  source: Draft["source"];
  outsideContent: boolean;
};
const labels = {
  api_key_header: "header_key",
  api_key_query: "query_key",
  bearer: "bearer",
  basic: "basic",
  oauth_company_app: "company_sign_in",
} as const;

/** Where the sign-in of this connection sends a credential. A model proposed it: each is checked and shown. */
const signInUrls = ({ auth }: ApiConnectorDefinition): URL[] =>
  auth.kind === "oauth_company_app"
    ? [auth.authorizationUrl, auth.tokenUrl].flatMap((url) => (url ? [new URL(url)] : []))
    : [];

const scopesOf = ({ auth }: ApiConnectorDefinition) => (auth.kind === "oauth_company_app" ? auth.scopes : []);

/** A model's words as the card shows them: what hides or reorders text is spelled out, and a cut is seen. */
function shown(text: string): string {
  const all = revealInvisible(text.replace(/\p{Cc}/gu, " "));
  if (all.length <= 120) return all;
  return `${all.slice(0, 100)}… +${all.length - 100}`.toWellFormed();
}

/** What a call may put in the address, with what limits it: "status: open | closed", "op: /^purge$/", "page". */
function inputLine(name: string, field: ApiSchemaField | undefined): string {
  const limits = apiInputLimits(field).map(shown);
  let line = name;
  for (const [at, limit] of limits.entries()) {
    const next = `${line}${at === 0 ? ":" : " |"} ${limit}`;
    // Never cut in silence: what does not fit is counted.
    if (next.length > 200) return `${line} | +${limits.length - at}`;
    line = next;
  }
  return line;
}

export function apiPreviewOf(
  definition: ApiConnectorDefinition,
  {
    service,
    outsideContent,
    sourceHost,
    total,
    scopeNotes = {},
    newScopes = [],
    warnings,
  }: {
    service: string;
    outsideContent: boolean;
    sourceHost?: string | null | undefined;
    total?: number | undefined;
    scopeNotes?: Record<string, string> | undefined;
    newScopes?: readonly string[] | undefined;
    warnings: readonly ApiScanWarningCode[];
  },
): ConnectApiPreview {
  const base = new URL(definition.baseUrl);
  const check = apiKeyCheck(definition)?.tool;
  const { auth } = definition;
  const keyIn =
    auth.kind === "api_key_header" ? auth.header : auth.kind === "api_key_query" ? `?${auth.param}=` : null;
  const signInAt = [...new Set(signInUrls(definition).map((url) => url.hostname + url.pathname))];
  // What buildApiRequest sends, with placeholders for the values of a call. Never shortened: one that is too long to
  // be shown is refused, since it is too long to be called.
  const prefix = base.pathname.replace(/\/$/u, "");
  const query = new URLSearchParams(
    definition.fixedQuery.map((q): [string, string] => [q.name, q.value]),
  ).toString();
  const sentBy = (tool: ApiTool) => {
    const headers = [...definition.fixedHeaders, ...(tool.headers ?? [])].map((h) => `${h.name}: ${h.value}`);
    const inputs = [...apiPathPlaceholders(tool.pathTemplate), ...tool.query].map((name) =>
      inputLine(name, tool.inputSchema.properties[name]),
    );
    const path = prefix + tool.pathTemplate + (query && `?${query}`);
    if (base.origin.length + path.length > API_CONNECTOR_LIMITS.urlChars) refusedDefinition("too_large");
    return {
      title: shown(tool.title ?? tool.name),
      path,
      ...(headers.length > 0 ? { headers } : {}),
      ...(inputs.length > 0 ? { inputs } : {}),
    };
  };
  // It is called without inputs.
  const keyCheckOf = ({ inputs: _, ...sent }: ReturnType<typeof sentBy>) => sent;
  const preview = ConnectApiPreview.safeParse({
    service,
    host: base.hostname,
    ...(prefix ? { basePath: prefix } : {}),
    ...(signInAt.length > 0 ? { signInAt } : {}),
    auth: labels[definition.auth.kind],
    ...(auth.kind === "oauth_company_app"
      ? {
          // The name is what is sent: never cut.
          permissions: auth.scopes.map((name) => ({
            name: revealInvisible(name.replace(/\p{Cc}/gu, " ")),
            ...(Object.hasOwn(scopeNotes, name) ? { note: shown(scopeNotes[name] ?? "") } : {}),
            ...(newScopes.includes(name) ? { added: true as const } : {}),
          })),
        }
      : {}),
    ...(keyIn ? { keyIn } : {}),
    actions: definition.tools.map((tool) => ({
      ...sentBy(tool),
      method: tool.method,
      changesData: isApiWrite(tool),
    })),
    ...(check ? { keyCheck: keyCheckOf(sentBy(check)) } : {}),
    outsideContent,
    ...(sourceHost ? { sourceHost } : {}),
    // Said on the card only when something is missing: "150 of 166".
    ...(total !== undefined && total > definition.tools.length ? { total } : {}),
    warnings: [...new Set(warnings)],
  });
  if (!preview.success) refusedDefinition("schema_unsupported");
  return preview.data;
}

function previewOfRow(row: Draft) {
  const payload = ApiConnectorDefinition.parse(row.payload);
  const scan = ApiScanFinding.array().parse(row.scan);
  const warnings = scan.filter((f) => f.severity === "warn").map((f) => ApiScanWarningCode.parse(f.code));
  const preview = apiPreviewOf(payload, {
    service: payload.name,
    outsideContent: row.outsideContent,
    sourceHost: row.source.host,
    total: row.source.total,
    scopeNotes: row.source.scopeNotes,
    newScopes: row.source.newScopes,
    warnings,
  });
  return { ...row, payload, scan, preview };
}

export async function loadApiDraft(tx: Tx, id: string) {
  const [row] = await tx.select().from(drafts).where(eq(drafts.id, id));
  return row ? previewOfRow(row) : null;
}

/** The edit of this connection its person has not answered yet, in this chat: what is added next goes with it. */
export async function pendingApiEdit(
  tx: Tx,
  {
    serverId,
    baseVersionId,
    conversationId,
  }: { serverId: string; baseVersionId: string; conversationId: string },
) {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const [row] = await tx
    .select({ draft: drafts })
    .from(drafts)
    .innerJoin(connectRequests, eq(connectRequests.id, drafts.connectRequestId))
    .where(
      and(
        eq(drafts.ownerUserId, userId),
        eq(drafts.serverId, serverId),
        eq(drafts.baseVersionId, baseVersionId),
        eq(drafts.conversationId, conversationId),
        eq(drafts.state, "staged"),
        gt(drafts.expiresAt, sql`now()`),
        eq(connectRequests.state, "idle"),
        gt(connectRequests.expiresAt, sql`now()`),
        sql`${connectRequests.candidate}->>'apiDraftId' = ${drafts.id}::text`,
      ),
    )
    .orderBy(desc(drafts.createdAt))
    .limit(1);
  return row ? previewOfRow(row.draft) : null;
}

export async function closeApiDraft(tx: Tx, id: string, state: "saved" | "superseded") {
  const [closed] = await tx
    .update(drafts)
    .set({ state, decidedAt: sql`now()` })
    .where(and(eq(drafts.id, id), eq(drafts.state, "staged"), gt(drafts.expiresAt, sql`now()`)))
    .returning({ id: drafts.id });
  if (!closed) throw conflict("This draft is no longer available.", "edit_conflict");
}

/** The shared version gate runs the scan and static host checks first. DNS is never resolved while holding a lock. */
export async function verifyApiDefinition(core: Core, value: unknown) {
  const checked = checkApiDefinition(core, value);
  const { definition } = checked;
  const urls = [new URL(definition.baseUrl), ...signInUrls(definition)];
  for (const host of new Set(urls.map((url) => url.hostname))) {
    const failure = await apiHostResolves(core, host);
    if (failure) refusedDefinition(failure);
  }
  return checked;
}

export async function apiEditAccounts(tx: Tx, serverId: string, core: Core) {
  const { userId } = tenantOf(tx);
  if (!userId) throw new HttpError(403, "not_editor", "Missing editor.");
  const { perms } = proposalDepsOf(core);
  const rows = await tx
    .select({ id: connectorAccounts.id })
    .from(connectorAccounts)
    .where(eq(connectorAccounts.serverId, serverId))
    .orderBy(connectorAccounts.id);
  const own: string[] = [];
  const managed: Array<{ accountId: string; label: string; audienceLabel: string }> = [];
  for (const { id } of rows) {
    const entry = await accountEntryFor(tx, perms, userId, id);
    if (!entry?.canManage) continue;
    const audience = entry.audience;
    if (audience.kind === "owner") {
      own.push(id);
      continue;
    }
    const name =
      audience.kind === "units"
        ? audience.units?.map((t) => t.name).join(", ")
        : audience.kind === "people"
          ? audience.people?.map((t) => t.name).join(", ")
          : audience.kind === "bot"
            ? audience.name
            : "Company";
    managed.push({ accountId: id, label: entry.label, audienceLabel: (name || audience.kind).slice(0, 512) });
  }
  return { own, managed };
}

export async function apiEditPreviewOf(
  tx: Tx,
  draft: ReturnType<typeof previewOfRow>,
  { editorUserId }: { editorUserId: string },
  core: Core,
) {
  const { serverId, baseVersionId } = draft;
  if (
    !serverId ||
    !baseVersionId ||
    draft.ownerUserId !== editorUserId ||
    !(await mayEditApiConnector(tx, { userId: editorUserId, serverId }, core))
  )
    throw new HttpError(422, "not_editor", "Cannot edit this connection.");
  const [base] = await tx
    .select({ definition: apiConnectorVersions.definition })
    .from(apiConnectorVersions)
    .where(and(eq(apiConnectorVersions.id, baseVersionId), eq(apiConnectorVersions.serverId, serverId)));
  if (!base) throw conflict("The connection changed.", "edit_conflict");
  const before = ApiConnectorDefinition.parse(base.definition);
  const { own, managed } = await apiEditAccounts(tx, serverId, core);
  // Keys that are already saved follow the connection, each from the version its account is on: the card says when that
  // takes one somewhere else.
  const ids = [...own, ...managed.map((a) => a.accountId)];
  const pinned = ids.length
    ? await tx
        .selectDistinct({ id: apiConnectorVersions.id, definition: apiConnectorVersions.definition })
        .from(connectorAccounts)
        .innerJoin(apiConnectorVersions, eq(apiConnectorVersions.id, connectorAccounts.apiVersionId))
        .where(and(eq(connectorAccounts.serverId, serverId), inArray(connectorAccounts.id, ids)))
    : [];
  const old = [before, ...pinned.map((v) => ApiConnectorDefinition.parse(v.definition))];
  const addressOf = ({ baseUrl }: ApiConnectorDefinition) => {
    const { hostname, pathname } = new URL(baseUrl);
    return hostname + pathname.replace(/\/$/u, "");
  };
  const now = addressOf(draft.payload);
  const addressesBefore = [...new Set(old.map(addressOf))].filter((address) => address !== now);
  const keyMoves = old.some((d) => canonicalJson(d.auth) !== canonicalJson(draft.payload.auth));
  const changes = {
    ...apiToolChanges(before, draft.payload),
    ...(addressesBefore.length > 0 ? { addressesBefore: addressesBefore.slice(0, 20) } : {}),
    ...(keyMoves ? { keyMoves: true as const } : {}),
  };
  // The card starts with what this version brings, among everything the connection will have.
  const actions = draft.preview.actions.map((action, at) => {
    const name = draft.payload.tools[at]?.name ?? "";
    const change = changes.added.includes(name) ? "added" : changes.changed.includes(name) ? "changed" : null;
    return change ? { ...action, change } : action;
  });
  const accounts = { own: own.length, managed };
  return ConnectApiPreview.parse({ ...draft.preview, actions, changes, accounts });
}

export function apiToolChanges(base: ApiConnectorDefinition, next: ApiConnectorDefinition) {
  const defaults = ({ baseUrl, auth, fixedHeaders, fixedQuery }: ApiConnectorDefinition) =>
    canonicalJson({ baseUrl, auth, fixedHeaders, fixedQuery });
  const allChanged = defaults(base) !== defaults(next);
  const map = (d: ApiConnectorDefinition) => new Map(d.tools.map((t) => [t.name, canonicalJson(t)]));
  const before = map(base);
  const after = map(next);
  return {
    added: [...after.keys()].filter((k) => !before.has(k)),
    removed: [...before.keys()].filter((k) => !after.has(k)),
    changed: [...after.keys()].filter((k) => before.has(k) && (allChanged || before.get(k) !== after.get(k))),
  };
}

export async function stageApiDraft(
  core: Core,
  ctx: { organizationId: string; userId: string },
  input: Input,
) {
  const serverId = input.serverId ?? null;
  // Refuse a different origin before resolving any model-chosen destination.
  const baseVersionId = serverId
    ? await core.db.withTenant(ctx, async (tx) => {
        if (!(await mayEditApiConnector(tx, { serverId, userId: ctx.userId }, core)))
          throw new HttpError(422, "not_editor", "Cannot edit this connection.");
        const base = await latestApiVersion(tx, serverId);
        if (!base || (input.baseVersionId && input.baseVersionId !== base.id))
          throw conflict("The connection changed.", "edit_conflict");
        checkApiEdit(base.definition, checkApiDefinition(core, input.definition).definition);
        return base.id;
      })
    : null;
  // A new connection has the name its card says, the person's own word for it, never one from the document: it is the
  // name their colleagues will find it by.
  const requestId = serverId ? null : input.connectRequestId;
  const named = requestId
    ? await core.db.withTenant(ctx, async (tx) => {
        const [request] = await tx
          .select({ name: connectRequests.service })
          .from(connectRequests)
          .where(eq(connectRequests.id, requestId));
        if (!request) return null;
        if (hasInvisible(request.name)) refusedDefinition("invisible_unicode");
        // The name it came with still counts: a service an admin restricted is not reached under another word.
        const { name } = Object(input.definition);
        if (
          typeof name === "string" &&
          nameRestricted(ruleRowsOf(await askerCatalog(tx, ctx.userId)), [name])
        )
          refusedDefinition("name_restricted");
        // A correction written by the agent is still a part of the document that an earlier draft read.
        const [earlier] = await tx
          .select({ source: drafts.source, payload: drafts.payload, eventId: drafts.eventId })
          .from(drafts)
          .where(and(eq(drafts.connectRequestId, requestId), eq(drafts.ownerUserId, ctx.userId)))
          .orderBy(desc(drafts.createdAt))
          .limit(1);
        return { name: request.name, earlier };
      })
    : null;
  const earlier = named?.earlier;
  const total = input.source.total ?? earlier?.source.total;
  const read = input.source.read ?? earlier?.source.read;
  const { definition, scan } = await verifyApiDefinition(
    core,
    named ? { ...Object(input.definition), name: named.name } : input.definition,
  );
  const draftSha256 = sha256Hex(canonicalJson(definition));
  const scopes = scopesOf(definition);
  // What a permission was said to be stays: a later document does not rename one the person may have read.
  // Only at the same servers: elsewhere the same name is another permission, and nothing about it was said or asked.
  const last = earlier && ApiConnectorDefinition.parse(earlier.payload);
  const known =
    last &&
    sameApiSignIn(last.auth, definition.auth) &&
    new URL(last.baseUrl).origin === new URL(definition.baseUrl).origin;
  const words = { ...input.source.scopeNotes, ...(known ? earlier?.source.scopeNotes : {}) };
  const scopeNotes = Object.fromEntries(Object.entries(words).filter(([name]) => scopes.includes(name)));
  // New is what the card did not ask for when this turn began.
  const before = last && (known ? scopesOf(last) : []);
  const sameTurn = earlier?.eventId === input.eventId ? (earlier.source.newScopes ?? []) : [];
  const newScopes = before ? scopes.filter((s) => !before.includes(s) || sameTurn.includes(s)) : [];
  return core.db.withTenant(ctx, async (tx) => {
    const { organizationId, userId } = tenantOf(tx);
    if (!userId) throw new Error("Missing draft owner");
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${"api-draft:" + organizationId + ":" + userId},0))`,
    );
    const owner = eq(drafts.ownerUserId, userId);
    await tx.delete(drafts).where(and(owner, lte(drafts.expiresAt, sql`now()`)));
    const previous = await tx
      .select()
      .from(drafts)
      .where(and(owner, eq(drafts.eventId, input.eventId)));
    const same = previous.find(
      (d) =>
        d.draftSha256 === draftSha256 &&
        d.serverId === serverId &&
        d.baseVersionId === baseVersionId &&
        (d.connectRequestId === input.connectRequestId ||
          (serverId && input.connectRequestId === null && input.createRequest && d.connectRequestId)),
    );
    const preview = async (row: Draft) => {
      const draft = previewOfRow(row);
      if (!serverId) return draft.preview;
      if ((await latestApiVersion(tx, serverId))?.id !== baseVersionId)
        throw conflict("The connection changed.", "edit_conflict");
      return apiEditPreviewOf(tx, draft, { editorUserId: userId }, core);
    };
    if (same) return { status: "same_draft" as const, draftId: same.id, preview: await preview(same) };
    if (previous.length >= API_DRAFT_LIMITS.stagedPerTurn)
      throw new HttpError(422, "api_draft_turn_limit", "No more drafts are allowed in this turn.");
    const [day] = await tx
      .select({ total: count() })
      .from(drafts)
      .where(and(owner, gt(drafts.createdAt, sql`now()-interval '24 hours'`)));
    if ((day?.total ?? 0) >= API_DRAFT_LIMITS.perDay)
      throw new HttpError(422, "api_draft_daily_limit", "The daily draft limit was reached.");
    const [row] = await tx
      .insert(drafts)
      .values({
        organizationId,
        ownerUserId: userId,
        agentId: input.agentId,
        conversationId: input.conversationId,
        eventId: input.eventId,
        connectRequestId:
          input.connectRequestId ?? (serverId ? await input.createRequest?.(tx) : null) ?? null,
        serverId,
        baseVersionId,
        source: {
          kind: input.source.kind,
          host: input.source.host,
          ...(total !== undefined ? { total } : {}),
          ...(read !== undefined ? { read } : {}),
          ...(Object.keys(scopeNotes).length > 0 ? { scopeNotes } : {}),
          ...(newScopes.length > 0 ? { newScopes } : {}),
        },
        outsideContent: input.outsideContent,
        scan,
        payload: definition,
        draftSha256,
        expiresAt: sql`now()+make_interval(days=>${API_DRAFT_LIMITS.draftTtlDays})`,
      })
      .returning();
    if (!row) throw new Error("Failed to stage an API draft");
    // The agent names the read that tries the key; when it named none and there is one, it is told.
    const keyUntried =
      !apiKeyCheck(definition) && definition.tools.some((t) => t.readOnly && !t.inputSchema.required.length);
    return { status: "staged" as const, draftId: row.id, preview: await preview(row), keyUntried };
  });
}

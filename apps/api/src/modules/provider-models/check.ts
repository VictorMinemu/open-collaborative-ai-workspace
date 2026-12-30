import { randomInt, randomUUID } from "node:crypto";
import {
  AgentChannelEventTypes,
  type AgentChannelSubscriptionModels,
  catalogEntry,
  cellTopic,
  EventTypes,
  isConversationModel,
  type ModelCheckError,
  type ModelFacts,
  ModelsCheckEvent,
  modelLine,
  NO_FACTS,
  type ProviderModel,
} from "@ocw/contracts";
import { accountPoolAccounts, aiChatPolicies, modelProviders, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { MissingSecretError } from "../../lib/secret-store";
import { listPoolAccounts, loadPoolPolicy, openPoolToken, servesConsumer } from "../account-pool";
import { ANTHROPIC_PROBE_VERSION, ANTHROPIC_UPSTREAM, anthropicProbeHeaders } from "../model-proxy";
import {
  CheckFailed,
  codexVersion,
  fetchAnthropic,
  fetchList,
  type ListRequest,
  loadCatalogue,
} from "./fetch";
import { mergeModels } from "./merge";
import { catalogueKey, type Described, fillFacts, type Listed, parseOpenAI, parseOpenRouter } from "./parse";
import {
  type CheckedProvider,
  claudePoolModelIds,
  isCheckedProvider,
  type ListRow,
  loadLists,
  lockList,
  modelsOf,
  saveList,
} from "./store";

/**
 * The daily check (ADR-0187): what each provider of an organization has today. It only reads lists; what changes is what
 * is offered, never the model of a bot, a chat or an automation.
 */

export interface ModelCheckPorts {
  /** The cell reads its configuration again (the agent module's; injected, so neither imports the other). */
  notifyCell(core: Core, tx: Tx): Promise<void>;
}

/** Every 6 hours, so a provider that was down is asked again the same day; a good list rests for 20 hours. */
export const MODEL_CHECK_CRON = "17 */6 * * *";
const REST_MS = 20 * 3_600_000;
const JITTER_MS = 30 * 60_000;
const ORG_LIMIT = 1000;
const ANSWER_MS = 6 * 3_600_000;

type ProviderRow = typeof modelProviders.$inferSelect;

/** One provider to ask, with its credential in memory only. */
type Target = { provider: CheckedProvider } & (
  | { via: "http"; request: ListRequest; metered: boolean }
  | { via: "cell"; profileIds: string[]; unanswered: boolean }
);

const base = (row: ProviderRow | undefined, provider: "anthropic" | "openai" | "openrouter") =>
  (row?.baseUrl || catalogEntry(provider)?.defaultBaseUrl || "").replace(/\/+$/u, "");

async function keyOf(core: Core, tx: Tx, row: ProviderRow | undefined): Promise<string | null> {
  if (!row?.enabled || !row.secretRef) return null;
  try {
    return await core.secrets.resolve(tx, row.secretRef);
  } catch (err) {
    if (err instanceof MissingSecretError) return null;
    throw err;
  }
}

/** The first Claude account of the pool that serves bots. */
async function poolToken(core: Core, tx: Tx): Promise<string | null> {
  const { scope } = await loadPoolPolicy(tx, "claude");
  if (scope === "work_zone") return null;
  for (const account of await listPoolAccounts(tx, "claude")) {
    if (account.kind !== "token" || !servesConsumer(account, { consumer: "bots", deviceId: null, scope }))
      continue;
    const token = await openPoolToken(tx, core.secrets, account);
    if (token) return token;
  }
  return null;
}

/** What there is to ask, decided in the organization's own transaction. A provider that is off is never asked. */
async function targetsOf(
  core: Core,
  tx: Tx,
  opts: { only?: CheckedProvider | undefined; now: Date },
): Promise<Target[]> {
  const rows = new Map((await tx.select().from(modelProviders)).map((r) => [r.provider, r]));
  const lists = await loadLists(tx);
  const due = (p: CheckedProvider) => {
    if (opts.only) return opts.only === p;
    const last = lists.get(p)?.lastOkAt;
    return !last || opts.now.getTime() - new Date(last).getTime() >= REST_MS;
  };
  const out: Target[] = [];

  if (due("anthropic")) {
    const row = rows.get("anthropic");
    const key = await keyOf(core, tx, row);
    const token = key ? null : await poolToken(core, tx);
    if (key) {
      out.push({
        provider: "anthropic",
        via: "http",
        metered: true,
        request: {
          url: `${base(row, "anthropic")}/v1/models`,
          own: !!row?.baseUrl,
          headers: new Headers({ "x-api-key": key, "anthropic-version": ANTHROPIC_PROBE_VERSION }),
        },
      });
    } else if (token) {
      // A pool account is only ever sent to Anthropic's own host, as the model proxy does: the address in Settings
      // belongs to the organization's key.
      const upstream = core.env.OCW_MODEL_PROXY_ANTHROPIC_BASE_URL ?? ANTHROPIC_UPSTREAM;
      out.push({
        provider: "anthropic",
        via: "http",
        metered: false,
        request: {
          url: `${upstream.replace(/\/+$/u, "")}/v1/models`,
          own: false,
          headers: anthropicProbeHeaders(token),
        },
      });
    }
  }
  for (const provider of ["openai", "openrouter"] as const) {
    if (!due(provider)) continue;
    const row = rows.get(provider);
    const key = await keyOf(core, tx, row);
    if (!key) continue;
    out.push({
      provider,
      via: "http",
      metered: true,
      request: {
        url: `${base(row, provider)}/models`,
        own: !!row?.baseUrl,
        headers: new Headers({ authorization: `Bearer ${key}` }),
      },
    });
  }
  const plan = rows.get("openai-codex");
  if (due("openai-codex") && plan?.enabled && plan.account) {
    const profiles = await tx
      .select({ id: accountPoolAccounts.cellProfileId, enabled: accountPoolAccounts.enabled })
      .from(accountPoolAccounts)
      .where(and(eq(accountPoolAccounts.kind, "cell_profile"), isNull(accountPoolAccounts.removedAt)));
    out.push({
      provider: "openai-codex",
      via: "cell",
      profileIds: profiles.flatMap((p) => (p.enabled && p.id ? [p.id] : [])),
      unanswered: !!lists.get("openai-codex")?.requestId,
    });
  }
  return out;
}

export interface CheckOutcome {
  provider: CheckedProvider;
  /** Null for a good list, and for a question the bots' runtime still has to answer. */
  error: ModelCheckError | null;
  added: string[];
}

/**
 * Checks one organization. Without `only`, every provider whose list is older than 20 hours. Networks are never awaited
 * inside a transaction, and one provider that fails leaves its list, and the others, as they were.
 */
export async function checkOrganization(
  core: Core,
  ports: ModelCheckPorts,
  organizationId: string,
  opts: { only?: CheckedProvider; now?: Date } = {},
): Promise<CheckOutcome[]> {
  const now = opts.now ?? new Date();
  const ctx = { organizationId, userId: null };
  const targets = await core.db.withTenant(ctx, (tx) => targetsOf(core, tx, { only: opts.only, now }));
  if (targets.length === 0) return [];
  const catalogue = targets.some((t) => t.via === "http") ? await loadCatalogue(core, now) : null;

  return Promise.all(
    targets.map(async (target): Promise<CheckOutcome> => {
      const { provider } = target;
      if (target.via === "cell") {
        const clientVersion = await codexVersion(core);
        await core.db.withTenant(ctx, (tx) =>
          askCell(core, tx, organizationId, { ...target, clientVersion, now }),
        );
        return { provider, error: target.unanswered ? "runtime_silent" : null, added: [] };
      }
      let listed: Listed[];
      try {
        listed = await listFrom(core, provider, target.request, catalogue);
      } catch (err) {
        const error = err instanceof CheckFailed ? err.code : "unreachable";
        await core.db.withTenant(ctx, (tx) => recordFailure(core, tx, provider, error, now));
        return { provider, error, added: [] };
      }
      const added = await core.db.withTenant(ctx, (tx) =>
        applyList(core, tx, ports, provider, listed, { now, metered: target.metered }),
      );
      return { provider, error: null, added };
    }),
  );
}

async function listFrom(
  core: Core,
  provider: CheckedProvider,
  request: ListRequest,
  catalogue: Record<string, Described> | null,
): Promise<Listed[]> {
  if (provider === "openrouter") return fetchList(core, request, parseOpenRouter);
  if (provider === "openai") return fetchList(core, request, (json) => parseOpenAI(json, catalogue));
  const models = await fetchAnthropic(core, request);
  return models.map((m) => ({
    ...m,
    facts: fillFacts(m.facts, catalogue?.[catalogueKey("anthropic", m.id)]?.facts),
  }));
}

/** The last good list stays; only the try and its reason are written. */
async function recordFailure(
  core: Core,
  tx: Tx,
  provider: CheckedProvider,
  error: ModelCheckError,
  now: Date,
): Promise<void> {
  await saveList(tx, provider, { lastTryAt: now.toISOString(), error });
  await announce(core, tx, provider);
}

async function announce(core: Core, tx: Tx, provider: CheckedProvider): Promise<void> {
  const { organizationId } = tenantOf(tx);
  await core.realtime.appendEvent(tx, `org:${organizationId}`, EventTypes.modelProvidersUpdated, {
    provider,
  });
}

/** What the cell is told about a model; a change of it has to reach the cell. */
const cellFacts = ({ image, contextWindow, maxOutputTokens, efforts, adaptiveThinking }: ModelFacts) =>
  JSON.stringify([image, contextWindow, maxOutputTokens, efforts, adaptiveThinking]);

/**
 * Merges a good list and turns the new models on. The list row is locked first, as an administrator's save does, so the
 * two never undo each other.
 */
export async function applyList(
  core: Core,
  tx: Tx,
  ports: ModelCheckPorts,
  provider: CheckedProvider,
  listed: readonly Listed[],
  opts: { now: Date; metered: boolean },
): Promise<string[]> {
  const list = await lockList(tx, provider);
  const prev = modelsOf(list);
  const [row] = await tx
    .select()
    .from(modelProviders)
    .where(eq(modelProviders.provider, provider))
    .for("update");
  const allowed = provider === "anthropic" ? claudePoolModelIds(row, prev) : (row?.allowedModels ?? []);
  const { models, added } = mergeModels(prev, listed, {
    provider,
    now: opts.now,
    allowed,
    autoAdd: list?.autoAdd ?? true,
    needsPrice: opts.metered && (await capsDailyCost(tx)),
  });
  const at = opts.now.toISOString();
  await saveList(tx, provider, { models, lastOkAt: at, lastTryAt: at, error: null, requestId: null });

  if (added.length > 0) {
    // Without a row (Claude through the account pool alone) the list itself says what is on.
    if (row) {
      await tx
        .update(modelProviders)
        .set({ allowedModels: [...allowed, ...added], updatedAt: at })
        .where(eq(modelProviders.id, row.id));
    }
    await core.audit.record(tx, {
      action: "model_provider.models_added",
      actorKind: "system",
      resourceType: "model_provider",
      resourceId: row?.id ?? null,
      metadata: { provider, models: added },
    });
  }
  const on = new Set([...allowed, ...added]);
  const facts = (of: readonly ProviderModel[]) =>
    of
      .flatMap((m) => (on.has(m.id) ? [`${m.id} ${cellFacts(m.facts)}`] : []))
      .sort()
      .join("\n");
  if (added.length > 0 || facts(prev) !== facts(models)) await ports.notifyCell(core, tx);
  await announce(core, tx, provider);
  return added;
}

/** The company caps what its keys cost a day: a model without a price would escape that cap. */
async function capsDailyCost(tx: Tx): Promise<boolean> {
  const [policy] = await tx.select().from(aiChatPolicies).limit(1);
  return !!policy?.orgKeysEnabled && policy.orgKeyDailyCostMicros !== null;
}

// ---------------------------------------------------------------- ChatGPT plan: the bots' runtime asks

async function askCell(
  core: Core,
  tx: Tx,
  organizationId: string,
  p: { profileIds: string[]; unanswered: boolean; clientVersion: string; now: Date },
): Promise<void> {
  const requestId = randomUUID();
  await saveList(tx, "openai-codex", {
    requestId,
    lastTryAt: p.now.toISOString(),
    ...(p.unanswered ? { error: "runtime_silent" } : {}),
  });
  const payload = ModelsCheckEvent.omit({ seq: true }).parse({
    type: AgentChannelEventTypes.modelsCheck,
    organizationId,
    cellId: organizationId,
    requestId,
    startBefore: new Date(p.now.getTime() + ANSWER_MS).toISOString(),
    profileIds: p.profileIds.slice(0, 20),
    clientVersion: p.clientVersion,
  });
  await core.realtime.appendEvent(tx, cellTopic(organizationId), AgentChannelEventTypes.modelsCheck, payload);
}

/** The cell's answer. Only the question that is open counts; `false` for any other. */
export async function applySubscriptionModels(
  core: Core,
  ports: ModelCheckPorts,
  organizationId: string,
  report: AgentChannelSubscriptionModels,
  now = new Date(),
): Promise<boolean> {
  return core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const list: ListRow | undefined = await lockList(tx, "openai-codex");
    if (list?.requestId !== report.requestId) return false;
    const listed = report.ok ? report.models.flatMap(planModel) : [];
    if (!report.ok || listed.length === 0) {
      await saveList(tx, "openai-codex", { requestId: null });
      await recordFailure(core, tx, "openai-codex", report.ok ? "bad_answer" : report.error, now);
      return true;
    }
    await applyList(core, tx, ports, "openai-codex", listed, { now, metered: false });
    return true;
  });
}

function planModel(m: Extract<AgentChannelSubscriptionModels, { ok: true }>["models"][number]): Listed[] {
  // Everything a plan lists is for talking and working with tools; only the restricted ones are left out.
  if (!isConversationModel("openai-codex", m.id, { textOutputOnly: true, tools: true })) return [];
  return [
    {
      id: m.id,
      label: m.label,
      line: modelLine(m.id),
      releasedAt: null,
      retiresAt: null,
      status: "active",
      facts: { ...NO_FACTS, image: m.image, contextWindow: m.contextWindow, efforts: m.efforts },
    },
  ];
}

// ---------------------------------------------------------------- the job

/** One `provider_models.check` per organization with something due, spread over half an hour. */
export async function modelCheckTick(core: Core, now = new Date()): Promise<number> {
  const orgs = await core.db.pool.query<{ organization_id: string }>(
    "select organization_id from app.due_model_checks($1, $2)",
    [ORG_LIMIT, now.toISOString()],
  );
  let queued = 0;
  for (const { organization_id: organizationId } of orgs.rows) {
    try {
      const id = await core.db.withTenant({ organizationId, userId: null }, (tx) =>
        core.jobs.sendInTx(
          tx,
          "provider_models.check",
          { organizationId },
          {
            singletonKey: `provider_models.check:${organizationId}`,
            singletonSeconds: 3600,
            startAfter: new Date(now.getTime() + randomInt(JITTER_MS)),
          },
        ),
      );
      if (id) queued++;
    } catch (err) {
      core.log.warn({ organizationId, err: { name: (err as Error)?.name } }, "a model check was not queued");
    }
  }
  return queued;
}

/** A provider was connected, or its key replaced: ask it now instead of at the next tick. */
export async function queueModelCheck(core: Core, tx: Tx, provider: string): Promise<void> {
  if (!isCheckedProvider(provider)) return;
  const { organizationId } = tenantOf(tx);
  await saveList(tx, provider, { lastOkAt: null, requestId: null });
  await core.jobs.sendInTx(tx, "provider_models.check", { organizationId });
}

export function registerModelCheckJobs(core: Core, ports: ModelCheckPorts): void {
  core.jobs.schedule("provider_models.tick", MODEL_CHECK_CRON);
  core.jobs.work("provider_models.tick", async () => {
    await modelCheckTick(core);
  });
  core.jobs.work(
    "provider_models.check",
    async ({ organizationId }) => {
      const outcomes = await checkOrganization(core, ports, organizationId);
      if (outcomes.length > 0) core.log.info({ organizationId, outcomes }, "model check");
    },
    { localConcurrency: 2 },
  );
}

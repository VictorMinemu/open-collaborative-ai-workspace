import {
  catalogEntry,
  type DeclaredPrices,
  declaredPrice,
  type ModelCheck,
  type ModelFacts,
  type ModelProviderKind,
  modelCapabilities,
  modelLabel,
  modelLine,
  NO_FACTS,
  ProviderModel,
} from "@ocw/contracts";
import { providerModelLists, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";

export type ListRow = typeof providerModelLists.$inferSelect;
export type CheckedProvider = ListRow["provider"];
export const CHECKED_PROVIDERS = ["anthropic", "openai", "openrouter", "openai-codex"] as const;
export const isCheckedProvider = (p: string): p is CheckedProvider =>
  (CHECKED_PROVIDERS as readonly string[]).includes(p);

/** A stored list, entry by entry: one this version cannot read never hides the others. */
export function modelsOf(row: Pick<ListRow, "models"> | undefined): ProviderModel[] {
  return (row?.models ?? []).flatMap((raw) => {
    const parsed = ProviderModel.safeParse(raw);
    return parsed.success ? [parsed.data] : [];
  });
}

/** What is known about the models of the tx's organization, read once per use. */
export interface KnownModels {
  get(provider: string, modelId: string): ProviderModel | undefined;
  facts(provider: string, modelId: string): ModelFacts | null;
  /** Whether it reads images (`modelCapabilities`). */
  images(provider: string, modelId: string): boolean;
  /** The name the provider gives it, else a readable one. */
  label(provider: ModelProviderKind, modelId: string): string;
  /** Turned on by the check and not looked at yet. */
  isNew(provider: string, modelId: string): boolean;
  of(provider: string): ProviderModel[];
  /** Declared prices by `<provider>/<model>`. */
  prices(): DeclaredPrices;
}

export async function loadKnownModels(tx: Tx): Promise<KnownModels> {
  const rows = await tx.select().from(providerModelLists);
  const byRef = new Map<string, ProviderModel>();
  const byProvider = new Map<string, ProviderModel[]>();
  for (const row of rows) {
    const models = modelsOf(row);
    byProvider.set(row.provider, models);
    for (const m of models) byRef.set(`${row.provider}/${m.id}`, m);
  }
  const get = (provider: string, modelId: string) => byRef.get(`${provider}/${modelId}`);
  return {
    get,
    facts: (provider, modelId) => get(provider, modelId)?.facts ?? null,
    images: (provider, modelId) => modelCapabilities(provider, modelId, get(provider, modelId)?.facts).image,
    label: (provider, modelId) => get(provider, modelId)?.label ?? modelLabel(provider, modelId),
    isNew: (provider, modelId) => get(provider, modelId)?.state === "auto",
    of: (provider) => byProvider.get(provider) ?? [],
    prices: () =>
      Object.fromEntries(
        [...byRef].flatMap(([ref, m]) => {
          const price = declaredPrice(m.facts);
          return price ? [[ref, price]] : [];
        }),
      ),
  };
}

/** The declared facts of one model, without reading the whole list. */
export async function modelFactsOf(tx: Tx, provider: string, modelId: string): Promise<ModelFacts | null> {
  if (!isCheckedProvider(provider)) return null;
  const [row] = await tx
    .select({
      models: sql<
        unknown[]
      >`jsonb_path_query_array(${providerModelLists.models}, '$[*] ? (@.id == $id)', jsonb_build_object('id', ${modelId}::text))`,
    })
    .from(providerModelLists)
    .where(eq(providerModelLists.provider, provider));
  return modelsOf(row)[0]?.facts ?? null;
}

/** Whether a model of this organization reads images: declared, else its family (`modelCapabilities`). */
export async function readsImages(tx: Tx, provider: string, modelId: string): Promise<boolean> {
  return modelCapabilities(provider, modelId, await modelFactsOf(tx, provider, modelId)).image;
}

export async function loadLists(tx: Tx): Promise<Map<CheckedProvider, ListRow>> {
  return new Map((await tx.select().from(providerModelLists)).map((r) => [r.provider, r]));
}

export async function saveList(
  tx: Tx,
  provider: CheckedProvider,
  values: Partial<Omit<ListRow, "organizationId" | "provider">>,
): Promise<void> {
  const { organizationId } = tenantOf(tx);
  await tx
    .insert(providerModelLists)
    .values({ organizationId, provider, ...values })
    .onConflictDoUpdate({
      target: [providerModelLists.organizationId, providerModelLists.provider],
      set: values,
    });
}

/** The provider's list, locked, so a check and an administrator's save never undo each other. */
export async function lockList(tx: Tx, provider: CheckedProvider): Promise<ListRow | undefined> {
  const { organizationId } = tenantOf(tx);
  await tx.insert(providerModelLists).values({ organizationId, provider }).onConflictDoNothing();
  const [row] = await tx
    .select()
    .from(providerModelLists)
    .where(
      and(eq(providerModelLists.organizationId, organizationId), eq(providerModelLists.provider, provider)),
    )
    .for("update");
  return row;
}

/** The same lock by any provider name; one that is not checked has no list. */
export async function lockListOf(tx: Tx, provider: string): Promise<void> {
  if (isCheckedProvider(provider)) await lockList(tx, provider);
}

/**
 * An administrator saved the allowed models: what they left on is theirs now, what they took out stays out (it and the
 * next of its line). Runs in the transaction of the save.
 */
export async function recordChoice(
  tx: Tx,
  provider: string,
  before: readonly string[],
  after: readonly string[],
): Promise<void> {
  if (!isCheckedProvider(provider)) return;
  const row = await lockList(tx, provider);
  const models = modelsOf(row);
  const [was, is] = [new Set(before), new Set(after)];
  let changed = false;
  for (const m of models) {
    const state = is.has(m.id) ? "none" : was.has(m.id) ? "declined" : m.state;
    changed ||= state !== m.state;
    m.state = state;
  }
  // Before the first check nothing is stored yet, and what was just taken out must not come back with it.
  const now = new Date().toISOString();
  for (const id of was) {
    if (is.has(id) || models.some((m) => m.id === id)) continue;
    changed = true;
    models.push({
      id,
      label: null,
      line: modelLine(id),
      releasedAt: null,
      retiresAt: null,
      status: "active",
      facts: NO_FACTS,
      firstSeenAt: now,
      missingSince: null,
      state: "declined",
    });
  }
  if (changed) await saveList(tx, provider, { models });
}

/**
 * The Claude models bots run on through the account pool alone (no usable Anthropic key): the administrator's list when
 * an `anthropic` row has one, else the preselected ones; plus what the check turned on.
 */
export function claudePoolModelIds(
  row: { allowedModels: string[] } | undefined,
  own: readonly ProviderModel[],
): string[] {
  if (row && row.allowedModels.length > 0) return row.allowedModels;
  const preselected = (catalogEntry("anthropic")?.models ?? []).filter((m) => m.preselected).map((m) => m.id);
  return [...new Set([...preselected, ...own.filter((m) => m.state === "auto").map((m) => m.id)])];
}

export function toModelCheck(row: ListRow): ModelCheck {
  const iso = (v: string | null) => (v === null ? null : new Date(v).toISOString());
  return {
    provider: row.provider,
    lastOkAt: iso(row.lastOkAt),
    lastTryAt: iso(row.lastTryAt),
    error: (row.error as ModelCheck["error"]) ?? null,
    autoAdd: row.autoAdd,
    models: modelsOf(row).map((m) => ({
      id: m.id,
      label: m.label ?? modelLabel(row.provider, m.id),
      status: m.status,
      releasedAt: m.releasedAt,
      retiresAt: m.retiresAt,
      missing: m.missingSince !== null,
      isNew: m.state === "auto",
      images: modelCapabilities(row.provider, m.id, m.facts).image,
    })),
  };
}

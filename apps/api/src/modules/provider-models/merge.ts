import {
  CELL_NATIVE_MODELS,
  catalogEntry,
  compareVersions,
  type ModelProviderKind,
  modelLine,
  NEW_MODEL_WINDOW_DAYS,
  PROVIDER_MODELS_MAX,
  type ProviderModel,
  priceOf,
} from "@ocw/contracts";
import { fillFacts, type Listed } from "./parse";

const DAY = 86_400_000;
/** A model gone from the list that nobody may use is forgotten after this long. */
const FORGET_MISSING_DAYS = 90;
/** `UpsertModelProviderRequest.allowedModels`. */
export const ALLOWED_MAX = 50;

export interface MergeContext {
  provider: ModelProviderKind;
  now: Date;
  /** What the organization allows today. */
  allowed: readonly string[];
  autoAdd: boolean;
  /** The company caps the daily cost of its keys, so a model without a price cannot come by itself. */
  needsPrice: boolean;
}

export interface MergeResult {
  models: ProviderModel[];
  /** Ids to turn on now. */
  added: string[];
}

/** What people were offered before the first check: for them it was already a choice. */
function offeredBefore(provider: ModelProviderKind) {
  return (catalogEntry(provider)?.models ?? []).filter((m) => CELL_NATIVE_MODELS.has(`${provider}/${m.id}`));
}

/** `gpt-7-sol-pro` when `gpt-7-sol` is listed too: a dearer or smaller version of the same model. */
function isVariant(id: string, ids: ReadonlySet<string>): boolean {
  const parts = id.split("-");
  for (let n = parts.length - 1; n > 1; n--) if (ids.has(parts.slice(0, n).join("-"))) return true;
  return false;
}

/**
 * Yesterday's list and today's become one (pure). Nothing is ever taken away: a model that left the list is marked, and
 * what is allowed is only added to, never changed. A new model comes on by itself when a person would expect it: it is
 * the latest of its line, recent, not a variant, and neither it nor its line was turned off here.
 */
export function mergeModels(
  prev: readonly ProviderModel[],
  listed: readonly Listed[],
  ctx: MergeContext,
): MergeResult {
  const now = ctx.now.toISOString();
  const before = new Map(prev.map((m) => [m.id, m]));
  const today = new Map(listed.map((m) => [m.id, m]));
  const allowed = new Set(ctx.allowed);

  const models: ProviderModel[] = [...today.values()].map((m) => {
    const old = before.get(m.id);
    return {
      ...m,
      // What it said yesterday still holds when today nobody says.
      facts: fillFacts(m.facts, old?.facts),
      firstSeenAt: old?.firstSeenAt ?? now,
      missingSince: null,
      state: old?.state ?? "none",
    };
  });
  for (const old of prev) {
    if (today.has(old.id)) continue;
    const missingSince = old.missingSince ?? now;
    const forgotten = ctx.now.getTime() - Date.parse(missingSince) > FORGET_MISSING_DAYS * DAY;
    if (forgotten && !allowed.has(old.id)) continue;
    models.push({ ...old, missingSince });
  }

  const added = ctx.autoAdd ? newOnes(models, before, today, allowed, ctx) : [];
  for (const m of models) if (added.includes(m.id)) m.state = "auto";
  models.sort(
    (a, b) =>
      Number(allowed.has(b.id)) - Number(allowed.has(a.id)) ||
      (b.releasedAt ?? "").localeCompare(a.releasedAt ?? "") ||
      a.id.localeCompare(b.id),
  );
  return { models: models.slice(0, PROVIDER_MODELS_MAX), added };
}

function newOnes(
  models: ProviderModel[],
  before: ReadonlyMap<string, ProviderModel>,
  today: ReadonlyMap<string, Listed>,
  allowed: ReadonlySet<string>,
  ctx: MergeContext,
): string[] {
  const native = offeredBefore(ctx.provider);
  const seen = new Set(native.map((m) => m.id));
  const lineOf = (id: string) => before.get(id)?.line ?? today.get(id)?.line ?? modelLine(id);
  const linesInUse = new Set([...allowed].map(lineOf));
  const declinedLines = new Set([
    ...[...before.values()].filter((m) => m.state === "declined").map((m) => m.line),
    // Before the first check, a preselected model that is not allowed was taken out by somebody.
    ...native.filter((m) => m.preselected && !allowed.has(m.id)).map((m) => lineOf(m.id)),
  ]);
  const ids = new Set(today.keys());
  const active = models.filter((m) => today.has(m.id) && m.status === "active");

  const candidates = active.filter((m) => {
    if (allowed.has(m.id) || seen.has(m.id)) return false;
    const old = before.get(m.id);
    if (old && old.state !== "waiting") return false;
    const inUse = linesInUse.has(m.line);
    if (!inUse && declinedLines.has(m.line)) return false;
    // Hundreds of models behind one key: only the next one of what is in use.
    if (!inUse && (ctx.provider === "openrouter" || isVariant(m.id, ids))) return false;
    const known = [...active.map((x) => x.id), ...before.keys(), ...seen, ...allowed];
    if (known.some((id) => id !== m.id && lineOf(id) === m.line && compareVersions(id, m.id) > 0))
      return false;
    if (m.releasedAt === null) return true;
    return ctx.now.getTime() - Date.parse(m.releasedAt) <= NEW_MODEL_WINDOW_DAYS * DAY;
  });

  const added: string[] = [];
  for (const m of candidates) {
    if (ctx.needsPrice && !m.facts.price && !priceOf(ctx.provider, m.id)) {
      m.state = "waiting";
      continue;
    }
    if (allowed.size + added.length < ALLOWED_MAX) added.push(m.id);
  }
  return added;
}

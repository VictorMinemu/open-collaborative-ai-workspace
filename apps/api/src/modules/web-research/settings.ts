import {
  DEFAULT_RESEARCH_LIMITS,
  ResearchLimits,
  WEB_PROVIDER_IDS,
  WEB_PROVIDER_LAYER,
  WEB_QUESTION_KINDS,
  WebEvalLatest,
  type WebProviderId,
  type WebProviderView,
  type WebResearchSettingsPatch,
  type WebResearchSettingsView,
} from "@ocw/contracts";
import { type Tx, tenantOf, webResearchSettings as w, webEvalRuns } from "@ocw/db";
import { and, desc, eq } from "drizzle-orm";
import type { Env } from "../../config/env";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { cooldownUntil } from "./limits";
import { defaultOrder, isFailing, learnedOrder, type ProviderOrder, type ProviderTotals } from "./order";
import { providerBaseUrl } from "./providers/base-url";
import { providers } from "./providers/registry";
import { providerHealth } from "./stats";

const names = {
  wikipedia: "Wikipedia",
  openalex: "OpenAlex",
  arxiv: "arXiv",
  crossref: "Crossref",
  pubmed: "PubMed",
  github: "GitHub",
  stackexchange: "Stack Exchange",
  hackernews: "Hacker News",
  npm: "npm",
  boe: "BOE",
  nominatim: "Nominatim",
  searxng: "SearXNG",
  duckduckgo: "DuckDuckGo",
} satisfies Record<WebProviderId, string>;

function settings(row?: typeof w.$inferSelect) {
  const limits = ResearchLimits.safeParse(row?.researchLimits);
  return {
    disabledProviders: row?.disabledProviders ?? [],
    firstEngine: row?.firstEngine ?? "duckduckgo",
    researchLimits: limits.success ? limits.data : DEFAULT_RESEARCH_LIMITS,
    version: row?.version ?? 1,
  };
}
export async function loadWebResearchSettings(tx: Tx) {
  const [row] = await tx
    .select()
    .from(w)
    .where(eq(w.organizationId, tenantOf(tx).organizationId));
  return settings(row);
}
function unavailable(env: Env, id: WebProviderId): WebProviderView["disabledReason"] {
  if (env.OCW_WEB_RESEARCH === "off") return "module_off";
  if (env.OCW_WEB_DIRECT_SOURCES === "off" && WEB_PROVIDER_LAYER[id] === "direct") return "direct_off";
  if (!providerBaseUrl(env, id)) return "not_set_up";
  return undefined;
}
export async function saveWebResearchSettings(
  tx: Tx,
  env: Env,
  patch: WebResearchSettingsPatch,
  userId: string,
) {
  const organizationId = tenantOf(tx).organizationId;
  await tx.insert(w).values({ organizationId }).onConflictDoNothing();
  const [row] = await tx.select().from(w).where(eq(w.organizationId, organizationId)).for("update");
  const current = settings(row);
  if (patch.version !== current.version)
    throw new HttpError(409, "version_conflict", "The web search settings have changed.", {
      currentVersion: current.version,
    });
  if (env.OCW_WEB_RESEARCH === "off")
    throw new HttpError(422, "web_research_off", "Web search is off on this server.");
  const disabledProviders = WEB_PROVIDER_IDS.filter(
    (id) => !(patch.providers?.[id] ?? !current.disabledProviders.includes(id)),
  );
  if (!WEB_PROVIDER_IDS.some((id) => !unavailable(env, id) && !disabledProviders.includes(id)))
    throw new HttpError(422, "last_provider", "Keep at least one available search provider on.");
  const [updated] = await tx
    .update(w)
    .set({
      disabledProviders,
      firstEngine: patch.firstEngine ?? current.firstEngine,
      researchLimits: patch.researchLimits ?? current.researchLimits,
      version: current.version + 1,
      updatedBy: userId,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(w.organizationId, organizationId))
    .returning();
  return settings(updated);
}
export async function searchControls(tx: Tx) {
  const config = await loadWebResearchSettings(tx);
  const stats = await providerHealth(tx);
  const [latest] = await tx
    .select({ result: webEvalRuns.result })
    .from(webEvalRuns)
    .where(and(eq(webEvalRuns.organizationId, tenantOf(tx).organizationId), eq(webEvalRuns.status, "done")))
    .orderBy(desc(webEvalRuns.finishedAt))
    .limit(1);
  const evaluation = WebEvalLatest.safeParse(latest?.result);
  return {
    ...config,
    stats,
    order: learnedOrder(
      config.firstEngine,
      stats,
      evaluation.success ? evaluation.data.byProvider : undefined,
    ),
  };
}
function health(row?: ProviderTotals) {
  return {
    calls: row?.calls ?? 0,
    answered: row?.answered ?? 0,
    empty: row?.empty ?? 0,
    blocked: row?.blocked ?? 0,
    errors: (row?.errors ?? 0) + (row?.timeouts ?? 0),
  };
}
function state(row?: ProviderTotals) {
  return !row?.calls ? "idle" : isFailing(row) ? "failing" : "working";
}
function movement(id: WebProviderId, original: ProviderOrder, learned: ProviderOrder) {
  for (const kind of WEB_QUESTION_KINDS) {
    const position = (order: ProviderOrder) => order[kind].flatMap((step) => step.providers).indexOf(id);
    const a = position(original),
      b = position(learned);
    if (a !== b) return a > b ? ("up" as const) : ("down" as const);
  }
  return undefined;
}
export async function settingsView(
  tx: Tx,
  core: Pick<Core, "bus" | "env">,
): Promise<WebResearchSettingsView> {
  const { env } = core;
  const organizationId = tenantOf(tx).organizationId;
  const {
    disabledProviders,
    firstEngine,
    version,
    researchLimits,
    order: learned,
    stats,
  } = await searchControls(tx);
  const original = defaultOrder(firstEngine);
  const available = WEB_PROVIDER_IDS.filter((id) => !unavailable(env, id) && !disabledProviders.includes(id));
  const views = await Promise.all(
    WEB_PROVIDER_IDS.map(async (id): Promise<WebProviderView> => {
      const row = stats.find((s) => s.provider === id && !s.engine);
      const enabled = available.includes(id);
      const until = enabled ? await cooldownUntil(core.bus.pub, organizationId, id) : null;
      const disabledReason =
        unavailable(env, id) ?? (enabled && available.length === 1 ? "last_on" : undefined);
      return {
        id,
        label: names[id],
        layer: WEB_PROVIDER_LAYER[id],
        serves: [...providers[id].kinds],
        enabled,
        toggleable: !disabledReason,
        disabledReason,
        health: health(row),
        state:
          disabledReason === "not_set_up" ? "not_set_up" : !enabled ? "off" : until ? "resting" : state(row),
        cooldownUntil: until ? new Date(until).toISOString() : undefined,
        moved: movement(id, original, learned),
        engines:
          id === "searxng"
            ? stats
                .filter((s) => s.provider === id && s.engine)
                .map((s) => ({ id: s.engine, label: s.engine, health: health(s), state: state(s) }))
            : undefined,
      };
    }),
  );
  const searches = views.reduce((n, v) => n + v.health.calls, 0);
  const answered = views.reduce((n, v) => n + v.health.answered, 0);
  return {
    off: env.OCW_WEB_RESEARCH === "off",
    directOff: env.OCW_WEB_DIRECT_SOURCES === "off",
    version,
    firstEngine,
    providers: views,
    botHostedSearch: "off",
    order: { default: original, learned },
    research: { limits: researchLimits, maxima: DEFAULT_RESEARCH_LIMITS },
    summary: {
      searches,
      answeredPct: searches ? Math.round((answered * 100) / searches) : 0,
      failing: stats.filter((s) => !s.engine && isFailing(s)).length,
    },
  };
}

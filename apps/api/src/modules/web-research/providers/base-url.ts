import type { WEB_SPECIAL_ORIGIN_IDS, WebProviderId } from "@ocw/contracts";
import type { Env } from "../../../config/env";

type OriginId = WebProviderId | (typeof WEB_SPECIAL_ORIGIN_IDS)[number];
type Origins = Pick<Env, "NODE_ENV" | "OCW_AI_SEARXNG_URL"> & {
  OCW_WEB_TEST_ORIGINS?: ReadonlyMap<string, string>;
};
const origins = {
  openalex: "https://api.openalex.org",
  arxiv: "https://export.arxiv.org",
  crossref: "https://api.crossref.org",
  pubmed: "https://eutils.ncbi.nlm.nih.gov",
  github: "https://api.github.com",
  github_raw: "https://raw.githubusercontent.com",
  stackexchange: "https://api.stackexchange.com",
  hackernews: "https://hn.algolia.com",
  npm: "https://registry.npmjs.org",
  boe: "https://www.boe.es",
  nominatim: "https://nominatim.openstreetmap.org",
  duckduckgo: "https://html.duckduckgo.com",
  wayback: "https://archive.org",
  x_oembed: "https://publish.x.com",
} satisfies Record<Exclude<OriginId, "searxng" | "wikipedia">, string>;

export function providerBaseUrl(
  env: Origins,
  id: Exclude<OriginId, "searxng">,
  language?: "es" | "en",
): string;
export function providerBaseUrl(env: Origins, id: OriginId, language?: "es" | "en"): string | null;
export function providerBaseUrl(env: Origins, id: OriginId, language: "es" | "en" = "es"): string | null {
  const override = env.NODE_ENV !== "production" && env.OCW_WEB_TEST_ORIGINS?.get(id);
  if (override) return override.replace(/\/+$/u, "");
  if (id === "searxng") return env.OCW_AI_SEARXNG_URL?.replace(/\/+$/u, "") ?? null;
  if (id === "wikipedia") return language === "es" ? "https://es.wikipedia.org" : "https://en.wikipedia.org";
  return origins[id];
}

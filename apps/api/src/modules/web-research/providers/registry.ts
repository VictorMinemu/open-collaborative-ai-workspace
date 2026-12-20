import type { WebProviderId, WebQuestionKind } from "@ocw/contracts";
import type { WebSearchProvider } from "../types";
import { arxivProvider } from "./arxiv";
import { boeProvider } from "./boe";
import { crossrefProvider } from "./crossref";
import { duckduckgoProvider } from "./duckduckgo";
import { githubProvider } from "./github";
import { hackernewsProvider } from "./hackernews";
import { nominatimProvider } from "./nominatim";
import { npmProvider } from "./npm";
import { openalexProvider } from "./openalex";
import { pubmedProvider } from "./pubmed";
import { searxngProvider } from "./searxng";
import { stackexchangeProvider } from "./stackexchange";
import { wikipediaProvider } from "./wikipedia";
export const providers = {
  wikipedia: wikipediaProvider,
  openalex: openalexProvider,
  arxiv: arxivProvider,
  crossref: crossrefProvider,
  pubmed: pubmedProvider,
  github: githubProvider,
  stackexchange: stackexchangeProvider,
  hackernews: hackernewsProvider,
  npm: npmProvider,
  boe: boeProvider,
  nominatim: nominatimProvider,
  searxng: searxngProvider,
  duckduckgo: duckduckgoProvider,
} satisfies Record<WebProviderId, WebSearchProvider>;
export const PROVIDER_GROUPS = {
  reference: ["wikipedia"],
  research: ["openalex", "arxiv", "crossref", "pubmed"],
  code: ["github", "stackexchange", "npm", "hackernews"],
  legal: ["boe"],
  places: ["nominatim"],
  engines: ["duckduckgo", "searxng"],
} as const satisfies Record<string, readonly WebProviderId[]>;
export function providersFor(kind: WebQuestionKind): WebSearchProvider[] {
  return Object.values(PROVIDER_GROUPS)
    .flat()
    .map((id) => providers[id])
    .filter((p) => p.kinds.includes(kind));
}

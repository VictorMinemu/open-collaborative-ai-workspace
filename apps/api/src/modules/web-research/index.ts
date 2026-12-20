import type { ApiModule, Core } from "../../core";
import { createPermissionService } from "../organization";
import { registerWebCachePurge } from "./cache-purge";
import { registerWebEvalJobs } from "./eval-jobs";
import { registerWebResearchEvalRoutes } from "./eval-routes";
import { readWebTargets } from "./reader/read";
import { runWebSearch } from "./search";
import { registerWebResearchSettingsRoutes } from "./settings-routes";
import type { ReadOptions, WebReadInput, WebReadOutput, WebSearchInput, WebSearchOutput } from "./types";

export { checkedEvidence } from "./evidence";
export { UNTRUSTED_PREFIX } from "./reader/sanitize";
export { loadWebResearchSettings } from "./settings";
export { markSourcesCited, researchEvidence, scopedSources } from "./sources";
export type { BrowserFallback, ReadOptions, WebReadInput, WebSearchInput, WebSearchScope } from "./types";

export interface WebAccess {
  search(input: WebSearchInput): Promise<WebSearchOutput>;
  read(input: WebReadInput, opts: ReadOptions): Promise<WebReadOutput>;
}
export interface WebResearchModule extends ApiModule, WebAccess {}
export function createWebResearchModule(core: Core): WebResearchModule {
  const perms = createPermissionService(core);
  return {
    name: "web-research",
    search: (input) => runWebSearch(core, input),
    read: (input, opts) => readWebTargets(core, input, opts),
    register(app) {
      registerWebCachePurge(core);
      registerWebEvalJobs(core);
      registerWebResearchSettingsRoutes(app, core, perms);
      registerWebResearchEvalRoutes(app, core, perms);
    },
  };
}

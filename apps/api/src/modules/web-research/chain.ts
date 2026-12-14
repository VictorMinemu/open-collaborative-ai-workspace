import type { WebProviderId, WebProviderReport, WebQuestionKind } from "@ocw/contracts";
import { mergeResults } from "./merge";
import type { ProviderOrder } from "./order";
import type { ProviderAnswer, SourcedHit } from "./types";

type ChainOptions = {
  order: ProviderOrder;
  disabled: readonly WebProviderId[];
  directOff?: boolean;
  placeHint?: boolean;
  interactive?: boolean;
  lowOpenAlex?: boolean;
  site?: string;
  since?: string;
  invoke: (id: WebProviderId) => Promise<ProviderAnswer>;
};
export interface ChainResult {
  results: ReturnType<typeof mergeResults>;
  providers: WebProviderReport[];
}

/** Finish a whole direct group in stable order before trying the next layer. Engines are single steps. */
export async function runChain(opts: ChainOptions, kind: WebQuestionKind): Promise<ChainResult> {
  const providers: WebProviderReport[] = [];
  const steps = opts.order[kind].map((step) => step.providers);
  if (kind === "quick_fact" && opts.placeHint && opts.interactive) steps.unshift(["nominatim"]);
  if (kind === "research" && opts.lowOpenAlex && steps[0]?.includes("openalex")) {
    steps.splice(
      0,
      1,
      steps[0].filter((id) => id !== "openalex"),
      ["openalex"],
    );
  }
  for (const step of steps) {
    const group = await Promise.all(
      step.map(async (id): Promise<[WebProviderId, ProviderAnswer]> => {
        if (opts.disabled.includes(id) || (opts.directOff && id !== "searxng" && id !== "duckduckgo"))
          return [id, { outcome: "off", results: [] }];
        try {
          return [id, await opts.invoke(id)];
        } catch {
          return [id, { outcome: "error", results: [] }];
        }
      }),
    );
    const items: SourcedHit[] = [];
    for (const [id, answer] of group) {
      providers.push(
        { provider: id, outcome: answer.outcome, retryAfterMs: answer.retryAfterMs },
        ...(answer.engines ?? []),
      );
      for (const hit of answer.results) items.push({ ...hit, provider: id });
    }
    const results = mergeResults(items, opts);
    if (results.length) return { providers, results };
  }
  return { providers, results: [] };
}

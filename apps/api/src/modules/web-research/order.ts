import type {
  WebEvalLatest,
  WebOrderStep,
  WebProviderHealth,
  WebProviderId,
  WebQuestionKind,
} from "@ocw/contracts";
import { PROVIDER_GROUPS } from "./providers/registry";

export type ProviderTotals = WebProviderHealth & {
  provider: WebProviderId;
  engine: string;
  timeouts: number;
  readHits: number;
  citedHits: number;
};
export type FirstEngine = "searxng" | "duckduckgo";
export type ProviderOrder = Record<WebQuestionKind, WebOrderStep[]>;

function buildOrder(
  first: FirstEngine,
  compare: (a: WebProviderId, b: WebProviderId) => number,
): ProviderOrder {
  const step = (ids: readonly WebProviderId[]): WebOrderStep => ({
    providers: [...ids].sort(compare),
    parallel: ids.length > 1,
  });
  const engines: WebProviderId[] = [first, first === "searxng" ? "duckduckgo" : "searxng"];
  const engineSteps = engines.sort(compare).map((id) => step([id]));
  return {
    quick_fact: [step(PROVIDER_GROUPS.reference), ...engineSteps],
    news: [step(["searxng"]), step(["duckduckgo"])],
    code: [step(PROVIDER_GROUPS.code), ...engineSteps],
    legal_es: [step(PROVIDER_GROUPS.legal), ...engineSteps],
    research: [step(PROVIDER_GROUPS.research), ...engineSteps],
    general: [...engineSteps, step(PROVIDER_GROUPS.reference)],
  };
}
export function defaultOrder(first: FirstEngine): ProviderOrder {
  return buildOrder(first, () => 0);
}

export function isFailing(s: ProviderTotals): boolean {
  return s.calls >= 10 && (s.blocked + s.errors + s.timeouts) * 2 > s.calls;
}

/** Only compare peers. First engine wins ties. Evaluation breaks ties after observed use. */
export function learnedOrder(
  first: FirstEngine,
  rows: readonly ProviderTotals[],
  evaluation?: WebEvalLatest["byProvider"],
): ProviderOrder {
  const summary = new Map(rows.filter((r) => !r.engine).map((r) => [r.provider, r]));
  const signals = (id: WebProviderId) => {
    const r = summary.get(id);
    const score = evaluation?.[id];
    return {
      penalty: r && isFailing(r) ? 1 : 0,
      reads: r?.calls ? (r.readHits + r.citedHits) / r.calls : 0,
      eval: score?.questions ? score.good / score.questions : 0,
    };
  };
  return buildOrder(first, (a, b) => {
    const left = signals(a),
      right = signals(b);
    return left.penalty - right.penalty || right.reads - left.reads || right.eval - left.eval;
  });
}

import { WEB_LIMITS } from "@ocw/contracts";
import { bm25Rank } from "./bm25";
import { type Passage, splitPassages } from "./passages";

export interface RankedPage {
  sourceId: string;
  host: string;
  title: string;
  text: string;
}
export type RankedPassage = Passage & Omit<RankedPage, "text">;
type SelectionOptions = {
  question?: string;
  lastQuery?: string;
  singleUrl?: boolean;
  rerank?: (query: string, texts: readonly string[]) => Promise<number[]>;
};
export async function selectPassages(pages: readonly RankedPage[], opts: SelectionOptions) {
  const all: RankedPassage[] = pages.flatMap(({ text, ...meta }) =>
    splitPassages(text).map((p) => ({ ...p, ...meta })),
  );
  const max = WEB_LIMITS.passagesMax;
  if (pages.length === 1 && opts.singleUrl && !opts.question) {
    return { items: all.slice(0, max), morePassages: Math.max(0, all.length - max) };
  }
  const query = opts.question || opts.lastQuery || pages[0]?.title || "";
  const texts = all.map((p) => `${p.section}\n${p.text}`);
  let rank = bm25Rank(texts, query);
  if (opts.rerank && query && rank.length > 1) {
    const top = rank.slice(0, 30);
    const order = await opts.rerank(
      query,
      top.map((i) => texts[i] ?? ""),
    );
    const sorted = order.flatMap((i) => (top[i] === undefined ? [] : [top[i]]));
    rank = [...new Set([...sorted, ...rank])];
  }
  const perDomain = new Map<string, number>();
  const items: RankedPassage[] = [];
  for (const i of rank) {
    const item = all[i];
    if (!item) continue;
    const key = item.host.toLowerCase().replace(/^www\./u, "");
    const n = perDomain.get(key) ?? 0;
    if (n >= WEB_LIMITS.passagesPerDomain) continue;
    items.push(item);
    perDomain.set(key, n + 1);
    if (items.length === max) break;
  }
  return { items, morePassages: all.length - items.length };
}

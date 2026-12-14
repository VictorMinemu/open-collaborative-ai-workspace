import { readFileSync } from "node:fs";
import {
  type WebEvalLatest,
  type WebProviderId,
  type WebProviderReport,
  WebQuestionKind,
} from "@ocw/contracts";
import { z } from "zod";

const EvalQuestion = z.strictObject({
  question: z.string().trim().min(1).max(200),
  kind: WebQuestionKind,
  domains: z.array(z.hostname().regex(/\./u)).min(1),
});
type Question = z.infer<typeof EvalQuestion>;
export const ES_50 = z
  .array(EvalQuestion)
  .length(50)
  .parse(JSON.parse(readFileSync(new URL("./eval/es-50.json", import.meta.url), "utf8")));
type Answer = {
  results: readonly { host: string; provider: WebProviderId }[];
  providers: readonly WebProviderReport[];
};
type Score = { questions: number; good: number };
function count<K extends string>(map: Partial<Record<K, Score>>, id: K, good: boolean) {
  const score = map[id] ?? { questions: 0, good: 0 };
  score.questions++;
  if (good) score.good++;
  map[id] = score;
}
/** Two consumers share a single cursor. The report contains counters, never queries, results or snippets. */
export async function runSpanishCheck(
  query: (item: Question, index: number) => Promise<Answer>,
  progress: (done: number) => Promise<void>,
) {
  const byProvider: NonNullable<WebEvalLatest["byProvider"]> = {};
  const byKind: NonNullable<WebEvalLatest["byKind"]> = {};
  let score = 0,
    unsearchable = 0,
    next = 0,
    done = 0;
  let failure: unknown;
  async function worker() {
    while (!failure && next < ES_50.length) {
      const index = next++;
      const item = ES_50[index];
      if (!item) break;
      const answer = await query(item, index);
      const good = new Set(
        answer.results
          .slice(0, 5)
          .filter((hit) =>
            item.domains.some((domain) => hit.host === domain || hit.host.endsWith(`.${domain}`)),
          )
          .map((hit) => hit.provider),
      );
      const attempted = new Set<WebProviderId>();
      let answered = false;
      for (const report of answer.providers) {
        if (
          report.engine ||
          report.outcome === "off" ||
          report.outcome === "resting" ||
          report.outcome === "over_limit"
        )
          continue;
        attempted.add(report.provider);
        if (report.outcome === "answered" || report.outcome === "empty") answered = true;
      }
      if (!answered) unsearchable++;
      if (good.size) score++;
      count(byKind, item.kind, good.size > 0);
      for (const provider of attempted) count(byProvider, provider, good.has(provider));
      await progress(++done);
    }
  }
  const run = async () => {
    try {
      await worker();
    } catch (error) {
      failure = error ?? new Error("Search check failed");
    }
  };
  await Promise.all([run(), run()]);
  if (failure) throw failure;
  return { score, unsearchable, byKind, byProvider };
}

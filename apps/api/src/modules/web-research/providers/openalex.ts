import { z } from "zod";
import { answer, defineProvider, isoDate, json, malformed } from "./adapter";

const works = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      title: z.string().nullish(),
      doi: z.string().nullish(),
      publication_date: z.string().nullish(),
      primary_location: z
        .object({ landing_page_url: z.string().nullish(), pdf_url: z.string().nullish() })
        .nullish(),
    }),
  ),
});
export function parseOpenAlex(data: unknown) {
  const parsed = works.safeParse(data);
  if (!parsed.success) return malformed();
  return answer(
    parsed.data.results.map((work) => ({
      title: work.title ?? work.id,
      url: work.primary_location?.landing_page_url || work.primary_location?.pdf_url || work.doi || work.id,
      snippet: work.doi ?? "",
      publishedAt: isoDate(work.publication_date ?? undefined),
    })),
  );
}
export const openalexProvider = defineProvider(
  "openalex",
  ["research"],
  { perSecond: 2, dailyBudget: 100 },
  async (request, search) =>
    parseOpenAlex(
      json(
        await request("/works", {
          params: { search, per_page: "10", select: "id,doi,title,publication_date,primary_location" },
        }),
      ),
    ),
);

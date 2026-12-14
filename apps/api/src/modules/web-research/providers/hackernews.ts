import { z } from "zod";
import { answer, defineProvider, isoDate, json, malformed } from "./adapter";

const response = z.object({
  hits: z.array(
    z.object({
      objectID: z.string(),
      title: z.string().nullish(),
      url: z.string().nullish(),
      points: z.number().nullish(),
      created_at: z.string().optional(),
    }),
  ),
});
export function parseHackerNews(data: unknown) {
  const parsed = response.safeParse(data);
  if (!parsed.success) return malformed();
  return answer(
    parsed.data.hits.map((h) => ({
      title: h.title ?? "",
      url: h.url || `https://news.ycombinator.com/item?id=${encodeURIComponent(h.objectID)}`,
      snippet: `Hacker News · ${h.points ?? 0} points`,
      publishedAt: isoDate(h.created_at),
    })),
  );
}
export const hackernewsProvider = defineProvider(
  "hackernews",
  ["code"],
  { perSecond: 4 },
  async (request, query) =>
    parseHackerNews(
      json(await request("/api/v1/search", { params: { query, tags: "story", hitsPerPage: "10" } })),
    ),
);

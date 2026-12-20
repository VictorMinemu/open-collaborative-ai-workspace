import { z } from "zod";
import { answer, defineProvider, isoDate, json, malformed } from "./adapter";

const response = z.object({
  items: z.array(
    z.object({
      title: z.string(),
      link: z.string(),
      score: z.number().optional(),
      is_answered: z.boolean().optional(),
      creation_date: z.number().optional(),
    }),
  ),
  backoff: z.int().positive().optional(),
  quota_remaining: z.int().nonnegative().optional(),
});
export function parseStackExchange(data: unknown) {
  const parsed = response.safeParse(data);
  if (!parsed.success) return malformed();
  const { items, backoff, quota_remaining } = parsed.data;
  return {
    ...answer(
      items.map((h) => ({
        title: h.title,
        url: h.link,
        snippet: `Stack Overflow · ${h.score ?? 0} votes${h.is_answered ? " · answered" : ""}`,
        publishedAt: h.creation_date ? isoDate(h.creation_date * 1000) : undefined,
      })),
    ),
    retryAfterMs: backoff ? backoff * 1000 : undefined,
    remaining: quota_remaining,
  };
}
export const stackexchangeProvider = defineProvider(
  "stackexchange",
  ["code"],
  { perSecond: 3, dailyBudget: 300 },
  async (request, q) =>
    parseStackExchange(
      json(
        await request("/2.3/search/advanced", {
          params: { order: "desc", sort: "relevance", q, site: "stackoverflow", pagesize: "10" },
        }),
      ),
    ),
);

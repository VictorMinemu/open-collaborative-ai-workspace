import { z } from "zod";
import { answer, defineProvider, isoDate, json, malformed } from "./adapter";

const works = z.object({
  message: z.object({
    items: z.array(
      z.object({
        DOI: z.string(),
        title: z.array(z.string()).optional(),
        URL: z.string().optional(),
        issued: z.object({ "date-parts": z.array(z.array(z.number().int().nullable())) }).optional(),
        "container-title": z.array(z.string()).optional(),
      }),
    ),
  }),
});
export function parseCrossref(data: unknown) {
  const parsed = works.safeParse(data);
  if (!parsed.success) return malformed();
  return answer(
    parsed.data.message.items.map((w) => {
      const [y, m, d] = w.issued?.["date-parts"][0] ?? [];
      return {
        url: w.URL ?? `https://doi.org/${w.DOI}`,
        title: w.title?.[0] ?? w.DOI,
        snippet: w["container-title"]?.[0] ?? w.DOI,
        publishedAt: y ? isoDate(Date.UTC(y, (m ?? 1) - 1, d ?? 1)) : undefined,
      };
    }),
  );
}
export const crossrefProvider = defineProvider(
  "crossref",
  ["research"],
  { perSecond: 1, concurrent: 1 },
  async (request, query) =>
    parseCrossref(
      json(
        await request("/works", {
          params: { query, rows: "10", select: "DOI,title,URL,issued,container-title" },
        }),
      ),
    ),
);

import { z } from "zod";
import { answer, defineProvider, json, malformed } from "./adapter";

const response = z.object({
  pages: z.array(
    z.object({
      key: z.string(),
      title: z.string(),
      description: z.string().nullable().optional(),
      excerpt: z.string().optional(),
      url: z.string().optional(),
    }),
  ),
});
export function parseWikipedia(data: unknown, lang: "es" | "en") {
  const parsed = response.safeParse(data);
  if (!parsed.success) return malformed();
  return answer(
    parsed.data.pages.map((p) => ({
      url: p.url ?? `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(p.key).replace(/%2F/giu, "/")}`,
      title: p.title,
      snippet: p.excerpt || p.description || "",
    })),
  );
}
export const wikipediaProvider = defineProvider(
  "wikipedia",
  ["quick_fact", "general"],
  { perSecond: 6 },
  async (request, q, { language }) => {
    const read = async (lang: "es" | "en") =>
      parseWikipedia(
        json(await request("/w/rest.php/v1/search/page", { language: lang, params: { q, limit: "10" } })),
        lang,
      );
    const first = await read(language);
    return first.outcome === "empty" ? read(language === "es" ? "en" : "es") : first;
  },
  { languages: ["es", "en"] },
);

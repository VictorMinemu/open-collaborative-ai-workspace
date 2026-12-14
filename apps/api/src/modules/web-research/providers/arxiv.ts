import { parseFeedXml } from "../xml";
import { answer, defineProvider, isoDate, malformed } from "./adapter";
export async function parseArxiv(xml: string) {
  const entries = await parseFeedXml(xml);
  if (!entries || entries.some((e) => !e.title || !e.link)) return malformed();
  return answer(
    entries.map((e) => ({
      url: e.link,
      title: e.title,
      snippet: e.summary,
      publishedAt: isoDate(e.published),
    })),
  );
}
export const arxivProvider = defineProvider(
  "arxiv",
  ["research"],
  { minIntervalMs: 3000, concurrent: 1 },
  async (request, query) =>
    parseArxiv(
      await request("/api/query", {
        params: { search_query: `all:"${query.replaceAll('"', " ")}"`, max_results: "10" },
        accept: "application/atom+xml",
      }),
    ),
);

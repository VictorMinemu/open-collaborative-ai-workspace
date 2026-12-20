import { z } from "zod";
import { answer, defineProvider, isoDate, json, malformed } from "./adapter";

const ids = z.array(z.string().regex(/^\d{1,15}$/u)).max(10);
const search = z.object({ esearchresult: z.object({ idlist: ids }) });
const summary = z.object({ result: z.looseObject({ uids: ids }) });
const record = z.object({
  uid: z.string(),
  title: z.string(),
  source: z.string().optional(),
  pubdate: z.string().optional(),
  url: z.string().optional(),
});
export function parsePubmed(data: unknown) {
  const parsed = summary.safeParse(data);
  if (!parsed.success) return malformed();
  const rows = parsed.data.result;
  const results = [];
  for (const id of rows.uids) {
    const hit = record.safeParse(rows[id]);
    if (!hit.success || hit.data.uid !== id) return malformed();
    const item = hit.data;
    results.push({
      url: item.url ?? `https://pubmed.ncbi.nlm.nih.gov/${id}/`,
      title: item.title,
      snippet: item.source ?? "",
      publishedAt: isoDate(item.pubdate ? `${item.pubdate} UTC` : undefined),
    });
  }
  return answer(results);
}
export const pubmedProvider = defineProvider(
  "pubmed",
  ["research"],
  { perSecond: 3 },
  async (request, term) => {
    const common = { db: "pubmed", retmode: "json", tool: "ocw-webresearch" };
    const result = search.safeParse(
      json(await request("/entrez/eutils/esearch.fcgi", { params: { ...common, term, retmax: "10" } })),
    );
    if (!result.success) return malformed();
    const id = result.data.esearchresult.idlist.join(",");
    if (!id) return answer([]);
    return parsePubmed(json(await request("/entrez/eutils/esummary.fcgi", { params: { ...common, id } })));
  },
);

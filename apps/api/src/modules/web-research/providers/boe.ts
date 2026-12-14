import { z } from "zod";
import { todayIn } from "../format";
import { foldText } from "../text";
import { answer, defineProvider, isoDate, json, malformed } from "./adapter";

const item = z.object({
  identificador: z.string(),
  titulo: z.string(),
  fecha_publicacion: z.string().optional(),
  url_html_consolidada: z.string().optional(),
  url_eli: z.string().optional(),
  url_html: z.string().optional(),
  url_pdf: z.object({ texto: z.string() }).optional(),
});
const documents = z.array(item);
const topics = z.object({ item: documents.default([]) });
const department = topics.extend({ epigrafe: z.array(topics).default([]) });
const section = z.object({ departamento: z.array(department).default([]) });
const daily = z.object({
  sumario: z.object({ diario: z.array(z.object({ seccion: z.array(section).default([]) })) }),
});
const result = z.object({
  status: z.object({ code: z.coerce.string() }).optional(),
  data: z.union([documents, daily]),
});
export function parseBoe(data: unknown) {
  const parsed = result.safeParse(data);
  if (!parsed.success || (parsed.data.status && parsed.data.status.code !== "200")) return malformed();
  const rows = parsed.data.data;
  const hits = Array.isArray(rows)
    ? rows
    : rows.sumario.diario.flatMap((day) =>
        day.seccion.flatMap((s) =>
          s.departamento.flatMap((d) => [...d.item, ...d.epigrafe.flatMap((e) => e.item)]),
        ),
      );
  return answer(
    hits.map((h) => ({
      url:
        h.url_html_consolidada ||
        h.url_html ||
        h.url_eli ||
        h.url_pdf?.texto ||
        `https://www.boe.es/buscar/doc.php?id=${encodeURIComponent(h.identificador)}`,
      title: h.titulo,
      snippet: h.identificador,
      publishedAt: isoDate(h.fecha_publicacion?.replace(/^(\d{4})(\d{2})(\d{2})$/u, "$1-$2-$3")),
    })),
  );
}
export const boeProvider = defineProvider(
  "boe",
  ["legal_es"],
  { perSecond: 3 },
  async (request, q) => {
    const terms = foldText(q);
    if (/\b(hoy|sumario|today|diario)\b/u.test(terms)) {
      const date = (terms.match(/\b\d{4}-\d{2}-\d{2}\b/u)?.[0] ?? todayIn("Europe/Madrid")).replaceAll(
        "-",
        "",
      );
      return parseBoe(json(await request(`/datosabiertos/api/boe/sumario/${date}`)));
    }
    const title = q
      .replace(/\bBOE\b/giu, "")
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .trim();
    const query = JSON.stringify({ query: { query_string: { query: `titulo:(${title})` } } });
    return parseBoe(
      json(await request("/datosabiertos/api/legislacion-consolidada", { params: { query, limit: "10" } })),
    );
  },
  { languages: ["es"] },
);

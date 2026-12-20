import { z } from "zod";
import { answer, defineProvider, json, malformed } from "./adapter";

const response = z.array(
  z.object({
    display_name: z.string(),
    osm_type: z.enum(["node", "way", "relation"]),
    osm_id: z.int().positive(),
    type: z.string().optional(),
  }),
);
export function parseNominatim(data: unknown) {
  const parsed = response.safeParse(data);
  if (!parsed.success) return malformed();
  return answer(
    parsed.data.map((h) => ({
      title: h.display_name,
      url: `https://www.openstreetmap.org/${h.osm_type}/${h.osm_id}`,
      snippet: `${h.type ?? "Place"} · © OpenStreetMap contributors, ODbL 1.0`,
    })),
  );
}
// https://operations.osmfoundation.org/policies/nominatim/ (interactive place questions only, never bulk or autocomplete).
export const nominatimProvider = defineProvider(
  "nominatim",
  ["quick_fact"],
  { perSecond: 1, concurrent: 1 },
  async (request, query) => {
    const q = query
      .replace(
        /^(?:¿?d[oó]nde (?:est[aá]|queda|se encuentra)|where (?:is|are)|ubicaci[oó]n de|location of)\s+/iu,
        "",
      )
      .replace(/\?$/u, "")
      .trim();
    return parseNominatim(json(await request("/search", { params: { q, format: "jsonv2", limit: "5" } })));
  },
  { maxResults: 5 },
);

import { z } from "zod";
import { answer, defineProvider, isoDate, json, malformed } from "./adapter";

const response = z.object({
  objects: z.array(
    z.object({
      package: z.object({
        name: z.string(),
        version: z.string(),
        description: z.string().nullish(),
        date: z.string().optional(),
        links: z.object({ npm: z.string() }),
      }),
    }),
  ),
});
export function parseNpm(data: unknown) {
  const parsed = response.safeParse(data);
  if (!parsed.success) return malformed();
  return answer(
    parsed.data.objects.map(({ package: p }) => ({
      title: `${p.name} · ${p.version}`,
      url: p.links.npm,
      snippet: p.description ?? "",
      publishedAt: isoDate(p.date),
    })),
  );
}
export const npmProvider = defineProvider("npm", ["code"], { perSecond: 4 }, async (request, text) =>
  parseNpm(json(await request("/-/v1/search", { params: { text, size: "10" } }))),
);

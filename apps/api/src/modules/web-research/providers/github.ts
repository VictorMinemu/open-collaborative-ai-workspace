import { z } from "zod";
import { answer, defineProvider, isoDate, json, malformed } from "./adapter";

const response = z.object({
  items: z.array(
    z.object({
      full_name: z.string().optional(),
      title: z.string().optional(),
      html_url: z.string(),
      description: z.string().nullish(),
      body: z.string().nullish(),
      updated_at: z.string().optional(),
      created_at: z.string().optional(),
    }),
  ),
});
export function parseGithub(data: unknown) {
  const parsed = response.safeParse(data);
  if (!parsed.success) return malformed();
  return answer(
    parsed.data.items.map((item) => ({
      url: item.html_url,
      title: item.full_name ?? item.title ?? "",
      snippet: item.description ?? item.body ?? "",
      publishedAt: isoDate(item.updated_at ?? item.created_at),
    })),
  );
}
export const githubProvider = defineProvider("github", ["code"], { perMinute: 10 }, async (request, q) => {
  const options = { accept: "application/vnd.github+json", params: { q, per_page: "5" } };
  const repos = parseGithub(json(await request("/search/repositories", options)));
  if (repos.outcome === "error") return repos;
  const issues = parseGithub(json(await request("/search/issues", options)));
  if (issues.outcome === "error" && !repos.results.length) return issues;
  return answer([...repos.results, ...issues.results]);
});

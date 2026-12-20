import { z } from "zod";
import { parseDom } from "../reader/dom";
import type { ProviderAnswer } from "../types";
import { answer, defineProvider, malformed } from "./adapter";

const rows = z.array(z.object({ url: z.string(), title: z.string(), snippet: z.string() }));
export async function parseDuckDuckGo(text: string): Promise<ProviderAnswer> {
  if (/anomaly-form|anomaly-modal|captcha-form|challenge-form|bots use duckduckgo/iu.test(text))
    return { outcome: "blocked", results: [] };
  if (/class=["'][^"']*\bno-results\b/iu.test(text)) return answer([]);
  const dom = await parseDom("ddg", Buffer.from(text));
  if (dom.kind !== "answer") return malformed();
  const parsed = rows.safeParse(dom.value);
  if (!parsed.success || !parsed.data.length) return malformed();
  return answer(
    parsed.data.map((row) => {
      const link = URL.parse(row.url, "https://duckduckgo.com");
      const redirect =
        link?.hostname === "duckduckgo.com" && link.pathname === "/l/" ? link.searchParams.get("uddg") : null;
      return { ...row, url: redirect ?? link?.href ?? "" };
    }),
  );
}
export const duckduckgoProvider = defineProvider(
  "duckduckgo",
  ["general", "news", "code", "legal_es", "research", "quick_fact"],
  { perSecond: 3 },
  async (request, q, opts) => {
    const terms = [q, opts.site ? `site:${opts.site}` : "", opts.since ? `after:${opts.since}` : ""]
      .filter(Boolean)
      .join(" ");
    return parseDuckDuckGo(
      await request("/html/", { method: "POST", accept: "text/html", params: { q: terms } }),
    );
  },
  { domainFilter: true, dateFilter: true },
);

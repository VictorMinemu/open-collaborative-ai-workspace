import type { ProviderToolkit } from "./types";

/** The catalogue's longest server name is 80; the rest is room for the number a repeated name gets. */
const NAME_MAX = 72;
const MATCHES_MAX = 6;

/** The provider's name for a service as a person reads it: one line, no hidden or control characters. */
export function toolkitDisplayName(raw: string): string {
  return raw.normalize("NFKC").replace(/\p{C}/gu, "").replace(/\s+/gu, " ").trim().slice(0, NAME_MAX).trim();
}

const wordsOf = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
/** "Google Ads", "google_ads" and "GoogleAds" are one service; "Notion MCP" answers to "Notion" too. */
const joined = (words: readonly string[]) => words.join("");
const withoutMcp = (words: readonly string[]) =>
  words.length > 1 && words.at(-1) === "mcp" ? words.slice(0, -1) : words;

/**
 * The services a person's words name: `exact` when one is called just that (its plain integration before its MCP one),
 * else up to six whose name holds every word, in the provider's order (most used first).
 */
export function matchToolkits(
  toolkits: readonly ProviderToolkit[],
  said: string,
): { exact: ProviderToolkit | null; close: ProviderToolkit[] } {
  const words = wordsOf(said);
  const key = joined(words);
  if (!key) return { exact: null, close: [] };
  const named = (strip: boolean) =>
    toolkits.find((t) =>
      [wordsOf(t.name), wordsOf(t.slug)].some((w) => joined(strip ? withoutMcp(w) : w) === key),
    );
  const exact = named(false) ?? named(true) ?? null;
  if (exact) return { exact, close: [] };
  // One or two letters are in too many names to say anything.
  if (key.length < 3) return { exact: null, close: [] };
  const close = toolkits.filter((t) => {
    const name = new Set(wordsOf(t.name));
    return words.every((w) => name.has(w));
  });
  return { exact: null, close: close.slice(0, MATCHES_MAX) };
}

import { type WebSearchStatus, webSearchStatusSentence } from "@ocw/contracts";
import { untrustedWebBlock } from "./reader/sanitize";
import type { SearchBatch } from "./types";

export function searchStatus(batches: readonly SearchBatch[]): WebSearchStatus {
  if (batches.some((b) => b.results.length)) return "results";
  return batches.some((b) =>
    b.providers.some((p) => !p.engine && (p.outcome === "empty" || p.outcome === "answered")),
  )
    ? "no_results"
    : "blocked_or_failing";
}
export function todayIn(timeZone = "UTC", date = new Date()): string {
  try {
    return new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}
export function formatWebSearchBlock(
  batches: readonly SearchBatch[],
  timeZone = "UTC",
  now = new Date(),
): string {
  const today = todayIn(timeZone, now);
  return batches
    .map((batch, i) => {
      const tried = batch.providers.filter((p) => !p.engine);
      const answered = tried
        .filter((p) => p.outcome === "answered" || p.outcome === "empty")
        .map((p) => p.provider);
      const failed = tried
        .filter((p) => p.outcome !== "answered" && p.outcome !== "empty")
        .map(({ provider, outcome }) => ({ provider, outcome }));
      const status = webSearchStatusSentence(searchStatus([batch]));
      const data = JSON.stringify({ query: batch.query, results: batch.results });
      return [
        `Search ${i + 1} · ${today}${batch.alreadySearched ? " (already searched)" : ""}`,
        status,
        JSON.stringify({ answered, failed }),
        untrustedWebBlock("web", data),
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");
}

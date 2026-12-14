import type { WebProviderId, WebQuestionKind } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import { runChain } from "./chain";
import { defaultOrder } from "./order";
import type { ProviderAnswer } from "./types";

function recorder(
  answers: Partial<Record<WebProviderId, ProviderAnswer>>,
  disabled: WebProviderId[] = [],
  directOff = false,
) {
  const calls: WebProviderId[] = [];
  const invoke = vi.fn(async (id: WebProviderId) => {
    calls.push(id);
    return answers[id] ?? { outcome: "empty" as const, results: [] };
  });
  const run = (kind: WebQuestionKind, extra: Record<string, boolean> = {}) =>
    runChain({ order: defaultOrder("duckduckgo"), disabled, invoke, directOff, ...extra }, kind);
  return { calls, run };
}
const good = {
  outcome: "answered",
  results: [{ title: "Visible", snippet: "Text", url: "https://example.org" }],
} as const;
const success: ProviderAnswer = { ...good, results: [...good.results] };
it.each([
  ["quick_fact", ["wikipedia", "duckduckgo", "searxng"]],
  ["general", ["duckduckgo", "searxng", "wikipedia"]],
  ["news", ["searxng", "duckduckgo"]],
  ["legal_es", ["boe", "duckduckgo", "searxng"]],
  ["code", ["github", "stackexchange", "npm", "hackernews", "duckduckgo", "searxng"]],
  ["research", ["openalex", "arxiv", "crossref", "pubmed", "duckduckgo", "searxng"]],
] as const)("falls through in order for %s", async (kind, expected) => {
  const r = recorder({});
  await r.run(kind);
  expect(r.calls).toEqual(expected);
});
it("does not use unavailable direct sources and stops on the first successful engine", async () => {
  const r = recorder({ duckduckgo: success }, [], true);
  expect((await r.run("research")).results).toHaveLength(1);
  expect(r.calls).toEqual(["duckduckgo"]);
});
it("merges successful direct providers concurrently, skips disabled ones, delays low-budget OpenAlex", async () => {
  const r = recorder(
    {
      arxiv: success,
      crossref: { ...success, results: [{ title: "B", snippet: "Other", url: "https://b.example" }] },
    },
    ["pubmed"],
  );
  const answer = await r.run("research", { lowOpenAlex: true });
  expect(r.calls).toEqual(["arxiv", "crossref"]);
  expect(answer.results).toHaveLength(2);
});
it("uses Nominatim only for an interactive place query", async () => {
  const r = recorder({ nominatim: success, wikipedia: success });
  await r.run("quick_fact", { placeHint: true, interactive: true });
  expect(r.calls).toEqual(["nominatim"]);
  const scheduled = recorder({ wikipedia: success });
  await scheduled.run("quick_fact", { placeHint: true, interactive: false });
  expect(scheduled.calls).toEqual(["wikipedia"]);
});
it("moves on after a filtered direct result, counts failures separately and skips a limited provider", async () => {
  const r = recorder({
    wikipedia: success,
    duckduckgo: { outcome: "over_limit", results: [] },
    searxng: { outcome: "timeout", results: [] },
  });
  const batch = await runChain(
    {
      order: defaultOrder("duckduckgo"),
      invoke: async (id) => (id === "wikipedia" ? success : { outcome: "blocked", results: [] }),
      disabled: [],
      site: "other.example",
    },
    "quick_fact",
  );
  expect(batch.results).toHaveLength(0);
  expect(batch.providers.map((p) => p.outcome)).toEqual(["answered", "blocked", "blocked"]);
  const answer = await r.run("news");
  expect(answer.providers.map((p) => p.outcome)).toEqual(["timeout", "over_limit"]);
});

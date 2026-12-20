import { expect, it } from "vitest";
import { fixtureJson } from "./fixtures";
import { parsePubmed } from "./pubmed";

it("maps E-utilities summaries with the stable id and publication date", () => {
  expect(parsePubmed(fixtureJson("pubmed", "summary.json"))).toMatchObject({
    outcome: "answered",
    results: [{ title: "The effects of voting on public health", publishedAt: "2024-05-06T00:00:00.000Z" }],
  });
  expect(parsePubmed({})).toMatchObject({ outcome: "error" });
  expect(parsePubmed({ result: { uids: [] } })).toMatchObject({ outcome: "empty" });
});
